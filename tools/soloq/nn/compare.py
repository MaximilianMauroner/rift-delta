#!/usr/bin/env python3
"""Compare timeline Transformer runs with a baseline on the same minute frames of one split.

Every prediction file must hold the same (match, minute) rows. Each candidate is one seed of one
configuration. Log loss counts every frame once. A difference is candidate minus baseline, so a
negative number favours the candidate; its 95% interval comes from a paired match-clustered Poisson
bootstrap (one set of match weights scores both models). The interval covers which matches were
drawn, not which seed was drawn: the spread across seeds is listed next to it.

The configuration is called better only if the seed-mean difference is at least --margin below
zero and its interval lies below zero, and worse by the mirrored rule.

python3 tools/soloq/nn/compare.py --baseline <v5 predictions.npz> --candidate <run>/predictions.npz [<run>/predictions.npz ...] \
    --split earlyStop --field raw --out <comparison.json>
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "analytics"))

import benchmark_state_models as bm  # noqa: E402

from views import load_predictions  # noqa: E402

MARGIN = 0.002
KEY_FIELDS = ("match_id", "minute", "y")


def verdict(difference: float, low: float, high: float, margin: float) -> str:
    if high < 0 and difference <= -margin:
        return "better"
    if low > 0 and difference >= margin:
        return "worse"
    return "no difference shown"


def paired(boot: bm.ClusterBootstrap, loss: np.ndarray, baseline: np.ndarray) -> dict:
    low, high = bm.interval(boot.replicate_means(loss - baseline))
    return {"logLoss": float(loss.mean()), "difference": float((loss - baseline).mean()), "low": low, "high": high}


def compare(baseline: dict[str, np.ndarray], candidates: dict[str, dict[str, np.ndarray]], field: str,
            margin: float = MARGIN, replicates: int = bm.REPLICATES, seed: int = bm.SEED) -> dict:
    """Log-loss differences to `baseline` per seed, for the seed mean, for the seed ensemble and per 4-minute bucket."""
    for name, rows in candidates.items():
        if any(not np.array_equal(rows[key], baseline[key]) for key in KEY_FIELDS):
            raise SystemExit(f"{name} does not hold the same frames and results as the baseline")
    y, minute = baseline["y"], baseline["minute"]
    boot = bm.ClusterBootstrap(baseline["match_id"], replicates, seed)
    log_loss = lambda p: bm.frame_losses(y, p)["logLoss"]
    base = log_loss(baseline[field])
    losses = {name: log_loss(rows[field]) for name, rows in candidates.items()}
    mean_loss = np.mean(list(losses.values()), axis=0)
    seed_mean = paired(boot, mean_loss, base)
    seed_mean["seedSpread"] = float(np.std([loss.mean() for loss in losses.values()]))
    seed_mean["verdict"] = verdict(seed_mean["difference"], seed_mean["low"], seed_mean["high"], margin)
    buckets = bm.bucket_index(minute, bm.FOUR_MINUTE_EDGES)
    by_minute = []
    for index, label in enumerate(bm.bucket_labels(bm.FOUR_MINUTE_EDGES)):
        mask = buckets == index
        if mask.any():
            by_minute.append({"bucket": label, "frames": int(mask.sum()), "baselineLogLoss": float(base[mask].mean()),
                              **paired(boot.subset(mask), mean_loss[mask], base[mask])})
    return {
        "field": field, "frames": int(len(y)), "matches": int(len(np.unique(baseline["match_id"]))), "margin": margin,
        "replicates": replicates, "baselineLogLoss": float(base.mean()),
        "seeds": [{"name": name, **paired(boot, loss, base)} for name, loss in losses.items()],
        "seedMean": seed_mean,
        "ensemble": paired(boot, log_loss(np.mean([rows[field] for rows in candidates.values()], axis=0)), base),
        "byMinute": by_minute,
    }


def markdown(result: dict) -> str:
    def row(label: str, cell: dict) -> str:
        return f"| {label} | {cell['logLoss']:.5f} | {cell['difference']:+.5f} | {cell['low']:+.5f} to {cell['high']:+.5f} |"

    mean = result["seedMean"]
    lines = [
        f"{result['frames']} frames of {result['matches']} matches, field `{result['field']}`. Baseline log loss {result['baselineLogLoss']:.5f}.",
        "",
        "| Model | Log loss | Minus baseline | 95% interval |",
        "| --- | ---: | ---: | ---: |",
        *(row(cell["name"], cell) for cell in result["seeds"]),
        row("seed mean", mean),
        row("seed ensemble", result["ensemble"]),
        "",
        f"Verdict at margin {result['margin']}: {mean['verdict']}. Seed log losses spread by {mean['seedSpread']:.5f} (standard deviation).",
        "",
        "| Minutes | Frames | Baseline | Seed mean | Minus baseline | 95% interval |",
        "| --- | ---: | ---: | ---: | ---: | ---: |",
        *(f"| {cell['bucket']} | {cell['frames']} | {cell['baselineLogLoss']:.5f} | {cell['logLoss']:.5f} | {cell['difference']:+.5f} | "
          f"{cell['low']:+.5f} to {cell['high']:+.5f} |" for cell in result["byMinute"]),
    ]
    return "\n".join(lines) + "\n"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--baseline", required=True, help="Predictions of the baseline, for example from score_v5.py")
    parser.add_argument("--candidate", required=True, nargs="+", help="Predictions of each seed of one configuration")
    parser.add_argument("--split", required=True, help="Split to compare, for example earlyStop")
    parser.add_argument("--field", choices=("raw", "p"), default="raw", help="raw: side-neutral V; p: after the calibrator")
    parser.add_argument("--margin", type=float, default=MARGIN)
    parser.add_argument("--out", help="Write the result as JSON to this file")
    args = parser.parse_args(argv)

    baseline = load_predictions(Path(args.baseline), args.split)
    if len(baseline["y"]) == 0:
        raise SystemExit(f"{args.baseline} holds no frames of split {args.split}")
    candidates = {Path(path).parent.name or path: load_predictions(Path(path), args.split) for path in args.candidate}
    if len(candidates) != len(args.candidate):
        raise SystemExit("Every candidate needs its own run directory name")
    result = {"split": args.split, "baseline": args.baseline, **compare(baseline, candidates, args.field, args.margin)}
    if args.out:
        Path(args.out).write_text(json.dumps(result, indent=2) + "\n", encoding="utf8")
    print(markdown(result))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
