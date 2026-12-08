#!/usr/bin/env python3
"""Derive game-state insights from a trained V(S_t) and publish compact JSON for the web app.

Every product is an observational association in the sampled population, with match-clustered
uncertainty:
  champion-scaling   win probability at an even game state (V = 50%) by minute, per champion and
                     role: a ridge-shrunk logistic offset on cross-fitted V, with the share of that
                     champion's games still running at each minute
  gold-value         change in win probability per +1000 gold or +1000 XP on one role, by minute,
                     from a minute-varying logistic decomposition with cluster-robust intervals
  objective-value    change in V for the taking team across the minute that contains each objective
V is cross-fitted (5 match-grouped folds) so no frame is scored by a model that saw its match.
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

import numpy as np

import state_frames as sf
from train_state_models import fit_candidate, write_json

PRODUCTS_VERSION = "game-state-products-v1"
FOLDS = 5
Z95 = 1.959964
KNOTS = np.array([2, 5, 10, 15, 20, 25, 30, 35, 40], dtype=np.float64)
CURVE_MINUTES = np.arange(2, 41)
CHAMPION_MIN_MATCHES = 100
CHAMPION_LOW_SAMPLE_MATCHES = 300
CHAMPION_MIN_RUNNING = 30
CHAMPION_RIDGE = 2.0
CHAMPION_SMOOTH = 40.0
CHAMPION_REPLICATES = 200
DECOMP_SMOOTH = 200.0
DECOMP_RIDGE = 1.0
OBJECTIVE_REPLICATES = 400
OBJECTIVE_MINUTE_EDGES = (10, 15, 20, 25, 30, 35)
OBJECTIVE_MINUTE_LABELS = ("0-10", "10-15", "15-20", "20-25", "25-30", "30-35", "35+")
OBJECTIVE_ORDER = ("voidgrub", "herald", "dragon", "dragon_soul", "baron", "elder",
                   "outer_turret", "inner_turret", "base_turret", "inhibitor", "nexus_turret")
CONTROL_FIELDS = ("outerTurretsDiff", "innerTurretsDiff", "inhibTurretsDiff", "nexusTurretsDiff",
                  "inhibsDownDiff", "dragonKillsDiff", "soulPointsDiff", "voidgrubsDiff", "heraldDiff",
                  "baronDiff", "elderDiff")
ASSOCIATION = "observed-association"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--dataset", required=True)
    parser.add_argument("--models", required=True, help="Directory written by train_state_models.py")
    parser.add_argument("--publish", required=True, help="Root of the dev-served game-state data, e.g. public/data/game-state")
    parser.add_argument("--threads", type=int, default=3)
    args = parser.parse_args(argv)
    started = time.time()
    dataset_dir, models_dir, publish_root = Path(args.dataset), Path(args.models), Path(args.publish)
    card = json.loads((models_dir / "model-card.json").read_text(encoding="utf8"))
    table = sf.load_frames(dataset_dir)
    contexts = {context["matchId"]: context for context in sf.read_contexts(dataset_dir)}
    rows = table.rows("train", "calibrate", "test")
    log(f"{len(rows)} in-patch frames")

    value, crossfit = crossfit_value(table, rows, card, args.threads)
    log(f"cross-fit V done at {time.time() - started:.0f}s: {crossfit['overall']}")
    frames = FrameView(table, rows, value, contexts)
    champions = champion_scaling(frames)
    log(f"champion scaling done at {time.time() - started:.0f}s ({len(champions['entries'])} published)")
    gold = gold_value(table, rows)
    log(f"gold value done at {time.time() - started:.0f}s")
    objectives = objective_value(frames)
    log(f"objective value done at {time.time() - started:.0f}s")

    dataset_id = f"{card['platform'].lower()}-{card['patch']}"
    meta = {
        "productsVersion": PRODUCTS_VERSION,
        "datasetId": dataset_id,
        "platform": card["platform"],
        "population": card["population"],
        "patch": card["patch"],
        "createdAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "matches": int(len(np.unique(table.match[rows]))),
        "frames": int(len(rows)),
        "evidence": ASSOCIATION,
        "sampling": public_sampling(table.manifest.get("sampling")),
    }
    out_dir = publish_root / dataset_id
    out_dir.mkdir(parents=True, exist_ok=True)
    write_json(out_dir / "model-card.json", {**meta, "card": web_card(card), "crossFit": crossfit}, compact=True)
    write_json(out_dir / "champion-scaling.json", {**meta, **champions}, compact=True)
    write_json(out_dir / "gold-value.json", {**meta, **gold}, compact=True)
    write_json(out_dir / "objective-value.json", {**meta, **objectives}, compact=True)
    update_index(publish_root, meta)
    print(json.dumps({"published": str(out_dir), "seconds": round(time.time() - started)}, indent=2))
    return 0


def crossfit_value(table: sf.FrameTable, rows: np.ndarray, card: dict, threads: int) -> tuple[np.ndarray, dict]:
    """Out-of-fold V for every in-patch frame: fold k is scored by a model trained on three other
    folds and calibrated on the fourth, using the selected family's settings."""
    family = card["selected"]
    config = card["candidates"][family]["config"]
    matches = np.unique(table.match[rows])
    fold_of_match = np.empty(table.match.max() + 1, dtype=np.int8)
    fold_of_match[np.random.default_rng(23).permutation(matches)] = np.arange(len(matches)) % FOLDS
    fold = fold_of_match[table.match[rows]]
    value = np.full(len(table.y), np.nan)
    for k in range(FOLDS):
        calibrate_fold = (k + 1) % FOLDS
        train_rows = rows[(fold != k) & (fold != calibrate_fold)]
        calibrate_rows = rows[fold == calibrate_fold]
        score_rows = rows[fold == k]
        candidate = fit_candidate(family, table, train_rows, calibrate_rows, lam=config.get("lambda", 1.0),
                                  threads=threads, rounds=config.get("bestIteration"))
        value[score_rows] = candidate.score(table.x[score_rows])
        log(f"cross-fit fold {k + 1}/{FOLDS}")
    gold = table.x[rows, sf.FEATURE_INDEX["teamGoldDiff"]]
    metrics = sf.calibration_slices(table.y[rows], value[rows], table.weight[rows], table.minute[rows], gold)
    return value, {"family": family, "folds": FOLDS, "overall": metrics["overall"], "byMinute": metrics["byMinute"]}


class FrameView:
    """In-patch frames with cross-fitted V, joined to match context."""

    def __init__(self, table: sf.FrameTable, rows: np.ndarray, value: np.ndarray, contexts: dict[str, dict]):
        order = np.lexsort((table.minute[rows], table.match[rows]))
        self.rows = rows[order]
        self.match = table.match[self.rows]
        self.minute = table.minute[self.rows].astype(np.float64)
        self.frame_ms = table.frame_ms[self.rows].astype(np.int64)
        self.y = table.y[self.rows].astype(np.float64)
        self.weight = table.weight[self.rows].astype(np.float64)
        self.value = value[self.rows]
        self.match_ids = table.match_ids
        self.contexts = contexts
        self.match_list = np.unique(self.match)
        starts = np.searchsorted(self.match, self.match_list)
        self.span = dict(zip(self.match_list.tolist(), zip(starts.tolist(), np.append(starts[1:], len(self.match)).tolist())))

    def context(self, match: int) -> dict:
        return self.contexts[self.match_ids[match]]


def hat_basis(minute: np.ndarray) -> np.ndarray:
    """Piecewise-linear basis on KNOTS; a coefficient is the curve's value at its knot."""
    m = np.clip(np.asarray(minute, dtype=np.float64), KNOTS[0], KNOTS[-1])
    basis = np.zeros((len(m), len(KNOTS)))
    upper = np.clip(np.searchsorted(KNOTS, m, side="right"), 1, len(KNOTS) - 1)
    lower = upper - 1
    span = KNOTS[upper] - KNOTS[lower]
    t = (m - KNOTS[lower]) / span
    basis[np.arange(len(m)), lower] = 1 - t
    basis[np.arange(len(m)), upper] += t
    return basis


def smoothness_penalty(size: int, smooth: float, ridge: float) -> np.ndarray:
    second = np.diff(np.eye(size), n=2, axis=0)
    return smooth * second.T @ second + ridge * np.eye(size)


def champion_scaling(frames: FrameView) -> dict:
    side_value = {"blue": frames.value, "red": 1 - frames.value}
    side_y = {"blue": frames.y, "red": 1 - frames.y}
    durations = {match: frames.context(match)["gameDurationMinutes"] for match in frames.match_list.tolist()}
    overall_running = [float(np.mean([duration >= m for duration in durations.values()])) for m in CURVE_MINUTES]
    groups: dict[tuple[int, str], list[tuple[str, int]]] = {}
    names: dict[int, str] = {}
    for match in frames.match_list.tolist():
        context = frames.context(match)
        names.update({int(key): value for key, value in context["championNames"].items()})
        for side in sf.SIDES:
            for role, champion in context["champions"][side].items():
                if champion:
                    groups.setdefault((champion, role), []).append((side, match))
    penalty = smoothness_penalty(len(KNOTS), CHAMPION_SMOOTH, CHAMPION_RIDGE)
    curve_basis = hat_basis(CURVE_MINUTES)
    rng = np.random.default_rng(31)
    entries, suppressed = [], 0
    for (champion, role), appearances in sorted(groups.items()):
        if len(appearances) < CHAMPION_MIN_MATCHES:
            suppressed += 1
            continue
        index, sides, cluster = [], [], []
        for position, (side, match) in enumerate(appearances):
            start, end = frames.span[match]
            index.append(np.arange(start, end))
            sides.append(np.full(end - start, side == "blue"))
            cluster.append(np.full(end - start, position))
        index, blue, cluster = np.concatenate(index), np.concatenate(sides), np.concatenate(cluster)
        v = np.where(blue, side_value["blue"][index], side_value["red"][index])
        y = np.where(blue, side_y["blue"][index], side_y["red"][index])
        w = frames.weight[index]
        basis = hat_basis(frames.minute[index])
        offset = sf.logit(v)
        beta = penalized_offset_fit(basis, y, w, offset, penalty)
        replicates = bootstrap_offset_fit(basis, y, w, offset, penalty, beta, cluster, len(appearances), rng)
        curve = sf.sigmoid(curve_basis @ beta)
        band = sf.sigmoid(replicates @ curve_basis.T)
        duration = np.array([durations[match] for _, match in appearances])
        running = np.array([(duration >= m).sum() for m in CURVE_MINUTES])
        wins = sum(int(frames.context(match)["blueWin"] == (side == "blue")) for side, match in appearances)
        at = {m: int(np.flatnonzero(CURVE_MINUTES == m)[0]) for m in (15, 30)}
        delta = band[:, at[30]] - band[:, at[15]]
        entries.append({
            "championId": champion,
            "championName": names.get(champion, str(champion)),
            "role": role,
            "matches": len(appearances),
            "winRate": wins / len(appearances),
            "lowSample": len(appearances) < CHAMPION_LOW_SAMPLE_MATCHES,
            "scalingDelta": round_float(curve[at[30]] - curve[at[15]]),
            "scalingDeltaLow": round_float(np.quantile(delta, 0.025)),
            "scalingDeltaHigh": round_float(np.quantile(delta, 0.975)),
            "curve": [
                {
                    "minute": int(m),
                    "p": round_float(curve[i]),
                    "low": round_float(np.quantile(band[:, i], 0.025)),
                    "high": round_float(np.quantile(band[:, i], 0.975)),
                    "running": int(running[i]),
                }
                for i, m in enumerate(CURVE_MINUTES) if running[i] >= CHAMPION_MIN_RUNNING
            ],
        })
    return {
        "method": {
            "estimand": "Win probability for the champion's team when the cross-fitted state model gives 50%, by minute",
            "model": "logistic offset on logit(V) with a piecewise-linear minute curve (knots "
                     + ", ".join(str(int(k)) for k in KNOTS) + "), ridge-shrunk toward 50%",
            "interval": f"match-clustered Poisson bootstrap, {CHAMPION_REPLICATES} replicates, 95%",
            "minimumMatches": CHAMPION_MIN_MATCHES,
            "lowSampleBelow": CHAMPION_LOW_SAMPLE_MATCHES,
            "minimumRunning": CHAMPION_MIN_RUNNING,
            "survivorshipNote": "Later minutes only include games that lasted that long.",
        },
        "overallRunning": [{"minute": int(m), "share": round_float(share)} for m, share in zip(CURVE_MINUTES, overall_running)],
        "suppressed": suppressed,
        "entries": entries,
    }


def penalized_offset_fit(basis: np.ndarray, y: np.ndarray, w: np.ndarray, offset: np.ndarray,
                         penalty: np.ndarray, iterations: int = 25) -> np.ndarray:
    beta = np.zeros(basis.shape[1])
    for _ in range(iterations):
        p = sf.sigmoid(offset + basis @ beta)
        gradient = basis.T @ (w * (p - y)) + penalty @ beta
        hessian = (basis * (w * p * (1 - p))[:, None]).T @ basis + penalty
        step = np.linalg.solve(hessian, gradient)
        beta -= step
        if np.max(np.abs(step)) < 1e-9:
            break
    return beta


def bootstrap_offset_fit(basis, y, w, offset, penalty, beta, cluster, clusters, rng, iterations: int = 4) -> np.ndarray:
    """Poisson match weights; Newton from the full-sample fit, vectorized over replicates."""
    draws = rng.poisson(1.0, size=(CHAMPION_REPLICATES, clusters)).astype(np.float64)
    weights = draws[:, cluster] * w
    betas = np.tile(beta, (CHAMPION_REPLICATES, 1))
    for _ in range(iterations):
        p = sf.sigmoid(offset[None, :] + betas @ basis.T)
        gradient = (weights * (p - y[None, :])) @ basis + betas @ penalty
        curvature = weights * p * (1 - p)
        hessian = np.stack([(curvature * basis[:, i]) @ basis for i in range(basis.shape[1])], axis=1) + penalty
        betas -= np.linalg.solve(hessian, gradient[:, :, None])[:, :, 0]
    return betas


def gold_value(table: sf.FrameTable, rows: np.ndarray) -> dict:
    """Minute-varying logistic decomposition: per-role gold and XP leads on the hat basis, with
    objective and structure counts as linear-in-minute controls. No intercept, so V(even) = 50%."""
    fit_rows = table.rows("train", "calibrate")
    test_rows = table.rows("test")
    design_names = []
    for role in sf.ROLE_ORDER:
        for field in ("totalGold", "xp"):
            design_names.extend(f"{role}.{field}@{int(k)}" for k in KNOTS)
    design_names.extend(f"{name}{suffix}" for name in CONTROL_FIELDS for suffix in ("", "*t"))

    def design(selection: np.ndarray) -> np.ndarray:
        x = table.x[selection]
        basis = hat_basis(x[:, sf.FEATURE_INDEX["minute"]])
        t = (x[:, sf.FEATURE_INDEX["minute"]].astype(np.float64) - 15) / 10
        blocks = []
        for role in sf.ROLE_ORDER:
            for field in ("totalGold", "xp"):
                lead = x[:, sf.FEATURE_INDEX[f"roles.{role}.{field}"]].astype(np.float64) / 1000
                blocks.append(basis * lead[:, None])
        for name in CONTROL_FIELDS:
            control = x[:, sf.FEATURE_INDEX[name]].astype(np.float64)
            blocks.append(np.stack([control, control * t], axis=1))
        return np.concatenate(blocks, axis=1)

    width = len(design_names)
    penalty = np.zeros((width, width))
    block = smoothness_penalty(len(KNOTS), DECOMP_SMOOTH, DECOMP_RIDGE)
    for start in range(0, 10 * len(KNOTS), len(KNOTS)):
        penalty[start:start + len(KNOTS), start:start + len(KNOTS)] = block
    penalty[10 * len(KNOTS):, 10 * len(KNOTS):] = DECOMP_RIDGE * np.eye(width - 10 * len(KNOTS))
    x_fit = design(fit_rows)
    y_fit = table.y[fit_rows].astype(np.float64)
    w_fit = table.weight[fit_rows].astype(np.float64)
    beta = penalized_offset_fit(x_fit, y_fit, w_fit, np.zeros(len(fit_rows)), penalty, iterations=40)
    covariance = cluster_robust_covariance(x_fit, y_fit, w_fit, beta, penalty, table.match[fit_rows])
    p_test = sf.sigmoid(design(test_rows) @ beta)
    test_metrics = sf.summarize(table.y[test_rows], p_test, table.weight[test_rows])

    curve_basis = hat_basis(CURVE_MINUTES)
    series = []
    for role_index, role in enumerate(sf.ROLE_ORDER):
        for field_index, field in enumerate(("totalGold", "xp")):
            start = (role_index * 2 + field_index) * len(KNOTS)
            coefficients = beta[start:start + len(KNOTS)]
            cov = covariance[start:start + len(KNOTS), start:start + len(KNOTS)]
            effect = curve_basis @ coefficients
            se = np.sqrt(np.einsum("ij,jk,ik->i", curve_basis, cov, curve_basis))
            series.append({
                "role": role,
                "resource": "gold" if field == "totalGold" else "xp",
                "points": [
                    {
                        "minute": int(m),
                        "deltaWinProbability": round_float(sf.sigmoid(effect[i]) - 0.5),
                        "low": round_float(sf.sigmoid(effect[i] - Z95 * se[i]) - 0.5),
                        "high": round_float(sf.sigmoid(effect[i] + Z95 * se[i]) - 0.5),
                    }
                    for i, m in enumerate(CURVE_MINUTES)
                ],
            })
    lead_frames = np.abs(table.x[rows][:, [sf.FEATURE_INDEX[f"roles.{role}.totalGold"] for role in sf.ROLE_ORDER]])
    return {
        "method": {
            "estimand": "Change in win probability at an even game state for +1000 gold (or +1000 XP) on one role, "
                        "other roles' leads and objective counts held fixed",
            "model": "logistic regression without intercept; per-role gold and XP leads times a piecewise-linear "
                     "minute curve (smoothness-penalized), objective and structure differences as controls",
            "interval": "cluster-robust (by match) sandwich standard errors, 95%",
            "fitSplits": ["train", "calibrate"],
            "testMetrics": test_metrics,
            "fitMatches": int(len(np.unique(table.match[fit_rows]))),
            "fitFrames": int(len(fit_rows)),
            "medianAbsRoleGoldLead": round_float(float(np.median(lead_frames))),
        },
        "series": series,
    }


def cluster_robust_covariance(x, y, w, beta, penalty, cluster) -> np.ndarray:
    p = sf.sigmoid(x @ beta)
    hessian = (x * (w * p * (1 - p))[:, None]).T @ x + penalty
    scores = x * (w * (p - y))[:, None]
    _, groups = np.unique(cluster, return_inverse=True)
    per_cluster = np.zeros((groups.max() + 1, x.shape[1]))
    np.add.at(per_cluster, groups, scores)
    meat = per_cluster.T @ per_cluster
    bread = np.linalg.inv(hessian)
    return bread @ meat @ bread


def objective_value(frames: FrameView) -> dict:
    takes = []
    for match in frames.match_list.tolist():
        start, end = frames.span[match]
        frame_ms = frames.frame_ms[start:end]
        value = frames.value[start:end]
        context = frames.context(match)
        dragons = {100: 0, 200: 0}
        windows: dict[tuple[str, int, int], dict] = {}
        kinds_in_window: dict[int, set[str]] = {}
        for event in context["objectives"]:
            kind, team, t = event["kind"], event["team"], event["timestampMs"]
            if kind == "dragon":
                dragons[team] += 1
                if dragons[team] == 4:
                    kind = "dragon_soul"
            before = int(np.searchsorted(frame_ms, t, side="right")) - 1
            if before < 0 or before + 1 >= len(frame_ms):
                continue
            kinds_in_window.setdefault(before, set()).add(kind)
            key = (kind, team, before)
            if key not in windows:
                v_before = value[before] if team == 100 else 1 - value[before]
                v_after = value[before + 1] if team == 100 else 1 - value[before + 1]
                windows[key] = {"kind": kind, "minute": t / 60_000, "before": v_before, "delta": v_after - v_before,
                                "match": match, "window": before}
        for take in windows.values():
            take["contested"] = len(kinds_in_window[take["window"]]) > 1
            takes.append(take)
    kinds = np.array([take["kind"] for take in takes])
    minutes = np.array([take["minute"] for take in takes])
    before = np.array([take["before"] for take in takes])
    delta = np.array([take["delta"] for take in takes])
    contested = np.array([take["contested"] for take in takes])
    _, cluster = np.unique(np.array([take["match"] for take in takes]), return_inverse=True)
    draws = np.random.default_rng(41).poisson(1.0, size=(OBJECTIVE_REPLICATES, cluster.max() + 1)).astype(np.float64)
    bucket = np.digitize(minutes, OBJECTIVE_MINUTE_EDGES)

    def summarize(mask: np.ndarray) -> dict | None:
        if mask.sum() < 20:
            return None
        weights = draws[:, cluster[mask]]
        boot = (weights @ delta[mask]) / np.maximum(weights.sum(axis=1), 1e-12)
        return {
            "n": int(mask.sum()),
            "meanDelta": round_float(float(delta[mask].mean())),
            "low": round_float(np.quantile(boot, 0.025)),
            "high": round_float(np.quantile(boot, 0.975)),
            "meanBefore": round_float(float(before[mask].mean())),
            "contestedShare": round_float(float(contested[mask].mean())),
        }

    rows = []
    for kind in OBJECTIVE_ORDER:
        of_kind = kinds == kind
        if not of_kind.any():
            continue
        rows.append({
            "kind": kind,
            "all": summarize(of_kind),
            "byMinute": [{"bucket": label, "stats": summarize(of_kind & (bucket == i))}
                         for i, label in enumerate(OBJECTIVE_MINUTE_LABELS)],
        })
    return {
        "method": {
            "estimand": "Change in cross-fitted V for the taking team from the last minute frame before the objective "
                        "to the first frame after it",
            "caveat": "Association, not the causal effect of choosing the objective: the window also contains the "
                      "fight or pressure that made the objective available.",
            "interval": f"match-clustered Poisson bootstrap, {OBJECTIVE_REPLICATES} replicates, 95%",
            "grouping": "takes of the same kind by the same team within one minute window count once (a grub camp, "
                        "two towers in a push)",
            "minimumTakes": 20,
        },
        "minuteBuckets": list(OBJECTIVE_MINUTE_LABELS),
        "rows": rows,
    }


def web_card(card: dict) -> dict:
    candidates = {}
    for family, candidate in card["candidates"].items():
        candidates[family] = {key: value for key, value in candidate.items() if key not in ("config",)}
        candidates[family]["test"] = {key: value for key, value in candidate["test"].items() if key != "slices"}
    return {key: value for key, value in card.items() if key not in ("candidates", "sampling")} | {"candidates": candidates}


def public_sampling(sampling: dict | None) -> dict | None:
    """Regime and tier mix without the local labels path."""
    return None if sampling is None else {key: value for key, value in sampling.items() if key != "labelsDir"}


def update_index(root: Path, meta: dict) -> None:
    path = root / "index.json"
    index = json.loads(path.read_text(encoding="utf8")) if path.exists() else {"datasets": []}
    datasets = [entry for entry in index["datasets"] if entry["datasetId"] != meta["datasetId"]]
    datasets.append({key: meta[key] for key in ("datasetId", "platform", "population", "patch", "createdAt", "matches")})
    datasets.sort(key=lambda entry: entry["datasetId"])
    write_json(path, {"schemaVersion": PRODUCTS_VERSION, "datasets": datasets}, compact=True)


def round_float(value: float, digits: int = 4) -> float:
    return round(float(value), digits)


def log(message: str) -> None:
    print(f"[products] {message}", file=sys.stderr, flush=True)


if __name__ == "__main__":
    sys.exit(main())
