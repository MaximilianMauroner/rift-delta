"""Measure fitted raw-match scorers on exactly the same post-cutoff frames."""

import argparse
import json
import time
from pathlib import Path

import numpy as np

from .archive_index import read
from .inference_server import Service


def compare(root, models, reference, limit):
    evaluation = json.loads((models / "review-evaluation.json").read_text())
    rows = [
        r
        for r in json.loads((root / "index.json").read_bytes())
        if r["creation"] >= evaluation["testStart"] and r["timeline"]
    ]
    if limit:
        rows = [
            rows[i]
            for i in np.linspace(0, len(rows) - 1, min(len(rows), limit), dtype=int)
        ]
    services = [Service(root, folder) for folder in (reference, models)]
    if not all(s.models["world_model"]["checkpoint"] for s in services):
        raise ValueError("Both models need fitted checkpoints")
    times = [[], []]
    losses = []
    nframes = 0
    for row in rows:
        rec = read(Path(row["path"]))
        outcome = next(
            p["win"] for p in rec["match"]["info"]["participants"] if p["teamId"] == 100
        )
        predictions = []
        for i, svc in enumerate(services):
            start = time.perf_counter()
            result = svc.infer("world_model", rec)
            times[i].append(1000 * (time.perf_counter() - start))
            predictions.append(result["timeline"][:-1])
        if [p["minute"] for p in predictions[0]] != [
            p["minute"] for p in predictions[1]
        ]:
            raise ValueError("Unmatched frames")
        x = np.array([[p["winProbability"] for p in pred] for pred in predictions])
        losses.append(-np.log(np.clip(x if outcome else 1 - x, 1e-8, 1)).mean(1))
        nframes += x.shape[1]
    losses = np.stack(losses)
    return {
        "games": len(rows),
        "frames": nframes,
        "rawScoringP95Ms": np.percentile(times, 95, axis=1).tolist(),
        "versions": [s.models["world_model"]["version"] for s in services],
        "trainingPatches": [s.models["world_model"]["patch"] for s in services],
        "testPatches": sorted({r["patch"] for r in rows}),
        "equalGameLoss": losses.mean(axis=0).tolist(),
        "pairedDifference": float(np.diff(losses, axis=1).mean()),
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("root", "models", "reference", "out"):
        parser.add_argument("--" + name, type=Path, required=True)
    parser.add_argument("--limit", type=int)
    args = parser.parse_args()
    args.out.write_text(
        json.dumps(
            compare(args.root, args.models, args.reference, args.limit),
            indent=2,
            allow_nan=False,
        )
    )
