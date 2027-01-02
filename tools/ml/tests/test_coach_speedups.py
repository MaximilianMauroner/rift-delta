"""Lightweight parity tests for Coach 20x pipeline speedups."""

import os
import subprocess
import threading
import time
from pathlib import Path

import numpy as np
import pytest
import torch

from rift_ml.choices.estimator import estimate, estimate_direct_batch
from rift_ml.entities import Backbone
from rift_ml.ratings.performance import PILLARS, Ratings, features
from rift_ml.world_model.features import FIELDS, Game, assign_roles, fit_role_prior
from rift_ml.world_model.train import _PackedGames


def _synthetic_direct_problem(seed, n=120, p=8, weighted=False):
    rng = np.random.default_rng(seed)
    x = rng.normal(size=(n, p))
    logits_t = 0.4 * x[:, 0] - 0.3 * x[:, 1]
    t = (rng.random(n) < 1 / (1 + np.exp(-logits_t))).astype(float)
    z0 = rng.normal(scale=0.5, size=n)
    logits_y = z0 + 0.3 * t + 0.2 * x[:, 2]
    y = (rng.random(n) < 1 / (1 + np.exp(-logits_y))).astype(float)
    matches = [f"M{i // 2}" for i in range(n)]
    players = [f"P{i % 35}" for i in range(n)]
    w = rng.uniform(0.5, 1.5, size=n) if weighted else None
    return x, t, y, matches, players, z0, w


def test_native_solve_direct_matches_python_exact(tmp_path):
    """Rust --solve-direct must match Python estimate() on weighted, unweighted, and invalid inputs."""
    problems = [
        _synthetic_direct_problem(1, n=120, p=8, weighted=False),
        _synthetic_direct_problem(2, n=180, p=12, weighted=True),
        # Invalid problem: all y == 1 (insufficient fold support)
        (np.ones((20, 3)), np.array([0, 1] * 10, float), np.ones(20), [f"M{i}" for i in range(20)], [f"P{i}" for i in range(20)], np.zeros(20), None),
        _synthetic_direct_problem(4, n=90, p=5, weighted=False),
    ]

    # Reference pure-Python results
    prev_native = os.environ.get("RIFT_ML_NATIVE")
    try:
        os.environ["RIFT_ML_NATIVE"] = "0"
        py_results = estimate_direct_batch(problems)
    finally:
        if prev_native is None:
            os.environ.pop("RIFT_ML_NATIVE", None)
        else:
            os.environ["RIFT_ML_NATIVE"] = prev_native

    assert py_results[0] is not None
    assert py_results[1] is not None
    assert py_results[2] is None
    assert py_results[3] is not None

    # Check against native binary if built (prefer RIFT_ML_NATIVE_DIR, then debug/release)
    repo_root = Path(__file__).resolve().parents[3]
    env_dir = os.environ.get("RIFT_ML_NATIVE_DIR")
    candidates = []
    if env_dir:
        candidates.append(Path(env_dir) / "rift-ml-choices")
    candidates.extend([
        repo_root / "worker/target/release/rift-ml-choices",
        repo_root / "worker/target/debug/rift-ml-choices",
    ])
    from rift_ml.choices.estimator import _binary_supports_solve_direct

    binary = next(
        (p for p in candidates if p.is_file() and os.access(p, os.X_OK) and _binary_supports_solve_direct(p)),
        None,
    )
    if binary is None:
        pytest.skip("rift-ml-choices binary with --solve-direct not built")

    prev_dir = os.environ.get("RIFT_ML_NATIVE_DIR")
    try:
        os.environ["RIFT_ML_NATIVE_DIR"] = str(binary.parent)
        os.environ["RIFT_ML_NATIVE"] = "1"
        rs_results = estimate_direct_batch(problems, threads=2)
    finally:
        if prev_dir is None:
            os.environ.pop("RIFT_ML_NATIVE_DIR", None)
        else:
            os.environ["RIFT_ML_NATIVE_DIR"] = prev_dir

    for py_r, rs_r in zip(py_results, rs_results, strict=True):
        if py_r is None:
            assert rs_r is None
        else:
            assert rs_r is not None
            np.testing.assert_allclose(rs_r, py_r, rtol=1e-9, atol=1e-10)


def test_vectorized_apply_roles_matches_assign_roles_exact():
    """Vectorized float32 apply_roles must match assign_roles bit-for-bit."""
    rng = np.random.default_rng(7)
    n_games = 64
    games = []
    for i in range(n_games):
        t = int(rng.integers(3, 8))
        x = np.zeros((t, 10, len(FIELDS)), dtype=np.float32)
        x[:, :, 2] = rng.integers(1, 20, size=(1, 10))
        x[1:, :, 1] = 1.0
        # Populate role shares and has_history
        from rift_ml.world_model.features import INDEX, SHARES
        shares = rng.random((10, 5), dtype=np.float32)
        shares /= shares.sum(axis=1, keepdims=True)
        x[:, :, SHARES] = shares[None, :, :]
        x[:, :, INDEX["has_history"]] = (rng.random(10) > 0.2).astype(np.float32)[None, :]
        match = {
            "match_id": f"G{i}",
            "creation_ms": 1_700_000_000_000 + i * 3_600_000 * 6,
            "end_ms": 1_700_000_000_000 + i * 3_600_000 * 6 + 1_800_000,
            "blue_win": int(i % 2),
            "champions": [int(c) for c in x[0, :, 2]],
        }
        games.append(Game(match, list(range(t - 1)), x))

    prior = fit_role_prior(games[:40])
    packed = _PackedGames(games, "cpu", include_targets=False)
    packed.apply_roles(games, prior)

    for gi, g in enumerate(games):
        ref = Game(g.match, g.frame_idx, g.x.copy())
        assign_roles(ref, prior)
        got = packed.reconstruct_game_x(gi)
        np.testing.assert_array_equal(got[0, :, 9:14], ref.x[0, :, 9:14])
        from rift_ml.world_model.features import INDEX
        np.testing.assert_array_equal(got[0, :, INDEX["off_role"]], ref.x[0, :, INDEX["off_role"]])


def test_c1_backbone_fast_forward_matches_bmm():
    """Fast matmul+gather item scoring in Backbone.forward must match torch.bmm."""
    rng = np.random.default_rng(11)
    data = {
        "patches": np.array(["16.23", "16.24"]),
        "champions_ids": np.array([0, 1, 2, 3]),
        "champions_raw": rng.normal(size=(2, 4, 10)).astype(np.float32),
        "items_ids": np.array([0, 100, 101, 102, 103]),
        "items_raw": rng.normal(size=(2, 5, 8)).astype(np.float32),
        "runes_ids": np.array([0, 1, 2]),
        "shards_ids": np.array([0, 1, 2]),
        "spells_ids": np.array([0, 1, 2]),
    }
    data["items_raw"][:, 0, :] = 0.0
    model = Backbone(data, d=16).eval()
    patch = torch.tensor([0, 1, 0, 1, 1], dtype=torch.long)
    champ = torch.tensor([1, 2, 3, 1, 2], dtype=torch.long)
    role = torch.tensor([0, 1, 2, 3, 4], dtype=torch.long)
    with torch.no_grad():
        c, prof, items_fast, *_ = model(patch, champ, role)
        query = c + model.role(role) + model.patch(patch)
        items_ref = torch.bmm(model.encode("items")[patch], query.unsqueeze(-1)).squeeze(-1)
        items_ref = items_ref.masked_fill(~model.available[patch], -1e9)
    torch.testing.assert_close(items_fast, items_ref, rtol=1e-6, atol=1e-6)


def test_ratings_fit_arrays_matches_fit():
    """Ratings.fit_arrays must produce identical grids and predictions to Ratings.fit."""
    rng = np.random.default_rng(19)
    def make_rows(n):
        return [
            {
                "champion": int(rng.integers(1, 20)),
                "role": i % 5,
                "patch": 1624,
                "rank": float(rng.uniform(1000, 2500)),
                "matchup": int(rng.integers(1, 20)),
                "pregame_prob": float(rng.uniform(0.3, 0.7)),
                "lane_gold_diff": float(rng.normal(0, 500)),
                "gold_per_minute": float(rng.uniform(300, 500)),
                "kill_participation": float(rng.uniform(0.2, 0.8)),
                "wards_per_minute": float(rng.uniform(0.2, 1.5)),
                "objective_participation": float(rng.integers(0, 6)),
            }
            for i in range(n)
        ]

    train = make_rows(150)
    cal = make_rows(50)
    impact = rng.normal(0, 5, size=60).tolist()
    m1 = Ratings.fit(train, cal, impact)
    m2 = Ratings.fit_arrays(
        features(train),
        {m: [r[m] for r in train] for m in PILLARS.values()},
        features(cal),
        {m: [r[m] for r in cal] for m in PILLARS.values()},
        impact,
    )
    assert m1.grids == m2.grids
    assert m1.impact_grid == m2.impact_grid
    x_cal = features(cal)
    for metric in PILLARS.values():
        np.testing.assert_array_equal(
            m1.models[metric].predict(x_cal, num_threads=1),
            m2.models[metric].predict(x_cal, num_threads=1),
        )


def test_fit_transfer_fast_gram_matches_reference():
    """Fast single-dsyrk + bincount fit_transfer must match reference Gram equations to 1e-10."""
    from itertools import pairwise
    from scipy.optimize import nnls
    from scipy.sparse import csr_matrix, diags
    from scipy.special import expit
    from rift_ml.choices.estimator import logistic
    from rift_ml.choices.transfer import fit_transfer

    rng = np.random.default_rng(23)
    for weighted in (False, True):
        n, p = 400, 30
        x = rng.normal(size=(n, p))
        ctrl = rng.normal(size=(n, 5))
        z0 = rng.normal(scale=0.3, size=n)
        y = (rng.random(n) < expit(z0 + 0.1 * x[:, 0])).astype(float)
        w = rng.uniform(0.5, 1.5, size=n) if weighted else None
        cells = [(int(i % 15), (int(i % 4),)) for i in range(n)]
        splits = (6, 18)

        fast = fit_transfer(x, y, z0, cells, controls=ctrl, weight=w, splits=splits, need_hessian=True)

        # Reference block-loop Gram+MOM
        w_arr = np.ones(n) if w is None else np.asarray(w, float)
        n_mean, n_sd = ctrl.mean(0), np.maximum(ctrl.std(0), 1e-8)
        nuis = (ctrl - n_mean) / n_sd
        des = np.column_stack((np.ones(n), nuis))
        base = z0 + des @ logistic(des, y, z0, weight=w_arr, need_hessian=False)[0]
        ph = expit(base)
        res = y - ph
        sl = ph * (1 - ph)
        _, ids = np.unique(np.array([str(c) for c in cells]), return_inverse=True)
        ident = csr_matrix((sl, (np.arange(n), ids)))
        edges = [0, 6, 18, p]
        blocks = [sl[:, None] * x[:, a:b] for a, b in pairwise(edges)]
        diag = [np.sum(b * b, axis=1) for b in blocks] + [sl**2]
        blocks.append(ident)
        scaled = [b * w_arr[:, None] for b in blocks[:-1]] + [diags(w_arr) @ ident]
        wr = w_arr * res
        gram = np.empty((len(blocks), len(blocks)))
        rhs = np.empty(len(blocks))
        for i, b in enumerate(blocks):
            rhs[i] = np.sum(np.asarray(b.T @ wr) ** 2) - (w_arr * w_arr * diag[i]) @ (res**2)
            for j, c in enumerate(scaled[: i + 1]):
                cross = b.T @ c
                if i == j == len(blocks) - 1:
                    cross = cross.data
                gram[i, j] = gram[j, i] = np.sum(np.asarray(cross) ** 2) - (w_arr * diag[i]) @ (w_arr * diag[j])
        vals, vecs = np.linalg.eigh(gram)
        keep = vals > vals.max() * 1e-10 if vals.max() > 0 else vals > 1e-10
        root = np.sqrt(vals[keep])
        tau = nnls(root[:, None] * vecs[:, keep].T, (vecs[:, keep].T @ rhs) / root)[0] if keep.any() else np.zeros(len(blocks))
        np.testing.assert_allclose(fast.block_tau, tau[:-1], rtol=1e-9, atol=1e-10)
        np.testing.assert_allclose(fast.tau, float(tau[-1]), rtol=1e-9, atol=1e-10)


def test_neutral_parts_packed_matches_predict_many():
    """_PackedGames.neutral_parts_packed must match predict_many(runtime.neutral_parts_many)."""
    import lightgbm as lgb
    from rift_ml.world_model.features import INDEX, derive, tree_features
    from rift_ml.world_model.model import World
    from rift_ml.world_model.runtime import Runtime

    rng = np.random.default_rng(31)
    data = {
        "patches": np.array(["16.24"]),
        "champions_ids": np.array([0, 1, 2, 3, 4, 5]),
        "champions": rng.normal(size=(1, 6, 8)).astype(np.float32),
        "champions_raw": np.ones((1, 6, 4), dtype=np.float32),
        "items_ids": np.array([0, 10, 11, 12]),
        "items": rng.normal(size=(1, 4, 8)).astype(np.float32),
        "items_raw": np.ones((1, 4, 4), dtype=np.float32),
    }
    games = []
    for i in range(12):
        t = int(rng.integers(3, 9))
        x = np.zeros((t, 10, len(FIELDS)), dtype=np.float32)
        x[:, :, 0] = np.arange(t, dtype=np.float32)[:, None]
        x[1:, :, 1] = 1.0
        x[:, :, 2] = rng.integers(1, 6, size=(1, 10))
        x[1:, :, 3:9] = rng.integers(0, 4, size=(t - 1, 10, 6))
        x[1:, :, INDEX["total_gold"]] = rng.uniform(0.1, 1.5, size=(t - 1, 10))
        x[:, :, 9:14] = np.eye(5, dtype=np.float32)[np.r_[np.arange(5), np.arange(5)]][None, :, :]
        derive(x, out=x)
        games.append(
            Game(
                {"match_id": f"M{i}", "creation_ms": i * 1000, "end_ms": i * 1000 + 500, "blue_win": i % 2},
                list(range(t - 1)),
                x,
            )
        )

    packed = _PackedGames(games, "cpu", include_targets=True)
    world = World(data, len(FIELDS), d=16, layers=4).eval()
    cat_x = np.concatenate([g.x for g in games], axis=0)
    cat_y = np.concatenate([np.full(len(g.x), g.y, np.float32) for g in games])
    booster = lgb.train(
        {"objective": "binary", "verbosity": -1, "num_leaves": 7, "num_threads": 1},
        lgb.Dataset(tree_features(cat_x), label=cat_y),
        num_boost_round=4,
    )
    rt = Runtime(
        world,
        booster,
        calibrator={
            "bounds": [15.0, 15.0],
            "intercept": [0.05, 0.01],
            "slope": [1.0, 0.0, 0.0, 0.0],
            "blend": {"neural": 0.6, "tree": 0.4},
            "pregame_blend": {"neural": 0.5, "tree": 0.5},
            "pregame": {"intercept": 0.02, "slope": 1.0},
        },
    )
    idx = np.arange(len(games))
    ref_parts = packed.predict_many(idx, rt.neutral_parts_many, device="cpu", derived=True)
    got_parts = packed.neutral_parts_packed(idx, rt, device="cpu", batch=4)
    for (rn, rt_), (gn, gt_) in zip(ref_parts, got_parts, strict=True):
        np.testing.assert_allclose(gn, rn, rtol=1e-5, atol=1e-5)
        np.testing.assert_allclose(gt_, rt_, rtol=1e-6, atol=1e-6)

    ref_prob = packed.predict_many(idx, rt.probability_many, device="cpu", derived=True)
    got_prob = packed.probability_packed(idx, rt, device="cpu", batch=4)
    for rp, gp in zip(ref_prob, got_prob, strict=True):
        np.testing.assert_allclose(gp, rp, rtol=1e-5, atol=1e-5)

    # Also check bulk tree_dataset_from_packed matches tree_dataset bit-for-bit
    from rift_ml.world_model.train import tree_dataset, tree_dataset_from_packed

    for single_flip in (False, True):
        for augment_rows in (False, True):
            ds_ref = tree_dataset(
                games, np.random.default_rng(99), augment_rows, stride=2, single_flip=single_flip
            )
            ds_got = tree_dataset_from_packed(
                packed, idx, np.random.default_rng(99), augment_rows, stride=2, single_flip=single_flip
            )
            np.testing.assert_array_equal(ds_got.data, ds_ref.data)
            np.testing.assert_array_equal(ds_got.label, ds_ref.label)


def test_ml_encode_packed_matches_flat_on_mini_lake(tmp_path):
    """rift-ml-encode --packed must match flat games_x.f32 and _PackedGames bit-for-bit."""
    import pyarrow.compute as pc
    import pyarrow.parquet as pq
    from rift_ml import entities
    from rift_ml.world_model import games_io

    repo_root = Path(__file__).resolve().parents[3]
    smoke = repo_root / ".agents/artifacts/ml-lake-smoke"
    ddragon = repo_root / "data/raw/ddragon"
    encode_bin = repo_root / "worker/target/debug/rift-ml-encode"
    if not (smoke.is_dir() and ddragon.is_dir() and encode_bin.is_file()):
        pytest.skip("smoke lake, ddragon, or debug rift-ml-encode unavailable")

    # Slice just 4 games into a tiny temporary lake (takes <0.2s).
    mini = tmp_path / "mini_lake"
    mini.mkdir()
    m_all = pq.read_table(smoke / "matches.parquet").slice(0, 4)
    ids = m_all["match_id"]
    pq.write_table(m_all, mini / "matches.parquet")
    for name in ("frames", "events", "history"):
        tb = pq.read_table(smoke / f"{name}.parquet")
        pq.write_table(tb.filter(pc.is_in(tb["match_id"], value_set=ids)), mini / f"{name}.parquet")

    patches = sorted(set(m_all["patch"].to_pylist()))
    cat = entities.catalog(ddragon, patches)

    flat_dir = tmp_path / "flat"
    packed_dir = tmp_path / "packed"
    games_io.materialize_games(mini, cat, flat_dir, threads=2, binary=encode_bin, packed=False)
    games_io.materialize_games(mini, cat, packed_dir, threads=2, binary=encode_bin, packed=True)

    flat_games = games_io.load_games(flat_dir, mmap=True, read_only=True)
    ref_packed = _PackedGames(flat_games, "cpu", include_targets=True)

    p_games, p_lens, p_offs, header = games_io.load_packed_index(packed_dir)
    assert header["packed"] is True
    got_packed = _PackedGames.from_packed_dir(packed_dir, p_games, p_lens, p_offs, device="cpu")

    assert len(p_games) == len(flat_games)
    np.testing.assert_array_equal(got_packed.lengths_np, ref_packed.lengths_np)
    np.testing.assert_array_equal(got_packed.offsets_np, ref_packed.offsets_np)
    np.testing.assert_array_equal(got_packed.ys_np, ref_packed.ys_np)
    np.testing.assert_array_equal(got_packed.champ_np, ref_packed.champ_np)
    np.testing.assert_array_equal(got_packed.static_cont_np, ref_packed.static_cont_np)
    np.testing.assert_array_equal(got_packed.items_np, ref_packed.items_np)
    np.testing.assert_array_equal(got_packed.player_dyn_np, ref_packed.player_dyn_np)
    np.testing.assert_array_equal(got_packed.side_dyn_np, ref_packed.side_dyn_np)
    np.testing.assert_array_equal(got_packed.aux_np, ref_packed.aux_np)
    for gi in range(len(flat_games)):
        np.testing.assert_array_equal(got_packed.reconstruct_game_x(gi), flat_games[gi].x)


def test_draft_value_interaction_skew_parity_and_device_cache():
    """Skew-symmetric Value.interaction must match naive einsum and clear cache on _apply."""
    from rift_ml.draft.model import Value

    torch.manual_seed(31)
    kits = torch.randn(12, 8)
    kits[0] = 0.0
    model = Value(kits, profile=(2, 6), rank=4).eval()
    with torch.no_grad():
        for p in model.parameters():
            p.normal_(0.0, 0.2)
    board = torch.tensor(
        [
            [1, 2, 0, 4, 5, 6, 7, 8, 0, 10],
            [3, 0, 5, 2, 1, 9, 8, 0, 6, 4],
            [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
        ],
        dtype=torch.long,
    )
    with torch.no_grad():
        fast = model.interaction(board)
        # Reference naive computation using original formulas
        ally, counter, lane, prof, af, cf, lf, pt, pc_m = model._build_eval_tables()
        r = torch.arange(5)
        b, red = board[:, :5], board[:, 5:]
        a_b, a_r = ally[b, r], ally[red, r]
        c_b, c_r = counter[b, r], counter[red, r]
        l_b, l_r = lane[b, r], lane[red, r]
        p_b, p_r = prof[b].sum(1), prof[red].sum(1)
        mask = torch.ones((5, 5), dtype=torch.bool)
        mask.fill_diagonal_(False)
        ally_b = torch.einsum("bik,kl,bjl->bij", a_b, af, a_b)[:, mask].sum(1) * 0.5
        ally_r = torch.einsum("bik,kl,bjl->bij", a_r, af, a_r)[:, mask].sum(1) * 0.5
        cross = (
            torch.einsum("bik,kl,bjl->b", c_b, cf, c_r)
            - torch.einsum("bik,kl,bjl->b", c_r, cf, c_b)
        ) * 0.5
        lane_term = (
            torch.einsum("bik,ikl,bil->b", l_b, lf, l_r)
            - torch.einsum("bik,ikl,bil->b", l_r, lf, l_b)
        ) * 0.5
        team_b = torch.einsum("bi,ij,bj->b", p_b, pt, p_b)
        team_r = torch.einsum("bi,ij,bj->b", p_r, pt, p_r)
        prof_cross = (
            torch.einsum("bi,ij,bj->b", p_b, pc_m, p_r)
            - torch.einsum("bi,ij,bj->b", p_r, pc_m, p_b)
        ) * 0.5
        ref = (ally_b - ally_r) + cross + lane_term + (team_b - team_r) + prof_cross
    torch.testing.assert_close(fast, ref, rtol=1e-5, atol=1e-6)
    assert model._eval_cache is not None
    model.cpu()
    assert model._eval_cache is None


def test_ratings_performance_batch_matches_single_and_validates_role():
    """Ratings.performance_batch must match Ratings.performance() and reject invalid roles."""
    # Exercise scoring independently of fitting, with a different median for each row.
    class Median:
        def predict(self, x, *, num_threads):
            return x[:, -1]  # pregame_prob

    models = {metric: Median() for metric in PILLARS.values()}
    grids = {
        f"{role}/{metric}": (10 + role, np.linspace(-1, 1, 101))
        for role in range(5) for metric in PILLARS.values()
    }
    model = Ratings(models, grids, [])
    rows = [
        dict(champion=i + 1, role=i % 5, patch=1624, rank=1500, matchup=20,
             pregame_prob=0.1 + i * 0.05,
             **{metric: j * 0.2 for j, metric in enumerate(PILLARS.values())})
        for i in range(15)
    ]
    assert model.performance_batch(rows) == [model.performance(row) for row in rows]
    with pytest.raises(KeyError):
        model.performance_batch([dict(rows[0], role=9)])


def test_packed_games_compact_fp16_apply_roles_sync():
    """_PackedGames(compact_fp16=True) must keep static_cont synchronized after apply_roles."""
    from rift_ml.world_model.features import INDEX, SHARES

    rng = np.random.default_rng(41)
    games = []
    for i in range(24):
        t = int(rng.integers(3, 6))
        x = np.zeros((t, 10, len(FIELDS)), dtype=np.float32)
        x[:, :, 2] = rng.integers(1, 15, size=(1, 10))
        x[1:, :, 1] = 1.0
        shares = rng.random((10, 5), dtype=np.float32)
        shares /= shares.sum(axis=1, keepdims=True)
        x[:, :, SHARES] = shares[None, :, :]
        x[:, :, INDEX["has_history"]] = 1.0
        match = {
            "match_id": f"CF{i}",
            "creation_ms": 1_700_000_000_000 + i * 3_600_000,
            "end_ms": 1_700_000_000_000 + i * 3_600_000 + 1_800_000,
            "blue_win": int(i % 2),
            "champions": [int(c) for c in x[0, :, 2]],
        }
        games.append(Game(match, list(range(t - 1)), x))

    prior = fit_role_prior(games[:16])
    packed = _PackedGames(games, "cpu", include_targets=True, compact_fp16=True)
    packed.apply_roles(games, prior)
    np.testing.assert_allclose(
        packed.static_cont.float().numpy(),
        packed.static_cont_np.astype(np.float32),
        rtol=0,
        atol=0,
    )


def test_fit_transfer_cuda_no_deadlock_and_matches_cpu(monkeypatch):
    """_fit_transfer_cuda must not deadlock on _GPU_LOCK and must match CPU fit_transfer."""
    from scipy.special import expit
    from rift_ml.choices import gpu_solve, transfer

    # Redirect torch.device("cuda") -> CPU so the exact CUDA code path & _GPU_LOCK run without a GPU.
    orig_device = torch.device
    monkeypatch.setattr(
        torch, "device", lambda d: orig_device("cpu") if str(d) == "cuda" else orig_device(d)
    )

    # Verify _GPU_LOCK is NOT held during CPU-side eigh/nnls. One slot makes a held lock visible.
    monkeypatch.setattr(gpu_solve, "_GPU_LOCK", threading.Lock())
    orig_eigh = np.linalg.eigh
    lock_held_in_eigh = []

    def checked_eigh(a):
        acquired = gpu_solve._GPU_LOCK.acquire(blocking=False)
        if acquired:
            gpu_solve._GPU_LOCK.release()
        lock_held_in_eigh.append(not acquired)
        return orig_eigh(a)

    monkeypatch.setattr(np.linalg, "eigh", checked_eigh)

    rng = np.random.default_rng(53)
    n, p = 300, 18
    x = rng.normal(size=(n, p))
    ctrl = rng.normal(size=(n, 4))
    z0 = rng.normal(scale=0.3, size=n)
    y = (rng.random(n) < expit(z0 + 0.15 * x[:, 0] - 0.1 * x[:, 1])).astype(float)
    w = rng.uniform(0.5, 1.5, size=n)
    cells = [(int(i % 12), (int(i % 3),)) for i in range(n)]

    cuda_fit = transfer._fit_transfer_cuda(x, y, z0, cells, ctrl, w, (6, 12), True, None)
    assert lock_held_in_eigh == [False]
    # Ensure _GPU_LOCK is released after completion.
    assert gpu_solve._GPU_LOCK.acquire(blocking=False)
    gpu_solve._GPU_LOCK.release()

    monkeypatch.setenv("RIFT_ML_C3_GPU", "0")
    cpu_fit = transfer.fit_transfer(x, y, z0, cells, controls=ctrl, weight=w, splits=(6, 12))
    np.testing.assert_allclose(cuda_fit.block_tau, cpu_fit.block_tau, rtol=1e-4, atol=1e-5)
    np.testing.assert_allclose(cuda_fit.tau, cpu_fit.tau, rtol=1e-4, atol=1e-5)
    np.testing.assert_allclose(cuda_fit.weights, cpu_fit.weights, rtol=1e-3, atol=1e-4)
    np.testing.assert_allclose(cuda_fit.intercept, cpu_fit.intercept, rtol=1e-3, atol=1e-4)


def test_fit_role_prior_vectorized_parity_and_draft_ordered_table():
    """Vectorized fit_role_prior and draft._ordered_table must match reference implementations."""
    from collections import defaultdict
    import pyarrow as pa
    from rift_ml.contracts.soloq_schema import ROLES
    from rift_ml.draft.model import _ordered_table, ordered
    from rift_ml.world_model.features import (
        ROLE_PRIOR_BUCKET_MS,
        ROLE_PRIOR_DECIMALS,
        SHARES,
    )

    rng = np.random.default_rng(71)
    games = []
    for i in range(40):
        x = np.zeros((2, 10, len(FIELDS)), dtype=np.float32)
        shares = rng.random((10, 5), dtype=np.float32)
        shares[rng.random(10) < 0.2] = 0.0
        x[:, :, SHARES] = shares[None, :, :]
        champs = rng.integers(1, 12, size=10).tolist()
        match = {
            "match_id": f"R{i}",
            "creation_ms": 1_700_000_000_000 + int(rng.integers(0, 5)) * ROLE_PRIOR_BUCKET_MS + i * 1000,
            "end_ms": 1_700_000_000_000 + i * 1000 + 100,
            "blue_win": int(i % 2),
            "champions": champs,
        }
        games.append(Game(match, [0], x))

    got = fit_role_prior(games)
    daily = defaultdict(dict)
    for g in sorted(games, key=lambda gm: gm.match["creation_ms"]):
        day = int(g.match["creation_ms"]) // ROLE_PRIOR_BUCKET_MS
        for c, sh in zip(g.match["champions"], g.x[0, :, SHARES], strict=True):
            if sh.any():
                d = daily[str(int(c))]
                d[day] = d.get(day, 0) + sh.astype(np.float64)
    expected = {}
    for c in sorted(daily, key=int):
        ds = sorted(daily[c])
        totals = np.cumsum([daily[c][d] for d in ds], axis=0)
        expected[c] = {"days": ds, "counts": np.round(totals, ROLE_PRIOR_DECIMALS).tolist()}
    assert got["champions"] == expected

    # Draft _ordered_table parity
    draft_rows = []
    for i in range(25):
        blue_r = list(ROLES)
        red_r = list(ROLES)
        rng.shuffle(blue_r)
        rng.shuffle(red_r)
        draft_rows.append({
            "champions": rng.integers(1, 50, size=10).tolist(),
            "roles": blue_r + red_r,
        })
    tbl = pa.Table.from_pylist(draft_rows)
    np.testing.assert_array_equal(_ordered_table(tbl), np.array([ordered(r) for r in draft_rows]))


def _world_corpus(n, seed=3):
    """Synthetic games with a learnable gold lead, role votes and distinct lobby days."""
    from rift_ml.world_model.features import INDEX, SHARES, derive

    rng = np.random.default_rng(seed)
    data = {
        "training_end_ms": np.array(-1),
        "champions_ids": np.arange(12),
        "champions": rng.normal(size=(1, 12, 8)).astype(np.float32),
        "items_ids": np.arange(4),
        "items": rng.normal(size=(1, 4, 8)).astype(np.float32),
    }
    day = 86_400_000
    games = []
    for i in range(n):
        t = int(rng.integers(4, 12))
        x = np.zeros((t, 10, len(FIELDS)), dtype=np.float32)
        x[:, :, 0] = np.arange(t, dtype=np.float32)[:, None]
        x[1:, :, 1] = 1
        champions = rng.permutation(np.arange(1, 12))[:10]
        x[:, :, 2] = champions
        x[1:, :, 3:9] = rng.integers(0, 4, size=(t - 1, 10, 6))
        lead = rng.normal()
        x[1:, :5, INDEX["total_gold"]] = 1 + lead * np.arange(1, t)[:, None] / 20
        x[1:, 5:, INDEX["total_gold"]] = 1
        x[:, :, SHARES] = rng.dirichlet(np.ones(5), size=10).astype(np.float32)
        derive(x, out=x)
        start = i * day // 4
        match = {
            "match_id": f"M{i}", "creation_ms": start, "end_ms": start + 1000,
            "blue_win": int(rng.random() < 1 / (1 + np.exp(-3 * lead))),
            "champions": champions.tolist(),
        }
        games.append(Game(match, list(range(t - 1)), x))
    return games, data


def test_fit_scores_held_out_games_with_past_roles_only():
    """Scoring held-out games inside fit() must equal fitting first and scoring afterwards."""
    from rift_ml.world_model.train import fit

    games, data = _world_corpus(160)
    past, future = np.arange(120), np.arange(125, 160)
    config = dict(d=16, layers=4, epochs=1, batch_size=16, trees=8, game_indices=past)
    separate, joint = (_PackedGames(games, "cpu", include_targets=True) for _ in range(2))

    ref = fit(games, data, packed_all=separate, **config)
    separate.apply_roles(games, ref.role_prior, future)
    got = fit(games, data, packed_all=joint, held_out=future, **config)

    assert ref.held_out_neural is None
    assert got.role_prior == ref.role_prior
    np.testing.assert_array_equal(joint.static_cont_np, separate.static_cont_np)
    assert got.trees.model_to_string() == ref.trees.model_to_string()
    for a, b in zip(got.neural.parameters(), ref.neural.parameters(), strict=True):
        assert torch.equal(a, b)
    assert got.calibrator == ref.calibrator
    p_ref = separate.probability_packed(future, ref, device="cpu")
    p_got = joint.probability_packed(future, got, device="cpu", neural=got.held_out_neural)
    assert [len(p) for p in p_got] == [len(games[i].x) for i in future]
    for a, b in zip(p_got, p_ref, strict=True):
        np.testing.assert_array_equal(a, b)
    # Kept logits of other games are not reused, even when the number of frames is the same.
    for other in (future[:-1], future[::-1]):
        kept = joint.probability_packed(other, got, device="cpu", neural=got.held_out_neural)
        for a, b in zip(kept, joint.probability_packed(other, got, device="cpu"), strict=True):
            np.testing.assert_array_equal(a, b)
    joint.stop_warming()


def _warm_threads():
    return [t for t in threading.enumerate() if t.name.startswith("warm_")]


def _mapped_rows(tmp_path):
    path = tmp_path / "rows.f32"
    np.arange(4000, dtype=np.float32).tofile(path)
    return path, np.memmap(path, dtype=np.float32, mode="r", shape=(1000, 4))


def test_row_warmer_reads_only_mapped_rows_and_ends_by_itself(tmp_path, monkeypatch):
    from rift_ml.world_model import train

    path, rows = _mapped_rows(tmp_path)
    monkeypatch.setattr(train._RowWarmer, "BLOCK", 256)
    monkeypatch.setattr(train, "_memory_headroom", lambda: 2**30)
    seen = []
    read = train._RowWarmer._read
    monkeypatch.setattr(
        train._RowWarmer, "_read", lambda self, *b: (seen.append(b[1:]), read(self, *b))[1]
    )
    warmer = train._RowWarmer([rows, np.zeros((5, 4))], [(10, 100)])
    assert warmer.join(timeout=10)
    assert not _warm_threads()
    warmer.close()
    warmer.close()
    assert min(o for o, _ in seen) == 160 and sum(n for _, n in seen) == 90 * 16

    # No room for the pages: do nothing rather than read them twice.
    monkeypatch.setattr(train, "_memory_headroom", lambda: 1000)
    assert not train._RowWarmer([rows], [(0, 1000)])._threads
    # A vanished file must not break the fit; the mapped read reports real faults.
    monkeypatch.setattr(train, "_memory_headroom", lambda: 2**30)
    path.unlink()
    warmer = train._RowWarmer([rows], [(0, 1000)])
    assert warmer.join(timeout=10)
    warmer.close()


def test_row_warmer_holds_few_blocks_and_stops_early(tmp_path, monkeypatch):
    from rift_ml.world_model import train

    _, rows = _mapped_rows(tmp_path)
    monkeypatch.setattr(train._RowWarmer, "BLOCK", 16)
    monkeypatch.setattr(train, "_memory_headroom", lambda: 2**30)
    started, go = [], threading.Event()
    monkeypatch.setattr(
        train._RowWarmer, "_read", lambda self, *b: (started.append(b), go.wait(10))[1]
    )
    warmer = train._RowWarmer([rows], [(0, 1000)], workers=2)
    threading.Timer(0.2, go.set).start()
    warmer._stop.set()
    warmer.close()
    assert len(started) <= 2 and not _warm_threads()


def test_memory_headroom_respects_container_limits(tmp_path, monkeypatch):
    from rift_ml.world_model import train

    def group(folder, limit, used, inactive, names=("memory.max", "memory.current", "inactive_file")):
        folder.mkdir(parents=True, exist_ok=True)
        (folder / names[0]).write_text(f"{limit}\n")
        (folder / names[1]).write_text(f"{used}\n")
        (folder / "memory.stat").write_text(f"anon 1\n{names[2]} {inactive}\n")

    member = tmp_path / "cgroup"
    v2 = tmp_path / "v2"
    group(v2 / "a", 1000, 700, 50)
    group(v2 / "a" / "b", "max", 10, 0)
    member.write_text("0::/a/b\n")
    assert train._cgroup_headroom(v2, member) == 350  # the parent's limit binds
    group(v2 / "a" / "b", 100, 90, 5)
    assert train._cgroup_headroom(v2, member) == 15
    v1 = tmp_path / "v1"
    group(v1 / "memory", 500, 100, 20, ("memory.limit_in_bytes", "memory.usage_in_bytes", "total_inactive_file"))
    member.write_text("5:cpu:/x\n4:memory:/docker/unseen\n")
    assert train._cgroup_headroom(v1, member) == 420
    assert train._cgroup_headroom(tmp_path / "none", member) is None
    assert train._cgroup_headroom(v1, tmp_path / "missing") is None

    monkeypatch.setattr(train, "_mem_available_bytes", lambda: 400)
    monkeypatch.setattr(train, "_cgroup_headroom", lambda: 15)
    assert train._memory_headroom() == 15
    monkeypatch.setattr(train, "_cgroup_headroom", lambda: None)
    assert train._memory_headroom() == 400


def test_first_failure_ends_both_sides():
    from rift_ml.world_model.train import _Beside

    # The background work fails: the body sees that error at its next step, not at the end.
    def broken(side):
        side.ready()
        raise ValueError("trees failed")

    steps = 0
    with pytest.raises(ValueError, match="trees failed"):
        with _Beside(broken) as side:
            side.wait_ready()
            for steps in range(1000):
                side.check()
                time.sleep(0.01)
    assert steps < 900

    # The body fails: the background work stops at its next tick, and the body's error is reported.
    ticks = []

    def endless(side):
        side.ready()
        while True:
            side.tick()
            ticks.append(1)
            time.sleep(0.01)

    with pytest.raises(RuntimeError, match="scoring failed"):
        with _Beside(endless) as side:
            side.wait_ready()
            raise RuntimeError("scoring failed")
    assert side._done.is_set() and len(ticks) < 900

    # Both fail: the first one wins, the second stays attached.
    with pytest.raises(ValueError, match="trees failed") as caught:
        with _Beside(broken) as side:
            assert side._done.wait(10)
            raise RuntimeError("scoring failed later")
    assert isinstance(caught.value.__cause__, RuntimeError)

    # A failure before the rows are ready must not leave the body waiting.
    with pytest.raises(ZeroDivisionError):
        with _Beside(lambda side: 1 / 0) as side:
            side.wait_ready()

    with _Beside(lambda side: 7) as side:
        assert side.result() == 7


def test_failure_does_not_wait_for_stuck_background_work(monkeypatch):
    from rift_ml.world_model.train import _Beside

    monkeypatch.setattr(_Beside, "GRACE", 0.2)
    release = threading.Event()
    start = time.monotonic()
    try:
        with pytest.raises(RuntimeError, match="scoring failed"):
            with _Beside(lambda side: release.wait(30)):
                raise RuntimeError("scoring failed")
        assert time.monotonic() - start < 10
    finally:
        release.set()


@pytest.mark.parametrize("neural_fails", [False, True])
def test_only_accepted_trees_are_timed(neural_fails, monkeypatch):
    """Trees that finish after the fit has failed must not appear in the timing report."""
    from bench.train_to_client import Clock
    from rift_ml.world_model import train

    games, data = _world_corpus(160)
    packed = _PackedGames(games, "cpu", include_targets=True)
    clock = object.__new__(Clock)
    clock.start, clock.report = time.monotonic(), {"details": []}
    release, sides = threading.Event(), []

    class Beside(train._Beside):
        GRACE = 0.2

        def __enter__(self):
            sides.append(self)
            return super().__enter__()

    def trees(*args, beside, **kwargs):
        beside.ready()
        if neural_fails:
            release.wait(30)  # ignores the stop signal, then finishes normally
        return None

    def neural(*args, **kwargs):
        if neural_fails:
            raise RuntimeError("neural failed")
        return torch.nn.Linear(1, 1)

    def logits(indices, *args, **kwargs):
        return np.random.default_rng(0).normal(size=int(packed.lengths_np[indices].sum()))

    monkeypatch.setattr(train, "_Beside", Beside)
    monkeypatch.setattr(train, "train_trees", trees)
    monkeypatch.setattr(train, "train_neural", neural)
    monkeypatch.setattr(train, "OVERLAP_GAMES", 1)
    monkeypatch.setattr(train.torch.cuda, "is_available", lambda: True)
    monkeypatch.setattr(train.torch.cuda, "empty_cache", lambda: None)
    monkeypatch.setattr(packed, "slice", lambda *a, **k: None)
    monkeypatch.setattr(packed, "neural_neutral_packed", logits)
    monkeypatch.setattr(packed, "tree_neutral_packed", logits)

    def run():
        return train.fit(games, data, packed_all=packed, game_indices=np.arange(120), epochs=1, trees=1, device="cuda")

    with clock.measure_accepted(train, "trees_accepted", "C2 tree fit"):
        if neural_fails:
            with pytest.raises(RuntimeError, match="neural failed"):
                run()
            release.set()
            assert sides[0]._done.wait(10)
            assert clock.report["details"] == []
        else:
            run()
            assert [d["name"] for d in clock.report["details"]] == ["C2 tree fit"]
    assert len(sides) == 1  # the overlapping branch ran


@pytest.mark.parametrize("fails", [None, "neural", "trees", "scoring", "validation"])
def test_fit_stops_reading_ahead_and_reports_the_failure(fails, monkeypatch):
    """Runs fit() with both models replaced by stand-ins: nothing is trained here."""
    from rift_ml.world_model import train

    games, data = _world_corpus(160)
    packed = _PackedGames(games, "cpu", include_targets=True)
    stops = []
    monkeypatch.setattr(packed, "stop_warming", lambda: stops.append(1))
    monkeypatch.setattr(packed, "warm", lambda *groups: None)

    def raising(name, value):
        def run(*args, **kwargs):
            if fails == name:
                raise RuntimeError(name)
            return value
        return run

    def logits(indices, *args, **kwargs):
        if fails == "scoring":
            raise RuntimeError("scoring")
        out = np.random.default_rng(0).normal(size=int(packed.lengths_np[indices].sum()))
        return out * np.nan if fails == "validation" else out

    monkeypatch.setattr(train, "train_neural", raising("neural", torch.nn.Linear(1, 1)))
    monkeypatch.setattr(train, "train_trees", raising("trees", None))
    monkeypatch.setattr(packed, "neural_neutral_packed", logits)
    monkeypatch.setattr(packed, "tree_neutral_packed", logits)
    config = dict(packed_all=packed, game_indices=np.arange(120), epochs=1, trees=1)
    if fails is None:
        train.fit(games, data, held_out=np.arange(125, 160), **config)
        assert not stops  # the caller still scores these games
        train.fit(games, data, **config)
        assert stops
    else:
        expected = (ValueError, "Non-finite") if fails == "validation" else (RuntimeError, fails)
        with pytest.raises(expected[0], match=expected[1]):
            train.fit(games, data, held_out=np.arange(125, 160), **config)
        assert stops


@pytest.mark.parametrize("order", [[0, 1, 2, 3], [1, 0], [2, 3, 0, 1], [0, 2, 1], [1, 2], [0, 2], [3]])
def test_gpu_tree_rows_follow_the_requested_order(order, monkeypatch):
    """Rows, static features and results must belong to the same game in any order of games."""
    from types import SimpleNamespace

    from rift_ml.world_model import train

    games, _ = _world_corpus(4)
    packed = _PackedGames(games, "cpu", include_targets=True)
    packed.cont_dtype = torch.float32
    # NumPy stands in for the GPU and a row's own content for its tree score.
    monkeypatch.setattr(train, "torch", SimpleNamespace(
        device=lambda _name: SimpleNamespace(type="cuda"),
        cuda=SimpleNamespace(is_available=lambda: True),
        from_numpy=lambda a: SimpleNamespace(to=lambda _target: a),
        float32=torch.float32,
    ))

    def rows_both(game, champ, static, items, player, side):
        score = player.reshape(len(game), -1).sum(1, dtype=np.float64) + 1000.0 * champ[game, 0]
        return score, np.zeros(len(game))

    monkeypatch.setattr(
        train, "_get_fast_tree_eval", lambda *_: SimpleNamespace(predict_rows_both=rows_both)
    )
    expected = np.concatenate([
        packed.player_dyn_np[o : o + n].reshape(n, -1).sum(1, dtype=np.float64) + 1000.0 * packed.champ_np[g, 0]
        for g in order for o, n in [(int(packed.offsets_np[g]), int(packed.lengths_np[g]))]
    ]) * 0.5
    np.testing.assert_allclose(packed.tree_neutral_packed(order, None, device="cuda"), expected)


def test_kept_logits_are_only_used_for_their_own_fit(monkeypatch):
    from types import SimpleNamespace

    from rift_ml.world_model.train import _ScoredLogits

    games, _ = _world_corpus(6)
    # Same number of frames everywhere, so a length check cannot tell the games apart.
    games = [Game(g.match, g.frame_idx[:3], g.x[:4]) for g in games]
    packed, other = (_PackedGames(games, "cpu", include_targets=True) for _ in range(2))
    model, second = torch.nn.Linear(1, 1), torch.nn.Linear(1, 1)
    for store in (packed, other):
        monkeypatch.setattr(store, "neural_neutral_packed", lambda idx, *a, **k: "fresh")
        monkeypatch.setattr(store, "tree_neutral_packed", lambda *a, **k: "tree")

    def used(store, net, idx):
        return store.neutral_columns_packed(idx, SimpleNamespace(neural=net), device="cpu", neural=kept)[0]

    kept = _ScoredLogits(packed, model, [0, 1, 2], "kept")
    assert used(packed, model, [0, 1, 2]) == "kept"
    assert used(packed, model, [1, 0, 2]) == "fresh"
    assert used(packed, model, [3, 4, 5]) == "fresh"
    assert used(packed, second, [0, 1, 2]) == "fresh"
    assert used(other, model, [0, 1, 2]) == "fresh"
    packed.apply_roles(games, fit_role_prior(games[:3]))
    assert used(packed, model, [0, 1, 2]) == "fresh"


def test_tree_boosting_ticks_and_can_be_stopped(monkeypatch):
    """The stop signal reaches LightGBM after a tree; lgb.train is replaced, nothing is trained."""
    from types import SimpleNamespace

    from rift_ml.world_model import train

    ran = []

    def fake(params, *args, callbacks, num_boost_round, **kwargs):
        for k in range(num_boost_round):
            ran.append(k)
            callbacks[0](SimpleNamespace(iteration=k))

    monkeypatch.setattr(train.lgb, "train", fake)
    monkeypatch.setattr(train, "tree_sets", lambda *a, **k: (None, None, 100))
    with pytest.raises(RuntimeError, match="scoring failed"):
        with train._Beside(lambda side: train.train_trees(None, None, None, 10**9, beside=side)) as side:
            side.wait_ready()
            while not ran:
                side.check()
                time.sleep(0.01)
            raise RuntimeError("scoring failed")
    assert side._done.is_set() and side._error is None


@pytest.mark.skipif(not torch.cuda.is_available(), reason="needs a GPU")
def test_scoring_from_gpu_rows_is_bit_identical():
    """Scoring from the shared GPU rows must give the logits of the float32 store, roles included."""
    from rift_ml.world_model.model import World

    games, data = _world_corpus(300)
    packed = _PackedGames(games, "cpu", include_targets=True)
    if packed.cont_dtype != torch.float32:
        pytest.skip("needs a float32 store")
    packed.apply_roles(games, fit_role_prior(games[:100]))
    model = World(data, len(FIELDS), d=32, layers=4).cuda()
    idx = np.random.default_rng(1).permutation(300)
    ref = packed.neural_neutral_packed(idx, model, device="cuda")
    assert packed._ensure_gpu_mirror() is not None
    np.testing.assert_array_equal(packed.neural_neutral_packed(idx, model, device="cuda"), ref)


def test_c1_backbone_single_patch_matches_bmm():
    """Single-patch fast path in Backbone.forward must match torch.bmm."""
    rng = np.random.default_rng(13)
    data = {
        "patches": np.array(["16.24"]),
        "champions_ids": np.array([0, 1, 2, 3]),
        "champions_raw": rng.normal(size=(1, 4, 10)).astype(np.float32),
        "items_ids": np.array([0, 100, 101, 102, 103]),
        "items_raw": rng.normal(size=(1, 5, 8)).astype(np.float32),
        "runes_ids": np.array([0, 1, 2]),
        "shards_ids": np.array([0, 1, 2]),
        "spells_ids": np.array([0, 1, 2]),
    }
    data["items_raw"][:, 0, :] = 0.0
    model = Backbone(data, d=16).eval()
    patch = torch.zeros(5, dtype=torch.long)
    champ = torch.tensor([1, 2, 3, 1, 2], dtype=torch.long)
    role = torch.tensor([0, 1, 2, 3, 4], dtype=torch.long)
    with torch.no_grad():
        c, _, items_fast, *_ = model(patch, champ, role)
        query = c + model.role(role) + model.patch(patch)
        items_ref = torch.bmm(model.encode("items")[patch], query.unsqueeze(-1)).squeeze(-1)
        items_ref = items_ref.masked_fill(~model.available[patch], -1e9)
    torch.testing.assert_close(items_fast, items_ref, rtol=1e-6, atol=1e-6)


def test_packed_slice_oversized_returns_zero_copy_cpu_view(monkeypatch):
    """When a split exceeds GPU VRAM headroom, slice() must return a zero-copy CPU view."""
    games, _ = _world_corpus(8)
    packed = _PackedGames(games, "cpu", include_targets=True)
    monkeypatch.setattr(torch.cuda, "is_available", lambda: True)
    monkeypatch.setattr(torch.cuda, "mem_get_info", lambda: (1024, 1024))
    sub = packed.slice([1, 3, 5], device="cuda", include_targets=True)
    assert sub.device == "cpu"
    assert not sub.on_gpu
    assert sub.items_np is packed.items_np
    assert sub.player_dyn_np is packed.player_dyn_np
    assert sub.side_dyn_np is packed.side_dyn_np
    np.testing.assert_array_equal(sub.offsets_np, packed.offsets_np[[1, 3, 5]])
    for k, gi in enumerate((1, 3, 5)):
        np.testing.assert_array_equal(sub.reconstruct_game_x(k), packed.reconstruct_game_x(gi))


def test_fit_transfer_gram_cache_prefix_and_zero_selection_parity():
    """Prefix gram_cache reuse (114 -> 42 -> 6) and zero-selection short-circuit must match uncached fits."""
    from scipy.special import expit
    from rift_ml.choices.estimator import logistic
    from rift_ml.choices.transfer import ActionFeatures, fit_transfer

    rng = np.random.default_rng(71)
    n = 600
    c = rng.normal(size=(n, 6))
    a = rng.normal(size=(n, 6))
    ctx = rng.normal(size=(n, 12))
    ctrl = rng.normal(size=(n, 5))
    z0 = rng.normal(scale=0.2, size=n)
    y = (rng.random(n) < expit(z0 + 0.15 * a[:, 0])).astype(float)
    w = rng.uniform(0.5, 1.5, size=n)
    cells = rng.integers(0, 25, size=n, dtype=np.int64)

    n_mean, n_sd = ctrl.mean(0), np.maximum(ctrl.std(0), 1e-8)
    nuis = (ctrl - n_mean) / n_sd
    des0 = np.column_stack((np.ones(n), nuis))
    b0 = logistic(des0, y, z0, weight=w, need_hessian=False)[0]
    nuis_cache_4 = (n_mean, n_sd, nuis, z0 + des0 @ b0)
    nuis_cache_5 = (*nuis_cache_4, b0)

    af_full = ActionFeatures(c, a, ctx)
    af_kit = ActionFeatures(c, a, np.zeros((n, 0)))

    # Uncached reference
    ref_full = fit_transfer(af_full, y, z0, cells, ctrl, w, (6, 42, 114), need_hessian=False, nuisance_cache=nuis_cache_4)
    ref_kit = fit_transfer(af_kit, y, z0, cells, ctrl, w, (6, 42), need_hessian=False, nuisance_cache=nuis_cache_4)
    ref_opt = fit_transfer(a, y, z0, cells, ctrl, w, (), need_hessian=False, nuisance_cache=nuis_cache_4)

    # Cached prefix reuse + zero-selection short-circuit
    gcache = {}
    got_full = fit_transfer(af_full, y, z0, cells, ctrl, w, (6, 42, 114), need_hessian=False, nuisance_cache=nuis_cache_5, gram_cache=gcache)
    got_kit = fit_transfer(af_kit, y, z0, cells, ctrl, w, (6, 42), need_hessian=False, nuisance_cache=nuis_cache_5, gram_cache=gcache)
    got_opt = fit_transfer(a, y, z0, cells, ctrl, w, (), need_hessian=False, nuisance_cache=nuis_cache_5, gram_cache=gcache)

    for ref, got in ((ref_full, got_full), (ref_kit, got_kit), (ref_opt, got_opt)):
        np.testing.assert_allclose(got.weights, ref.weights, rtol=1e-10, atol=1e-10)
        np.testing.assert_allclose(got.block_tau, ref.block_tau, rtol=1e-10, atol=1e-10)
        np.testing.assert_allclose(got.tau, ref.tau, rtol=1e-10, atol=1e-10)
        np.testing.assert_allclose(got.intercept, ref.intercept, rtol=1e-10, atol=1e-10)
        np.testing.assert_allclose(got.nuisance_beta, ref.nuisance_beta, rtol=1e-10, atol=1e-10)
