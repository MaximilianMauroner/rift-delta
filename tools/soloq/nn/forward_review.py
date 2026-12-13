"""Expanding-window backtest with strict end-time purging and out-of-fold calibration."""

import argparse
import json
from functools import partial
from pathlib import Path

import numpy as np
import torch
from train_review import (
    blend,
    fit_entities,
    fit_pregame,
    fit_trees,
    inputs,
    metrics,
    predict_group,
    pregame,
    reliability,
    scale_priors,
    spline,
    train,
)

from tools.serve.raw_hybrid import adjust_reliability, calibrate


def folds(start, end):
    cuts = np.quantile(start, np.arange(1, 6) / 6, method="higher")
    for left, right in zip(cuts, [*cuts[1:], end.max() + 1], strict=True):
        cutoff = np.quantile(start[start < left], 0.90, method="higher")
        pivot = np.quantile(start[start < left], 0.95, method="higher")
        yield (
            end < cutoff,
            (start >= cutoff) & (end < pivot),
            (start >= pivot) & (end < left),
            (start >= left) & (end < right),
        )


def score_reliability(root, out):
    """Measure the second calibration pass, learning only from earlier forward windows."""
    with np.load(root / "games.npz") as archive:
        games = {
            k: archive[k] for k in ("creation", "end", "counts", "wins", "match_id")
        }
    counts = games["counts"]
    minutes = np.load(root / "frames.npy", mmap_mode="r")[:, 0]
    path = out / "oof.npy"
    probabilities = np.load(path).astype(float)
    if probabilities.shape != minutes.shape:
        raise ValueError("Mismatched forward predictions")
    ids = np.repeat(np.arange(len(counts)), counts)
    report = json.loads((out / "forward.json").read_text())
    for record, (fit, _, _, test) in zip(
        report["folds"], folds(games["creation"], games["end"]), strict=True
    ):
        if record["testStart"] != games["creation"][test].min():
            raise ValueError("Mismatched forward folds")
        select = test[ids]
        # The first fold has no earlier predictions and keeps the original spline.
        if record["fold"] > 1:
            knots = reliability(path, games, fit, minutes, None)
            adjust = select & (minutes > 0)
            probabilities[adjust] = adjust_reliability(
                probabilities[adjust], minutes[adjust], knots
            )
        game = ids[select]
        record["timeline"] = metrics(
            probabilities[select], games["wins"][game], 1 / counts[game]
        )
    valid = np.isfinite(probabilities)
    report["calibration"] = (
        "Forward reliability from earlier training games only, starting at fold 2"
    )
    for label, mask in (("timeline", valid), ("late", valid & (minutes >= 40))):
        game = ids[mask]
        if len(game):
            report[label] = metrics(
                probabilities[mask], games["wins"][game], 1 / counts[game]
            )
    (out / "calibrated.json").write_text(json.dumps(report, indent=2, allow_nan=False))
    np.save(out / "calibrated.npy", probabilities.astype(np.float32))


def evaluate(root, ddragon, out, threads, epochs):
    games = dict(np.load(root / "games.npz"))
    start, end, patches, counts, y = (
        games[k] for k in ("creation", "end", "patch", "counts", "wins")
    )
    if np.any(end <= start) or np.any(np.diff(start) < 0):
        raise ValueError("Unordered or invalid game times")
    forecasts = np.full((len(y), 2), np.nan)
    oof = np.full(counts.sum(), np.nan, np.float32)
    minutes = np.load(root / "frames.npy", mmap_mode="r")[:, 0]
    results = []
    torch.set_num_threads(threads)
    out.mkdir(exist_ok=True, parents=True)
    for i, (fit, tune, cal, test) in enumerate(folds(start, end)):
        torch.manual_seed(42)
        print("fold", i + 1, fit.sum(), test.sum(), flush=True)
        params = fit_pregame(games, fit)
        scale_priors(params, games, tune)
        forecasts[test] = pregame(
            params, games["loadouts"][test, :, 0], games["history"][test]
        )
        tables = fit_entities(
            np.concatenate([games["loadouts"][fit], games["final_items"][fit]], axis=2),
            patches[fit],
            ddragon,
        )
        # Reuse the last known vocabulary for a patch with no completed training games.
        feature_patch = np.where(
            np.isin(patches, list(tables)), patches, patches[fit][-1]
        )
        state, context, offsets = inputs(root, games, tables, feature_patch)
        model = train(state, context, offsets, fit, y, epochs)
        tree = fit_trees(state, context, offsets, fit, y, threads)

        predict = partial(predict_group, model, tree, state, context, offsets, y)
        beta = blend(*predict(tune))
        z, actual, w = predict(cal)
        knots = spline(z @ beta, actual, w)
        z, actual, w = predict(test)
        mask = np.repeat(test, counts)
        prob = calibrate(z @ beta, knots)
        zero = minutes[mask] == 0
        prob[zero] = np.repeat(forecasts[test, 1], counts[test])[zero]
        oof[mask] = prob
        result = {
            "fold": i + 1,
            "train": int(fit.sum()),
            "trainEnd": int(end[fit].max()),
            "testStart": int(start[test].min()),
            "games": int(test.sum()),
            "beta": beta.tolist(),
            "timeline": metrics(prob, actual, w),
        }
        results.append(result)
        print(result, flush=True)
        (out / "folds.json").write_text(json.dumps(results, indent=2))
        np.save(out / f"fold-{i + 1}.npy", prob)
        del predict, model, tree, state, context, tables
    valid = np.isfinite(oof)
    ids = np.repeat(np.arange(len(y)), counts)
    report = {"folds": results, "epochs": epochs}
    for key, select in [("timeline", valid), ("late", valid & (minutes >= 40))]:
        idx = ids[select]
        if len(idx):
            report[key] = metrics(oof[select].astype(float), y[idx], 1 / counts[idx])
    known = (games["history"][:, :, 0] > 0).all(axis=1)
    for key, col, select in [
        ("champions", 0, True),
        ("history", 1, True),
        ("fullHistory", 1, known),
    ]:
        hit = np.isfinite(forecasts[:, col]) & select
        if hit.any():
            report[key] = metrics(forecasts[hit, col], y[hit], np.ones(hit.sum()))
    np.save(out / "oof.npy", oof)
    np.save(out / "pregame.npy", forecasts)
    np.savez(out / "alignment.npz", match_id=games["match_id"], counts=counts)
    (out / "forward.json").write_text(json.dumps(report, indent=2, allow_nan=False))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("root", "ddragon", "out"):
        parser.add_argument("--" + name, type=Path, required=True)
    parser.add_argument("--threads", type=int, default=2)
    parser.add_argument("--epochs", type=int, default=2)
    args = parser.parse_args()
    evaluate(**vars(args))
    score_reliability(args.root, args.out)
