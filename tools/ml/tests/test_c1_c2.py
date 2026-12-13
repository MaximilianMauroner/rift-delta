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
    runtime = fit(train, data, epochs=1, trees=500)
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
