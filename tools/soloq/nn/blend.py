#!/usr/bin/env python3
"""Fit minute-bucket logistic blends on earlyStop and compare them on calibrate."""

from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np

from compare import KEY_FIELDS, bm, paired
from views import load_predictions

EDGES = (0, 5, 10, 15, 20, 25, 30, 35, 99)
SPLITS = ("earlyStop", "calibrate")
VARIANTS = {"transformer": (0, 1), "v5": (0, 2), "blend": (0, 1, 2)}


def fit_logistic(design: np.ndarray, y: np.ndarray) -> np.ndarray:
    """Newton fit with step halving and a numerical ridge on the Hessian."""
    if len(np.unique(y)) != 2:
        raise SystemExit("Each earlyStop minute bucket needs both results for a logistic fit")
    beta = np.zeros(design.shape[1])

    def loss(candidate: np.ndarray) -> float:
        z = design @ candidate
        return float(np.sum(np.logaddexp(0, z) - y * z))

    current = loss(beta)
    for _ in range(100):
        q = bm.sf.sigmoid(design @ beta)
        gradient = design.T @ (q - y)
        if np.max(np.abs(gradient)) < 1e-8:
            return beta
        hessian = (design * (q * (1 - q))[:, None]).T @ design + 1e-9 * np.eye(len(beta))
        step = np.linalg.solve(hessian, gradient)
        while np.max(np.abs(step)) > 1e-12 and loss(beta - step) > current:
            step /= 2
        beta -= step
        current = loss(beta)
        if np.max(np.abs(step)) < 1e-10:
            return beta
    raise SystemExit("Logistic stacker did not converge in 100 iterations")


def blend(baseline: dict[str, dict[str, np.ndarray]], candidates: list[dict[str, dict[str, np.ndarray]]],
          replicates: int = bm.REPLICATES, seed: int = bm.SEED) -> dict:
    """Fit three stackers per bucket and score paired losses on calibrate only."""
    if not candidates or any(set(source) != set(SPLITS) for source in [baseline, *candidates]):
        raise SystemExit("Blend inputs must contain only earlyStop and calibrate, with at least one Transformer run")
    design, buckets = {}, {}
    for split in SPLITS:
        base = baseline[split]
        if not len(base["y"]):
            raise SystemExit(f"No {split} frames")
        for rows in [base, *(candidate[split] for candidate in candidates)]:
            if any(not np.array_equal(rows[key], base[key]) for key in KEY_FIELDS):
                raise SystemExit(f"Predictions differ in {split} frames or results")
            if not np.all(rows["split"] == split):
                raise SystemExit(f"Unexpected split rows in {split}")
            if not np.isfinite(rows["raw"]).all() or ((rows["raw"] < 0) | (rows["raw"] > 1)).any():
                raise SystemExit("Raw probabilities must be finite and between zero and one")
        minute = base["minute"]
        if ((minute < EDGES[0]) | (minute >= EDGES[-1])).any() or not np.isin(base["y"], [0, 1]).all():
            raise SystemExit("Blend needs binary results and minutes in [0, 99)")
        raw = np.mean([candidate[split]["raw"] for candidate in candidates], axis=0)
        design[split] = np.column_stack([np.ones(len(raw)), bm.sf.logit(raw), bm.sf.logit(base["raw"])])
        buckets[split] = np.searchsorted(EDGES[1:-1], minute, side="right")
    overlap = np.intersect1d(baseline["earlyStop"]["match_id"], baseline["calibrate"]["match_id"])
    if len(overlap):
        raise SystemExit("earlyStop and calibrate must contain different matches")
    scored = baseline["calibrate"]
    boot = bm.ClusterBootstrap(scored["match_id"], replicates, seed)
    predictions = {name: np.empty(len(scored["y"])) for name in VARIANTS}
    by_minute = []
    for index, (low, high) in enumerate(zip(EDGES, EDGES[1:])):
        fit, score = buckets["earlyStop"] == index, buckets["calibrate"] == index
        if not fit.any() and not score.any():
            continue
        if not fit.any():
            raise SystemExit(f"No earlyStop frames to fit minute bucket {low}-{high}")
        coefficients = {}
        for name, columns in VARIANTS.items():
            beta = fit_logistic(design["earlyStop"][fit][:, columns], baseline["earlyStop"]["y"][fit])
            coefficients[name] = beta.tolist()
            predictions[name][score] = bm.sf.sigmoid(design["calibrate"][score][:, columns] @ beta)
        losses = {name: bm.frame_losses(scored["y"][score], p[score])["logLoss"] for name, p in predictions.items()}
        by_minute.append({"bucket": f"{low}-{high}", "fitFrames": int(fit.sum()), "frames": int(score.sum()),
                          "coefficients": coefficients,
                          "scores": {name: paired(boot.subset(score), loss, losses["transformer"]) for name, loss in losses.items()}
                          if score.any() else {}})
    losses = {name: bm.frame_losses(scored["y"], p)["logLoss"] for name, p in predictions.items()}
    return {"fitSplit": "earlyStop", "scoreSplit": "calibrate", "edges": list(EDGES), "replicates": replicates,
            "seed": seed, "runs": len(candidates), "frames": len(scored["y"]), "matches": len(np.unique(scored["match_id"])),
            "scores": {name: paired(boot, loss, losses["transformer"]) for name, loss in losses.items()}, "byMinute": by_minute}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline", required=True, type=Path, help="v5 predictions.npz")
    parser.add_argument("--candidate", required=True, nargs="+", type=Path, help="Transformer predictions.npz files; average their raw V")
    parser.add_argument("--out", required=True, type=Path)
    args = parser.parse_args(argv)

    def read(path: Path) -> dict[str, dict[str, np.ndarray]]:
        return {split: load_predictions(path, split) for split in SPLITS}

    result = {"baseline": str(args.baseline), "candidates": [str(path) for path in args.candidate],
              **blend(read(args.baseline), [read(path) for path in args.candidate])}
    args.out.write_text(json.dumps(result, indent=2) + "\n", encoding="utf8")
    print("Model          Log loss   Minus Transformer   95% interval")
    for name, cell in result["scores"].items():
        print(f"{name:12}   {cell['logLoss']:.5f}    {cell['difference']:+.5f}              {cell['low']:+.5f} to {cell['high']:+.5f}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
