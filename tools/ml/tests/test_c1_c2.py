import json
import os
import subprocess
import sys
import time
from pathlib import Path

import numpy as np
import pyarrow.parquet as pq
import pytest
import torch
from rift_ml import entities
from rift_ml.contracts.manifest import verify_manifest
from rift_ml.contracts.metrics import assert_side_swap_consistency
from rift_ml.world_model import (
    Runtime,
    fit,
    gold_and_objective_values,
    oof_predict,
    scaling_curves,
    simulate_counterfactual,
)
from rift_ml.world_model.features import HISTORY, mask_history, read_games, swap
from rift_ml.world_model.runtime import session
from rift_ml.world_model.train import split

ROOT = (
    Path(subprocess.check_output(["git", "rev-parse", "--git-common-dir"], text=True).strip())
    .resolve()
    .parent
)
LAKE = Path(os.getenv("RIFT_SMOKE_DIR", ROOT / ".agents/artifacts/ml-lake-smoke"))
DDRAGON = Path(os.getenv("RIFT_DATA_DIR", ROOT / "data")) / "raw/ddragon"
ML = Path(__file__).resolve().parents[1]


@pytest.fixture(scope="module")
def prepared(tmp_path_factory):
    torch.set_num_threads(1)
    directory = tmp_path_factory.mktemp("models")
    rows = list(entities.examples(LAKE))
    catalog = entities.catalog(DDRAGON, {r["patch"] for r in rows})
    training = sorted(rows, key=lambda r: r["end_ms"])[: len(rows) // 2]
    entities.pretrain(training, catalog, epochs=1).export(directory / "c1_entities")
    return directory, rows, catalog, entities.load(directory / "c1_entities")


def test_outcome_free(prepared):
    directory, rows, catalog, data = prepared
    assert "blue_win" not in entities.MATCH_COLUMNS
    assert all("blue_win" not in row for row in rows)
    with pytest.raises(ValueError, match="Outcome"):
        entities.pretrain([dict(rows[0], blue_win=True)], catalog)
    verify_manifest(directory / "c1_entities", "c1_entities")
    ort = session(directory / "c1_entities/c1_entities.onnx")
    inputs = {k: np.array([1]) for k in ("patch", "champion", "role")}
    np.testing.assert_allclose(ort.run(None, inputs)[0][0], data["champions"][1, 1], atol=1e-5)
    assert len(entities.analogs(data, rows[0]["patch"], rows[0]["champion"])) == 5
    folds = entities.evaluate_cold_start(rows, catalog, epochs=1)
    assert len(folds) == 5 and sum(f["n"] for f in folds) == len(rows)
    assert [c for f in folds for c in f["hidden"]] == catalog["champions_ids"][1:].tolist()
    assert all(np.isfinite(f["loss"]["items"]) for f in folds)


@pytest.fixture(scope="module")
def world(prepared):
    directory, _, _, data = prepared
    train, test = split(read_games(LAKE, data), 0.9)
    runtime = fit(train, data, epochs=5, trees=500)
    restored = runtime.export(directory / "c2_world", test[0].x, {})
    verify_manifest(directory / "c2_world", "c2_world")
    return runtime, restored, test, data


def test_causal_parity_and_latency(world):
    runtime, restored, test, _ = world
    for g in test:
        x = g.x
        np.testing.assert_allclose(
            runtime.logits(x[None]), restored.logits(x[None]), rtol=0, atol=1e-4
        )
        later = x.copy()
        t = len(x) // 2
        later[t + 1 :, :, 10:] += 3
        for model in (runtime, restored):
            np.testing.assert_array_equal(
                model.probability(x)[: t + 1], model.probability(later)[: t + 1]
            )
        assert_side_swap_consistency(
            restored.probability(x), restored.probability(swap(x), blue=False)
        )
    assert abs(restored.calibrator["intercept"][0]) > 1e-5
    # Both ONNX and LightGBM run single-threaded. Track scheduling delays separately.
    wall = time.perf_counter()
    cpu = time.thread_time()
    for g in test:
        restored.predict({"players": g.x})
    latency = (time.thread_time() - cpu) / len(test)
    elapsed = (time.perf_counter() - wall) / len(test)
    print("seconds per match", {"cpu": latency, "wall": elapsed})
    assert latency < 0.020


def test_history_and_interventions(world):
    _, model, test, data = world
    g = max(test, key=lambda g: g.x[0, :5, HISTORY:].sum())
    allies = mask_history(g.x, np.arange(10) < 5)
    assert allies[:, :5, HISTORY:].any() and not allies[:, 5:, HISTORY:].any()
    pred = model.predict({"players": allies})
    assert abs(pred["champion_only"][0] - pred["with_history"][0]) > 1e-8
    c = entities.analogs(data, g.match["patch"], g.match["champions"][0], 1)[0][0]
    unchanged = simulate_counterfactual(model, g, data, 0, 0, g.match["champions"][0])
    np.testing.assert_array_equal(unchanged["observed"], unchanged["simulated"])
    for args in ({"new_id": c}, {"new_id": 1038, "item_slot": 1}):
        sim = simulate_counterfactual(model, g, data, 0, 3, **args)
        assert sim["is_simulation"]
        np.testing.assert_array_equal(sim["observed"][:3], sim["simulated"][:3])
        assert np.any(sim["observed"][3:] != sim["simulated"][3:])
    assert len(scaling_curves(model, g, data, 0, [c])) == 3
    values = gold_and_objective_values(model, g, 3)
    assert len(values["gold"]) == 5 and "baron" in values["objectives"]


def test_oof(prepared):
    directory, *_ = prepared
    path = oof_predict(LAKE, DDRAGON, directory, n_splits=2, c1_epochs=1, d=32, trees=10, epochs=1)
    table = pq.read_table(path)
    keys = list(zip(table["match_id"].to_pylist(), table["frame_idx"].to_pylist()))
    assert len(keys) == len(set(keys)) and set(table["fold"].to_pylist()) == {0, 1}


def test_colab(prepared):
    directory, *_ = prepared
    assert json.loads((ML / "colab/train_c2_world.ipynb").read_text())["nbformat"] == 4
    subprocess.run(
        [
            sys.executable,
            ML / "rift_ml/world_model/train_colab.py",
            "--smoke",
            "--lake",
            LAKE,
            "--entities",
            directory / "c1_entities",
            "--output",
            directory / "colab",
        ],
        check=True,
    )
    Runtime.load(directory / "colab")


def test_pregame_roles_and_packed_prefixes(world):
    from rift_ml.ratings.review import load_match
    from rift_ml.world_model.features import INDEX, ROLE_COLUMNS, encode

    _, model, test, data = world
    match, frames, _, history = load_match(LAKE, test[0].match["match_id"])
    x = encode(match, frames, history, data, model.role_prior).x
    for roles in (match["roles"][::-1], ["invalid"] * 10):
        changed = encode(dict(match, roles=roles), frames, history, data, model.role_prior).x
        np.testing.assert_array_equal(x, changed)
        for key, p in model.predict({"players": x}).items():
            np.testing.assert_array_equal(p, model.predict({"players": changed})[key])
    for start in (0, 5):
        np.testing.assert_array_equal(
            x[:, start : start + 5, ROLE_COLUMNS].sum(1), np.ones((len(x), 5))
        )
    for row in history:
        assert x[0, row["player_slot"], INDEX["win_rate"]] == pytest.approx(
            (row["wins"] + 5) / (row["games"] + 10)
        )
    lengths = [0, 2, len(x) - 1, 2]
    states = x[lengths].copy()
    states[:, 2, INDEX["total_gold"]] += np.arange(len(states))
    packed = model.branch_probabilities(x, states, lengths)
    np.testing.assert_allclose(packed[: len(x)], model.probability(x), atol=1e-6)
    for i, t in enumerate(lengths):
        prefix = np.concatenate((x[:t], states[i : i + 1]))
        assert packed[len(x) + i] == pytest.approx(model.probability(prefix)[-1], abs=1e-6)


def _smoke_match(mid=None):
    from rift_ml.ratings.review import load_match

    if mid is None:
        frames = pq.read_table(LAKE / "frames.parquet", columns=["match_id"])["match_id"]
        mid = max(set(frames.to_pylist()), key=frames.to_pylist().count)
    return load_match(LAKE, mid)


def test_structure_counters_agree():
    import orjson
    import pyarrow.compute as pc
    import pyarrow.dataset as ds
    from rift_ml.lake.timeline import (
        STRUCTURE_COLUMNS,
        STRUCTURE_EVENTS,
        structure_at,
        structure_codes,
        structure_timeline,
    )
    from rift_ml.world_model.features import structure_counts

    table = ds.dataset(LAKE / "events.parquet").to_table(
        columns=[*STRUCTURE_COLUMNS, "raw_json"],
        filter=pc.field("event_type").isin(list(STRUCTURE_EVENTS)),
    )
    vectorized = structure_codes(table)
    by_match = {}
    for row in table.to_pylist():
        by_match.setdefault(row["match_id"], []).append(row)
    assert vectorized and set(vectorized) <= set(by_match)
    nexus = dragons = plates = 0
    for mid, rows in by_match.items():
        times, codes = structure_timeline(rows)
        raw_times, raw_codes = structure_timeline([orjson.loads(r["raw_json"]) for r in rows])
        assert (times, codes) == (raw_times, raw_codes)
        got = vectorized.get(mid, (np.zeros(0), np.zeros(0)))
        assert sorted(zip(times, codes)) == sorted(zip(got[0].tolist(), got[1].tolist()))
        final = structure_at(times, codes, max(times, default=0))
        plates += sum(final[:6])
        nexus += sum(final[6:8])
        dragons += sum(final[8:])
        assert all(v <= 2 for v in final[6:8]) and all(v <= 15 for v in final[:6])
        stamps = sorted({0, *times, *(t + 1 for t in times), *(t + 180000 for t in times)})
        np.testing.assert_array_equal(
            structure_counts(got, stamps), [structure_at(times, codes, t) for t in stamps]
        )
    assert plates and nexus and dragons


def test_timeline_features_strictly_causal(world):
    from rift_ml.world_model.features import (
        DERIVED,
        EXTRA,
        INDEX,
        derive,
        encode,
    )

    runtime, model, _, data = world
    match, frames, events, history = _smoke_match()
    x = encode(match, frames, history, data, model.role_prior, events=events).x
    assert x[1:, :, INDEX["has_structure"]].all()
    cut = len(frames) // 2
    t_ms = frames[cut - 1]["timestamp_ms"]
    # Rewrite the future: extra plates, nexus kills, dragons and kills after the cut,
    # and every later frame's raw state.
    future = [dict(e) for e in events if e["timestamp_ms"] <= t_ms]
    for k, (kind, extra) in enumerate(
        [
            ("TURRET_PLATE_DESTROYED", {"team_id": 100, "lane_type": "TOP_LANE"}),
            (
                "BUILDING_KILL",
                {
                    "team_id": 200,
                    "lane_type": "MID_LANE",
                    "building_type": "TOWER_BUILDING",
                    "pos_x": 12611,
                    "pos_y": 13084,
                },
            ),
            ("ELITE_MONSTER_KILL", {"team_id": 100, "monster_subtype": "FIRE_DRAGON"}),
        ]
    ):
        future.append(dict(dict.fromkeys(events[0]), event_type=kind, timestamp_ms=t_ms + 1 + k,
                           event_idx=10**6 + k, **extra))
    later = []
    for f in frames:
        if f["timestamp_ms"] > t_ms:
            f = dict(f, total_gold=[g * 3 for g in f["total_gold"]], living=[False] * 10,
                     respawn_s=[40.0] * 10, items=[[3031] * 6] * 10,
                     baron_buff_s=[180.0, 0.0], dragon_count=[4, 0])
        later.append(f)
    changed = encode(match, later, history, data, model.role_prior, events=future).x
    np.testing.assert_array_equal(x[: cut + 1], changed[: cut + 1])
    assert np.any(x[cut + 1 :] != changed[cut + 1 :])
    for key in ("plates_lost0", "nexus_lost", "dragon_fire", "alive_own", "soul_own", "gold_diff"):
        assert np.any(x[cut + 1 :, :, INDEX[key]] != changed[cut + 1 :, :, INDEX[key]]), key
    for m in (runtime, model):
        np.testing.assert_array_equal(m.probability(x)[: cut + 1], m.probability(changed)[: cut + 1])
    # Derived columns are row-local: they commute with side swaps and recomputation is idempotent.
    np.testing.assert_array_equal(derive(swap(x)), swap(derive(x)))
    np.testing.assert_array_equal(derive(x), x)
    assert len(set(EXTRA) | set(DERIVED)) == len(EXTRA) + len(DERIVED)
    # Pregame rows carry no in-game state.
    assert not x[0, :, INDEX[EXTRA[0]] : INDEX[DERIVED[-1]] + 1].any()


def test_form_is_strictly_pregame():
    from rift_ml.lake.history import FormStream, form_rows
    from rift_ml.world_model.features import form_vector

    players = [str(i) for i in range(10)]
    champs = list(range(1, 11))

    def match(mid, start, end, blue_win):
        return {
            "match_id": mid,
            "creation_ms": start,
            "end_ms": end,
            "puuids": players,
            "champions": champs,
            "blue_win": blue_win,
        }

    day = 86400000
    games = [match("a", 0, 1000, True), match("b", 500, 2000, False), match("c", 3000, 4000, True),
             match("d", 30 * day + 2500, 30 * day + 4000, True)]
    rows = form_rows(games)
    # "a" ends after "b" starts, so b sees no form; c sees both.
    assert rows["b"][0]["form_games_30d"] == 0
    assert rows["c"][0]["form_games_30d"] == 2 and rows["c"][0]["form_streak"] == -1
    assert rows["c"][5]["form_streak"] == 1 and rows["c"][0]["form_session_losses"] == 1
    assert rows["c"][0]["form_hours_since_last"] == pytest.approx(1000 / 3600000)
    # The 30-day window drops a and b but keeps c.
    assert rows["d"][0]["form_games_30d"] == 1 and rows["d"][0]["form_session_losses"] == 0
    flipped = form_rows(games[:3] + [dict(games[3], blue_win=False)])
    for mid in "abc":
        assert rows[mid] == flipped[mid]
    stream = FormStream()
    stream.observe("x", 5, 6, players, champs, True)
    with pytest.raises(ValueError, match="chronological"):
        stream.observe("y", 4, 5, players, champs, True)
    future = dict(rows["c"][0], form_last_end_ms=3000)
    with pytest.raises(ValueError, match="Future form"):
        form_vector(future, 3000, 0.5)
    assert form_vector({}, 0, 0.5) == [0.0] * len(form_vector(rows["c"][0], 3000, 0.5))


def test_lakes_without_new_sources(tmp_path, prepared):
    import shutil

    from rift_ml.world_model.features import FORM_FIELDS, INDEX
    from rift_ml.world_model.features import read_games as read

    _, _, _, data = prepared
    for name in ("matches", "history", "frames"):
        shutil.copy(LAKE / f"{name}.parquet", tmp_path / f"{name}.parquet")
    legacy = read(tmp_path, data, form=False)
    full = read(LAKE, data)
    assert len(legacy) == len(full)
    for a, b in zip(legacy, full):
        assert not a.x[..., INDEX["has_structure"]].any() and b.x[1:, :, INDEX["has_structure"]].all()
        assert not a.x[..., INDEX["has_form"]].any()
        assert not a.x[..., INDEX[FORM_FIELDS[-1]]].any()
        same = [i for i, k in enumerate(INDEX) if k.startswith(("item", "total_gold", "turret", "win_rate"))]
        np.testing.assert_array_equal(a.x[..., same], b.x[..., same])


def test_heads_antisymmetry_and_onnx_parity(world):
    from rift_ml.world_model.model import OUTPUTS
    from rift_ml.world_model.train import aux_targets

    runtime, restored, test, _ = world
    for g in test[:5]:
        pair = np.stack([g.x, swap(g.x)])
        heads = runtime.outputs(pair)
        assert heads.shape == (2, len(g.x), len(OUTPUTS))
        np.testing.assert_allclose(heads, restored.outputs(pair), rtol=0, atol=1e-4)
        for m in (runtime, restored):
            np.testing.assert_allclose(m.probability(g.x), 1 - m.probability(swap(g.x), blue=False),
                                       rtol=0, atol=1e-6)
            np.testing.assert_allclose(m.neutral(g.x), -m.neutral(swap(g.x)), rtol=0, atol=1e-6)
        targets = aux_targets(g.x)
        swapped = aux_targets(swap(g.x))
        np.testing.assert_allclose(targets[:, 0], -swapped[:, 0], equal_nan=True)
        np.testing.assert_array_equal(targets[:, 1], swapped[:, 1])
        assert np.isnan(targets[-5:, 0]).all() and np.isfinite(targets[:-5, 0]).all()


def test_structure_sidecar_matches_events(tmp_path):
    import shutil

    from rift_ml.world_model.features import read_structure, write_structure

    for name in ("matches", "history", "frames"):
        shutil.copy(LAKE / f"{name}.parquet", tmp_path / f"{name}.parquet")
    write_structure(LAKE, tmp_path / "structure.parquet")
    a, b = read_structure(LAKE), read_structure(tmp_path)
    assert a.keys() == b.keys() and a
    for mid in a:
        np.testing.assert_array_equal(a[mid][0], b[mid][0])
        np.testing.assert_array_equal(a[mid][1], b[mid][1])


def test_columnar_mmap_matches_in_memory_and_cleans_up(tmp_path, prepared):
    from rift_ml.world_model.games_io import read_games_columnar

    _, _, _, data = prepared
    in_mem = read_games_columnar(LAKE, data)
    mapped = read_games_columnar(LAKE, data, mmap_dir=tmp_path)
    assert list(tmp_path.iterdir()) == []
    assert len(mapped) == len(in_mem)
    for a, b in zip(in_mem, mapped, strict=True):
        assert a.match == b.match
        assert a.frame_idx == b.frame_idx
        assert isinstance(b.x, np.memmap)
        np.testing.assert_array_equal(a.x, b.x)
    rt = fit(mapped, data, d=16, layers=4, epochs=1, batch_size=8, trees=10, seed=42)
    assert np.isfinite(rt.probability(mapped[-1].x)).all()


def test_packed_games_and_fast_augment_parity(prepared):
    from rift_ml.world_model.features import (
        FORM_COLUMNS_X,
        STRUCTURE_COLUMNS_X,
        derive,
        drop_sources,
        mask_history,
    )
    from rift_ml.world_model.model import World
    from rift_ml.world_model.train import (
        _augment_tree_rows_inplace,
        _PackedGames,
        _validation_packed,
        aux_targets,
        validation,
    )

    _, _, _, data = prepared
    sample = read_games(LAKE, data)[:12]
    packed = _PackedGames(sample, device="cpu", include_targets=True)
    x_b, y_b, aux_b, vm, lens = packed.gather_batch(np.arange(len(sample)), "cpu")
    for pos, g in enumerate(sample):
        n = int(lens[pos])
        assert n == len(g.x)
        assert bool(vm[pos, :n].all()) and not bool(vm[pos, n:].any())
        np.testing.assert_array_equal(x_b[pos, :n].numpy(), g.x)
        np.testing.assert_allclose(aux_b[pos, :n].numpy(), aux_targets(g.x), equal_nan=True)
        assert float(y_b[pos, 0]) == g.y

    # Fast drop_sources must match full derive() bit-for-bit on derived game tensors.
    for g in sample[:4]:
        for s_drop in (False, True):
            for f_drop in (False, True):
                fast = drop_sources(g.x, s_drop, f_drop)
                ref = g.x.copy()
                if s_drop:
                    ref[..., STRUCTURE_COLUMNS_X] = 0
                if f_drop:
                    ref[..., FORM_COLUMNS_X] = 0
                if s_drop or f_drop:
                    ref = derive(ref, out=ref)
                np.testing.assert_array_equal(fast, ref)

        # In-place tree augmentation must match drop_sources(mask_history(...)).
        for known in (
            np.zeros(10),
            np.array([1, 1, 1, 1, 1, 0, 0, 0, 0, 0]),
            np.array([1, 0, 1, 0, 1, 1, 1, 1, 1, 1]),
            np.ones(10),
        ):
            for s_drop, f_drop in ((False, False), (True, True)):
                a = g.x.copy()
                _augment_tree_rows_inplace(a, known, s_drop, f_drop)
                ref = drop_sources(mask_history(g.x, known), s_drop, f_drop)
                np.testing.assert_array_equal(a, ref)

    # Packed validation matches eager validation, and forward_packed matches forward exactly.
    model = World(data, sample[0].x.shape[-1], d=16, layers=4).eval()
    assert abs(_validation_packed(model, packed, "cpu") - validation(model, sample, "cpu")) < 1e-6
    with torch.no_grad():
        p_inputs, _, _, _, _ = packed.gather_packed(np.arange(len(sample)), "cpu")
        out_dense = model(x_b)
        out_packed = model.forward_packed(*p_inputs)
        np.testing.assert_allclose(out_packed.numpy(), out_dense.numpy(), rtol=0, atol=1e-5)
        # Augmented gather_packed matches augmented gather_batch with the same generator seed.
        g1 = torch.Generator(device="cpu").manual_seed(123)
        g2 = torch.Generator(device="cpu").manual_seed(123)
        x_aug, y_aug, aux_aug, _, _ = packed.gather_batch(np.arange(len(sample)), "cpu", gen=g1)
        p_aug, y_paug, aux_paug, _, _ = packed.gather_packed(np.arange(len(sample)), "cpu", gen=g2)
        np.testing.assert_array_equal(y_aug.numpy(), y_paug.numpy())
        np.testing.assert_allclose(aux_aug.numpy(), aux_paug.numpy(), equal_nan=True)
        np.testing.assert_allclose(
            model.forward_packed(*p_aug).numpy(), model(x_aug).numpy(), rtol=0, atol=1e-5
        )

    # Verify slice(), reconstruct_game_x(), apply_roles(), and fit(..., packed_all=...).
    from rift_ml.world_model.features import assign_roles, fit_role_prior
    from rift_ml.world_model.train import fit as fit_world

    all_games = read_games(LAKE, data)
    master = _PackedGames(all_games, device="cpu", include_targets=True)
    prior = fit_role_prior(all_games[: len(all_games) // 2])
    master.apply_roles(all_games, prior)
    for gi in (0, len(all_games) // 2, len(all_games) - 1):
        ref = all_games[gi].x.copy()
        assign_roles(type("G", (), {"match": all_games[gi].match, "x": ref})(), prior)
        np.testing.assert_allclose(master.reconstruct_game_x(gi), ref, rtol=0, atol=1e-5)
    sub_idx = np.array([0, 2, 5, 6], dtype=np.int64)
    sliced = master.slice(sub_idx, device="cpu", include_targets=True)
    xs_sub, _, _, _, lens_sub = sliced.gather_batch(np.arange(len(sub_idx)), "cpu")
    for k, gi in enumerate(sub_idx):
        np.testing.assert_allclose(
            xs_sub[k, : int(lens_sub[k])].numpy(), master.reconstruct_game_x(int(gi)), rtol=0, atol=1e-5
        )
    rt = fit_world(
        all_games, data, d=16, layers=4, epochs=1, batch_size=16, trees=10,
        packed_all=master, game_indices=np.arange(len(all_games)),
    )
    assert np.isfinite(rt.probability(all_games[-1].x)).all()


def test_columnar_examples_match_each_training_window(prepared):
    _, rows, catalog, _ = prepared
    rows = [*rows, dict(rows[0], end_ms=rows[-1]["end_ms"] + 1,
                        items=[0, 999999, *rows[0]["items"]], runes=[0, 999999, *rows[0]["runes"]])]
    with pytest.raises(ValueError, match="Outcome"):
        entities.Examples.collect([dict(rows[0], blue_win=False)])
    cutoff = sorted(r["end_ms"] for r in rows)[len(rows) // 2]
    base = [r for r in rows if r["end_ms"] <= cutoff]
    table = entities.Examples.collect(iter(rows))
    early = table.through(cutoff)
    assert len(base) == len(early) and table.patches() == {r["patch"] for r in rows}
    expected = entities.pretrain(base, catalog, epochs=1).arrays()
    actual = entities.pretrain(early, catalog, epochs=1).arrays()
    assert actual.keys() == expected.keys()
    for key in actual:
        np.testing.assert_array_equal(actual[key], expected[key])
    # Score the entire sample with the earlier vocabulary, including unknown
    # runes, unavailable items, zeros and partially missing profiles.
    left = entities._pack_rows(rows, expected)
    right = entities._pack_rows(table, expected)
    for name in ("p", "c", "role", "target"):
        np.testing.assert_array_equal(left[name], right[name])
    for key in entities.CHOICES:
        np.testing.assert_array_equal(left["choices"][key], right["choices"][key])
    assert entities.evaluate_cold_start(early, catalog, epochs=1) == entities.evaluate_cold_start(base, catalog, epochs=1)


def test_packed_file_backed_slices_preserve_offsets_and_targets(prepared, tmp_path, monkeypatch):
    from rift_ml.world_model.train import _PackedGames, tree_dataset

    games = read_games(LAKE, prepared[-1])[:12]
    monkeypatch.setenv("RIFT_ML_MMAP_DIR", str(tmp_path))
    master = _PackedGames(games, include_targets=True)
    assert isinstance(master.player_dyn_np, np.memmap)
    indices = np.array([10, 4, 7, 0, 4])
    view = master.slice(indices)
    assert np.shares_memory(view.items_np, master.items_np)
    assert np.shares_memory(view.player_dyn_np, master.player_dyn_np)
    assert not np.shares_memory(view.static_cont_np, master.static_cont_np)
    again = view.slice([1, 2, 3])
    for i, original in enumerate(indices[1:4]):
        np.testing.assert_array_equal(again.reconstruct_game_x(i), games[original].x)
    for left, right in zip(again.gather_batch(np.arange(3), "cpu"),
                           master.gather_batch(indices[1:4], "cpu"), strict=True):
        np.testing.assert_array_equal(left, right)
    mapped = tree_dataset(games, np.random.default_rng(42), True)
    assert isinstance(mapped.data, np.memmap)
    monkeypatch.delenv("RIFT_ML_MMAP_DIR")
    ordinary = tree_dataset(games, np.random.default_rng(42), True)
    np.testing.assert_array_equal(mapped.data, ordinary.data)
    np.testing.assert_array_equal(mapped.label, ordinary.label)
    assert not list(tmp_path.iterdir())


def test_initial_fit_with_read_only_frames(prepared, tmp_path, monkeypatch):
    from rift_ml.coach_train import fit_primary
    from rift_ml.world_model.features import Game
    from rift_ml.world_model.train import _PackedGames, split_indices

    directory, rows, catalog, data = prepared
    games = read_games(LAKE, data)
    eager = [Game(g.match, g.frame_idx, g.x.copy()) for g in games]
    for g in games:
        g.x.flags.writeable = False
    monkeypatch.setenv("RIFT_ML_MMAP_DIR", str(tmp_path))
    c1 = directory / "c1_entities"
    left = fit_primary(eager, c1, tmp_path / "materialized")
    packed = _PackedGames(games, include_targets=True)
    right = fit_primary(games, c1, tmp_path / "shared", packed=packed)
    for result in (left, right):
        assert result.pop("p95Ms") > 0
    assert left == right
    assert verify_manifest(tmp_path / "materialized/c2_world") == verify_manifest(
        tmp_path / "shared/c2_world"
    )
    for i in np.concatenate(split_indices(games, 0.9)):
        np.testing.assert_array_equal(packed.reconstruct_game_x(i), eager[i].x)

    # A store reused after the initial fit must replace role assignments in
    # every temporal window, including rows on both sides of each boundary.
    rebuilt = _PackedGames(eager, include_targets=True)
    opts = {"n_splits": 2, "c1_epochs": 1, "d": 32, "trees": 10, "epochs": 1}
    baseline = oof_predict(
        LAKE, DDRAGON, tmp_path / "rebuilt", prepared=(rows, catalog, eager), packed_all=rebuilt, **opts
    )
    current = oof_predict(
        LAKE, DDRAGON, tmp_path / "reused", prepared=(rows, catalog, games), packed_all=packed, **opts
    )
    assert pq.read_table(baseline).equals(pq.read_table(current))
