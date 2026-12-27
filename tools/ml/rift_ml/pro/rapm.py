"""Logistic RAPM with Gaussian random effects and a continuous margin channel."""

import functools
import operator
from collections import Counter, defaultdict

import numpy as np
from scipy.linalg import cho_factor, cho_solve
from scipy.linalg.lapack import dpotrf, dpotri
from scipy.optimize import minimize
from scipy.sparse import csr_matrix
from scipy.special import expit
from sklearn.feature_extraction import DictVectorizer

from .state_space import chronology, played


def fit(x, y, target, precision, penalty, offset=0, init=None):
    def objective(beta):
        z = x @ beta + offset
        error = z - target
        loss = np.logaddexp(0, z) - y * z + 0.5 * precision * error**2
        return loss.sum() + 0.5 * (penalty * beta) @ beta, x.T @ (
            expit(z) - y + precision * error
        ) + penalty * beta

    x0 = np.zeros(x.shape[1]) if init is None else np.asarray(init, dtype=np.float64)
    res = minimize(
        objective,
        x0,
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
    # dpotrf + dpotri computes the symmetric inverse in-place with ~4x fewer FLOPs than cho_solve(I).
    chol, info = dpotrf(h, lower=1, overwrite_a=1)
    if info == 0:
        inv, info2 = dpotri(chol, lower=1, overwrite_c=1)
        if info2 == 0:
            iu = np.triu_indices_from(inv, k=1)
            inv[iu] = inv[(iu[1], iu[0])]
            return inv
    return cho_solve(cho_factor(h), np.eye(len(h)))


def contrast(beta, cov, weights):
    indices = list(weights)
    w = np.array(list(weights.values()))
    mean = float(w @ beta[indices])
    se = float(np.sqrt(w @ cov[np.ix_(indices, indices)] @ w))
    return {"mean": mean, "se": se, "ci95": [mean - 1.96 * se, mean + 1.96 * se]}


def transfer(beta, cov, new, old):
    return contrast(beta, cov, {new: 1, old: -1} if new != old else {})


class Online:
    """Chronological P2 refits that feed roster changes into P1.

    Only finished games enter a fit. Each team keeps a time-decayed record of
    which players produced its results. P1's team state absorbed those players,
    so a lineup change moves the team by the RAPM ratings of the incoming
    players minus that record. A team without history receives its full lineup.
    """

    def __init__(self, half_life=90, penalty=16):
        self.half_life = half_life
        self.penalty = penalty
        self.rows = []
        self.labels = []
        self.player = {}
        self.composition = {}
        self.seen = {}
        self._feat_index = {}
        self._feat_names = []
        self._csr_data = []
        self._csr_indices = []
        self._csr_indptr = [0]
        self._last_beta = {}

    def observe(self, g, t, target, precision):
        x = Counter(blue=1)
        for s, team in enumerate(g["teamname"][-2:]):
            sign = 1 - 2 * s
            x["team/" + team] += sign
            x["league/" + (g["home_leagues"][s] or g["league"])] += sign
            lineup = played(g, s)
            for p in lineup:
                x["player/" + p] += sign
            # Time-decayed share of the team's games each player started.
            decay = 2 ** ((self.seen.get(team, t) - t) / self.half_life)
            games, starts = self.composition.get(team, (0.0, {}))
            starts = {p: w * decay for p, w in starts.items() if w * decay > 1e-3}
            for p in lineup:
                starts[p] = starts.get(p, 0) + 1
            self.composition[team] = (games * decay + 1, starts)
            self.seen[team] = t
        self.rows.append(x)
        for k, v in x.items():
            if not v:
                continue
            col = self._feat_index.get(k)
            if col is None:
                col = len(self._feat_names)
                self._feat_index[k] = col
                self._feat_names.append(k)
            self._csr_indices.append(col)
            self._csr_data.append(float(v))
        self._csr_indptr.append(len(self._csr_data))
        self.labels.append((g["result"][10], target, precision))

    def refit(self):
        n_rows = len(self.labels)
        n_cols = len(self._feat_names)
        x = csr_matrix(
            (
                np.asarray(self._csr_data, dtype=np.float64),
                np.asarray(self._csr_indices, dtype=np.int32),
                np.asarray(self._csr_indptr, dtype=np.int32),
            ),
            shape=(n_rows, n_cols),
        )
        y, target, precision = map(np.array, zip(*self.labels))
        names = self._feat_names
        penalty = np.array(
            [self.penalty if k.startswith("player/") else 3 for k in names]
        )
        init = np.array([self._last_beta.get(k, 0.0) for k in names], dtype=np.float64)
        beta = fit(x, y, target, precision, penalty, init=init)
        self._last_beta = dict(zip(names, beta))
        self.player = {k[7:]: b for k, b in zip(names, beta) if k.startswith("player/")}

    def delta(self, team, lineup):
        games, starts = self.composition.get(team, (0.0, {}))
        before = sum(w * self.player.get(p, 0) for p, w in starts.items())
        return sum(self.player.get(p, 0) for p in lineup) - before / max(games, 1e-9)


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
    if len(groups) < 2:
        return {"games": len(diff), "lift": float(diff.mean()) if len(diff) else None, "ci95": None}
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
    order = np.concatenate([ids for ids in np.array_split(np.arange(len(y)), 6)[1:]])
    report = {
        "transferGames": order[np.array(transfers)].tolist(),
        "transferLogLoss": float(loss[np.array(transfers), 2].mean()),
    }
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
