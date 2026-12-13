"""Prefix-safe draft grading and opponent-adjusted style interactions."""

import math
from collections import Counter, defaultdict
from itertools import combinations

import numpy as np
from scipy.special import expit, logit
from sklearn.feature_extraction import DictVectorizer

from .rapm import fit
from .state_space import chronology, newton, played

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


class Draft:
    def __init__(self, embeddings=None):
        self.embeddings = embeddings or {}
        self.counts = Counter()
        self.experience = defaultdict(Counter)
        self.weights = {}

    def features(self, side, action, champ, rosters, excluded):
        sign = 1 - 2 * side
        x = {action + "/" + champ: sign}
        if action == "pick":
            # Average across projected players, regardless of final assignment.
            x["proficiency"] = (
                sign
                * sum(math.log1p(self.experience[p][champ]) for p in rosters[side])
                / 5
            )
            x["depth/" + champ] = sign * len(excluded) / 10
            for i, value in enumerate(self.embeddings.get(champ, ())):
                x[f"embedding/{i}"] = sign * value
        return x

    def grade(self, actions, rosters, excluded, offset=0):
        unavailable = set(excluded)
        z = offset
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


def walk_forward(games, x, y, offset, penalty):
    losses = defaultdict(list)
    ends = np.array([g["end_ms"] for g in games])
    for ids in np.array_split(np.arange(len(y)), 6)[1:]:
        past = ends < games[ids[0]]["creation_ms"]
        beta = fit(x[past], y[past], 0, 0, penalty, offset[past])
        z = offset[ids] + x[ids] @ beta
        for i, loss in zip(ids, np.logaddexp(0, z) - y[ids] * z):
            losses[str(games[i]["year"])].append(loss)
    return {k: float(np.mean(v)) for k, v in losses.items()}


def train_draft(games, rows, embeddings=None):
    draft = Draft(embeddings)
    prior = defaultdict(set)
    features = []
    offsets = []
    outcomes = []
    eligible = []

    def observe(i):
        g = games[i]
        for s in (0, 1):
            for p, c in zip(played(g, s), g["champion"][5 * s : 5 * s + 5]):
                if c:
                    draft.experience[p][c] += 1
                    draft.counts[c] += 1
                    prior[g["series_id"]].add(c)

    for i, g in chronology(games, observe):
        actions = list(turns(g))
        excluded = prior[g["series_id"]]
        picks = [c for _, a, c in actions if a == "pick"]
        if len(set(picks)) != 10 or excluded.intersection(picks):
            continue
        x = Counter()
        for s, a, c in actions:
            x.update(draft.features(s, a, c, rows[i]["rosters"], excluded))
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
    vectorizer = DictVectorizer()
    x = vectorizer.fit_transform(features)
    beta = fit(x, np.array(outcomes), 0, 0, 50, np.array(offsets))
    draft.validation = walk_forward(eligible, x, np.array(outcomes), np.array(offsets), 50)
    draft.weights = dict(zip(vectorizer.feature_names_, beta.tolist()))
    return draft, len(features)


AXES = {
    "ckpm": "Fight tempo",
    "dpm": "Damage",
    "dragons": "Dragon control",
    "towers": "Tower pressure",
}
PAIRS = list(combinations(range(len(AXES)), 2))


def interactions(a, b):
    return [a[i] * b[j] - b[i] * a[j] for i, j in PAIRS]


def drivers(teams, a, b, beta):
    labels = list(AXES.values())
    result = []
    for (i, j), weight in zip(PAIRS, beta):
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
    if not 0 < baseline < 1:
        raise ValueError("Expected a non-degenerate pregame probability")
    a, b = (model["profiles"][team] for team in (team_a, team_b))
    terms = drivers((team_a, team_b), a, b, model["beta"])
    p = float(expit(logit(baseline) + sum(term["contrib"] for term in terms)))
    return {
        "probability": p,
        "underdog": team_a if baseline < 0.5 else team_b,
        "upsetDeltaPp": 100 * (p - baseline) * (1 if baseline < 0.5 else -1),
        "drivers": terms,
    }


def train_style(games, rows):
    # Recursive ridge adjustment of each standardized axis for opposing style.
    n, total, squares, cross, denom = np.zeros((5, len(AXES)))
    sums = defaultdict(lambda: np.zeros(len(AXES)))
    counts = defaultdict(lambda: np.zeros(len(AXES)))
    history = []

    def profile(team):
        return sums[team] / (counts[team] + 8)

    def observe(i):
        g = games[i]
        for s, team in enumerate(g["teamname"][-2:]):
            values = np.array([g[k][10 + s] for k in AXES], float)
            ok = np.isfinite(values)
            mean = total / np.maximum(n, 1)
            sd = np.sqrt(np.maximum(0, squares / np.maximum(n, 1) - mean**2))
            use = ok & (sd > 1e-6) & (n > 20)
            opp = history[i][1 - s][use]
            z = (values[use] - mean[use]) / sd[use]
            sums[team][use] += z - opp * cross[use] / (denom[use] + 10)
            counts[team][use] += 1
            cross[use] += z * opp
            denom[use] += opp**2
            n[ok] += 1
            total[ok] += values[ok]
            squares[ok] += values[ok] ** 2

    for _, g in chronology(games, observe):
        history.append([profile(team) for team in g["teamname"][-2:]])
    x = np.array([interactions(*profiles) for profiles in history])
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
    validation = {
        "walkForward": walk_forward(games, x, y, z, 200),
        "games": len(y) - split,
        "baselineLogLoss": base[split:].mean(),
        "styleLogLoss": style[split:].mean(),
    }
    return {
        "beta": beta.tolist(),
        "profiles": {team: profile(team).tolist() for team in sums},
        "validation": validation,
        "rows": evidence
        if validation["styleLogLoss"] < validation["baselineLogLoss"]
        else [],
    }
