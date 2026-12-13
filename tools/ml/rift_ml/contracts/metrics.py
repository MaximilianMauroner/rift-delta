"""All rows have unit weight. Resample whole matches for uncertainty."""

import numpy as np


def _inputs(y, p):
    y, p = np.asarray(y, float), np.asarray(p, float)
    if (
        y.ndim != 1
        or not y.size
        or y.shape != p.shape
        or not np.isin(y, [0, 1]).all()
        or not ((0 <= p) & (p <= 1)).all()
    ):
        raise ValueError("Expected aligned binary labels and probabilities")
    return y, p


def log_loss(y, p):
    y, p = _inputs(y, p)
    return float(-np.log(np.clip(np.where(y, p, 1 - p), 1e-15, 1)).mean())


def ece(y, p, bins=15):
    y, p = _inputs(y, p)
    if bins < 1:
        raise ValueError("Expected positive bin count")
    return float(abs(np.bincount(np.minimum((p * bins).astype(int), bins - 1), weights=p - y)).sum() / len(p))


def clustered_poisson_ci(values, match_ids, draws=2000, confidence=0.95, seed=0):
    """Interval for a frame mean, including paired per-frame loss differences."""
    x = np.asarray(values, float)
    if not x.size or x.ndim != 1 or x.shape != np.shape(match_ids) or not np.isfinite(x).all():
        raise ValueError("Expected finite values aligned with match IDs")
    _, idx, n = np.unique(match_ids, return_inverse=True, return_counts=True)
    sums = np.bincount(idx, weights=x)
    rng = np.random.default_rng(seed)
    estimates = []
    while len(estimates) < draws:
        w = rng.poisson(1, len(n))
        if w.any():
            estimates.append((w @ sums) / (w @ n))
    return tuple(np.quantile(estimates, [(1 - confidence) / 2, (1 + confidence) / 2]))


def purged_splits(creation_ms, end_ms, n_splits=5):
    starts, ends = np.asarray(creation_ms), np.asarray(end_ms)
    if (
        starts.ndim != 1
        or starts.shape != ends.shape
        or not (ends > starts).all()
        or n_splits < 1
        or len(np.unique(starts)) <= n_splits
    ):
        raise ValueError("Invalid match intervals or fold count")
    order = np.argsort(starts, kind="stable")
    for times in np.array_split(np.unique(starts), n_splits + 1)[1:]:
        train = order[ends[order] < times[0]]
        test = order[np.isin(starts[order], times)]
        yield train, test


def assert_no_future_leakage(observed_ms, cutoff_ms, *, inclusive=False):
    compare = np.less_equal if inclusive else np.less
    if not compare(observed_ms, cutoff_ms).all():
        raise AssertionError("Future observation")


def assert_side_swap_consistency(p, swapped, atol=1e-6):
    np.testing.assert_allclose(p, 1 - np.asarray(swapped), atol=atol, rtol=0, equal_nan=False)


def assert_placebo_centered(effects, atol=1e-3):
    np.testing.assert_allclose(np.mean(effects), 0, atol=atol, rtol=0)
