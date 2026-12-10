#!/usr/bin/env python3
"""Score every state-model candidate on the same untouched test split, with paired evidence.

Reads the test-split predictions that train_state_models.py saves (<models>/test-predictions.npz)
and the dataset they score. For every candidate it reports log loss, Brier, accuracy, ECE with
10 and with 20 equal-width bins, and the calibration intercept and slope (a logistic fit of the
result on the predicted log-odds: slope 1 and intercept 0 are calibrated, a slope under 1 means
the predictions are too confident). These are given overall, per 4-minute bucket to minute 40
plus 40+, and per 10-minute bucket. Each candidate-vs-candidate difference gets a paired 95%
interval from a match-clustered Poisson bootstrap: one set of match weights per replicate scores
both candidates. Calibration intercept and slope use the one-step (score) bootstrap from the
full-sample fit. ECE has no interval: it sums absolute gaps, so resampling noise can only raise it
and the bootstrap replicates sit above the estimate. Every frame counts once.

python3 tools/analytics/benchmark_state_models.py --dataset <dataset dir> --models <models dir> --out <dir>
"""

from __future__ import annotations

import os

# One BLAS thread unless the caller sets more. The dense solves in the logistic and calibrator fits
# are small, and one OpenBLAS thread per core made them up to 100 times slower on a busy machine.
# LightGBM and the thesis network take their thread counts from --threads.
os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")

import argparse
import json
import sys
from itertools import combinations
from pathlib import Path

import numpy as np

import state_frames as sf

BENCHMARK_VERSION = "state-model-benchmark-v1"
REPLICATES = 1000
SEED = 17
FOUR_MINUTE_EDGES = tuple(range(4, 41, 4))
TEN_MINUTE_EDGES = (10, 20, 30, 40)
METRICS = ("logLoss", "brier", "accuracy", "ece10", "ece20", "calibrationIntercept", "calibrationSlope")
# Metrics with bootstrap intervals; ECE is a point value only (see the module docstring).
INTERVAL_METRICS = ("logLoss", "brier", "accuracy", "calibrationIntercept", "calibrationSlope")
LOWER_IS_BETTER = {"logLoss": True, "brier": True, "accuracy": False, "ece10": True, "ece20": True}


def bucket_labels(edges: tuple[int, ...]) -> list[str]:
    starts = (0, *edges)
    return [f"{low}-{high}" for low, high in zip(starts, edges)] + [f"{edges[-1]}+"]


def bucket_index(minute: np.ndarray, edges: tuple[int, ...]) -> np.ndarray:
    """Bucket i holds edges[i-1] <= minute < edges[i]; the last bucket is minute >= edges[-1]."""
    return np.digitize(np.asarray(minute, dtype=np.float64), edges, right=False)


def frame_losses(y: np.ndarray, p: np.ndarray) -> dict[str, np.ndarray]:
    q = np.clip(np.asarray(p, dtype=np.float64), sf.PROB_EPS, 1 - sf.PROB_EPS)
    y = np.asarray(y, dtype=np.float64)
    return {
        "logLoss": -(y * np.log(q) + (1 - y) * np.log(1 - q)),
        "brier": (q - y) ** 2,
        "accuracy": ((q >= 0.5) == (y == 1)).astype(np.float64),
    }


def ece(y: np.ndarray, p: np.ndarray, bins: int, weight: np.ndarray | None = None) -> float:
    """Weighted mean over equal-width probability bins of |observed - predicted|."""
    w = np.ones(len(y)) if weight is None else weight
    index = np.minimum(bins - 1, np.floor(np.clip(p, 0, 1) * bins).astype(int))
    gap = np.bincount(index, weights=w * (y - p), minlength=bins)
    return float(np.abs(gap).sum() / max(w.sum(), 1e-12))


def calibration_fit(y: np.ndarray, p: np.ndarray, iterations: int = 50) -> tuple[np.ndarray, np.ndarray]:
    """Logistic fit of y on [1, logit(p)]: coefficients (intercept, slope) and the Hessian. Newton
    steps are halved until the log loss does not rise, so saturated predictions (p at 0 or 1) cannot
    make the fit diverge."""
    z = sf.logit(p)
    beta = np.array([0.0, 1.0])
    y = np.asarray(y, dtype=np.float64)
    design = np.stack([np.ones(len(z)), z], axis=1)

    def loss_of(candidate: np.ndarray) -> float:
        s = design @ candidate
        return float(np.sum(np.logaddexp(0.0, s) - y * s))

    loss = loss_of(beta)
    for _ in range(iterations):
        q = sf.sigmoid(design @ beta)
        hessian = (design * (q * (1 - q))[:, None]).T @ design + 1e-9 * np.eye(2)
        step = np.linalg.solve(hessian, design.T @ (q - y))
        while np.max(np.abs(step)) > 1e-12 and loss_of(beta - step) > loss:
            step = step / 2
        beta = beta - step
        loss = loss_of(beta)
        if np.max(np.abs(step)) < 1e-10:
            break
    q = sf.sigmoid(design @ beta)
    return beta, (design * (q * (1 - q))[:, None]).T @ design + 1e-9 * np.eye(2)


class ClusterBootstrap:
    """Poisson(1) match weights shared by every candidate scored on the same frames."""

    def __init__(self, cluster: np.ndarray, replicates: int = REPLICATES, seed: int = SEED):
        _, self.group = np.unique(cluster, return_inverse=True)
        self.clusters = int(self.group.max()) + 1 if len(self.group) else 0
        self.draws = np.random.default_rng(seed).poisson(1.0, size=(replicates, self.clusters)).astype(np.float64)

    def subset(self, mask: np.ndarray) -> "ClusterBootstrap":
        """Same draws restricted to `mask` frames, so bucket intervals stay paired across candidates."""
        view = object.__new__(ClusterBootstrap)
        view.group, view.clusters, view.draws = self.group[mask], self.clusters, self.draws
        return view

    def per_cluster(self, values: np.ndarray) -> np.ndarray:
        return np.bincount(self.group, weights=values, minlength=self.clusters)

    def replicate_means(self, values: np.ndarray) -> np.ndarray:
        return (self.draws @ self.per_cluster(values)) / np.maximum(self.draws @ self.per_cluster(np.ones(len(values))), 1e-12)

    def replicate_calibration(self, y: np.ndarray, p: np.ndarray) -> np.ndarray:
        """One Newton step per replicate from the full-sample fit (score bootstrap); R x 2."""
        beta, hessian = calibration_fit(y, p)
        z = sf.logit(p)
        residual = sf.sigmoid(beta[0] + beta[1] * z) - y
        scores = np.stack([self.per_cluster(residual), self.per_cluster(residual * z)], axis=1)
        steps = np.linalg.solve(hessian, ((self.draws - 1.0) @ scores).T).T
        return beta[None, :] - steps

    def refit_calibration(self, y: np.ndarray, p: np.ndarray, batch: int = 50, iterations: int = 30) -> np.ndarray:
        """(intercept, slope) refit to convergence in every replicate, by batched Newton from the
        full-sample fit; R x 2. Slower than replicate_calibration but exact in small samples."""
        start, _ = calibration_fit(y, p)
        design = np.stack([np.ones(len(p)), sf.logit(p)], axis=1)
        y = np.asarray(y, dtype=np.float64)
        out = np.empty((len(self.draws), 2))
        for first in range(0, len(self.draws), batch):
            weight = self.draws[first:first + batch][:, self.group]
            beta = np.repeat(start[None, :], len(weight), axis=0)
            for _ in range(iterations):
                q = sf.sigmoid(beta @ design.T)
                gradient = (weight * (q - y)) @ design
                hessian = np.einsum("bn,ni,nj->bij", weight * q * (1 - q), design, design, optimize=True) + 1e-9 * np.eye(2)
                step = np.clip(np.linalg.solve(hessian, gradient[:, :, None])[:, :, 0], -1.0, 1.0)
                beta -= step
                if np.max(np.abs(step)) < 1e-9:
                    break
            out[first:first + len(weight)] = beta
        return out


def score(y: np.ndarray, p: np.ndarray, boot: ClusterBootstrap | None = None) -> tuple[dict, dict[str, np.ndarray]]:
    """Point metrics and, with `boot`, their bootstrap replicates."""
    losses = frame_losses(y, p)
    point = {name: float(values.mean()) for name, values in losses.items()}
    point["ece10"] = ece(y, p, 10)
    point["ece20"] = ece(y, p, 20)
    beta, _ = calibration_fit(y, p)
    point["calibrationIntercept"], point["calibrationSlope"] = float(beta[0]), float(beta[1])
    if boot is None:
        return point, {}
    replicates = {name: boot.replicate_means(values) for name, values in losses.items()}
    calibration = boot.replicate_calibration(y, p)
    replicates["calibrationIntercept"], replicates["calibrationSlope"] = calibration[:, 0], calibration[:, 1]
    return point, replicates


def interval(values: np.ndarray) -> tuple[float, float]:
    return float(np.quantile(values, 0.025)), float(np.quantile(values, 0.975))


def benchmark(y: np.ndarray, minute: np.ndarray, match: np.ndarray, predictions: dict[str, np.ndarray],
              replicates: int = REPLICATES, seed: int = SEED, pairs: list[tuple[str, str]] | None = None) -> dict:
    """Metrics per candidate and paired differences (first minus second) per slice."""
    y = np.asarray(y, dtype=np.float64)
    names = list(predictions)
    pairs = pairs if pairs is not None else list(combinations(names, 2))
    boot = ClusterBootstrap(match, replicates, seed)
    slices = [("overall", "all", np.ones(len(y), dtype=bool))]
    for family, edges in (("fourMinute", FOUR_MINUTE_EDGES), ("tenMinute", TEN_MINUTE_EDGES)):
        index = bucket_index(minute, edges)
        slices.extend((family, label, index == i) for i, label in enumerate(bucket_labels(edges)))
    out: dict = {"overall": {}, "fourMinute": {}, "tenMinute": {}}
    for family, label, mask in slices:
        if not mask.any():
            continue
        sub = boot.subset(mask)
        frames, matches = int(mask.sum()), int(len(np.unique(match[mask])))
        scored = {name: score(y[mask], np.asarray(predictions[name], dtype=np.float64)[mask], sub) for name in names}
        cell = {
            "frames": frames,
            "matches": matches,
            "candidates": {name: {
                **point,
                **{f"{metric}Low": interval(reps[metric])[0] for metric in INTERVAL_METRICS},
                **{f"{metric}High": interval(reps[metric])[1] for metric in INTERVAL_METRICS},
            } for name, (point, reps) in scored.items()},
            "differences": [],
        }
        for first, second in pairs:
            (point_a, reps_a), (point_b, reps_b) = scored[first], scored[second]
            row = {"first": first, "second": second}
            for metric in METRICS:
                row[metric] = {"difference": point_a[metric] - point_b[metric]}
                if metric in INTERVAL_METRICS:
                    row[metric]["low"], row[metric]["high"] = interval(reps_a[metric] - reps_b[metric])
            cell["differences"].append(row)
        if family == "overall":
            out["overall"] = cell
        else:
            out[family][label] = cell
    return {"schemaVersion": BENCHMARK_VERSION, "replicates": replicates, "seed": seed,
            "interval": "paired match-clustered Poisson bootstrap, 95% percentile; calibration intercept and slope "
                        "by one Newton step from the full-sample fit per replicate; no interval for ECE",
            "candidates": names, **out}


def verdict(difference: dict, metric: str) -> str:
    """'better', 'worse' or 'tie' for the first candidate, by whether the 95% interval excludes 0."""
    lower = LOWER_IS_BETTER[metric]
    if difference["high"] < 0:
        return "better" if lower else "worse"
    if difference["low"] > 0:
        return "worse" if lower else "better"
    return "tie"


def markdown(result: dict, focus: str | None = None) -> str:
    """Report tables: candidate metrics per slice, and the focus candidate against every other."""
    lines = []
    names = result["candidates"]

    def table(title: str, cell: dict) -> None:
        lines.append(f"#### {title} ({cell['frames']:,} frames, {cell['matches']:,} matches)\n")
        lines.append("| Candidate | Log loss | Brier | Accuracy | ECE-10 | ECE-20 | Cal. intercept | Cal. slope (95%) |")
        lines.append("|---|---:|---:|---:|---:|---:|---:|---:|")
        for name in names:
            m = cell["candidates"][name]
            lines.append(f"| {name} | {m['logLoss']:.4f} | {m['brier']:.4f} | {m['accuracy']:.2%} | {m['ece10']:.4f} | "
                         f"{m['ece20']:.4f} | {m['calibrationIntercept']:+.3f} | {m['calibrationSlope']:.3f} "
                         f"({m['calibrationSlopeLow']:.2f}–{m['calibrationSlopeHigh']:.2f}) |")
        lines.append("")

    def differences(title: str, cells: list[tuple[str, dict]]) -> None:
        lines.append(f"#### {title}: {focus} minus each other candidate, log loss (paired 95% interval)\n")
        others = [name for name in names if name != focus]
        lines.append("| Slice | " + " | ".join(others) + " |")
        lines.append("|---|" + "---:|" * len(others))
        for label, cell in cells:
            row = []
            for other in others:
                found = next((d for d in cell["differences"] if {d["first"], d["second"]} == {focus, other}), None)
                if found is None:
                    row.append("—")
                    continue
                sign = 1 if found["first"] == focus else -1
                d = found["logLoss"]
                low, high = sorted((sign * d["low"], sign * d["high"]))
                mark = "**" if high < 0 else ("⚠ " if low > 0 else "")
                row.append(f"{mark}{sign * d['difference']:+.4f} ({low:+.4f}, {high:+.4f}){'**' if high < 0 else ''}")
            lines.append(f"| {label} | " + " | ".join(row) + " |")
        lines.append("")

    table("Overall", result["overall"])
    for family, title in (("tenMinute", "10-minute buckets"), ("fourMinute", "4-minute buckets")):
        for label, cell in result[family].items():
            table(f"{title}: {label} min", cell)
    if focus:
        differences("Overall and 10-minute buckets", [("overall", result["overall"]), *result["tenMinute"].items()])
        differences("4-minute buckets", list(result["fourMinute"].items()))
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--dataset", required=True)
    parser.add_argument("--models", required=True, help="Directory with test-predictions.npz from train_state_models.py")
    parser.add_argument("--out", required=True)
    parser.add_argument("--replicates", type=int, default=REPLICATES)
    args = parser.parse_args(argv)
    table = sf.load_frames(Path(args.dataset))
    stored = np.load(Path(args.models) / "test-predictions.npz", allow_pickle=False)
    rows = stored["rows"]
    if not np.array_equal(rows, table.rows("test")):
        raise SystemExit("test-predictions.npz does not score this dataset's test split")
    card = json.loads((Path(args.models) / "model-card.json").read_text(encoding="utf8"))
    names = [name for name in stored.files if name != "rows"]
    predictions = {name: stored[name] for name in names}
    selected = card["selected"]
    pairs = [(selected, name) for name in names if name != selected]
    pairs += [(a, b) for a, b in combinations([name for name in names if name != selected], 2)]
    result = benchmark(table.y[rows], table.minute[rows], table.match[rows], predictions, args.replicates, pairs=pairs)
    result["selected"] = selected
    result["datasetFramesSha256"] = table.manifest["files"]["minuteFramesSha256"]
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    (out / "benchmark.json").write_text(json.dumps(result, indent=2) + "\n", encoding="utf8")
    (out / "benchmark.md").write_text(markdown(result, selected) + "\n", encoding="utf8")
    print(json.dumps({name: result["overall"]["candidates"][name]["logLoss"] for name in names}, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
