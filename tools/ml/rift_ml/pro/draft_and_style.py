"""Prefix-safe draft grading and opponent-adjusted style interactions."""

import math
from collections import Counter, defaultdict
from itertools import combinations

import numpy as np
from scipy.special import expit, logit
from sklearn.feature_extraction import DictVectorizer

from .rapm import fit, paired_interval
from .state_space import DAY, chronology, newton, played

ORDER = [
    "B0",
    "B1",
    "B0",
    "B1",
    "B0",
    "B1",
    "P0",
    "P1",
    "P1",
    "P0",
    "P0",
    "P1",
    "B1",
    "B0",
    "B1",
    "B0",
    "P1",
    "P0",
    "P0",
    "P1",
]


def turns(g):
    first = 1 if g["firstPick"][10] == 0 else 0
    count = Counter()
    for code in ORDER:
        count[code] += 1
        side = int(code[1]) ^ first
        action = "pick" if code[0] == "P" else "ban"
        champ = g[action + str(count[code])][10 + side]
        if champ:
            yield side, action, champ


SATURATION = math.log1p(5)


class Draft:
    def __init__(self, embeddings=None):
        self.embeddings = embeddings or {}
        self.counts = Counter()
        self.experience = defaultdict(Counter)
        self.weights = {}
        # Recency-weighted pick share by champion: {champion: [mass, day]}.
        self.meta = {}
        self.meta_half_life = 30
        self._shares_cache = None

    def observe_pick(self, champ, t):
        mass, last = self.meta.get(champ, (0.0, t))
        self.meta[champ] = [mass * 2 ** ((last - t) / self.meta_half_life) + 1, t]
        self._shares_cache = None

    def shares(self, t):
        if self._shares_cache is not None and self._shares_cache[0] == t:
            return self._shares_cache[1]
        inv_hl = 1.0 / self.meta_half_life
        mass = {c: m * (2.0 ** ((last - t) * inv_hl)) for c, (m, last) in self.meta.items()}
        total = sum(mass.values())
        out = {c: m / total for c, m in mass.items()} if total else {}
        self._shares_cache = (t, out)
        return out

    def coverage(self, player, shares, excluded=()):
        """Share of current picks the player has shown, saturating at five games."""
        return sum(
            shares.get(c, 0) * min(1, math.log1p(n) / SATURATION)
            for c, n in self.experience[player].items()
            if c not in excluded
        )

    def context(self, rosters, excluded, t):
        """Pre-draft pool features. Fearless exclusions remove earlier series picks.

        Coverage is the recent pick share each player has shown. Burned is the
        part of that coverage already used in the series, on average and for
        the most exposed player.
        """
        shares = self.shares(t)
        if not shares:
            return {}
        x = Counter()
        for side, roster in enumerate(rosters):
            if not roster:
                continue
            sign = 1 - 2 * side
            full = [self.coverage(p, shares) for p in roster]
            x["pool/coverage"] += sign * 10 * sum(full) / len(roster)
            if excluded:
                left = [self.coverage(p, shares, excluded) for p in roster]
                burned = [f - v for f, v in zip(full, left)]
                x["fearless/burned"] += sign * 10 * sum(burned) / len(roster)
                x["fearless/thinnest"] += sign * 10 * max(burned)
        return dict(x)

    def features(self, side, action, champ, rosters, excluded):
        """Pick effects only. Ban value comes from the denied opponent picks in grade."""
        if action != "pick":
            return {}
        sign = 1 - 2 * side
        # Average across projected players, regardless of final assignment.
        x = {
            "pick/" + champ: sign,
            "proficiency": sign
            * sum(math.log1p(self.experience[p][champ]) for p in rosters[side])
            / 5,
        }
        for i, value in enumerate(self.embeddings.get(champ, ())):
            x[f"embedding/{i}"] = sign * value
        return x

    def grade(self, actions, rosters, excluded, offset=0, t=None):
        unavailable = set(excluded)
        z = offset
        if t is not None:
            z += sum(
                self.weights.get(k, 0) * v
                for k, v in self.context(rosters, excluded, t).items()
            )
        for side, action, champ in actions:
            if champ in unavailable:
                raise ValueError(f"Illegal {action}: {champ}")

            def effect(s, a, c):
                return sum(
                    self.weights.get(k, 0) * v
                    for k, v in self.features(s, a, c, rosters, excluded).items()
                )

            change = effect(side, action, champ)
            delta = expit(z + change) - expit(z)
            if action == "ban":
                pool = self.counts.keys() - unavailable
                total = sum(self.counts[c] for c in pool)
                if self.counts[champ] and total > self.counts[champ]:
                    # Expected opponent pick value conditional on this ban vs leaving it open.
                    with_ban = sum(
                        self.counts[c] * expit(z + change + effect(1 - side, "pick", c))
                        for c in sorted(pool - {champ})
                    ) / (total - self.counts[champ])
                    without_ban = (
                        sum(
                            self.counts[c] * expit(z + effect(1 - side, "pick", c))
                            for c in sorted(pool)
                        )
                        / total
                    )
                    delta = with_ban - without_ban
            unavailable.add(champ)
            yield {
                "side": side,
                "action": action,
                "champion": champ,
                "deltaPp": float(100 * delta * (1 - 2 * side)),
            }
            z += change


def walk_losses(games, x, y, offset, penalty, standardized=False):
    """Six chronological blocks. Each later block uses fits on finished games only."""
    model, base = np.zeros(len(y)), np.zeros(len(y))
    scored = np.zeros(len(y), bool)
    ends = np.array([g["end_ms"] for g in games])
    for ids in np.array_split(np.arange(len(y)), 6)[1:]:
        past = ends < games[ids[0]]["creation_ms"]
        if standardized:
            beta = newton(x[past], y[past], offset[past], penalty)
        else:
            beta = fit(x[past], y[past], 0, 0, penalty, offset[past])
        z = offset[ids] + x[ids] @ beta
        model[ids] = np.logaddexp(0, z) - y[ids] * z
        base[ids] = np.logaddexp(0, offset[ids]) - y[ids] * offset[ids]
        scored[ids] = True
    return model, base, scored


def summarize(games, model, base, scored, slices=None):
    """Model and unchanged offset on the same games, per year and slice."""
    years = np.array([g["year"] for g in games])
    groups = {str(k): scored & (years == k) for k in sorted(set(years.tolist()))}
    for name, mask in (slices or {}).items():
        for k in sorted(set(years.tolist())):
            groups[f"{k}/{name}"] = scored & (years == k) & mask
    return {
        k: {
            "games": int(m.sum()),
            "logLoss": float(model[m].mean()),
            "baselineLogLoss": float(base[m].mean()),
        }
        for k, m in groups.items()
        if m.any()
    }


def walk_forward(games, x, y, offset, penalty, slices=None, standardized=False):
    return summarize(
        games, *walk_losses(games, x, y, offset, penalty, standardized), slices
    )


def fearless_rules(games):
    """Chronological Fearless flag per league-year.

    Fearless is the 2025 default. The first finished series that repeats a
    champion ends the presumption for that league-year.
    """
    broken = set()

    def check(g, earlier):
        if earlier & set(g["champion"][:10]):
            broken.add((g["league"], g["year"]))

    return broken, check


DRAFT_PENALTY = 200


def train_draft(games, rows, embeddings=None):
    draft = Draft(embeddings)
    prior = defaultdict(set)
    broken, check = fearless_rules(games)
    features = []
    offsets = []
    outcomes = []
    eligible = []
    later = []

    def observe(i):
        g = games[i]
        check(g, prior[g["series_id"]])
        t = g["end_ms"] / DAY
        for s in (0, 1):
            for p, c in zip(played(g, s), g["champion"][5 * s : 5 * s + 5]):
                if c:
                    draft.experience[p][c] += 1
                    draft.counts[c] += 1
                    draft.observe_pick(c, t)
                    prior[g["series_id"]].add(c)

    for i, g in chronology(games, observe):
        actions = list(turns(g))
        fearless = (g["league"], g["year"]) not in broken
        excluded = prior[g["series_id"]] if fearless else set()
        picks = [c for _, a, c in actions if a == "pick"]
        if len(set(picks)) != 10 or excluded.intersection(picks):
            continue
        rosters = rows[i]["rosters"]
        x = Counter()
        for s, a, c in actions:
            x.update(draft.features(s, a, c, rosters, excluded))
        x.update(draft.context(rosters, excluded, g["creation_ms"] / DAY))
        features.append(x)
        row = rows[i]
        first = g["firstPick"][10]
        edge = (
            row["edge"]
            if first is None
            else row["blue"] + (2 * first - 1) * row["pick"]
        )
        offsets.append(row["z"] + edge)
        eligible.append(g)
        outcomes.append(g["result"][10])
        later.append(bool(excluded))
    vectorizer = DictVectorizer()
    x = vectorizer.fit_transform(features)
    y, offset = np.array(outcomes), np.array(offsets)
    beta = fit(x, y, 0, 0, DRAFT_PENALTY, offset)
    slices = {"fearlessLater": np.array(later)}
    draft.validation = walk_forward(eligible, x, y, offset, DRAFT_PENALTY, slices)
    names = vectorizer.feature_names_
    draft.ablation = {
        name: walk_forward(
            eligible,
            x[:, np.array([not k.startswith(drop) for k in names])],
            y,
            offset,
            DRAFT_PENALTY,
            slices,
        )
        for name, drop in (
            ("withoutFearless", ("fearless/",)),
            ("withoutPool", ("fearless/", "pool/")),
        )
    }
    draft.weights = dict(zip(vectorizer.feature_names_, beta.tolist()))
    draft.fearless_exceptions = sorted(f"{lg}/{year}" for lg, year in broken)
    return draft, len(features)


AXES = {
    "ckpm": "Fight tempo",
    "dpm": "Damage",
    "dragons": "Dragon control",
    "towers": "Tower pressure",
    "early": "Early leads",
    "scaling": "Late scaling",
}
PAIRS = list(combinations(range(len(AXES)), 2))
# The tested mismatch. Early leads against late scaling.
STYLE_PAIRS = [(4, 5)]
# Profiles follow the current patch cycle rather than the whole archive.
STYLE_HALF_LIFE = 60


def axis_values(g, s):
    """Team-row style measurements. Late scaling is the gold lead gained after 15 minutes."""
    row = 10 + s
    values = [g[k][row] for k in ("ckpm", "dpm", "dragons", "towers")]
    early = g["golddiffat15"][row]
    gold, other, length = (
        g["totalgold"][row],
        g["totalgold"][21 - row],
        g["gamelength"][row],
    )
    late = None
    if None not in (early, gold, other, length):
        late = (gold - other - early) / max(length / 60 - 15, 5)
    return np.array([*values, early, late], float)


def interactions(a, b, pairs=None):
    return [a[i] * b[j] - b[i] * a[j] for i, j in pairs or PAIRS]


def drivers(teams, a, b, beta, pairs=None):
    labels = list(AXES.values())
    result = []
    for (i, j), weight in zip(pairs or PAIRS, beta):
        for s, value in enumerate((weight * a[i] * b[j], -weight * b[i] * a[j])):
            if value:
                winner = int(value < 0)
                own, other = (i, j) if winner == s else (j, i)
                result.append(
                    {
                        "contrib": float(value),
                        "beneficiary": teams[winner],
                        "axis": labels[own],
                        "axisValue": float((a, b)[winner][own]),
                        "opponent": teams[1 - winner],
                        "opponentAxis": labels[other],
                        "opponentValue": float((b, a)[winner][other]),
                    }
                )
    return sorted(result, key=lambda d: -abs(d["contrib"]))


def upset(model, team_a, team_b, baseline):
    """Descriptive drivers always. The forecast moves only by the gated blend weight."""
    if not 0 < baseline < 1:
        raise ValueError("Expected a non-degenerate pregame probability")
    a, b = (model["profiles"][team] for team in (team_a, team_b))
    # v0.1 models omit pairs and used every pair of their axes.
    pairs = [tuple(p) for p in model.get("pairs") or combinations(range(len(a)), 2)]
    terms = drivers((team_a, team_b), a, b, model["beta"], pairs)
    weight = model.get("blendWeight", 1.0)
    p = float(expit(logit(baseline) + weight * sum(term["contrib"] for term in terms)))
    return {
        "probability": p,
        "underdog": team_a if baseline < 0.5 else team_b,
        "upsetDeltaPp": 100 * (p - baseline) * (1 if baseline < 0.5 else -1),
        "blendWeight": weight,
        "drivers": terms,
    }


def gate(games, model, base, scored):
    """Paired, series-clustered lift per year. Positive means style lowers loss."""
    years = np.array([g["year"] for g in games])
    series = np.array([g["series_id"] for g in games])
    return {
        str(k): paired_interval((base - model)[m], series[m])
        for k in sorted(set(years.tolist()))
        if (m := scored & (years == k)).any()
    }


def train_style(games, rows, pairs=None):
    """Opponent-adjusted, recency-weighted style profiles and mismatch terms.

    The win-probability blend weight is 1 only when walk-forward log loss beats
    P1 on every year. Otherwise it is 0 and the profiles stay descriptive.
    """
    pairs = pairs or STYLE_PAIRS
    k = len(AXES)
    n, total, squares, cross, denom = np.zeros((5, k))
    sums = defaultdict(lambda: np.zeros(k))
    counts = defaultdict(lambda: np.zeros(k))
    seen = {}
    history = []

    def decay(team, t):
        factor = 2 ** ((seen.get(team, t) - t) / STYLE_HALF_LIFE)
        sums[team] *= factor
        counts[team] *= factor
        seen[team] = t

    def profile(team, t=None):
        if t is not None:
            decay(team, t)
        return sums[team] / (counts[team] + 8)

    def observe(i):
        g = games[i]
        t = g["end_ms"] / DAY
        for s, team in enumerate(g["teamname"][-2:]):
            values = axis_values(g, s)
            ok = np.isfinite(values)
            mean = total / np.maximum(n, 1)
            sd = np.sqrt(np.maximum(0, squares / np.maximum(n, 1) - mean**2))
            use = ok & (sd > 1e-6) & (n > 20)
            opp = history[i][1 - s][use]
            z = (values[use] - mean[use]) / sd[use]
            decay(team, t)
            sums[team][use] += z - opp * cross[use] / (denom[use] + 10)
            counts[team][use] += 1
            cross[use] += z * opp
            denom[use] += opp**2
            n[ok] += 1
            total[ok] += values[ok]
            squares[ok] += values[ok] ** 2

    for _, g in chronology(games, observe):
        t = g["creation_ms"] / DAY
        history.append([profile(team, t) for team in g["teamname"][-2:]])
    every = np.array([interactions(*profiles, PAIRS) for profiles in history])
    x = every[:, [PAIRS.index(tuple(p)) for p in pairs]]
    y = np.array([g["result"][10] for g in games])
    z = logit([r["p"] for r in rows])
    split = next(i for i, g in enumerate(games) if g["year"] == 2026)
    train = np.array([g["end_ms"] < games[split]["creation_ms"] for g in games])
    beta = newton(x[train], y[train], z[train], 200)

    def loss(m):
        return np.logaddexp(0, m) - y * m

    base = loss(z)
    style = loss(z + x @ beta)
    by_team = defaultdict(lambda: np.zeros(5))
    for i in range(split, len(games)):
        g = games[i]
        for s, team in enumerate(g["teamid"][-2:]):
            other = history[i][1 - s]
            if not team or not other.any():
                continue
            label = list(AXES.values())[int(other.argmax())]
            for scope in ("all", f"season:{g['year']}"):
                by_team[scope, team, label] += [
                    1,
                    g["result"][10 + s],
                    expit(z[i] * (1 - 2 * s)),
                    base[i],
                    style[i],
                ]
    evidence = [
        {
            "scope": scope,
            "teamId": team,
            "style": label,
            "games": int(n),
            "wins": int(wins),
            "expectedWins": expected,
            "heldOut": {
                "games": int(n),
                "baselineLogLoss": b / n,
                "styleLogLoss": v / n,
            },
        }
        for (scope, team, label), (n, wins, expected, b, v) in by_team.items()
        if n >= 5
    ]
    losses = walk_losses(games, x, y, z, 200, standardized=True)
    lift = gate(games, *losses)
    passed = bool(lift) and all(v["ci95"] is not None and v["ci95"][0] > 0 for v in lift.values())
    validation = {
        "walkForward": summarize(games, *losses),
        "lift": lift,
        "gate": "Blend only if the 95% series-bootstrap lift over P1 is positive in every year",
        "allPairs": walk_forward(games, every, y, z, 200, standardized=True),
        "games": len(y) - split,
        "baselineLogLoss": base[split:].mean(),
        "styleLogLoss": style[split:].mean(),
    }
    last = max(g["end_ms"] for g in games) / DAY
    return {
        "axes": list(AXES.values()),
        "pairs": [list(p) for p in pairs],
        "beta": beta.tolist(),
        "blendWeight": 1.0 if passed else 0.0,
        "profiles": {team: profile(team, last).tolist() for team in list(sums)},
        "validation": validation,
        "rows": evidence if passed else [],
    }
