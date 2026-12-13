"""Private Coach draft checkpoint, with pick policy conditioned on the visible board."""

from collections import Counter
from copy import copy

import numpy as np

from tools.soloq.world_model import TIER_BASE_MMR

from . import live_adapters as live
from . import schemas


class PickPolicy(live.ConditionalPickPolicy):
    """Fit smoothed log lifts. Cache only the arrays required for inference."""

    def __init__(self, boards, patches, ranks):
        self.vocab, encoded = np.unique(boards, return_inverse=True)
        self.index = {int(c): i for i, c in enumerate(self.vocab)}
        encoded = encoded.reshape(boards.shape)
        n = len(self.vocab)
        self.base = []
        self.conditional = []
        self.context = []
        for role in range(5):
            targets = np.r_[encoded[:, role], encoded[:, role + 5]]
            prior = np.bincount(targets, minlength=n) + 1.0
            prior /= prior.sum()
            self.base.append(np.log(prior))
            effects = {}
            for key, values, penalty in [
                ("patch", np.tile(patches, 2), 5000),
                ("rank", np.r_[ranks[:, role], ranks[:, role + 5]], 500),
            ]:
                for v in np.unique(values):
                    if v == -1:
                        continue
                    counts = np.bincount(targets[values == v], minlength=n)
                    effects[key, v] = np.log(
                        (counts + penalty * prior) / (counts.sum() + penalty) / prior
                    )
            self.context.append(effects)
            lifts = []
            for enemy in (False, True):
                counts = np.zeros((n, n))
                for j in range(5):
                    if j == role and not enemy:
                        continue
                    visible = np.r_[encoded[:, j], encoded[:, j + 5]]
                    if enemy:
                        visible = visible.reshape(2, -1)[::-1].ravel()
                    np.add.at(counts, (visible, targets), 1)
                # Center each row relative to the role prior after hierarchical shrinkage.
                lifts.append(
                    np.log(
                        (counts + 1000 * prior)
                        / (counts.sum(1, keepdims=True) + 1000)
                        / prior
                    )
                )
            self.conditional.append(lifts)
        self.contextualize(None, None)
        self.alpha = 0.25

    def contextualize(self, patch, rank):
        self.priors = [
            prior + lifts.get(("patch", patch), 0) + lifts.get(("rank", rank), 0)
            for prior, lifts in zip(self.base, self.context, strict=True)
        ]

    def distribution(self, champs, slot, banned=()):
        role = slot % 5
        logits = self.priors[role].copy()
        for i, c in enumerate(champs):
            if c in self.index:
                logits += (
                    self.alpha
                    * self.conditional[role][int(i // 5 != slot // 5)][self.index[c]]
                )
        for c in (*champs, *banned):
            if c in self.index:
                logits[self.index[c]] = -np.inf
        valid = np.isfinite(logits)
        if not valid.any():
            raise ValueError("No eligible picks")
        probs = np.exp(logits[valid] - logits[valid].max())
        return self.vocab[valid], probs / probs.sum()


def hover_scenarios(hovers):
    """Marginalize independent confirmations exactly for up to five hovers."""
    if not hovers:
        return []
    ids = np.array(list(hovers))
    probabilities = np.array(list(hovers.values()))
    if len(ids) <= 5:
        selected = np.arange(2 ** len(ids))[:, None] & (1 << np.arange(len(ids))) > 0
        weights = np.where(selected, probabilities, 1 - probabilities).prod(axis=1)
    else:
        rng = np.random.default_rng(42)
        uniforms = rng.random((16, len(ids)))
        selected = np.vstack((uniforms, 1 - uniforms)) < probabilities
        weights = np.full(32, 1 / 32)
    return [
        (ids[~chosen].tolist(), weight)
        for chosen, weight in zip(selected, weights, strict=True)
        if weight > 0
    ]


class DraftCandidate(live.LiveDraftAdapter):
    MODEL_VERSION = "masked-board-v2"

    def __init__(self, model, policy, boards, wins):
        self.model = model
        self.policy = policy
        self.names = model.names
        self.name_to_id = {v.casefold(): int(k) for k, v in self.names.items()}
        self.role_prior = live.RolePrior.fit(boards)
        self.record_counts = {}
        for role, r in enumerate(schemas.ROLES):
            ids = np.r_[boards[:, role], boards[:, role + 5]]
            n = np.bincount(ids)
            won = np.bincount(ids, np.r_[wins, 1 - wins])
            self.record_counts.update(
                {
                    (int(c), r): Counter(games=int(n[c]), wins=int(won[c]))
                    for c in np.flatnonzero(n)
                }
            )

    def recommend(self, d):
        rank = d.get("rank")
        if isinstance(rank, str):
            rank = TIER_BASE_MMR.get(rank.upper())
        if rank is not None:
            rank = int(schemas.number(rank, "rank", 0, 10000) // 800)
        entries = []
        for entry in d["pool"]:
            if isinstance(entry, dict):
                games = schemas.integer(
                    entry.get("recentGames", entry.get("recent_games", 0)),
                    "recentGames",
                    0,
                    entry.get("games", 0),
                )
                wins = schemas.integer(
                    entry.get("recentWins", entry.get("recent_wins", 0)),
                    "recentWins",
                    0,
                    min(games, entry.get("wins", 0)),
                )
                schemas.check(
                    games - wins <= entry.get("games", 0) - entry.get("wins", 0),
                    "Invalid recent losses",
                )
                days = schemas.number(
                    entry.get("daysSincePlayed", entry.get("days_since_played", 0)),
                    "daysSincePlayed",
                )
                entry = dict(
                    entry, recent_games=games, recent_wins=wins, days_since_played=days
                )
            entries.append(entry)
        # Keep the fitted checkpoint immutable under concurrent requests.
        request = copy(self)
        request.model = copy(self.model)
        uncertain = {}
        for row in d["hovers"]:
            if row["side"] == d["side"] and row.get("role") == d["role"]:
                continue
            champion = self.resolve_champion_id(row["champion"])
            if champion is not None:
                uncertain[champion] = schemas.number(
                    row.get("confidence", 0.5), "confidence", 0, 1
                )
        request.model.hover_scenarios = hover_scenarios(uncertain)
        request.policy = copy(self.policy)
        request.policy.contextualize(
            ".".join(str(d.get("patch", "")).split(".")[:2]), rank
        )
        result = live.LiveDraftAdapter.recommend(request, dict(d, pool=entries))
        result["orderEvidence"] = (
            "Reply distributions and swaps use simulated reveals. Actual pick order is unavailable in match records."
        )
        # No observed pick order or trade decisions are present in the archive.
        for swap in result["pickOrderSwaps"]:
            swap["recommended"] = False
            swap["reason"] = (
                f"Simulated change {swap['swap_ev_pct']:+.2f} pp. Actual trade outcomes are unknown."
            )
        for key in ("bestOverallBan", "bestLaneBan"):
            if result[key]:
                result[key]["reason"] = (
                    "Experimental estimate. " + result[key]["reason"]
                )
        result["adapter"] = self.MODEL_VERSION
        return result
