"""Evaluate dynamic purchase policies among players reaching their fork."""

from dataclasses import dataclass

import numpy as np
from scipy.optimize import brentq
from scipy.special import expit

from .estimator import clustered_se, design, effective_n, grouped_folds, logistic


@dataclass(frozen=True)
class BuildPathObservation:
    match_id: str
    player_id: str
    items: tuple[int, ...]
    win: int
    slot_z0: tuple[float, ...]
    states: tuple[tuple, ...] = ()


def first_differing_slot(a, b):
    if not a or not b or a == b:
        raise ValueError("Expected two different nonempty paths")
    return next(
        (i for i, (x, y) in enumerate(zip(a, b)) if x != y), min(len(a), len(b))
    )


def probabilities(rows, slot, item, folds):
    x = np.array(
        [[r.slot_z0[slot], *(r.states[slot] if r.states else ())] for r in rows]
    )
    y = np.array([r.items[slot] == item for r in rows], float)
    p = np.empty(len(rows))
    for f in np.unique(folds):
        train = folds != f
        if not train.any():
            raise ValueError("No independent continuation matches")
        if np.ptp(y[train]) == 0:
            p[~train] = (y[train].sum() + 1) / (train.sum() + 2)
        else:
            z = design(x, train)
            beta, _, _ = logistic(z[train], y[train])
            p[~train] = expit(z[~train] @ beta)
    return y.astype(bool), p.clip(0.05, 0.95)


@dataclass(frozen=True)
class PathEffect:
    delta: float
    se: float
    n: float
    fork: int
    retained: tuple[int, int]
    max_weight: float
    share: float
    overlap: float
    imbalance: float


def compare_paths(rows, a, b, cap=10.0):
    """A strict prefix leaves subsequent actions unrestricted in that arm."""
    a, b = tuple(a), tuple(b)
    fork = first_differing_slot(a, b)
    prefix = fork == min(len(a), len(b))
    rows = [
        r
        for r in rows
        if len(r.items) > fork
        and r.items[:fork] == a[:fork]
        and (prefix or r.items[fork] in (a[fork], b[fork]))
    ]
    matches, players = [r.match_id for r in rows], [r.player_id for r in rows]
    folds = grouped_folds(matches)
    residual = np.array([r.win - expit(r.slot_z0[fork]) for r in rows])
    constrained = b if len(a) == fork else a
    selected, p = probabilities(rows, fork, constrained[fork], folds)
    if not selected.any():
        raise ValueError("Unobserved fork")
    fork_weights = (
        (selected / p, np.ones(len(rows)))
        if prefix
        else (selected * (1 - p), (~selected) * p)
    )
    if not all(w.any() for w in fork_weights):
        raise ValueError("Unobserved fork")
    x = np.array(
        [[r.slot_z0[fork], *(r.states[fork] if r.states else ())] for r in rows]
    )
    means = [np.average(x, axis=0, weights=w) for w in fork_weights]
    imbalance = np.max(abs(means[0] - means[1]) / np.maximum(x.std(axis=0), 1e-8))

    def evaluate(path):
        w = np.ones(len(rows))
        if not prefix:
            w = selected * (1 - p) if path == a else (~selected) * p
        for j in range(fork if prefix else fork + 1, len(path)):
            risk = np.array(
                [i for i in np.flatnonzero(w) if len(rows[i].items) > j], int
            )
            if not len(risk):
                break
            follow, prob = probabilities(
                [rows[i] for i in risk], j, path[j], folds[risk]
            )
            # Normalize inside the risk set. Stabilizing over all games would
            # overweight players whose match ended before the next decision.
            mass = w[risk].sum()
            raw = w[risk] * follow / prob
            if follow.sum() * cap < mass:
                raise ValueError("Insufficient bounded continuation support")
            scale = brentq(
                lambda s, raw=raw, mass=mass: np.minimum(s * raw, cap).sum() - mass,
                0,
                2 * cap / raw[follow].min(),
            )
            w[risk] = np.minimum(scale * raw, cap)
        if not w.any():
            raise ValueError("Unobserved fork")
        ev = np.average(residual, weights=w)
        return ev, w * (residual - ev) / w.sum(), w

    left, right = evaluate(a), evaluate(b)
    weights = (left[2], right[2])
    return PathEffect(
        float(left[0] - right[0]),
        clustered_se(left[1] - right[1], matches, players),
        min(effective_n(w, players) for w in weights),
        fork,
        tuple(int(np.count_nonzero(w)) for w in weights),
        float(max(w.max() for w in weights)),
        float(min(selected.mean(), 1 - selected.mean())),
        float(4 * np.mean(p * (1 - p))),
        float(imbalance),
    )
