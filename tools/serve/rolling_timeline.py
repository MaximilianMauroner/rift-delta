"""Forward validation of the raw-match C2 head with as-of priors and purged fold boundaries."""

import argparse
import json
from pathlib import Path

import numpy as np
import pyarrow.parquet as pq

from tools.soloq.world_model import _fit_ridge_logistic

from . import live_adapters as live
from .fit_coach import TimelineTraining


def scores(y, logit, weight):
    p = 1 / (1 + np.exp(-logit))
    loss = np.logaddexp(0, logit) - y * logit
    residual = np.bincount(
        np.minimum((10 * p).astype(int), 9), weights=(p - y) * weight
    )
    return {
        "frames": len(y),
        "logLoss": float(np.average(loss, weights=weight)),
        "frameLogLoss": float(loss.mean()),
        "ece10": float(np.abs(residual).sum() / weight.sum()),
    }


def evaluate(path, ddragon, patch):
    catalog = live.load_kit_catalog(ddragon, patch)
    if catalog.patch.split(".")[:2] != patch.split("."):
        raise ValueError("Data Dragon patch mismatch")
    world = live.LiveWorldModelAdapter(catalog=catalog)
    stream = TimelineTraining(world.model)
    starts, ends, minutes, game_ids, regions = [], [], [], [], []
    for batch in pq.ParquetFile(path).iter_batches(32):
        for row in batch.to_pylist():
            if row["patch"] != patch or not row["timeline"]:
                continue
            record = {k: json.loads(row[k]) for k in ("match", "timeline")}
            players = sorted(
                record["match"]["info"]["participants"],
                key=lambda p: (p["teamId"], live.SOLOQ_ROLES.index(p["teamPosition"])),
            )
            frames = world.timeline_states(record, json.loads(row["lobby"]))[3][:-1]
            if not frames:
                continue
            stream.observe(row, players, frames, True)
            game_ids.extend([len(starts)] * len(frames))
            starts.append(row["creation"])
            ends.append(row["end"])
            minutes.extend(f.minute for f in frames)
            regions.append(row["region"])
    if len(starts) < 12:
        raise ValueError("Need at least twelve eligible timelines")
    x, y, w = (
        np.stack(stream.features),
        np.array(stream.labels),
        np.array(stream.weights),
    )
    ids = np.asarray(game_ids)
    logits = np.full(len(y), np.nan)
    folds = []
    for group in np.array_split(np.arange(len(starts)), 6)[1:]:
        cutoff = starts[group[0]]
        eligible = np.array(ends) < cutoff
        train = eligible[ids]
        test = (ids >= group[0]) & (ids <= group[-1])
        if len(np.unique(y[train])) < 2:
            raise ValueError(
                "Need completed games with both outcomes before the earliest fold"
            )
        beta = _fit_ridge_logistic(x[train], y[train], l2=30, sample_weight=w[train])
        logits[test] = x[test] @ beta
        folds.append(
            dict(
                cutoff=cutoff,
                trainGames=int(eligible.sum()),
                testGames=len(group),
                **scores(y[test], logits[test], w[test]),
            )
        )
    measured = np.isfinite(logits)

    def breakdown(groups):
        return {
            str(value): scores(y[idx], logits[idx], w[idx])
            for value in np.unique(groups[measured])
            if (idx := measured & (groups == value)).any()
        }

    buckets = np.array(["0–9", "10–19", "20–29", "30–39", "40+"])[
        np.digitize(minutes, [10, 20, 30, 40])
    ]
    return {
        "patch": patch,
        "folds": folds,
        "overall": scores(y[measured], logits[measured], w[measured]),
        "minutes": breakdown(buckets),
        "regions": breakdown(np.asarray(regions)[ids]),
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--soloq", type=Path, required=True)
    parser.add_argument("--ddragon", type=Path, required=True)
    parser.add_argument("--patch", required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    args.out.write_text(
        json.dumps(
            evaluate(args.soloq, args.ddragon, args.patch), indent=2, allow_nan=False
        )
    )
