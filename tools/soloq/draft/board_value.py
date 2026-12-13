"""Role-free masked board value with compiled champion, synergy and counter tables."""

from itertools import combinations

import numpy as np
from scipy.optimize import minimize
from scipy.special import expit

# Champion-select masks follow the default reveal schedule. Randomizing both teams
# independently prevents recorded postgame roles from becoming a reveal-order proxy.
ORDER = np.array([0, 5, 6, 1, 2, 7, 8, 3, 4, 9])
LEFT, RIGHT = np.triu_indices(10, 1)
ALLY = LEFT // 5 == RIGHT // 5
SIGN = np.where(LEFT < 5, 1, -1)


_ROLE_SUBSETS = ((np.arange(1, 32)[:, None] >> np.arange(5)) & 1).astype(float)
_SUBSET_SIGNS = np.where(_ROLE_SUBSETS.sum(1) % 2, 1, -1)


def role_probabilities(boards, size):
    """Estimate P(role | champion) from completed games, including a uniform unknown row."""
    counts = np.stack(
        [np.bincount(boards[:, j::5].ravel(), minlength=size) for j in range(5)], axis=1
    )
    counts[0] = 0
    return (counts + 0.5) / (counts.sum(1, keepdims=True) + 2.5)


def role_log_fit(boards, role_table):
    """Log probability of distinct roles for each team's visible champions."""
    # Ryser's formula sums over the 31 nonempty role subsets instead of 120 permutations.
    subsets = role_table @ _ROLE_SUBSETS.T
    valid = (boards > 0) & (boards < len(subsets))
    team = np.where(valid, boards, 0).reshape(-1, 5)
    result = np.empty(len(team))
    for start in range(0, len(team), 8192):
        chunk = team[start : start + 8192]
        products = subsets[chunk[:, 0]]
        for j in range(1, 5):
            products *= subsets[chunk[:, j]]
        # Uniform unknowns fill each remaining role permutation with equal probability.
        vacancies = np.count_nonzero(chunk == 0, axis=1)
        normalizer = np.array([1, 1, 2, 6, 24, 120])[vacancies] / (5.0**vacancies)
        likelihood = (products @ _SUBSET_SIGNS) / normalizer
        result[start : start + len(chunk)] = np.log(np.clip(likelihood, 1e-12, 1))
    return result.reshape(-1, 2)


def reveal_order(boards, seed):
    rng = np.random.default_rng(seed)
    unordered = np.sort(boards.reshape(-1, 2, 5), axis=2)
    perms = rng.random(unordered.shape).argsort(2)
    return np.take_along_axis(unordered, perms, axis=2).reshape(-1, 10)


def masked(boards, stage):
    keep = ORDER.argsort()[None, :] < np.asarray(stage).reshape(-1, 1)
    return np.where(keep, boards, 0)


def pair_counts(x, residual, size, allies):
    """Use blue and red perspectives, reversing the sign of opposing pairs."""
    sums = np.zeros(size * size)
    counts = np.zeros(size * size)
    for a, b in combinations(range(10), 2):
        if (a // 5 == b // 5) != allies:
            continue
        idx = x[:, a] * size + x[:, b]
        np.add.at(sums, idx, residual if a < 5 else -residual)
        np.add.at(counts, idx, 1)
    sums, counts = sums.reshape(size, size), counts.reshape(size, size)
    return sums + (sums.T if allies else -sums.T), counts + counts.T


def pair_network(embedding, residual, counts, allies):
    """Learn a shared one-hidden-layer residual predictor across champion pairs."""
    n, dim = embedding.shape
    a, b = np.triu_indices(n, 1)
    a, b = np.r_[a, b], np.r_[b, a]
    features = np.column_stack(
        (embedding[a], embedding[b], embedding[a] * embedding[b])
    )
    rng = np.random.default_rng(42)
    hidden = 16
    w = rng.normal(0, 0.22, (3 * dim, hidden))
    out = rng.normal(0, 0.01, hidden)
    scale = np.sqrt(np.maximum(counts[a, b], 1))
    # Fit the residual in logit units. Shrink the net toward zero on sparse pairs.
    target = residual[a, b] / scale
    total = counts.sum() + 1

    def objective(params):
        W, v = params[:-hidden].reshape(w.shape), params[-hidden:]
        h = np.tanh(features @ W)
        error = (h @ v) * scale - target
        delta = scale * error / total
        dw = features.T @ ((delta[:, None] * v) * (1 - h * h))
        grad = np.r_[dw.ravel(), h.T @ delta]
        reg = 0.00002
        return float(
            error @ error / total + reg * (params @ params)
        ) / 2, grad + reg * params

    result = minimize(
        objective,
        np.r_[w.ravel(), out],
        method="L-BFGS-B",
        jac=True,
        options={"maxiter": 24},
    )
    table = np.zeros((n, n))
    table[a, b] = (
        np.tanh(features @ result.x[:-hidden].reshape(w.shape)) @ result.x[-hidden:]
    )
    table[0, :] = table[:, 0] = 0
    return (table + (table.T if allies else -table.T)) / 2


def kit_prior(catalog, vocab, encoded, targets):
    """Estimate class effects with allied trait interactions as nuisance controls."""
    fields = (
        "tag_tank",
        "tag_fighter",
        "tag_assassin",
        "tag_support",
        "tag_mage",
        "tag_marksman",
        "is_melee",
        "physical_damage_share",
        "magic_damage_share",
        "true_damage_share",
        "attack_range",
        "hard_cc_ability_count",
        "has_shield",
        "has_heal",
        "has_mobility",
    )
    features = np.zeros((len(vocab) + 1, len(fields)))
    seen = np.zeros(len(features), dtype=bool)
    for i, champion in enumerate(vocab, 1):
        if champion in catalog.champions:
            kit = catalog.champions[champion].features
            features[i] = [kit.get(k, 0) for k in fields]
            seen[i] = True
    population = features[encoded.ravel()]
    features = np.clip(
        (features - population.mean(0)) / np.maximum(population.std(0), 0.1), -3, 3
    )
    features[~seen] = 0
    teams = features[encoded].reshape(len(encoded), 2, 5, -1)
    totals = teams.sum(2)
    pairs = totals**2 - (teams**2).sum(2)
    design = np.column_stack((totals[:, 0] - totals[:, 1], pairs[:, 0] - pairs[:, 1]))
    coefficients = np.linalg.solve(
        design.T @ design + 100000 * np.eye(design.shape[1]), design.T @ targets
    )
    return features @ coefficients[: len(fields)]


class BoardValue:
    """No recorded lane or end-of-game field is required to score a board."""

    # The stage-specific calibrator already marginalizes unrevealed champions.
    rollout_samples = 0
    mastery_weights = (0.0, 0.0)

    def __init__(self, boards, wins, table, names, catalog=None):
        self.vocab = np.union1d(
            np.unique(boards), np.flatnonzero(np.linalg.norm(table, axis=1))
        ).astype(int)
        self.vocab = self.vocab[self.vocab > 0]
        self.names = names
        self.indices = np.zeros(max(self.vocab) + 1, dtype=int)
        self.indices[self.vocab] = np.arange(1, len(self.vocab) + 1)
        x = self.indices[boards]
        size = len(self.vocab) + 1
        counts = np.bincount(x.ravel(), minlength=size)
        targets = 4 * (wins.astype(float) - 0.5)
        score = np.repeat(targets, 5)
        self.main = (
            np.bincount(x[:, :5].ravel(), score, minlength=size)
            - np.bincount(x[:, 5:].ravel(), score, minlength=size)
        ) / (counts + 2000)
        self.weights = np.ones((11, 5))
        self.role_table = role_probabilities(x, size)
        # Compare equally revealed teams. A second pick is more likely to collide
        # with an existing role than a first pick, even on a routine draft.
        sample = reveal_order(x[:8192], 43)
        self.typical = np.zeros(6)
        for stage in range(2, 6):
            partial = sample.copy()
            partial[:, stage:5] = partial[:, 5 + stage :] = 0
            self.typical[stage] = role_log_fit(partial, self.role_table).mean()
        # Empirical interaction estimates need repeated observations of a pair.
        per_pair = 45 * len(boards) / (size * (size - 1))
        self.pair_share = per_pair / (per_pair + 100)
        embedding = np.zeros((size, table.shape[1]))
        available = self.vocab[self.vocab < len(table)]
        embedding[self.indices[available]] = table[available]
        embedding /= np.maximum(np.linalg.norm(embedding, axis=1, keepdims=True), 1e-8)
        prior = embedding @ np.linalg.solve(
            (embedding.T * counts) @ embedding + 15000 * np.eye(embedding.shape[1]),
            embedding.T @ (self.main * counts),
        )
        if catalog is not None:
            prior += kit_prior(catalog, self.vocab, x, targets)
        self.transfer = prior * 2000 / (counts + 2000)
        residual = targets - self.side_difference((self.main + self.transfer)[x])
        self.pairs = []
        for allies in (True, False):
            sums, n = pair_counts(x, residual, size, allies)
            neural = pair_network(embedding, sums, n, allies)
            self.pairs.append((sums / (n + 5000), neural))
        self.pairs = np.array(self.pairs)

    @staticmethod
    def side_difference(x):
        return x[:, :5].sum(1) - x[:, 5:].sum(1)

    def fit_lanes(self, early_boards, early_gold, later_boards, later_gold):
        """Learn lane tendencies only from completed games in the fitting window."""

        def estimates(boards, gold):
            blue, red = self.encode(boards).reshape(-1, 2, 5).transpose(1, 0, 2)
            totals = np.zeros((len(self.main), len(self.main)))
            counts = np.zeros_like(totals)
            gold = gold / 1000
            np.add.at(totals, (blue, red), gold[:, :5] - gold[:, 5:])
            np.add.at(counts, (blue, red), 1)
            totals = totals - totals.T
            counts = counts + counts.T
            typical = totals.sum(1) / (counts.sum(1) + 40)
            excess = totals - counts * (typical[:, None] - typical[None, :])
            return typical, excess / (counts + 500)

        # The earlier snapshot captures lane specialists whose gold leads
        # overstate their win contribution. Later gaps measure matchup residuals.
        # Average the lane-informed and original outcome-only logits.
        typical, _ = estimates(early_boards, early_gold)
        _, excess = estimates(later_boards, later_gold)
        self.lane_offset = -0.025 * typical
        self.lane_matchup = 0.15 * excess

    def fit_mastery(self, history, wins):
        """Learn on-champion experience and residual wins, controlling for overall history."""
        from tools.soloq.world_model import _fit_ridge_logistic

        diff = self.side_difference(history)
        # History columns 0..3 are log games, residual wins and their champion equivalents.
        features = np.column_stack((diff[:, :4], np.ones(len(diff))))
        self.mastery_weights = _fit_ridge_logistic(features, wins, l2=100)[2:4]

    def mastery(self, games, wins, *, recent_games, recent_wins, days_since_played):
        residual = (wins - 0.5 * games) / (games + 5)
        if recent_games:
            share = min(0.45, recent_games / (recent_games + 8))
            residual = residual * (1 - share) + share * (
                recent_wins - 0.5 * recent_games
            ) / (recent_games + 5)
        raw = np.array([np.log1p(games), residual]) @ self.mastery_weights
        return float(np.clip(raw * np.exp(-days_since_played / 130), -0.35, 0.35))

    def encode(self, boards):
        valid = (boards > 0) & (boards < len(self.indices))
        return self.indices[np.where(valid, boards, 0)]

    def contributions(self, boards):
        x = self.encode(boards)
        parts = (
            self.pairs[(~ALLY).astype(int), :, x[:, LEFT], x[:, RIGHT]]
            * SIGN[None, :, None]
        )
        return np.column_stack(
            (
                self.side_difference(self.main[x]),
                self.side_difference(self.transfer[x]),
                parts[:, ALLY, 0].sum(1),
                parts[:, ~ALLY, 0].sum(1),
                parts[:, :, 1].sum(1),
            )
        ), parts

    def calibrate(self, boards, wins):
        shuffled = reveal_order(boards, 756)
        stages = np.arange(1, 11)
        xs = np.asarray(
            [self.contributions(masked(shuffled, stage))[0] for stage in stages]
        )
        # Each stage borrows strength from nearby masks on the tuning period.
        prior = np.array([0.8, 0.5, 0.25, 0.25, 0.25])
        for stage in stages:
            weights = np.exp(-abs(stages - stage) / 2)
            weights /= weights.sum()

            def objective(coef, weights=weights):
                logits = xs @ coef
                loss = np.logaddexp(0, logits) - wins * logits
                gradient = (
                    (expit(logits) - wins) * weights[:, None]
                ).ravel() @ xs.reshape(-1, 5)
                return float(
                    weights @ loss.sum(1) + 2 * np.sum((coef - prior) ** 2)
                ), gradient + 4 * (coef - prior)

            self.weights[stage] = minimize(
                objective, prior, jac=True, method="L-BFGS-B", bounds=[(0, 2)] * 5
            ).x

        # Small drafts have little evidence for pair corrections. Pool the
        # compensated coefficients toward the regularized single-pick estimate.
        prior = np.array([1.0, 0.5, 0.0, 0.0, 0.0])
        self.weights = prior + self.pair_share * (self.weights - prior)

    def role_penalty(self, boards):
        encoded = self.encode(boards)
        score = role_log_fit(encoded, self.role_table)
        count = np.count_nonzero(encoded.reshape(-1, 2, 5), axis=2)
        return 0.05 * np.minimum(score - self.typical[count], 0)

    def score(self, boards):
        terms, parts = self.contributions(boards)
        weights = self.weights[np.count_nonzero(boards, axis=1)]
        logits = np.sum(terms * weights, axis=1)
        if hasattr(self, "role_table"):
            penalty = self.role_penalty(boards)
            logits += penalty[:, 0] - penalty[:, 1]
        interactions = (
            parts[:, :, 0] * np.where(ALLY, weights[:, 2:3], weights[:, 3:4])
            + parts[:, :, 1] * weights[:, 4:5]
        )
        if hasattr(self, "lane_offset"):
            encoded = self.encode(boards)
            delta = self.lane_matchup[encoded[:, LEFT[~ALLY]], encoded[:, RIGHT[~ALLY]]]
            interactions[:, ~ALLY] += delta
            logits += self.side_difference(self.lane_offset[encoded]) + delta.sum(1)
        return logits, terms[:, 0], interactions

    def predict_proba(self, boards):
        scenarios = getattr(self, "hover_scenarios", None)
        if scenarios:
            # Expected score over unconfirmed picks. Integrate probabilities, not logits.
            probs = np.zeros(len(boards))
            for removed, weight in scenarios:
                x = np.where(np.isin(boards, removed), 0, boards) if removed else boards
                probs += weight * expit(self.score(x)[0])
        else:
            probs = expit(self.score(boards)[0])
        return np.column_stack((1 - probs, probs))

    def explain_draft(self, board, side, focus_slot):
        ix = self.encode(board)
        cid = ix[focus_slot]
        weights = self.weights[np.count_nonzero(board)]
        base = self.main[cid] * weights[0] + self.transfer[cid] * weights[1]
        if hasattr(self, "lane_offset"):
            base += self.lane_offset[cid]
        rows = [
            {
                "kind": "baseline",
                "log_odds": base,
                "reason": f"Champion contribution {100 * (expit(base) - 0.5):+.2f} pp near even odds",
            }
        ]
        if hasattr(self, "role_table"):
            absent = board.copy()
            absent[focus_slot] = 0
            fit = self.role_penalty(np.stack([board, absent]))[:, focus_slot // 5]
            delta = fit[0] - fit[1]
            if abs(delta) > 0.001:
                rows.append(
                    {
                        "kind": "role_fit",
                        "log_odds": float(delta),
                        "reason": f"Estimated role coverage ({100 * (expit(delta) - 0.5):+.2f} pp near even odds)",
                    }
                )
        _, _, interactions = self.score(board[None, :])
        for j, (a, b) in enumerate(zip(LEFT, RIGHT, strict=True)):
            if focus_slot not in (a, b):
                continue
            other = b if a == focus_slot else a
            if not board[other]:
                continue
            ally = ALLY[j]
            name = self.names.get(str(board[other]), str(board[other]))
            contribution = interactions[0, j] * (1 if side == "blue" else -1)
            pp = 100 * (expit(contribution) - 0.5)
            if abs(pp) < 0.005:
                continue
            rows.append(
                {
                    "kind": "ally_synergy" if ally else "matchup",
                    "log_odds": contribution,
                    "reason": f"{'With' if ally else 'Against'} {name} ({pp:+.2f} pp near even odds)",
                }
            )
        return sorted(rows, key=lambda row: -abs(row["log_odds"]))
