"""Regression tests for the P0/P1 ML audit fixes (C2 blend, form, patches, slim events, C3 scale)."""

import json
import os
import shutil
import subprocess
from collections import defaultdict
from pathlib import Path

import lightgbm as lgb
import numpy as np
import orjson
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
import torch
from rift_ml.contracts.manifest import MODEL_SLOTS, write_manifest
from rift_ml.lake.ddragon import UnsupportedPatch
from rift_ml.lake.timeline import RAW_EVENT_TYPES, LiveState, event_json, state_before
from rift_ml.world_model import features as F
from rift_ml.world_model import games_io
from rift_ml.world_model.model import OUTPUTS, World
from rift_ml.world_model.runtime import Runtime, calibrate, fit_blend, tree_width

ROOT = (
    Path(subprocess.check_output(["git", "rev-parse", "--git-common-dir"], text=True).strip())
    .resolve()
    .parent
)
ARTIFACTS = ROOT / ".agents/artifacts"
LAKE = Path(os.getenv("RIFT_SMOKE_DIR", ARTIFACTS / "ml-lake-smoke"))
C1 = ARTIFACTS / "models-full/c1_entities"
DDRAGON = Path(os.getenv("RIFT_DATA_DIR", ROOT / "data")) / "raw/ddragon"

needs_lake = pytest.mark.skipif(not (LAKE / "events.parquet").exists(), reason="no smoke lake")
needs_c1 = pytest.mark.skipif(not (C1 / "manifest.json").exists(), reason="no retained C1")


def sample(rng, length):
    x = rng.normal(size=(length, 10, len(F.FIELDS))).astype(np.float32)
    x[:, :, 0] = np.arange(length)[:, None] / 2
    x[:, :, 1] = np.arange(length)[:, None] > 0
    x[:, :, 2] = rng.integers(0, 8, (length, 10))
    x[:, :, 3:9] = rng.integers(0, 6, (length, 10, 6))
    return x


def synthetic_data(rng):
    return {
        "champions": rng.normal(size=(1, 8, 4)).astype(np.float32),
        "items": rng.normal(size=(1, 6, 4)).astype(np.float32),
    }


def blended_runtime(seed=0, blend=None):
    torch.manual_seed(seed)
    rng = np.random.default_rng(seed)
    neural = World(synthetic_data(rng), len(F.FIELDS), d=32, layers=4).eval()
    x = sample(rng, 60)
    trees = lgb.train(
        {"objective": "binary", "verbosity": -1, "num_leaves": 7, "min_data_in_leaf": 5},
        lgb.Dataset(F.tree_features(x), label=rng.integers(0, 2, len(x))),
        num_boost_round=15,
    )
    calibrator = {
        "bounds": [3.0, 2.0],
        "intercept": [0.1, 0.3],
        "slope": [1.0, 0.2, 0.05, 0.01],
        "blend": blend or {"neural": 0.7, "tree": 1.3},
    }
    return Runtime(neural, trees, calibrator)


# C2 P0-1: independent trees and a held-out blend -------------------------------------------


def test_fit_blend_recovers_held_out_weights():
    rng = np.random.default_rng(0)
    parts = rng.normal(size=(200_000, 2))
    y = (rng.random(len(parts)) < 1 / (1 + np.exp(-(0.2 + 0.6 * parts[:, 0] + 1.4 * parts[:, 1]))))
    blend = fit_blend(parts, y.astype(float))
    assert set(blend) == {"neural", "tree"}
    assert blend["neural"] == pytest.approx(0.6, abs=0.03)
    assert blend["tree"] == pytest.approx(1.4, abs=0.03)
    # A useless learner gets (near) zero weight and weights stay non-negative.
    noise = np.column_stack([parts[:, 0], -rng.normal(size=len(parts))])
    weak = fit_blend(noise, (rng.random(len(parts)) < 1 / (1 + np.exp(-parts[:, 0]))).astype(float))
    assert weak["tree"] < 0.02 and weak["neural"] > 0.9


def test_pregame_calibrator_isolates_minute_zero_from_ingame_polynomial(tmp_path):
    torch.set_num_threads(1)
    runtime = blended_runtime(seed=5)
    runtime.calibrator["pregame_blend"] = {"neural": 0.2, "tree": 0.9}
    runtime.calibrator["pregame"] = {"intercept": 0.05, "slope": 0.8}
    rng = np.random.default_rng(7)
    x = sample(rng, 6)
    p = runtime.probability(x)
    p_many = runtime.probability_many([x])[0]
    np.testing.assert_allclose(p, p_many, atol=1e-6)
    # Row 0 uses pregame_blend + pregame calibrator, not the in-game polynomial.
    n0, t0 = runtime.neutral_parts_many([x])[0]
    z0 = 0.2 * n0[0] + 0.9 * t0[0]
    expected_p0 = 1.0 / (1.0 + np.exp(-(0.05 + 0.8 * z0)))
    assert p[0] == pytest.approx(expected_p0, abs=1e-6)
    # Antisymmetry holds at row 0 and in-game rows.
    np.testing.assert_allclose(runtime.probability(x, blue=False), 1 - runtime.probability(F.swap(x)), atol=1e-5)
    restored = runtime.export(tmp_path / "c2_pg", x, {})
    np.testing.assert_allclose(restored.probability(x), p, atol=1e-4)


def test_blended_runtime_is_consistent_and_round_trips(tmp_path):
    torch.set_num_threads(1)
    runtime = blended_runtime()
    rng = np.random.default_rng(1)
    xs = [sample(rng, n) for n in (1, 7, 30, 4)]
    blend = runtime.calibrator["blend"]
    for x, z, (neural, trees) in zip(
        xs, runtime.neutral_many(xs, device="cpu", batch=3), runtime.neutral_parts_many(xs)
    ):
        np.testing.assert_allclose(z, runtime.neutral(x), atol=1e-5, rtol=0)
        np.testing.assert_allclose(z, blend["neural"] * neural + blend["tree"] * trees, atol=1e-6)
        # The trees read rows only: no Transformer heads among their features.
        d = F.derive(x)
        pair = np.stack([d, F.swap(d)])
        direct = runtime.trees.predict(F.tree_features(pair), raw_score=True).reshape(2, -1)
        np.testing.assert_allclose(trees, (direct[0] - direct[1]) / 2, atol=1e-6)
    assert runtime.trees.num_feature() == tree_width(heads=False)
    restored = runtime.export(tmp_path / "c2_world", xs[2], {})
    saved = json.loads((tmp_path / "c2_world/calibrator.json").read_text())
    assert saved["blend"] == blend and set(saved) == {"bounds", "intercept", "slope", "blend"}
    for x in xs:
        np.testing.assert_allclose(restored.probability(x), runtime.probability(x), atol=1e-4)
        np.testing.assert_allclose(
            restored.probability(x, blue=False), 1 - restored.probability(F.swap(x)), atol=1e-5
        )


def test_legacy_residual_checkpoints_still_load_and_widths_are_checked(tmp_path):
    runtime = blended_runtime(2)
    restored = runtime.export(tmp_path / "blend", sample(np.random.default_rng(3), 5), {})
    assert restored.blend is not None
    # Without a blend the calibrator is a legacy residual one: trees must read the heads too.
    legacy = tmp_path / "blend"
    cal = json.loads((legacy / "calibrator.json").read_text())
    cal.pop("blend")
    (legacy / "calibrator.json").write_text(json.dumps(cal))
    write_manifest(legacy, "c2_world")
    with pytest.raises(ValueError, match="features"):
        Runtime.load(legacy)
    rng = np.random.default_rng(4)
    x = sample(rng, 40)
    heads = rng.normal(size=(len(x), len(OUTPUTS))).astype(np.float32)
    residual = lgb.train(
        {"objective": "binary", "verbosity": -1, "num_leaves": 7, "min_data_in_leaf": 5},
        lgb.Dataset(F.tree_features(x, heads), label=rng.integers(0, 2, len(x))),
        num_boost_round=5,
    )
    residual.save_model(str(legacy / "c2_trees.lgb"))
    write_manifest(legacy, "c2_world")
    old = Runtime.load(legacy)
    assert old.blend is None and old.trees.num_feature() == tree_width(heads=True)
    pair = np.stack([F.derive(x), F.swap(F.derive(x))])
    out = old.outputs(pair)
    expected = out[..., 0] + old.trees.predict(
        F.tree_features(pair, out.reshape(-1, out.shape[-1])), raw_score=True
    ).reshape(2, -1)
    np.testing.assert_allclose(old.residual(pair, out), expected, atol=1e-6)


def test_independent_trees_learn_past_the_residual_floor():
    """The independent tree model is fit on rows alone and keeps boosting on a real signal."""
    from rift_ml.world_model.train import train_trees

    rng = np.random.default_rng(5)

    def games(n, offset):
        out = []
        for i in range(n):
            x = np.zeros((12, 10, len(F.FIELDS)), np.float32)
            x[:, :, 0] = np.arange(12)[:, None]
            x[1:, :, 1] = 1
            lead = rng.normal()
            x[1:, :5, F.INDEX["total_gold"]] = lead * np.arange(1, 12)[:, None] / 10
            win = rng.random() < 1 / (1 + np.exp(-3 * lead))
            out.append(F.Game({"blue_win": win, "creation_ms": offset + i}, list(range(11)), x))
        return out

    booster = train_trees(games(300, 0), games(100, 10_000), rng, 200)
    assert booster.num_feature() == tree_width(heads=False)
    assert booster.num_trees() > 30


def test_aux_loss_skips_batches_without_known_targets():
    """Games shorter than the gold horizon have no known delta; the loss must stay finite."""
    from rift_ml.world_model.train import HORIZON, train_neural

    torch.manual_seed(0)
    rng = np.random.default_rng(0)
    data = synthetic_data(rng)
    short = [
        F.Game({"blue_win": i % 2, "creation_ms": i}, list(range(HORIZON - 2)), sample(rng, HORIZON - 1))
        for i in range(8)
    ]
    model = train_neural(short[:6], short[6:], data, rng, 32, 4, 1, 3, "cpu")
    assert all(torch.isfinite(p).all() for p in model.parameters())


def test_calibrator_is_scale_free_at_millions_of_frames():
    rng = np.random.default_rng(0)
    n = 2_000_000
    minute = rng.integers(0, 40, n).astype(np.float64)
    z = rng.normal(size=n) * 1.5
    y = (rng.random(n) < 1 / (1 + np.exp(-(0.05 + 0.8 * z)))).astype(float)
    cal = calibrate(z, minute, y)
    assert cal["slope"][0] == pytest.approx(0.8, abs=0.03)
    assert cal["intercept"][0] == pytest.approx(0.05, abs=0.03)
    # The same optimum as the summed objective: duplicating rows changes nothing.
    small = calibrate(z[:200_000], minute[:200_000], y[:200_000])
    double = calibrate(*(np.tile(v[:200_000], 2) for v in (z, minute, y)))
    np.testing.assert_allclose(small["slope"], double["slope"], atol=0.02)


# C2 P1-4/P1-5: form encoding and train/serve parity ----------------------------------------


def form_row(**overrides):
    row = {
        "form_games_30d": 3,
        "form_wins_30d": 2,
        "form_champ_games_30d": 1,
        "form_champ_wins_30d": 1,
        "form_days_since_champ": 2.0,
        "form_hours_since_last": 0.5,
        "form_streak": 2,
        "form_session_losses": 0,
        "form_residual": 0.1,
        "form_rating": 0.2,
        "form_rated_games": 3,
        "form_last_end_ms": 1000,
    }
    return row | overrides


def test_no_previous_game_has_no_form():
    new = form_row(
        form_games_30d=0, form_wins_30d=0, form_champ_games_30d=0, form_champ_wins_30d=0,
        form_days_since_champ=-1.0, form_hours_since_last=-1.0, form_streak=0, form_rated_games=0,
        form_residual=0.0, form_rating=0.0, form_last_end_ms=None,
    )
    zeros = [0.0] * len(F.FORM_FIELDS)
    assert F.form_vector(new, 5000, 0.6) == zeros == F.form_vector({}, 5000, 0.6)
    recent = F.form_vector(form_row(), 5000, 0.6)
    assert recent[F.FORM_FIELDS.index("has_form")] == 1.0
    hours = recent[F.FORM_FIELDS.index("form_hours_since_last")]
    assert hours == pytest.approx(np.log1p(0.5) / 5)
    with pytest.raises(ValueError):
        F.form_vector(form_row(form_hours_since_last=-1.0), 5000, 0.6)


@needs_lake
@needs_c1
def test_serving_encode_matches_training_form():
    from rift_ml import entities
    from rift_ml.ratings.review import load_match

    data = entities.load(C1)
    games = F._read_games_legacy(LAKE, data)
    column = F.INDEX["has_form"]
    game = max(games, key=lambda g: g.x[0, :, column].sum())
    assert game.x[0, :, column].sum() > 0, "smoke lake needs a returning player"
    match, frames, events, history = load_match(LAKE, game.match["match_id"])
    frames = [f for f in frames if not f["is_terminal_partial"]]
    assert not F.has_form(history)
    form = F.match_form(LAKE, match["match_id"])
    served = F.encode(match, frames, history, data, events=events, form=form)
    np.testing.assert_array_equal(served.x, game.x)
    # The previous serving path (no form) silently dropped every form feature.
    skewed = F.encode(match, frames, history, data, events=events)
    assert not skewed.x[..., column].any()


def copy_lake(target, edit_matches=None):
    target.mkdir()
    for name in ("matches", "history", "frames", "events"):
        if name == "matches" and edit_matches:
            pq.write_table(edit_matches(pq.read_table(LAKE / "matches.parquet")), target / "matches.parquet")
        else:
            shutil.copy(LAKE / f"{name}.parquet", target / f"{name}.parquet")
    return target


@needs_lake
@needs_c1
def test_unknown_patch_matches_are_skipped_and_counted(tmp_path, monkeypatch):
    from rift_ml import entities

    data = entities.load(C1)
    timeline = set(pq.read_table(LAKE / "frames.parquet", columns=["match_id"])["match_id"].to_pylist())
    target = sorted(timeline)[0]

    def edit(table):
        rows = table.to_pylist()
        for r in rows:
            if r["match_id"] == target:
                r["patch"] = "16.99"
        return pa.Table.from_pylist(rows, schema=table.schema)

    lake = copy_lake(tmp_path / "lake", edit)
    assert F.unknown_patches(lake, data) == {"16.99": 1}
    # Native-only fits reject a missing patch. Automatic dispatch can fall
    # back to the reader that skips and counts those matches.
    if F.native.binary("ml-encode") is not None:
        monkeypatch.setenv("RIFT_ML_READ_GAMES", "native")
        with pytest.raises(UnsupportedPatch, match="16.99"):
            F.read_games(lake, data)
    monkeypatch.delenv("RIFT_ML_READ_GAMES", raising=False)
    full = F._read_games_legacy(LAKE, data)
    for reader in (F._read_games_legacy, games_io.read_games_columnar, F.read_games):
        games = reader(lake, data)
        assert games.skipped_patches == {"16.99": 1}, reader.__name__
        assert [g.match["match_id"] for g in games] == [
            g.match["match_id"] for g in full if g.match["match_id"] != target
        ]
    match = next(r for r in pq.read_table(lake / "matches.parquet").to_pylist() if r["match_id"] == target)
    with pytest.raises(UnsupportedPatch, match="16.99"):
        F.encode(match, [], [], data)


# C5 P0-3: slim events ------------------------------------------------------------------------


@needs_lake
def test_typed_columns_rebuild_every_live_state_field():
    events = pq.read_table(LAKE / "events.parquet").to_pylist()
    by_match = defaultdict(list)
    for e in events:
        by_match[e["match_id"]].append(e)
    checked = 0
    for rows in list(by_match.values())[:40]:
        rows.sort(key=lambda e: (e["timestamp_ms"], e["event_idx"]))
        end = rows[-1]["timestamp_ms"] + 1
        slim = [dict(r, raw_json=None) for r in rows]
        assert state_before(slim, end) == state_before(rows, end)
        live = LiveState()
        for r in slim:
            live.apply(event_json(r))
        checked += any(r["event_type"] in RAW_EVENT_TYPES for r in rows)
    assert checked
    with pytest.raises(ValueError, match="raw_json"):
        event_json({"match_id": "m", "event_idx": 3, "raw_json": None})
    # A payload missing its Riot keys falls back too, instead of KeyError: 'timestamp'.
    row = dict(rows[0], raw_json=orjson.dumps({}))
    assert event_json(row)["timestamp"] == rows[0]["timestamp_ms"]


@needs_lake
def test_slim_c3_events_keep_objective_payloads():
    from rift_ml.choices.extract import EVENT_COLUMNS, _iter_groups

    kept = defaultdict(lambda: [0, 0])
    for _, segments in _iter_groups(LAKE / "events.parquet", EVENT_COLUMNS, filter_events=True):
        for seg in segments:
            for kind, raw in zip(seg["event_type"], seg["raw_json"]):
                kept[kind][raw is not None] += 1
    assert kept["BUILDING_KILL"][1] and not kept["BUILDING_KILL"][0]
    assert kept["ELITE_MONSTER_KILL"][1] and not kept["ELITE_MONSTER_KILL"][0]
    assert kept["CHAMPION_KILL"][1] and not kept["ITEM_PURCHASED"][1]


# C3 numerical and scale guards ---------------------------------------------------------------


def test_transfer_eigen_cutoff_is_relative():
    from rift_ml.choices.transfer import fit_transfer

    rng = np.random.default_rng(0)
    n = 4000
    x = rng.normal(size=(n, 8))
    cells = rng.integers(0, 30, n)
    z0 = np.zeros(n)
    win = (rng.random(n) < 1 / (1 + np.exp(-(x[:, 0] * 0.8 + 0.3 * (cells % 3 - 1))))).astype(float)
    base = fit_transfer(x, win, z0, cells, splits=(4,))
    # Tiny case weights shrink every Gram eigenvalue below an absolute 1e-10 floor.
    tiny = fit_transfer(x, win, z0, cells, weight=np.full(n, 1e-4), splits=(4,))
    assert base.selected.any()
    np.testing.assert_array_equal(tiny.selected, base.selected)


def test_logistic_refuses_a_stalled_line_search(monkeypatch):
    from rift_ml.choices import estimator

    rng = np.random.default_rng(0)
    x = np.column_stack([np.ones(500), rng.normal(size=(500, 2))])
    y = (rng.random(500) < 1 / (1 + np.exp(-x[:, 1]))).astype(float)
    beta, _, _ = estimator.logistic(x, y)
    assert abs(beta[1] - 1) < 0.4
    # After the starting loss, every trial point scores worse (as when rounding swamps the
    # decrease), so halving runs out at beta = 0, far from the optimum.
    real, calls = np.logaddexp, []

    def worse(a, b):
        calls.append(1)
        return real(a, b) + (len(calls) > 1)

    monkeypatch.setattr(estimator.np, "logaddexp", worse)
    with pytest.raises(ValueError, match="stalled"):
        estimator.logistic(x, y)


def test_clustered_meat_matches_grouped_sums():
    from rift_ml.choices import serve

    rng = np.random.default_rng(0)

    class Row:
        def __init__(self, match, player):
            self.match, self.player, self.weight = match, player, rng.random() + 0.5

    rows = [Row(f"m{rng.integers(40)}", f"p{rng.integers(25)}") for _ in range(600)]
    z = np.column_stack([np.ones(len(rows)), rng.normal(size=(len(rows), 4))])
    h = z.T @ z + np.eye(5)
    residual = rng.normal(size=len(rows))
    got = serve.covariance(z, h, residual, rows, 3)
    weight = np.array([r.weight for r in rows])
    influence = np.linalg.solve(h, (z.T * (weight * residual))).T[:, 1:4]

    def meat(keys):
        groups = defaultdict(lambda: np.zeros(3))
        for key, row in zip(keys, influence):
            groups[key] += row
        m = np.stack(list(groups.values()))
        return m.T @ m * len(groups) / (len(groups) - 1)

    expected = (
        meat(r.match for r in rows)
        + meat(r.player for r in rows)
        - meat((r.match, r.player) for r in rows)
    )
    np.testing.assert_allclose(got, expected, rtol=1e-10, atol=1e-12)


def test_cell_index_matches_full_scan():
    from rift_ml.choices.runes import CellIndex, matchup_effect, matchup_prior

    rng = np.random.default_rng(0)
    cells = {
        (int(c), "MIDDLE", int(o)): (float(rng.normal() / 20), float(rng.random() / 100 + 1e-4))
        for c, o in rng.integers(0, 12, (90, 2))
        if c != o
    }
    index = CellIndex(cells)
    for c in range(13):
        for o in range(13):
            for role in ("MIDDLE", "TOP"):
                assert matchup_prior(cells, c, role, o, index=index) == matchup_prior(cells, c, role, o)
                assert matchup_effect(cells, c, role, o, index=index) == matchup_effect(cells, c, role, o)


# Serving export and locked picks -------------------------------------------------------------


def slot(root, name, files):
    directory = root / name
    directory.mkdir(parents=True)
    for file, body in files.items():
        (directory / file).write_text(json.dumps(body))
    return write_manifest(directory, name)


def test_export_requires_every_slot_and_matching_entities(tmp_path):
    from rift_ml.lake.pro import RULES_VERSION
    from rift_ml.serve.export import export

    coach, pro = tmp_path / "coach", tmp_path / "pro"
    c1 = slot(coach, "c1_entities", {"metadata.json": {"patches": ["16.24"]}})
    slot(coach, "c2_world", {"metadata.json": {"entities": c1}})
    for name in ("c3_choices", "c4_draft", "c5_ratings"):
        slot(coach, name, {"model.json": {}})
    for name in ("p1_state_space", "p2_rapm", "p3_pro_draft", "p4_style"):
        slot(pro, name, {"model.json": {"rulesVersion": RULES_VERSION}})
    with pytest.raises(FileNotFoundError, match="p1_state_space"):
        export(coach, tmp_path / "a")
    assert not (tmp_path / "a").exists()
    partial = export(coach, tmp_path / "b", allow_partial=True)
    assert partial["missing"] == [s for s in MODEL_SLOTS if s.startswith("p")]
    full = export(coach, tmp_path / "c", pro_models=pro)
    assert set(full["slots"]) == set(MODEL_SLOTS) and not full["missing"]
    assert full["slots"]["p2_rapm"]["source"] == str(pro / "p2_rapm")
    # Pro checkpoints from older rules, or from before the version existed.
    for old in ({}, {"rulesVersion": RULES_VERSION - 1}):
        (pro / "p4_style/model.json").write_text(json.dumps(old))
        write_manifest(pro / "p4_style", "p4_style")
        with pytest.raises(ValueError, match="Pro rules"):
            export(coach, tmp_path / "old", pro_models=pro)
        assert not (tmp_path / "old").exists()
    (pro / "p4_style/model.json").write_text(json.dumps({"rulesVersion": RULES_VERSION}))
    write_manifest(pro / "p4_style", "p4_style")
    # A slot in both roots is ambiguous.
    slot(pro, "c4_draft", {"model.json": {}})
    with pytest.raises(ValueError, match="more than one root"):
        export(coach, tmp_path / "d", pro_models=pro)
    shutil.rmtree(pro / "c4_draft")
    # C2 trained on another C1 checkpoint.
    (coach / "c2_world/metadata.json").write_text(json.dumps({"entities": {"sha256": {}}}))
    write_manifest(coach / "c2_world", "c2_world")
    with pytest.raises(ValueError, match="entities"):
        export(coach, tmp_path / "e", pro_models=pro)
    with pytest.raises(ValueError, match="catalog-out"):
        export(coach, tmp_path / "f", pro_models=pro, ddragon=tmp_path)


@pytest.mark.skipif(not (DDRAGON / "versions.json").exists() and not DDRAGON.exists(), reason="no ddragon")
def test_export_writes_the_kit_catalog(tmp_path):
    from rift_ml.lake.catalog_export import patch_dirs
    from rift_ml.serve.export import export

    coach = tmp_path / "coach"
    slot(coach, "c4_draft", {"model.json": {}})
    dirs = patch_dirs(DDRAGON)
    if not dirs:
        pytest.skip("no ddragon patches")
    report = export(
        coach, tmp_path / "out", slots=("c4_draft",), ddragon=DDRAGON, catalog_out=tmp_path / "kits"
    )
    assert report["catalog"]["patches"] == [d.name for d in dirs]
    assert json.loads((tmp_path / "kits/index.json").read_text())["patches"] == report["catalog"]["patches"]


@needs_lake
@needs_c1
def test_locked_pick_without_c3_cell_keeps_the_draft(tmp_path, monkeypatch):
    from rift_ml.choices.serve import ChoiceModel
    from rift_ml.draft.model import fit, kit_matrix
    from rift_ml.lake.ddragon import load_kit_catalog
    from rift_ml.serve import app as serve_app

    from test_c4_c5_serve import board, request

    torch.set_num_threads(1)
    rows = pq.read_table(LAKE / "matches.parquet").to_pylist()
    model, _ = fit(rows, kit_matrix(load_kit_catalog(DDRAGON)))
    model.export(tmp_path / "c4_draft")
    shutil.copytree(C1, tmp_path / "c1_entities")
    ChoiceModel({}, {}).export(tmp_path / "c3_choices")
    app = serve_app.create_app(tmp_path, LAKE, DDRAGON)
    body = board()
    body["patch"] = rows[0]["patch"]
    body["blue"][0] = {"championId": 98}
    status, result = request(app, "coach/draft/recommend", body)
    assert status == 200, result
    # The draft schema keeps postLock nullable: a C3 miss leaves it null.
    assert result["postLock"] is None and "ranking" in result
    # A setup cell missing one slot is a miss too.
    monkeypatch.setattr(serve_app, "evaluate", lambda *a: {"modelBest": {"runes": [1] * 6}})
    app = serve_app.create_app(tmp_path, LAKE, DDRAGON)
    status, result = request(app, "coach/draft/recommend", body)
    assert status == 200 and result["postLock"] is None
