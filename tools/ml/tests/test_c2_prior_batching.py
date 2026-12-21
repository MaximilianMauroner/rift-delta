"""Daily causal role prior and batched C2 inference, on synthetic data only."""

import json
from bisect import bisect_left

import lightgbm as lgb
import numpy as np
import pytest
import torch
from rift_ml.world_model.features import (
    FIELDS,
    INDEX,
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
from rift_ml.world_model.model import OUTPUTS, World
from rift_ml.world_model.runtime import Runtime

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
    x = sample(rng, 40)
    heads = rng.normal(size=(len(x), len(OUTPUTS))).astype(np.float32)
    rows = tree_features(x, heads)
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


@pytest.mark.parametrize("batch", [1, 3, 64])
def test_batched_matches_per_match_torch(batch):
    torch.set_num_threads(1)
    runtime = synthetic_runtime()
    rng = np.random.default_rng(1)
    xs = [sample(rng, n) for n in LENGTHS]
    got = runtime.neutral_many(xs, device="cpu", batch=batch)
    assert len(got) == len(xs)
    for z, x in zip(got, xs, strict=True):
        assert z.shape == (len(x),)
        np.testing.assert_allclose(z, runtime.neutral(x), atol=1e-5, rtol=0)
    for blue in (True, False):
        many = runtime.probability_many(xs, blue=blue, device="cpu", batch=batch)
        for p, x in zip(many, xs, strict=True):
            np.testing.assert_allclose(p, runtime.probability(x, blue), atol=1e-6, rtol=0)
    assert runtime.neutral_many([]) == []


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


def test_packed_votes_and_prediction_chunks_keep_order(monkeypatch, tmp_path):
    from rift_ml.world_model.train import _SC_SHARES, _PackedGames

    torch.set_num_threads(1)
    monkeypatch.setenv("RIFT_ML_MMAP_DIR", str(tmp_path))
    runtime = synthetic_runtime(5)
    rng = np.random.default_rng(42)
    games = []
    for i in range(24):
        x = sample(rng, 1 + i % 6)
        x[:, :, SHARES] = rng.dirichlet(np.ones(5), 10)
        games.append(Game({
            "creation_ms": int(T0 + (i % 3) * DAY),
            "champions": x[0, :, 2].astype(int).tolist(),
            "blue_win": i % 2 == 0,
        }, list(range(len(x) - 1)), x))
    packed = _PackedGames(games)
    indices = rng.integers(len(games), size=1107)
    subset = [games[i] for i in indices]
    cached = packed.static_cont_np[indices, :, _SC_SHARES]
    assert fit_role_prior(subset, votes=cached) == fit_role_prior(subset)
    expected = runtime.probability_many(
        [packed.reconstruct_game_x(i) for i in indices], device="cpu", derived=True
    )
    calls = []

    def predict(xs, **kwargs):
        calls.append(len(xs))
        return runtime.probability_many(xs, **kwargs)

    actual = packed.predict_many(indices, predict, device="cpu")
    assert calls == [1024, 83]
    assert packed.predict_many([], predict) == []
    for a, b in zip(actual, expected, strict=True):
        np.testing.assert_array_equal(a, b)


@pytest.mark.parametrize("compact", [False, True])
def test_packed_role_ties_use_original_votes_even_in_nested_slices(compact, monkeypatch):
    from rift_ml.world_model import train

    # One assignment is a tie in float32 but not float64. The other is a
    # tie only after rounding the votes to float16 for device transfer.
    monkeypatch.setattr(train, "_use_bf16", lambda gpu: False)
    games = []
    for i, delta in enumerate([2**-24, 1e-5, 1 / 7, 0.0]):
        shares = np.tile(np.eye(5, dtype=np.float32), (2, 1))
        shares[:2, :2] = 0.5
        shares[0, :2] = [0.5 - delta, 0.5 + delta]
        g = game(T0 + (i // 2) * DAY, range(1, 11), shares, length=2 + i)
        g.x[:, :, INDEX["has_history"]] = 1
        g.match["blue_win"] = i % 2 == 0
        g.x.flags.writeable = False
        games.append(g)
    master = train._PackedGames(games, compact_fp16=compact)
    nested = master.slice([1, 3, 0, 2]).slice([3, 2, 1, 0])
    subset = [games[i] for i in [2, 0, 3, 1]]
    prior = fit_role_prior(subset)
    assert nested.role_votes.dtype == np.float32
    assert prior == fit_role_prior(subset, votes=nested.role_votes)
    nested.apply_roles(subset, prior)
    for i, source in enumerate(subset):
        eager = Game(source.match, source.frame_idx, source.x.copy())
        assign_roles(eager, prior)
        actual = nested.reconstruct_game_x(i)
        np.testing.assert_array_equal(actual[:, :, ROLE_COLUMNS], eager.x[:, :, ROLE_COLUMNS])
        off_role = eager.x[:, :, INDEX["off_role"]].astype(nested.static_cont_np.dtype)
        np.testing.assert_array_equal(actual[:, :, INDEX["off_role"]], off_role)
    assert nested.static_cont_np[1, 0, :5].argmax() == 0
    assert nested.static_cont_np[3, 0, :5].argmax() == 1
    assert not master.static_cont_np[:, :, :5].any()


def test_batched_matches_per_match_onnx(tmp_path):
    runtime = synthetic_runtime(3)
    rng = np.random.default_rng(6)
    xs = [sample(rng, n) for n in LENGTHS]
    restored = runtime.export(tmp_path / "c2_world", xs[3], {})
    for z, x in zip(restored.neutral_many(xs, batch=4), xs, strict=True):
        np.testing.assert_allclose(z, restored.neutral(x), atol=1e-5, rtol=0)
    for z, w in zip(restored.neutral_many(xs), runtime.neutral_many(xs, device="cpu"), strict=True):
        np.testing.assert_allclose(z, w, atol=1e-3, rtol=0)
    pair = np.stack([xs[3], swap(xs[3])])
    np.testing.assert_allclose(runtime.logits(pair), restored.logits(pair), atol=1e-4, rtol=0)
