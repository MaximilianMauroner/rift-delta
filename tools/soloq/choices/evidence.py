"""Pairwise overlap population estimates for observed, pre-decision alternatives."""

from statistics import NormalDist

import numpy as np
from scipy.special import expit


def _propensity(x, action, mass):
    """Regularized logistic propensity. Never pass outcomes or downstream features."""
    coef = np.zeros(x.shape[1])
    penalty = np.full(x.shape[1], 2.0)
    penalty[0] = 1e-6
    for _ in range(15):
        p = expit(x @ coef)
        grad = x.T @ ((p - action) * mass) + penalty * coef
        hessian = (x.T * (mass * p * (1 - p))) @ x + np.diag(penalty)
        step = np.linalg.solve(hessian, grad)
        coef -= step
        if np.max(np.abs(step)) < 1e-6:
            break
    return expit(x @ coef)


def _cluster_stats(weights, cluster):
    sums = np.bincount(cluster, weights)
    return float(sums.sum() ** 2 / max(1e-9, sums @ sums)), int((sums > 0).sum())


def contrast(action, outcome, baseline, covariates, player, mass, comparisons=1, *, likelihood=False):
    """Augment overlap weighting with arm-specific regressions of forecast residuals.

    The first covariate is the predecision lead. Rows must be chronologically sorted.
    The baseline is a forward forecast made before observing either action.
    """
    action = np.asarray(action, bool)
    outcome, baseline, mass = [np.asarray(t, float) for t in (outcome, baseline, mass)]
    n = len(action)
    if n < 2 or not action.any() or action.all():
        raise ValueError("Both options need observations")
    if not np.all(np.isfinite(baseline) & (baseline >= 0) & (baseline <= 1)):
        raise ValueError("Missing or invalid forecast")
    raw = np.column_stack([covariates, baseline]).astype(float)
    x = np.column_stack([np.ones(n), (raw - raw.mean(0)) / np.maximum(raw.std(0), 1e-6)])
    mass = mass / mass.mean()
    propensity = _propensity(x, action, mass)
    keep = (propensity >= 0.05) & (propensity <= 0.95)
    target = mass * propensity * (1 - propensity) * keep
    _, cluster = np.unique(player, return_inverse=True)
    stats = []
    means = []
    residual = outcome - baseline
    scores = []
    for arm, p in ((~action, 1 - propensity), (action, propensity)):
        w = mass * arm * (1 - p) * keep
        ess, buyers = _cluster_stats(w, cluster)
        stats.append(
            {
                "games": int(arm.sum()),
                "supported": int((keep & arm).sum()),
                "players": buyers,
                "effectiveN": round(ess, 2),
            }
        )
        means.append((w @ x) / max(w.sum(), 1e-9))
        # Only pretreatment variables enter the nuisance regressions.
        weights = mass * arm
        coef = np.linalg.solve((x.T * weights) @ x + np.eye(x.shape[1]) * 12, x.T @ (weights * residual))
        fitted = x @ coef
        scores.append(target * fitted + w * (residual - fitted))
    eff = min(s["effectiveN"] for s in stats)
    coverage = min(s["supported"] / s["games"] for s in stats)
    share = min(s["games"] / n for s in stats)
    gap = float(np.max(np.abs(means[1] - means[0])))
    result = {
        "arms": stats,
        "effectiveN": eff,
        "overlap": round(coverage, 4),
        "maxImbalance": round(gap, 4),
        "adjustedPp": None,
        "ci90": None,
        "confidenceTier": "Descriptive",
        "leadGap": None,
        "forecastGapPp": None,
        "rawPp": round(float(100 * (outcome[action].mean() - outcome[~action].mean())), 4),
    }
    if eff < 2 or target.sum() <= 0:
        return result
    delta = scores[1] - scores[0]
    observed = delta.sum() / target.sum()
    influence = np.bincount(cluster, delta - target * observed)
    # Two independent 0.14-logit cell priors, projected to the probability scale.
    prior_var = 2 * (0.14 * 0.25) ** 2
    variance = max((influence @ influence) / target.sum() ** 2, 0.05 / eff)
    if likelihood:
        result.update(estimatePp=float(observed * 100), variancePp2=float(variance * 10000))
    shrink = prior_var / (prior_var + variance)
    change = observed * shrink
    se = float(np.sqrt(variance * shrink))
    z = NormalDist().inv_cdf(1 - 0.05 / max(comparisons, 1))
    interval = [round(float(100 * (change + k * z * se)), 4) for k in (-1, 1)]
    gap_lead = (means[1][1] - means[0][1]) * raw[:, 0].std()
    forecast_gap = (means[1][-1] - means[0][-1]) * raw[:, -1].std()
    halves = [
        float(part.sum() / max(1e-9, weight.sum()))
        for part, weight in zip(np.array_split(delta, 2), np.array_split(target, 2), strict=True)
    ]
    stable = all(value * change > 0 for value in halves)
    tier = "Descriptive"
    if stable and interval[0] * interval[1] > 0 and abs(change) > abs(forecast_gap):
        if eff >= 150 and share >= 0.08 and coverage >= 0.35 and gap <= 0.10:
            tier = "Strong"
        elif eff >= 40 and share >= 0.05 and coverage >= 0.25 and gap <= 0.15:
            tier = "Lean"
    return {
        **result,
        "adjustedPp": round(float(change * 100), 4),
        "ci90": interval,
        "leadGap": round(float(gap_lead), 4),
        "forecastGapPp": round(float(forecast_gap * 100), 4),
        "confidenceTier": tier,
        "replicatedDirection": stable,
        "sePp": round(se * 100, 4),
    }
