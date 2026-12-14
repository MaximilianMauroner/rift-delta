"""Daily causal role prior and batched C2 inference, on synthetic data only."""

from bisect import bisect_left
import json

import lightgbm as lgb
import numpy as np
import pytest
import torch
from rift_ml.world_model.features import (
    FIELDS,
    ROLE_COLUMNS,
    ROLE_PRIOR_BUCKET_MS,
    ROLE_PRIOR_FORMAT,
    SHARES,
    Game,
    assign_roles,
    fit_role_prior,
    role_prior_champions,
    swap,
    tree_features,
)
from rift_ml.world_model.model import World
from rift_ml.world_model.runtime import Runtime, length_batches

DAY = ROLE_PRIOR_BUCKET_MS
T0 = 20_000 * DAY  # midnight UTC


def game(ms, champions, shares, length=1):
    x = np.zeros((length, 10, len(FIELDS)), np.float32)
    x[:, :, SHARES] = shares
    return Game({"creation_ms": ms, "champions": list(champions)}, list(range(length - 1)), x)


def roles(g, prior):
    assign_roles(g, prior)
    return g.x[0, :, ROLE_COLUMNS].argmax(1).tolist()


def lobby(ms):
    # No player history, so assignments come from the prior alone.
    return game(ms, range(1, 11), np.zeros(5))


def votes(ms, champion, role):
    shares = np.zeros((10, 5), np.float32)
    shares[0, role] = 1
    return game(ms, [champion, *range(100, 109)], shares)


def legacy_fit(games):
    prior = {}
    for g in sorted(games, key=lambda g: g.match["creation_ms"]):
        for c, shares in zip(g.match["champions"], g.x[0, :, SHARES]):
            if shares.any():
                series = prior.setdefault(str(c), [])
                counts = shares + (series[-1][1] if series else 0)
                series.append([g.match["creation_ms"], counts.tolist()])
    return prior


def legacy_assign(g, prior):
    from rift_ml.world_model.features import ASSIGNMENTS

    scores = g.x[0, :, SHARES].copy() * 5 + 0.5
    for i, c in enumerate(g.match["champions"]):
        series = prior.get(str(c), [])
        j = bisect_left(series, [g.match["creation_ms"]])
        if j:
            scores[i] *= np.asarray(series[j - 1][1]) + 0.5
    out = []
    for start in (0, 5):
        logp = np.log(scores[start : start + 5])
        out.extend(ASSIGNMENTS[logp[np.arange(5), ASSIGNMENTS].sum(1).argmax()].tolist())
    return out


def test_prior_format_and_lookup_rule():
    noon = T0 + DAY // 2
    prior = fit_role_prior([votes(noon, 1, 4), votes(noon + 3 * DAY, 1, 2), votes(noon, 2, 0)])
    assert prior["format"] == ROLE_PRIOR_FORMAT and prior["bucket_ms"] == DAY
    assert prior["champions"]["1"] == {
        "days": [20_000, 20_003],
        "counts": [[0, 0, 0, 0, 1], [0, 0, 1, 0, 1]],
    }
    assert role_prior_champions(prior) == 2
    restored = json.loads(json.dumps(prior, separators=(",", ":")))
    # Day 20000 votes are invisible all of day 20000, visible from midnight on day 20001.
    assert roles(lobby(T0 + DAY - 1), restored) == roles(lobby(T0), {})
    assert roles(lobby(T0 + DAY), restored)[0] == 4
    with pytest.raises(ValueError, match="role prior"):
        assign_roles(lobby(T0), dict(prior, format="role-prior-v999"))


def test_prior_is_causal_for_same_and_later_days():
    rng = np.random.default_rng(3)
    lobby_ms = T0 + 5 * DAY + 10 * 3600_000
    history = []
    for k in range(400):
        ms = T0 + int(rng.integers(0, 5 * DAY))
        history.append(votes(ms, int(rng.integers(1, 11)), int(rng.integers(5))))
    base = roles(lobby(lobby_ms), fit_role_prior(history))
    # Strong contrary votes for the lobby's own champions later the same day, at the same
    # millisecond, and on later days must leave the earlier lobby unchanged.
    later = [
        votes(ms, c, (r + 1) % 5)
        for ms in (lobby_ms, lobby_ms + 1, T0 + 6 * DAY - 1, T0 + 6 * DAY, T0 + 40 * DAY)
        for c, r in zip(range(1, 11), base)
        for _ in range(30)
    ]
    # Same-day picks before the lobby are also excluded by the completed-day rule.
    earlier_today = [votes(T0 + 5 * DAY + 1, c, (r + 2) % 5) for c, r in zip(range(1, 11), base)]
    prior = fit_role_prior(history + later + earlier_today)
    assert roles(lobby(lobby_ms), prior) == base
    # The same contrary votes a day earlier do move the assignment.
    moved = [votes(T0 + 4 * DAY, c, (r + 1) % 5) for c, r in zip(range(1, 11), base)] * 30
    assert roles(lobby(lobby_ms), fit_role_prior(history + moved)) != base


def test_legacy_prior_serves_identically():
    rng = np.random.default_rng(5)
    games = []
    for k in range(300):
        shares = rng.dirichlet(np.ones(5), 10).astype(np.float32) * (rng.random((10, 1)) < 0.7)
        games.append(game(T0 + int(rng.integers(0, 9 * DAY)), rng.integers(1, 30, 10), shares))
    legacy = json.loads(json.dumps(legacy_fit(games)))
    for g in games[:150]:
        expected = legacy_assign(g, legacy)
        assert roles(g, legacy) == expected
    assert role_prior_champions(legacy) == len(legacy)


def test_prior_size_regression():
    rng = np.random.default_rng(0)
    pool = [rng.dirichlet(np.ones(5), 10).astype(np.float32) for _ in range(64)]
    xs = []
    for shares in pool:
        x = np.zeros((1, 10, len(FIELDS)), np.float32)
        x[0, :, SHARES] = shares
        xs.append(x)
    n = 120_000
    starts = T0 + np.sort(rng.integers(0, 60 * DAY, n))
    champions = rng.integers(1, 175, (n, 10))
    games = [
        Game({"creation_ms": int(ms), "champions": c.tolist()}, [], xs[i % 64])
        for i, (ms, c) in enumerate(zip(starts, champions))
    ]
    size = len(json.dumps(fit_role_prior(games), separators=(",", ":")))
    print("role prior bytes for", n, "matches:", size)
    assert size < 2_000_000


# Batched inference ---------------------------------------------------------------------------


def synthetic_runtime(seed=0):
    torch.manual_seed(seed)
    rng = np.random.default_rng(seed)
    data = {
        "champions": rng.normal(size=(1, 8, 4)).astype(np.float32),
        "items": rng.normal(size=(1, 6, 4)).astype(np.float32),
    }
    neural = World(data, len(FIELDS), d=32, layers=4).eval()
    rows = tree_features(sample(rng, 40))
    trees = lgb.train(
        {"objective": "binary", "verbosity": -1, "num_leaves": 7, "min_data_in_leaf": 5},
        lgb.Dataset(rows, label=rng.integers(0, 2, len(rows))),
        num_boost_round=15,
    )
    calibrator = {"bounds": [3.0, 2.0], "intercept": [0.1, 0.3], "slope": [1.0, 0.2, 0.05, 0.01]}
    return Runtime(neural, trees, calibrator)


def sample(rng, length):
    x = rng.normal(size=(length, 10, len(FIELDS))).astype(np.float32)
    x[:, :, 0] = np.arange(length)[:, None] / 2
    x[:, :, 1] = np.arange(length)[:, None] > 0
    x[:, :, 2] = rng.integers(0, 8, (length, 10))
    x[:, :, 3:9] = rng.integers(0, 6, (length, 10, 6))
    return x


LENGTHS = [1, 7, 2, 30, 1, 13, 13, 5, 41, 3]


@pytest.mark.parametrize("max_frames", [1, 16, 64, 100_000])
def test_batched_matches_per_match_torch(max_frames):
    torch.set_num_threads(1)
    runtime = synthetic_runtime()
    rng = np.random.default_rng(1)
    xs = [sample(rng, n) for n in LENGTHS]
    kwargs = {"max_frames": max_frames, "device": "cpu"}
    for got, x in zip(runtime.neutral_many(xs, **kwargs), xs, strict=True):
        np.testing.assert_allclose(got, runtime.neutral(x), atol=1e-6, rtol=0)
    for blue in (True, False):
        for got, x in zip(runtime.probability_many(xs, blue=blue, **kwargs), xs, strict=True):
            np.testing.assert_allclose(got, runtime.probability(x, blue), atol=1e-6, rtol=0)
    for got, x in zip(runtime.predict_many(xs, **kwargs), xs, strict=True):
        expected = runtime.predict({"players": x})
        assert got.keys() == expected.keys()
        for key in expected:
            assert got[key].shape == expected[key].shape
            np.testing.assert_allclose(got[key], expected[key], atol=1e-6, rtol=0)


def test_padding_is_invisible():
    """A shorter match's padded tail sits under a longer one; neither may leak into the other."""
    runtime = synthetic_runtime(2)
    rng = np.random.default_rng(4)
    short, long = sample(rng, 4), sample(rng, 20)
    a = runtime.neutral_many([short, long], device="cpu")
    noisy = long.copy()
    noisy[:, :, 9:] *= 50
    b = runtime.neutral_many([short, noisy], device="cpu")
    np.testing.assert_allclose(a[0], b[0], atol=1e-6, rtol=0)
    assert a[0].shape == (4,) and a[1].shape == (20,)
    assert list(length_batches([3, 9, 1, 9], 18)) == [[1, 3], [0], [2]]
    assert list(length_batches([3, 9, 1, 9], 18, max_padding=9)) == [[1, 3], [0, 2]]
    assert list(length_batches([50, 2], 10)) == [[0], [1]]


def test_batched_matches_per_match_onnx(tmp_path):
    runtime = synthetic_runtime(3)
    rng = np.random.default_rng(6)
    xs = [sample(rng, n) for n in LENGTHS]
    restored = runtime.export(tmp_path / "c2_world", xs[3], {})
    for got, x in zip(restored.predict_many(xs, max_frames=64), xs, strict=True):
        expected = restored.predict({"players": x})
        for key in expected:
            np.testing.assert_allclose(got[key], expected[key], atol=1e-6, rtol=0)
    pair = np.stack([xs[3], swap(xs[3])])
    np.testing.assert_allclose(runtime.logits(pair), restored.logits(pair), atol=1e-4, rtol=0)
