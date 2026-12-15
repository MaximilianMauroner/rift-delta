"""Cross-fitted pairwise overlap effects. Probabilities and SEs are fractions."""

from dataclasses import dataclass

import numpy as np
from scipy.special import expit


def grouped_folds(matches, k=5, seed=0):
    keys, inverse = np.unique(matches, return_inverse=True)
    if min(k, len(keys)) < 2:
        raise ValueError("Need at least two matches and folds")
    return (np.random.default_rng(seed).permutation(len(keys)) % k)[inverse]


def totals(values, groups):
    _, index = np.unique(groups, return_inverse=True)
    return np.bincount(index, weights=values)


def effective_n(weights, players):
    w = totals(weights, players)
    return float(w.sum() ** 2 / (w @ w)) if w.any() else 0.0


def clustered_se(phi, matches, players):
    def variance(groups):
        sums = totals(phi, groups)
        n = len(sums)
        return sums @ sums * n / (n - 1) if n > 1 else np.nan

    pair = np.rec.fromarrays([matches, players], names="match,player")
    a, b = variance(matches), variance(players)
    v = a + b - variance(pair)
    return float(np.sqrt(max(a, b) if v < 0 else v))


def design(x, train):
    sample = x[train]
    sd = sample.std(axis=0)
    return np.column_stack(
        (np.ones(len(x)), (x - sample.mean(axis=0)) / np.where(sd > 1e-8, sd, 1))
    )


def logistic(x, y, offset=0.0, penalty=1.0, weight=None):
    """Newton fit with fixed offset, optional case weights and unpenalized intercept."""
    reg = np.broadcast_to(penalty, x.shape[1]).astype(float).copy()
    reg[0] = 0
    beta = np.zeros(len(reg))
    w = np.ones(len(y)) if weight is None else np.asarray(weight, float)

    def loss(b):
        logits = offset + x @ b
        return np.sum(w * (np.logaddexp(0, logits) - y * logits)) + 0.5 * (reg * b) @ b

    for _ in range(80):
        p = expit(offset + x @ beta)
        h = (x.T * (w * p * (1 - p))) @ x + np.diag(reg)
        gradient = x.T @ (w * (y - p)) - reg * beta
        step = np.linalg.solve(h, gradient)
        if abs(step).max() < 1e-9:
            return beta, h, y - p
        initial = loss(beta)
        tol = 1e-12 * max(1.0, abs(initial))
        # Squared Newton decrement: twice the decrease a full Newton step would predict.
        decrement = abs(gradient @ step)
        while loss(beta + step) > initial + tol:
            step *= 0.5
            if abs(step).max() < 1e-12:
                # Halving ran out. Converged only if the predicted decrease is negligible
                # against the loss; otherwise the fit stalled away from the optimum.
                if decrement <= 1e-8 * max(1.0, abs(initial)):
                    return beta, h, y - p
                raise ValueError("Logistic line search stalled away from the optimum")
        beta += step
    raise ValueError("Unidentified logistic fit")


@dataclass(frozen=True)
class Effect:
    delta: float
    se: float
    n: float
    share: float
    overlap: float
    imbalance: float
    phi: np.ndarray
    propensity: np.ndarray


def estimate(x, treatment, win, matches, players, z0=0.0, k=5, seed=0, weight=None):
    """Weighted overlap AIPW. Weights are fixed case weights such as patch decay;
    the influence function is the derivative under multiplicative perturbation."""
    x, t, y = (np.asarray(v, float) for v in (x, treatment, win))
    if not np.isin([t, y], [0, 1]).all():
        raise ValueError("Expected binary treatment and outcome")
    w = np.ones(len(y)) if weight is None else np.asarray(weight, float)
    folds = grouped_folds(matches, k, seed)
    offset = np.broadcast_to(z0, y.shape)
    e, m0, m1 = np.empty((3, len(y)))
    fits = []
    for fold in np.unique(folds):
        train, test = folds != fold, folds == fold
        z = design(x, train)
        for arm, pred in ((None, e), (0, m0), (1, m1)):
            idx = train if arm is None else train & (t == arm)
            label = t if arm is None else y
            base = np.zeros_like(y) if arm is None else offset
            if len(np.unique(label[idx])) < 2:
                raise ValueError("Insufficient fold support")
            beta, hessian, residual = logistic(z[idx], label[idx], base[idx], weight=w[idx])
            pred[test] = expit(base[test] + z[test] @ beta)
            fits.append((arm, idx, test, z, hessian, residual))
    e = e.clip(1e-6, 1 - 1e-6)
    h = e * (1 - e)
    w1, w0 = t * (1 - e), (1 - t) * e
    numerator = h * (m1 - m0) + w1 * (y - m1) - w0 * (y - m0)
    mass = w @ h
    delta = (w @ numerator) / mass
    score = w * (numerator - delta * h)
    de = (1 - 2 * e) * (m1 - m0 - delta) - t * (y - m1) - (1 - t) * (y - m0)
    derivatives = {
        None: de * h * (e > 1e-6) * (e < 1 - 1e-6),
        0: e * (e - t) * m0 * (1 - m0),
        1: (1 - e) * (e - t) * m1 * (1 - m1),
    }
    for arm, idx, test, z, hessian, residual in fits:
        gradient = z[test].T @ (w[test] * derivatives[arm][test])
        score[idx] += w[idx] * residual * (z[idx] @ np.linalg.solve(hessian, gradient))
    phi = (score - score.mean()) / mass

    def moments(v):
        mean = np.average(x, axis=0, weights=v)
        return mean, np.average((x - mean) ** 2, axis=0, weights=v)

    a, va = moments(w * w1)
    b, vb = moments(w * w0)
    imbalance = np.max(abs(a - b) / np.sqrt((va + vb) / 2 + 1e-16), initial=0.0)
    share = np.average(t, weights=w)
    return Effect(
        float(delta),
        clustered_se(phi, matches, players),
        min(effective_n(w * v, players) for v in (w1, w0)),
        float(min(share, 1 - share)),
        float(4 * np.average(h, weights=w)),
        float(imbalance),
        phi,
        e,
    )


def variance_component(effects, variances):
    """Paule-Mandel random effects variance, on the supplied effect scale."""
    from scipy.optimize import brentq

    y, v = np.asarray(effects), np.maximum(variances, 1e-12)

    def excess(tau2):
        w = 1 / (v + tau2)
        return w @ (y - np.average(y, weights=w)) ** 2 - (len(y) - 1)

    if len(y) < 2 or excess(0) <= 0:
        return 0.0
    return float(brentq(excess, 0, np.var(y, ddof=1) * 2))


def shrink(value, variance, prior, prior_variance):
    if prior_variance <= 0:
        return prior, 0.0
    weight = prior_variance / (prior_variance + variance)
    return prior + weight * (value - prior), weight * variance


class PatchPool:
    """Pool earlier adjacent patches with exponential decay, but only across
    boundaries where neither the champion nor any compared item materially
    changed. Pooling never looks forward in time."""

    def __init__(self, changes, decay=0.5, max_lag=3):
        self.changes = dict(changes or {})
        order = sorted({p for pair in self.changes for p in pair}, key=_version)
        self.order = {p: i for i, p in enumerate(order)}
        self.decay, self.max_lag = float(decay), int(max_lag)

    def weight(self, source, target, champion, items=()):
        if source == target:
            return 1.0
        i, j = self.order.get(source), self.order.get(target)
        if i is None or j is None or not 0 < j - i <= self.max_lag or self.decay <= 0:
            return 0.0
        names = list(self.order)
        for a, b in zip(names[i:j], names[i + 1 : j + 1]):
            change = self.changes[a, b]
            if champion in change.champions or any(k in change.items for k in items):
                return 0.0
        return self.decay ** (j - i)

    def sources(self, target):
        j = self.order.get(target)
        if j is None:
            return []
        names = list(self.order)
        return names[max(0, j - self.max_lag) : j]


def _version(patch):
    return tuple(int(p) if p.isdigit() else 0 for p in str(patch).split("."))
