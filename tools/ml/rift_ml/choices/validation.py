"""Offline falsification diagnostics, reported separately from recommendations."""

import numpy as np
from rift_ml.contracts.metrics import assert_placebo_centered, log_loss
from scipy.special import expit
from threadpoolctl import threadpool_limits

from .build_paths import BuildPathObservation, compare_paths
from .estimator import estimate, grouped_folds
from .transfer import Entities, empirical_fit, features


def random_item_placebo(x, treatment, win, matches, players, z0=0.0, draws=64, seed=0):
    rng = np.random.default_rng(seed)
    effects = np.array(
        [
            estimate(x, rng.permutation(treatment), win, matches, players, z0).delta
            for _ in range(draws)
        ]
    )
    assert_placebo_centered(
        effects, atol=max(0.001, 1.96 * effects.std(ddof=1) / np.sqrt(draws))
    )
    return effects


def lead_balance(lead, treatment, propensity):
    lead, t, e = map(np.asarray, (lead, treatment, propensity))

    def diff(a, b):
        return float(np.average(lead, weights=a) - np.average(lead, weights=b))

    return {"raw": diff(t, 1 - t), "adjusted": diff(t * (1 - e), (1 - t) * e)}


def survivorship_null(n=12000, seed=13):
    rng = np.random.default_rng(seed)
    rows = []
    for i, (z, u, v, s, w) in enumerate(
        zip(rng.normal(size=n), *rng.random((4, n)), strict=True)
    ):
        arm = 1 if u < expit(z) else 2
        win = int(w < expit(z))
        items = (arm,)
        if s < (0.75 if win else 0.3):
            items += (3 if v < (0.25 if arm == 1 else 0.8) else 4,)
        rows.append(BuildPathObservation(str(i), str(i % 500), items, win, (z, z)))
    return compare_paths(rows, (1, 3), (2, 3))


@threadpool_limits.wrap(limits=1, user_api="blas")
def hidden_champion_ll(rows, kits, embeddings=None):
    """Only kit, item and optional frozen entity vectors enter either model."""
    rows = [r for r in rows if r.kind in ("component", "boot", "legendary")]
    entities = Entities(kits, embeddings)
    champions = np.array([r.champion for r in rows])
    if len(set(champions)) < 5:
        raise ValueError("Need five distinct champions")
    folds = grouped_folds(champions)
    x = features(
        np.array([entities.champion(r.patch, r.champion) for r in rows]),
        np.array([entities.action(r.patch, r.kind, r.action) for r in rows]),
    )
    y = np.array([r.win for r in rows])
    cells = np.array([str((r.champion, r.action)) for r in rows])
    pred, base = np.empty((2, len(rows)))
    for f in range(5):
        train, test = folds != f, folds == f
        p = y[train].mean()
        offset = np.log(p / (1 - p))
        beta, *_, intercept = empirical_fit(
            x[train], y[train], np.full(train.sum(), offset), cells[train]
        )
        pred[test] = expit(offset + intercept + x[test] @ beta)
        base[test] = p
    return {
        "hiddenLogLoss": log_loss(y, pred),
        "baselineLogLoss": log_loss(y, base),
        "champions": len(set(champions)),
        "folds": 5,
    }
