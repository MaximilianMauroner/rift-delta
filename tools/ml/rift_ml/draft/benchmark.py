"""Chronological A/B of the retained v0.1 C4 artifact against a fresh v0.2 fit.

Both models are scored on the purged test window from `model.splits`, the window the v0.1
`evaluation.json` used. v0.2 selects every penalty and blend weight on the calibration
window only. Run from `tools/ml`:

    python -m rift_ml.draft.benchmark --lake <soloq> --ddragon <raw/ddragon> \\
        --entities <c1_entities> --legacy <v0.1 c4_draft> --out report.json [--export dir]
"""

import argparse
import json
import time
from pathlib import Path

import numpy as np
import pyarrow.parquet as pq
import torch
from scipy.special import expit

from .. import entities
from ..contracts.metrics import clustered_poisson_ci, ece, log_loss
from ..lake.ddragon import load_kit_catalog
from .model import Value, fit, kit_matrix, ordered, reference, splits

COLUMNS = ["match_id", "patch", "creation_ms", "end_ms", "blue_win", "roles", "champions"]


def kits_for(matches, ddragon, data):
    """The same patch and frozen C1 vectors `specialists.draft_model` feeds to `fit`."""
    patch = next(m["patch"] for m in reversed(matches) if m["end_ms"] <= data["training_end_ms"])
    vectors = data["champions"][data["patches"].tolist().index(patch)]
    dense = np.zeros((max(data["champions_ids"]) + 1, vectors.shape[1]))
    dense[data["champions_ids"]] = vectors
    return kit_matrix(load_kit_catalog(ddragon, patch), dense), patch


def latency(model, boards, repeats=3):
    best = np.inf
    for _ in range(repeats):
        start = time.perf_counter()
        model.predict(boards)
        best = min(best, time.perf_counter() - start)
    return 1e6 * best / len(boards)


def antisymmetry(model, boards):
    p = model.predict(np.c_[boards[:, :5], boards[:, 5:]])
    q = model.predict(np.c_[boards[:, 5:], boards[:, :5]])
    return float(np.abs(p + q - 1).max())


def run(lake, ddragon, entity_dir, legacy, export=None, **options):
    matches = pq.read_table(Path(lake) / "matches.parquet", columns=COLUMNS).to_pylist()
    data = entities.load(entity_dir)
    kits, patch = kits_for(matches, ddragon, data)
    x = np.array([ordered(m) for m in matches])
    y = np.array([int(m["blue_win"]) for m in matches])
    ids = np.array([m["match_id"] for m in matches])
    train, cal, test = splits(matches)
    if not data["training_end_ms"] < min(matches[i]["creation_ms"] for i in cal):
        raise ValueError("C1 embeddings overlap the calibration window")

    started = time.perf_counter()
    model, scores = fit(matches, kits, **options)
    seconds = time.perf_counter() - started
    old = Value.load(legacy)
    info = scores["diagnostics"]
    m = model.main(torch.as_tensor(x)).detach().numpy()
    predictions = {
        "v0.1 mainEffects": reference(x, y, train, cal),
        "v0.1 draft": old.predict(x),
        "v0.2 noInteractions": expit(info["mainScale"] * m),
        "v0.2 draft": model.predict(x),
    }
    losses = {k: -np.log(np.where(y, p, 1 - p)) for k, p in predictions.items()}
    report = {
        "lake": str(lake),
        "patch": patch,
        "games": info["games"],
        "window": {
            "trainEndMs": int(max(matches[i]["end_ms"] for i in train)),
            "calibrationStartMs": int(min(matches[i]["creation_ms"] for i in cal)),
            "testStartMs": int(min(matches[i]["creation_ms"] for i in test)),
            "c1TrainingEndMs": int(data["training_end_ms"]),
        },
        "models": {
            name: {
                "testLogLoss": log_loss(y[test], p[test]),
                "trainLogLoss": log_loss(y[train], p[train]),
                "calibrationLogLoss": log_loss(y[cal], p[cal]),
                "testEce": ece(y[test], p[test]),
                "testBrier": float(np.mean((p[test] - y[test]) ** 2)),
            }
            for name, p in predictions.items()
        },
        "pairedTestDelta": {
            other: dict(
                zip(
                    ("mean", "low", "high"),
                    (
                        float(np.mean(losses["v0.2 draft"][test] - losses[other][test])),
                        *clustered_poisson_ci(
                            losses["v0.2 draft"][test] - losses[other][test], ids[test]
                        ),
                    ),
                )
            )
            for other in predictions
            if other != "v0.2 draft"
        },
        "scores": scores,
        "fitSeconds": seconds,
        "microsecondsPerBoard": {
            "v0.1": latency(old, x[test]),
            "v0.2": latency(model, x[test]),
        },
        "maxSideSwapError": {"v0.1": antisymmetry(old, x[test]), "v0.2": antisymmetry(model, x[test])},
    }
    if export:
        model.export(export)
        report["roundTripMaxError"] = float(
            np.abs(Value.load(export).predict(x[test]) - predictions["v0.2 draft"][test]).max()
        )
    return report


def main():
    from ..compute import require_colab

    parser = argparse.ArgumentParser()
    parser.add_argument("--lake", required=True)
    parser.add_argument("--ddragon", required=True)
    parser.add_argument("--entities", required=True)
    parser.add_argument("--legacy", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--export")
    parser.add_argument("--threads", type=int, default=4)
    parser.add_argument("--seed", type=int, default=42)
    args = parser.parse_args()
    require_colab()
    torch.set_num_threads(args.threads)
    report = run(args.lake, args.ddragon, args.entities, args.legacy, args.export, seed=args.seed)
    Path(args.out).write_text(json.dumps(report, indent=2))
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
