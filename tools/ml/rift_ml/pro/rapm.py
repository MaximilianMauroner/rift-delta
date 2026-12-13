"""Logistic RAPM with Gaussian random effects and a continuous margin channel."""

import functools
import operator
from collections import Counter, defaultdict

import numpy as np
from scipy.linalg import cho_factor, cho_solve
from scipy.optimize import minimize
from scipy.special import expit
from sklearn.feature_extraction import DictVectorizer

from .state_space import chronology, played


def fit(x, y, target, precision, penalty, offset=0):
    def objective(beta):
        z = x @ beta + offset
        error = z - target
        loss = np.logaddexp(0, z) - y * z + 0.5 * precision * error**2
        return loss.sum() + 0.5 * (penalty * beta) @ beta, x.T @ (
            expit(z) - y + precision * error
        ) + penalty * beta

    res = minimize(
        objective,
        np.zeros(x.shape[1]),
        jac=True,
        method="L-BFGS-B",
        options={"maxiter": 500, "ftol": 1e-11},
    )
    if not res.success:
        raise ValueError(res.message)
    return res.x


def covariance(x, z, precision, penalty):
    p = expit(z)
    h = (x.T @ x.multiply((p * (1 - p) + precision)[:, None])).toarray()
    h[np.diag_indices_from(h)] += penalty
    return cho_solve(cho_factor(h), np.eye(len(h)))


def contrast(beta, cov, weights):
    indices = list(weights)
    w = np.array(list(weights.values()))
    mean = float(w @ beta[indices])
    se = float(np.sqrt(w @ cov[np.ix_(indices, indices)] @ w))
    return {"mean": mean, "se": se, "ci95": [mean - 1.96 * se, mean + 1.96 * se]}


def transfer(beta, cov, new, old):
    return contrast(beta, cov, {new: 1, old: -1} if new != old else {})


def role_scores(games, rows):
    """Standardize each observed stat within role, using only earlier finishes."""
    totals = defaultdict(lambda: np.zeros((3, 2)))
    players = defaultdict(lambda: np.zeros(2))
    snapshots = []

    def observe(i):
        g = games[i]
        for j, p in enumerate(played(g, 0) + played(g, 1)):
            n, total, sq = totals[g["position"][j]]
            values = np.array([g[k][j] for k in ("damageshare", "vspm")], float)
            ok = np.isfinite(values)
            mean = total / np.maximum(n, 1)
            sd = np.sqrt(np.maximum(0, sq / np.maximum(n, 1) - mean**2))
            valid = ok & (sd > 1e-6) & (n >= 20)
            if valid.any():
                players[p] += [
                    np.clip((values[valid] - mean[valid]) / sd[valid], -4, 4).mean(),
                    1,
                ]
            n[ok] += 1
            total[ok] += values[ok]
            sq[ok] += values[ok] ** 2

    for i, g in chronology(games, observe):
        snapshots.append(
            {
                p: players[p][0] / (players[p][1] + 10)
                for p in set(
                    played(g, 0)
                    + played(g, 1)
                    + functools.reduce(operator.iadd, rows[i]["rosters"], [])
                )
            }
        )
    return snapshots


def design(g, rosters, scores, training):
    x = Counter()
    if training or g["side_known_preplay"]:
        x["blue"] = 1
    for s, team in enumerate(g["teamname"][-2:]):
        sign = 1 - 2 * s
        x["team/" + team] += sign
        x["league/" + (g["home_leagues"][s] or g["league"])] += sign
        for p in rosters[s]:
            x["player/" + p] += sign
            x["role/" + p.split(":")[0]] += sign * scores[p]
    return x


def paired_interval(diff, series):
    groups, count = np.unique(series, return_inverse=True)
    total = np.bincount(count, weights=diff)
    sizes = np.bincount(count)
    rng = np.random.default_rng(42)
    boot = []
    for _ in range(1000):
        ids = rng.integers(len(groups), size=len(groups))
        boot.append(total[ids].sum() / sizes[ids].sum())
    return {
        "games": len(diff),
        "lift": float(diff.mean()),
        "ci95": np.quantile(boot, [0.025, 0.975]).tolist(),
    }


def train(games, rows):
    scores = role_scores(games, rows)
    vectorizer = DictVectorizer()
    x = vectorizer.fit_transform(
        [
            design(g, [played(g, s) for s in range(2)], scores[i], True)
            for i, g in enumerate(games)
        ]
    )
    test = vectorizer.transform(
        [
            design(g, r["rosters"], scores[i], False)
            for i, (g, r) in enumerate(zip(games, rows))
        ]
    )
    names = vectorizer.feature_names_
    penalty = np.array([16 if k.startswith("player/") else 3 for k in names])
    y = np.array([g["result"][10] for g in games])
    target = np.array([r["target"] for r in rows])
    precision = np.array([r["precision"] for r in rows])
    end = np.array([g["end_ms"] for g in games])
    years = defaultdict(list)
    losses = []
    transfers = []
    series = []
    masks = [
        np.array([not k.startswith(omit) for k in names])
        for omit in (("role/", "player/"), ("player/",), ())
    ]
    for ids in np.array_split(np.arange(len(y)), 6)[1:]:
        earlier = end < games[ids[0]]["creation_ms"]
        previous = {}
        for i in np.flatnonzero(earlier):
            for s, team in enumerate(games[i]["teamname"][-2:]):
                previous.update(dict.fromkeys(played(games[i], s), team))
        for i in ids:
            series.append(games[i]["series_id"])
            transfers.append(
                any(
                    previous.get(p, team) != team
                    for team, roster in zip(
                        games[i]["teamname"][-2:], rows[i]["rosters"]
                    )
                    for p in roster
                )
            )
        fold = []
        for mask in masks:
            beta = fit(
                x[earlier][:, mask],
                y[earlier],
                target[earlier],
                precision[earlier],
                penalty[mask],
            )
            z = test[ids][:, mask] @ beta
            fold.append(np.logaddexp(0, z) - y[ids] * z)
        for i, value in zip(ids, fold[-1]):
            years[str(games[i]["year"])].append(value)
        losses.append(np.array(fold).T)
    loss = np.vstack(losses)
    report = {}
    for group, idx in (
        ("all", np.ones(len(loss), bool)),
        ("transfers", np.array(transfers)),
    ):
        report[group] = {
            name: paired_interval(loss[idx, j] - loss[idx, 2], np.array(series)[idx])
            for j, name in enumerate(("team", "teamAndRole"))
            if idx.any()
        }
    beta = fit(x, y, target, precision, penalty)
    cov = covariance(x, x @ beta, precision, penalty)
    players = {
        k[7:]: contrast(beta, cov, {j: 1})
        for j, k in enumerate(names)
        if k.startswith("player/")
    }
    return {
        "names": names,
        "beta": beta.tolist(),
        "players": players,
        "walkForward": {k: float(np.mean(v)) for k, v in years.items()},
        "validation": report,
    }, cov
