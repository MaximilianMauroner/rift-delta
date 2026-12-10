#!/usr/bin/env python3
"""Derive game-state insights from a trained V(S_t) and publish compact JSON for the web app.

Every product is an observational association in the sampled population:
  champion-scaling   the champion's team's win probability when a state model without champion
                     stat totals gives 50%, by minute: a logistic offset on that cross-fitted V with
                     a per-champion level plus smooth, zero-sum minute deviations shrunk toward the
                     level, and a player-clustered bootstrap. The shape metric is checked on
                     simulated flat curves before it is published.
  gold-value         change in win probability from a side-neutral even state per +1000 gold lead
                     in one role, by minute, with nothing else held fixed (total association)
  objective-value    change in V for the taking team across the minute that contains each objective;
                     a take that ends the game uses the result as the after-value. The headline counts
                     takes that start with the same number of players dead on each side
V is cross-fitted (5 match-grouped folds, early stopping inside each fold) so no frame is scored
by a model that saw its match. Each fold's calibrator and Elder term are fit on another fold, in
the form the selected model's card names. Every frame counts once.
"""

from __future__ import annotations

import os

# One BLAS thread unless the caller sets more. The dense solves in the logistic and calibrator fits
# are small, and one OpenBLAS thread per core made them up to 100 times slower on a busy machine.
# LightGBM and the thesis network take their thread counts from --threads.
os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")

import argparse
import hashlib
import json
import math
import sys
import time
from pathlib import Path

import numpy as np

import state_frames as sf
from train_state_models import STAT_TOTAL_FEATURES, calibrate, fit_raw, holder_gap, write_json

PRODUCTS_VERSION = "game-state-products-v5"
FOLDS = 5
FOLD_EARLY_STOP_SHARE = 0.15
Z95 = 1.959964
KNOTS = np.array([2, 5, 10, 15, 20, 25, 30, 35, 40], dtype=np.float64)
# Extra gold knots around minute 14, where turret plates fall and gold leads change value quickly.
GOLD_KNOTS = np.array([2, 5, 10, 12, 14, 15, 16, 18, 20, 25, 30, 35, 40], dtype=np.float64)
CURVE_MINUTES = np.arange(2, 41)
SHAPE_FROM, SHAPE_TO = 15, 30
CHAMPION_MIN_MATCHES = 100
CHAMPION_LOW_SAMPLE_MATCHES = 300
CHAMPION_MIN_EFFECTIVE_PLAYERS = 20
# Below this many effective players a one-step bootstrap from the full-sample curvature is too
# narrow (a replicate that drops a dominant player loses much of the curvature), so each replicate
# is refit to convergence.
CHAMPION_EXACT_BOOTSTRAP_BELOW = 40
CHAMPION_REFIT_BATCH = 50
CHAMPION_REFIT_ITERATIONS = 12
CHAMPION_MIN_RUNNING = 30
CHAMPION_LEVEL_RIDGE = 1.0
CHAMPION_DEVIATION_SMOOTH = 40.0
CHAMPION_DEVIATION_RIDGE = 2.0
CHAMPION_ZERO_SUM = 1e4
CHAMPION_REPLICATES = 1000
FDR_Q = 0.05
GATE_SIZES = (150, 300, 1000)
GATE_WIN_RATES = (0.35, 0.50, 0.60)
GATE_BIAS_TRIALS = {150: 4000, 300: 2000, 1000: 800}  # Monte Carlo SE of the mean shape near 0.1 pp
GATE_COVERAGE_TRIALS = 400
GATE_MAX_BIAS = 0.003
GATE_COVERAGE = (0.90, 0.98)
GOLD_SMOOTH = 200.0
GOLD_RIDGE = 1.0
GOLD_LEAD = 1000.0
GOLD_MIN_SUPPORT = 0.05
OBJECTIVE_REPLICATES = 1000
OBJECTIVE_MIN_MATCHES = 20
OBJECTIVE_MINUTE_EDGES = (10, 15, 20, 25, 30, 35)
OBJECTIVE_MINUTE_LABELS = ("0-10", "10-15", "15-20", "20-25", "25-30", "30-35", "35+")
OBJECTIVE_ORDER = ("voidgrub", "herald", "dragon", "dragon_soul", "baron", "elder",
                   "outer_turret", "inner_turret", "base_turret", "inhibitor", "nexus_turret")
ASSOCIATION = "observed-association"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--dataset", required=True)
    parser.add_argument("--models", required=True, help="Directory written by train_state_models.py")
    parser.add_argument("--publish", required=True, help="Root of the dev-served game-state data, e.g. public/data/game-state")
    parser.add_argument("--threads", type=int, default=3)
    parser.add_argument("--values", help="Directory to cache the cross-fit's raw fold predictions")
    parser.add_argument("--benchmark", help="benchmark.json from benchmark_state_models.py; summarized on the model card")
    args = parser.parse_args(argv)
    started = time.time()
    dataset_dir, models_dir, publish_root = Path(args.dataset), Path(args.models), Path(args.publish)
    card = json.loads((models_dir / "model-card.json").read_text(encoding="utf8"))
    table = sf.load_frames(dataset_dir)
    contexts = {context["matchId"]: context for context in sf.read_contexts(dataset_dir)}
    rows = table.rows("train", "calibrate", "test")
    log(f"{len(rows)} in-patch frames")

    cache = Path(args.values) if args.values else None
    value, crossfit = crossfit_value(table, rows, card, args.threads, (), cache, "value")
    log(f"cross-fit V done at {time.time() - started:.0f}s: {crossfit['overall']}")
    value_ns, crossfit_ns = crossfit_value(table, rows, card, args.threads, STAT_TOTAL_FEATURES, cache, "value-no-stats")
    log(f"cross-fit V without stat totals done at {time.time() - started:.0f}s: {crossfit_ns['overall']}")
    champions = champion_scaling(FrameView(table, rows, value_ns, contexts), crossfit_ns)
    log(f"champion scaling done at {time.time() - started:.0f}s ({len(champions['entries'])} published, "
        f"gate passed={champions['method']['flatCurveGate']['passed']})")
    gold, gold_rows = gold_value(table)
    log(f"gold value done at {time.time() - started:.0f}s")
    objectives = objective_value(FrameView(table, rows, value, contexts), card["calibration"]["elderTerm"])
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
    gold_meta = {**meta, "matches": int(len(np.unique(table.match[gold_rows]))), "frames": int(len(gold_rows))}
    out_dir = publish_root / dataset_id
    out_dir.mkdir(parents=True, exist_ok=True)
    benchmark = json.loads(Path(args.benchmark).read_text(encoding="utf8")) if args.benchmark else None
    write_json(out_dir / "model-card.json", {**meta, "card": web_card(card, benchmark), "crossFit": crossfit}, compact=True)
    write_json(out_dir / "champion-scaling.json", {**meta, **champions}, compact=True)
    write_json(out_dir / "gold-value.json", {**gold_meta, **gold}, compact=True)
    write_json(out_dir / "objective-value.json", {**meta, **objectives}, compact=True)
    update_index(publish_root, meta)
    print(json.dumps({"published": str(out_dir), "seconds": round(time.time() - started)}, indent=2))
    return 0


def crossfit_value(table: sf.FrameTable, rows: np.ndarray, card: dict, threads: int,
                   drop: tuple[str, ...] = (), cache: Path | None = None, name: str = "value") -> tuple[np.ndarray, dict]:
    """Out-of-fold P(blue wins) for every in-patch frame: fold k is scored by a model trained on
    three other folds (minus a random 15% of their matches, which early-stop it) and calibrated
    on the fourth, using the selected family's settings and calibrator form. When the selected
    model has an Elder term, each fold fits its own on the calibration fold."""
    family = card["selected"]
    config = card["candidates"][family]["config"]
    knots = tuple(card["calibration"]["slopeKnots"])
    with_elder = card["calibration"]["elderTerm"]["coefficient"] != 0.0
    matches = np.unique(table.match[rows])
    rng = np.random.default_rng(23)
    fold_of_match = np.empty(table.match.max() + 1, dtype=np.int8)
    fold_of_match[rng.permutation(matches)] = np.arange(len(matches)) % FOLDS
    stop_match = np.zeros(table.match.max() + 1, dtype=bool)
    stop_match[rng.choice(matches, size=int(len(matches) * FOLD_EARLY_STOP_SHARE), replace=False)] = True
    fold = fold_of_match[table.match[rows]]
    stopping = stop_match[table.match[rows]]
    key = hashlib.sha256(json.dumps({"frames": table.manifest["files"]["minuteFramesSha256"], "family": family,
                                     "params": config.get("params"), "lambda": config.get("lambda"), "drop": list(drop),
                                     "rows": hashlib.sha256(rows.tobytes()).hexdigest()},
                                    sort_keys=True, default=str).encode("utf8")).hexdigest()[:16]
    value = np.full(len(table.y), np.nan)
    iterations, elder = [], []
    for k in range(FOLDS):
        scored, calibrating = rows[fold == k], rows[fold == (k + 1) % FOLDS]
        path = cache / f"{name}-{key}-fold{k}.npz" if cache is not None else None
        if path is not None and path.exists():
            stored = np.load(path, allow_pickle=False)
            raw_scored, raw_calibrating, best = stored["scored"], stored["calibrating"], int(stored["best"])
        else:
            training = (fold != k) & (fold != (k + 1) % FOLDS)
            model = fit_raw(family, table, rows[training & ~stopping], rows[training & stopping],
                            lam=config.get("lambda", 1.0), threads=threads, drop=drop, params=config.get("params"))
            raw_scored, raw_calibrating = model.neutral(table.x[scored]), model.neutral(table.x[calibrating])
            best = int(model.config.get("bestIteration") or 0)
            del model
            if path is not None:
                path.parent.mkdir(parents=True, exist_ok=True)
                np.savez(path, scored=raw_scored, calibrating=raw_calibrating, best=best)
        calibrator = calibrate(raw_calibrating, table, calibrating, knots)
        value[scored] = sf.apply_calibrator(calibrator, raw_scored, table.minute[scored])
        if with_elder:
            coefficient = sf.fit_elder_term(sf.apply_calibrator(calibrator, raw_calibrating, table.minute[calibrating]),
                                            sf.elder_holders(table.x[calibrating]), table.y[calibrating].astype(np.float64))
            value[scored] = sf.apply_elder_term(coefficient, value[scored], sf.elder_holders(table.x[scored]))
            elder.append(coefficient)
        iterations.append(best)
        log(f"cross-fit fold {k + 1}/{FOLDS}{' without ' + ', '.join(drop) if drop else ''}")
    gold = table.x[rows, sf.FEATURE_INDEX["teamGoldDiff"]]
    metrics = sf.calibration_slices(table.y[rows], value[rows], table.minute[rows], gold)
    elder_gap = holder_gap(value[rows], table.y[rows].astype(np.float64), sf.elder_holders(table.x[rows]), table.match[rows])
    summary = {"family": family, "folds": FOLDS, "dropped": list(drop), "bestIterations": iterations,
               "slopeKnots": list(knots), "elderCoefficients": elder, "elderHeldResultMinusV": elder_gap,
               "overall": metrics["overall"], "byMinute": metrics["byMinute"]}
    if cache is not None:
        # The calibrated V the products read, for checks outside this script.
        np.savez(cache / f"{name}-{key}-calibrated.npz", value=value, metrics=np.asarray(json.dumps(summary)))
    return value, summary


class FrameView:
    """In-patch frames with cross-fitted V (P(blue wins)), joined to match context."""

    def __init__(self, table: sf.FrameTable, rows: np.ndarray, value: np.ndarray, contexts: dict[str, dict]):
        order = np.lexsort((table.minute[rows], table.match[rows]))
        self.rows = rows[order]
        self.match = table.match[self.rows]
        self.minute = table.minute[self.rows].astype(np.float64)
        self.frame_ms = table.frame_ms[self.rows].astype(np.int64)
        self.y = table.y[self.rows].astype(np.float64)
        self.value = value[self.rows]
        # Players dead on blue minus on red at each frame.
        self.dead_diff = (table.x[self.rows, sf.FEATURE_INDEX["deadBlue"]]
                          - table.x[self.rows, sf.FEATURE_INDEX["deadRed"]]).astype(np.int64)
        self.match_ids = table.match_ids
        self.contexts = contexts
        self.match_list = np.unique(self.match)
        starts = np.searchsorted(self.match, self.match_list)
        self.span = dict(zip(self.match_list.tolist(), zip(starts.tolist(), np.append(starts[1:], len(self.match)).tolist())))

    def context(self, match: int) -> dict:
        return self.contexts[self.match_ids[match]]

    def side_frames(self, appearances: list[tuple[str, int]]) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
        """Frame index, V and outcome from each appearance's side, and the appearance position per frame."""
        index, blue, position = [], [], []
        for slot, (side, match) in enumerate(appearances):
            start, end = self.span[match]
            index.append(np.arange(start, end))
            blue.append(np.full(end - start, side == "blue"))
            position.append(np.full(end - start, slot))
        index, blue, position = np.concatenate(index), np.concatenate(blue), np.concatenate(position)
        v = np.where(blue, self.value[index], 1 - self.value[index])
        y = np.where(blue, self.y[index], 1 - self.y[index])
        return index, v, y, position


def hat_basis(minute: np.ndarray, knots: np.ndarray = KNOTS) -> np.ndarray:
    """Piecewise-linear basis on `knots`; a coefficient is the curve's value at its knot."""
    m = np.clip(np.asarray(minute, dtype=np.float64), knots[0], knots[-1])
    basis = np.zeros((len(m), len(knots)))
    upper = np.clip(np.searchsorted(knots, m, side="right"), 1, len(knots) - 1)
    lower = upper - 1
    span = knots[upper] - knots[lower]
    t = (m - knots[lower]) / span
    basis[np.arange(len(m)), lower] = 1 - t
    basis[np.arange(len(m)), upper] += t
    return basis


def smoothness_penalty(size: int, smooth: float, ridge: float) -> np.ndarray:
    second = np.diff(np.eye(size), n=2, axis=0)
    return smooth * second.T @ second + ridge * np.eye(size)


# ---------------------------------------------------------------------------------------------
# Champion scaling


def champion_penalty() -> np.ndarray:
    """Coefficients are [level, deviation at each knot]. The level gets a light ridge; deviations
    are smoothed, shrunk toward the level (zero), and forced to sum to zero. No knot is pulled
    toward 50% on its own, so thin late minutes cannot tilt the curve."""
    size = len(KNOTS)
    penalty = np.zeros((size + 1, size + 1))
    penalty[0, 0] = CHAMPION_LEVEL_RIDGE
    ones = np.ones((size, 1))
    penalty[1:, 1:] = smoothness_penalty(size, CHAMPION_DEVIATION_SMOOTH, CHAMPION_DEVIATION_RIDGE) + CHAMPION_ZERO_SUM * ones @ ones.T
    return penalty


def champion_design(minute: np.ndarray) -> np.ndarray:
    basis = hat_basis(minute)
    return np.concatenate([np.ones((len(basis), 1)), basis], axis=1)


SHAPE_ROWS = champion_design(np.array([SHAPE_FROM, SHAPE_TO], dtype=np.float64))
CURVE_DESIGN = champion_design(CURVE_MINUTES)


def fit_champion_curve(minute: np.ndarray, v: np.ndarray, y: np.ndarray, cluster: np.ndarray,
                       rng: np.random.Generator, replicates: int = CHAMPION_REPLICATES,
                       exact: bool = False) -> tuple[np.ndarray, np.ndarray]:
    """Penalized offset fit plus Poisson cluster-bootstrap replicates of the coefficients. By
    default each replicate takes one Newton step from the fit (score bootstrap); with `exact`
    each replicate is refit to convergence with its own curvature."""
    design = champion_design(minute)
    offset = sf.logit(v)
    penalty = champion_penalty()
    beta = penalized_offset_fit(design, y, np.ones(len(y)), offset, penalty)
    _, groups = np.unique(cluster, return_inverse=True)
    draws = rng.poisson(1.0, size=(replicates, groups.max() + 1)).astype(np.float64)
    if exact:
        return beta, refit_replicates(design, y, offset, penalty, beta, draws[:, groups])
    p = sf.sigmoid(offset + design @ beta)
    hessian = (design * (p * (1 - p))[:, None]).T @ design + penalty
    scores = np.zeros((groups.max() + 1, design.shape[1]))
    np.add.at(scores, groups, design * (p - y)[:, None])
    steps = np.linalg.solve(hessian, ((draws - 1.0) @ scores).T).T
    return beta, beta[None, :] - steps


def refit_replicates(design: np.ndarray, y: np.ndarray, offset: np.ndarray, penalty: np.ndarray,
                     start: np.ndarray, weights: np.ndarray) -> np.ndarray:
    """Penalized offset fits for each row of frame weights, by batched Newton from `start`."""
    out = np.empty((len(weights), len(start)))
    for first in range(0, len(weights), CHAMPION_REFIT_BATCH):
        w = weights[first:first + CHAMPION_REFIT_BATCH]
        beta = np.repeat(start[None, :], len(w), axis=0)
        for _ in range(CHAMPION_REFIT_ITERATIONS):
            p = sf.sigmoid(offset[None, :] + beta @ design.T)
            gradient = (w * (p - y[None, :])) @ design + beta @ penalty
            hessian = np.einsum("bn,ni,nj->bij", w * p * (1 - p), design, design, optimize=True) + penalty
            step = np.linalg.solve(hessian, gradient[:, :, None])[:, :, 0]
            beta -= step
            if np.max(np.abs(step)) < 1e-7:
                break
        out[first:first + len(w)] = beta
    return out


def shape_of(beta: np.ndarray) -> np.ndarray:
    """Even-state win probability at SHAPE_TO minus at SHAPE_FROM, for one or many coefficient rows."""
    ends = sf.sigmoid(np.atleast_2d(beta) @ SHAPE_ROWS.T)
    return ends[:, 1] - ends[:, 0]


def effective_players(players: list[str]) -> tuple[int, float, float]:
    """Distinct players, inverse-Simpson effective count, and the largest player's share of games.
    Unknown players count as distinct."""
    keyed = [player or f"unknown-{index}" for index, player in enumerate(players)]
    _, counts = np.unique(keyed, return_counts=True)
    share = counts / counts.sum()
    return len(counts), float(1.0 / np.sum(share ** 2)), float(share.max())


def champion_scaling(frames: FrameView, crossfit: dict) -> dict:
    durations = {match: frames.context(match)["gameDurationMinutes"] for match in frames.match_list.tolist()}
    overall_running = [float(np.mean([duration >= m for duration in durations.values()])) for m in CURVE_MINUTES]
    groups: dict[tuple[int, str], list[tuple[str, int, str]]] = {}
    names: dict[int, str] = {}
    for match in frames.match_list.tolist():
        context = frames.context(match)
        names.update({int(key): value for key, value in context["championNames"].items()})
        for side in sf.SIDES:
            for role, champion in context["champions"][side].items():
                if champion:
                    groups.setdefault((champion, role), []).append((side, match, context["players"][side][role]))
    gate = flat_curve_gate(frames, np.random.default_rng(97))
    log(f"flat-curve gate: {json.dumps(gate)}")
    rng = np.random.default_rng(31)
    entries, suppressed = [], 0
    for (champion, role), appearances in sorted(groups.items()):
        if len(appearances) < CHAMPION_MIN_MATCHES:
            suppressed += 1
            continue
        index, v, y, position = frames.side_frames([(side, match) for side, match, _ in appearances])
        players = [player for _, _, player in appearances]
        player_ids = np.array([player or f"unknown-{slot}" for slot, player in enumerate(players)])
        distinct, effective, top_share = effective_players(players)
        beta, replicates = fit_champion_curve(frames.minute[index], v, y, player_ids[position], rng,
                                              exact=effective < CHAMPION_EXACT_BOOTSTRAP_BELOW)
        curve = sf.sigmoid(CURVE_DESIGN @ beta)
        band = sf.sigmoid(replicates @ CURVE_DESIGN.T)
        duration = np.array([durations[match] for _, match, _ in appearances])
        running = np.array([(duration >= m).sum() for m in CURVE_MINUTES])
        wins = sum(int(frames.context(match)["blueWin"] == (side == "blue")) for side, match, _ in appearances)
        ends_kept = all(running[CURVE_MINUTES == m][0] >= CHAMPION_MIN_RUNNING for m in (SHAPE_FROM, SHAPE_TO))
        few = effective < CHAMPION_MIN_EFFECTIVE_PLAYERS
        shape_boot = shape_of(replicates)
        estimate = float(shape_of(beta)[0])
        se = float(np.std(shape_boot, ddof=1))
        entries.append({
            "championId": champion,
            "championName": names.get(champion, str(champion)),
            "role": role,
            "matches": len(appearances),
            "winRate": wins / len(appearances),
            "lowSample": len(appearances) < CHAMPION_LOW_SAMPLE_MATCHES,
            "players": distinct,
            "effectivePlayers": round_float(effective, 1),
            "topPlayerShare": round_float(top_share),
            "fewPlayers": few,
            "level": round_float(float(sf.sigmoid(beta[0]))),
            "_shape": estimate if ends_kept and gate["passed"] and not few else None,
            "_se": se,
            "_low": float(np.quantile(shape_boot, 0.025)),
            "_high": float(np.quantile(shape_boot, 0.975)),
            # Too few players to tell the champion from its players: no shape, so no curve either.
            "curve": [] if few else [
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
    null_slope = horizon_null_slope(np.array(list(durations.values())))
    prior_sd = publish_shapes(entries, null_slope)
    return {
        "method": {
            "estimand": f"Win probability for the champion's team when a state model without champion stat totals "
                        f"gives 50%, by minute. Shape: that probability at minute {SHAPE_TO} minus at minute {SHAPE_FROM}.",
            "evenState": "Even means the state model gives the champion's team 50%. The model reads gold (total and "
                         "spread across roles), XP and levels, kills, objectives and structures, vision and map "
                         "position, who is dead and for how long, and active buffs, so a 50% game is usually close on "
                         "all of them, but one lead can also offset another. Champion stat totals (attack damage, "
                         "ability power, armor, magic resist, health, ability haste) are left out of this model so they "
                         "do not absorb the champion's own strength. The curve is a model estimate: a check on close "
                         "games alone can give a smaller change.",
            "model": "logistic offset on logit(V) with a champion level plus zero-sum, smoothness-penalized minute "
                     "deviations (knots " + ", ".join(str(int(k)) for k in KNOTS) + ") shrunk toward the level",
            "interval": f"player-clustered bootstrap, {CHAMPION_REPLICATES} replicates (each replicate refit to "
                        f"convergence for champions under {CHAMPION_EXACT_BOOTSTRAP_BELOW} effective players, one "
                        "Newton step otherwise); pointwise 95% bands; the cross-fitted V is treated as known",
            "ranking": "sorted by the empirical-Bayes shrunk shape, which pulls each raw shape toward its no-scaling "
                       f"reference; entries under {CHAMPION_LOW_SAMPLE_MATCHES} games or under "
                       f"{CHAMPION_MIN_EFFECTIVE_PLAYERS} effective players are left out of the sorted extremes, and "
                       f"entries under {CHAMPION_MIN_EFFECTIVE_PLAYERS} effective players publish no shape and no curve",
            "shrinkage": "normal prior centred on the no-scaling reference; its spread is fit by maximum likelihood "
                         "over ranked entries. The shrunk interval is the 95% posterior interval.",
            "shrinkagePriorSd": round_float(prior_sd),
            "multipleComparisons": f"Benjamini-Hochberg at a {FDR_Q:.0%} false discovery rate over ranked entries. "
                                   "Each test asks whether the raw shape differs from that entry's no-scaling "
                                   "reference, not from 0.",
            "colliderNote": f"Being even at minute {SHAPE_FROM} means different things for different champions: a "
                            "strong early champion that is only even has already lost its lead, and a weak early "
                            f"champion that is even has done better than usual. So part of a champion's scaling sits "
                            f"in its minute-{SHAPE_FROM} value, and known late-game champions can read flat here.",
            "horizonNote": "Late games have less time left to play, and a team that is only even at minute 30 tends to "
                           "be weaker than the state shows. So a champion with a steady edge and no scaling still "
                           "reads below zero here when it wins often, and above zero when it loses often.",
            "horizonNullSlope": round_float(null_slope),
            "minimumMatches": CHAMPION_MIN_MATCHES,
            "lowSampleBelow": CHAMPION_LOW_SAMPLE_MATCHES,
            "minimumEffectivePlayers": CHAMPION_MIN_EFFECTIVE_PLAYERS,
            "minimumRunning": CHAMPION_MIN_RUNNING,
            "shapeFrom": SHAPE_FROM,
            "shapeTo": SHAPE_TO,
            "survivorshipNote": "Later minutes only include games that lasted that long.",
            "offsetModel": {"dropped": list(crossfit["dropped"]), "logLoss": crossfit["overall"]["logLoss"],
                            "ece": crossfit["overall"]["ece"]},
            "flatCurveGate": gate,
        },
        "overallRunning": [{"minute": int(m), "share": round_float(share)} for m, share in zip(CURVE_MINUTES, overall_running)],
        "suppressed": suppressed,
        "entries": entries,
    }


def publish_shapes(entries: list[dict], null_slope: float) -> float:
    """Fill shape, interval, no-scaling reference, shrunk shape with its posterior interval, and the
    BH flag; mark entries fit to rank. Returns the prior SD of shape around its reference."""
    for entry in entries:
        entry["shapeReference"] = round_float(null_slope * (entry["winRate"] - 0.5))
        alive = entry["_shape"] is not None
        entry["ranked"] = bool(alive and not entry["lowSample"] and not entry["fewPlayers"])
        entry["_excess"] = entry["_shape"] - null_slope * (entry["winRate"] - 0.5) if alive else None
    ranked = [entry for entry in entries if entry["ranked"]]
    tau2 = prior_variance(np.array([entry["_excess"] for entry in ranked]), np.array([entry["_se"] for entry in ranked]))
    z = np.array([entry["_excess"] / max(entry["_se"], 1e-12) for entry in ranked])
    q_values = benjamini_hochberg(np.array([math.erfc(abs(value) / math.sqrt(2)) for value in z]))
    for entry, q in zip(ranked, q_values):
        entry["_q"] = float(q)
    for entry in entries:
        alive = entry["_shape"] is not None
        weight = tau2 / (tau2 + entry["_se"] ** 2) if alive else 0.0
        reference = entry["_shape"] - entry["_excess"] if alive else 0.0
        shrunk = reference + weight * entry["_excess"] if alive else 0.0
        half = Z95 * math.sqrt(weight) * entry["_se"] if alive else 0.0
        entry["shape"] = round_float(entry["_shape"]) if alive else None
        entry["shapeLow"] = round_float(entry["_low"]) if alive else None
        entry["shapeHigh"] = round_float(entry["_high"]) if alive else None
        entry["shapeShrunk"] = round_float(shrunk) if alive else None
        entry["shapeShrunkLow"] = round_float(shrunk - half) if alive else None
        entry["shapeShrunkHigh"] = round_float(shrunk + half) if alive else None
        entry["qValue"] = round_float(entry["_q"]) if "_q" in entry else None
        entry["fdrSignificant"] = bool("_q" in entry and entry["_q"] <= FDR_Q)
        for key in [key for key in entry if key.startswith("_")]:
            del entry[key]
    return math.sqrt(tau2)


def prior_variance(excess: np.ndarray, se: np.ndarray) -> float:
    """Maximum-likelihood variance of true shapes around their references, given each raw excess
    is normal with its bootstrap SE: excess ~ N(0, tau2 + se^2)."""
    if len(excess) < 2:
        return 0.0
    def loglik(tau2: float) -> float:
        total = tau2 + se ** 2
        return float(-0.5 * np.sum(np.log(total) + excess ** 2 / total))
    grid = np.concatenate([[0.0], np.geomspace(1e-7, max(1e-6, 4 * float(np.var(excess))), 400)])
    best = grid[int(np.argmax([loglik(value) for value in grid]))]
    low, high = best / 1.05, best * 1.05 + 1e-9
    for _ in range(60):  # golden-section refinement around the best grid point
        a, b = low + 0.382 * (high - low), low + 0.618 * (high - low)
        low, high = (low, b) if loglik(a) > loglik(b) else (a, high)
    return float(max(0.0, (low + high) / 2))


def benjamini_hochberg(p_values: np.ndarray) -> np.ndarray:
    if len(p_values) == 0:
        return p_values
    order = np.argsort(p_values)
    ranked = p_values[order] * len(p_values) / np.arange(1, len(p_values) + 1)
    adjusted = np.minimum.accumulate(ranked[::-1])[::-1]
    q = np.empty_like(adjusted)
    q[order] = np.minimum(adjusted, 1.0)
    return q


def flat_curve_gate(frames: FrameView, rng: np.random.Generator) -> dict:
    """Simulated champions with a flat true curve on real trajectories: pick n real matches and the
    side that won in a Binomial(n, rate) share of them. Selecting on the outcome alone shifts the
    log-odds by the same constant at every state and minute, so the true shape is exactly 0."""
    matches = frames.match_list
    blue_won = np.array([frames.context(match)["blueWin"] == 1 for match in matches.tolist()])
    cells = []
    for n in GATE_SIZES:
        for rate in GATE_WIN_RATES:
            trials = GATE_BIAS_TRIALS[n]
            shapes, covered = [], 0
            for trial in range(trials):
                chosen = rng.choice(len(matches), size=n, replace=False)
                wins = rng.binomial(n, rate)
                sides = [("blue" if blue_won[c] == (slot < wins) else "red", int(matches[c])) for slot, c in enumerate(chosen)]
                index, v, y, position = frames.side_frames(sides)
                replicates = CHAMPION_REPLICATES if trial < GATE_COVERAGE_TRIALS else 0
                beta, draws = fit_champion_curve(frames.minute[index], v, y, position, rng, replicates)
                shapes.append(float(shape_of(beta)[0]))
                if replicates:
                    boot = shape_of(draws)
                    covered += int(np.quantile(boot, 0.025) <= 0 <= np.quantile(boot, 0.975))
            cells.append({
                "matches": n, "winRate": rate, "trials": trials, "coverageTrials": GATE_COVERAGE_TRIALS,
                "meanShape": round_float(float(np.mean(shapes)), 5),
                "meanShapeSe": round_float(float(np.std(shapes, ddof=1) / math.sqrt(trials)), 5),
                "coverage": round_float(covered / GATE_COVERAGE_TRIALS),
            })
    passed = all(abs(cell["meanShape"]) <= GATE_MAX_BIAS and GATE_COVERAGE[0] <= cell["coverage"] <= GATE_COVERAGE[1]
                 for cell in cells)
    return {"rule": f"|mean shape| <= {GATE_MAX_BIAS * 100:.1f} pp and 95% interval coverage in "
                    f"[{GATE_COVERAGE[0]:.0%}, {GATE_COVERAGE[1]:.0%}] for every cell",
            "passed": passed, "cells": cells}


def horizon_null_slope(durations: np.ndarray, tau2: float = 1 / 60) -> float:
    """Shape a champion with a constant per-minute edge (no scaling) gets, per unit of
    (win rate - 50%), when the game state is Brownian and game lengths are the observed ones.
    tau2 is the variance of team strength the state cannot see."""
    def phi(value: np.ndarray) -> np.ndarray:
        return 0.5 * (1 + np.vectorize(math.erf)(value / math.sqrt(2)))

    def even_state(mu: float, t: float) -> float:
        remaining = durations[durations >= t] - t
        drift = mu - mu * tau2 * t / (1 + tau2 * t)
        spread = np.sqrt(remaining + tau2 / (1 + tau2 * t) * remaining ** 2 + 1e-12)
        return float(np.mean(phi(drift * remaining / spread)))

    edges = np.array([-0.03, -0.01, 0.01, 0.03])
    rates = np.array([float(np.mean(phi(mu * durations / np.sqrt(durations + tau2 * durations ** 2)))) for mu in edges])
    shapes = np.array([even_state(mu, SHAPE_TO) - even_state(mu, SHAPE_FROM) for mu in edges])
    return float(np.polyfit(rates - 0.5, shapes, 1)[0])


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


# ---------------------------------------------------------------------------------------------
# Gold value


def gold_value(table: sf.FrameTable) -> tuple[dict, np.ndarray]:
    """Per role: logit P(win) = side term(t) + f(t) * role gold lead / 1000, nothing else held
    fixed. The published value is sigmoid(f(t)) - 50%: the change from a side-neutral even state."""
    fit_rows = table.rows("train", "calibrate")
    test_rows = table.rows("test")
    curve_basis = hat_basis(CURVE_MINUTES, GOLD_KNOTS)
    size = len(GOLD_KNOTS)
    penalty = np.zeros((2 * size, 2 * size))
    penalty[:size, :size] = smoothness_penalty(size, GOLD_SMOOTH, 0.0)
    penalty[size:, size:] = smoothness_penalty(size, GOLD_SMOOTH, GOLD_RIDGE)
    minute_fit = table.minute[fit_rows]
    basis_fit = hat_basis(minute_fit, GOLD_KNOTS)
    basis_test = hat_basis(table.minute[test_rows], GOLD_KNOTS)
    y_fit = table.y[fit_rows].astype(np.float64)
    series = []
    for role in sf.ROLE_ORDER:
        column = sf.FEATURE_INDEX[f"roles.{role}.totalGold"]
        lead_fit = table.x[fit_rows, column].astype(np.float64)
        design = np.concatenate([basis_fit, basis_fit * (lead_fit / GOLD_LEAD)[:, None]], axis=1)
        beta = penalized_offset_fit(design, y_fit, np.ones(len(y_fit)), np.zeros(len(y_fit)), penalty, iterations=40)
        covariance = cluster_robust_covariance(design, y_fit, beta, penalty, table.match[fit_rows])
        lead_test = table.x[test_rows, column].astype(np.float64)
        p_test = sf.sigmoid(np.concatenate([basis_test, basis_test * (lead_test / GOLD_LEAD)[:, None]], axis=1) @ beta)
        support = np.array([np.mean(np.abs(lead_fit[minute_fit == m]) >= GOLD_LEAD) if np.any(minute_fit == m) else 0.0
                            for m in CURVE_MINUTES])
        start = int(CURVE_MINUTES[np.argmax(support >= GOLD_MIN_SUPPORT)]) if np.any(support >= GOLD_MIN_SUPPORT) else None
        effect = curve_basis @ beta[size:]
        cov = covariance[size:, size:]
        se = np.sqrt(np.einsum("ij,jk,ik->i", curve_basis, cov, curve_basis))
        series.append({
            "role": role,
            "resource": "gold",
            "startMinute": start,
            "testLogLoss": round_float(sf.summarize(table.y[test_rows], p_test)["logLoss"]),
            "points": [
                {
                    "minute": int(m),
                    "deltaWinProbability": round_float(sf.sigmoid(effect[i]) - 0.5),
                    "low": round_float(sf.sigmoid(effect[i] - Z95 * se[i]) - 0.5),
                    "high": round_float(sf.sigmoid(effect[i] + Z95 * se[i]) - 0.5),
                    "leadShare": round_float(support[i]),
                }
                for i, m in enumerate(CURVE_MINUTES) if start is not None and m >= start
            ],
        })
    return {
        "method": {
            "estimand": "Change in win probability from a side-neutral even state that goes with a 1,000 gold lead "
                        "in one role over the opposing player in that role, by minute. Nothing else is held fixed, so "
                        "the value includes everything that tends to come with that lead (team gold, XP, objectives).",
            "model": "one logistic regression per role: a minute-varying side term plus the role's gold lead times a "
                     "smoothness-penalized piecewise-linear minute curve",
            "interval": "cluster-robust (by match) sandwich standard errors, 95%, pointwise",
            "support": f"each curve starts at the first minute where at least {GOLD_MIN_SUPPORT:.0%} of frames have a "
                       f"lead of {GOLD_LEAD:,.0f} gold or more in that role",
            "fitSplits": ["train", "calibrate"],
            "testMatches": int(len(np.unique(table.match[test_rows]))),
        },
        "series": series,
    }, fit_rows


def cluster_robust_covariance(x, y, beta, penalty, cluster) -> np.ndarray:
    p = sf.sigmoid(x @ beta)
    hessian = (x * (p * (1 - p))[:, None]).T @ x + penalty
    scores = x * (p - y)[:, None]
    _, groups = np.unique(cluster, return_inverse=True)
    per_cluster = np.zeros((groups.max() + 1, x.shape[1]))
    np.add.at(per_cluster, groups, scores)
    meat = per_cluster.T @ per_cluster
    bread = np.linalg.inv(hessian)
    return bread @ meat @ bread


# ---------------------------------------------------------------------------------------------
# Objective value


def objective_takes(frames: FrameView) -> list[dict]:
    """One take per (kind, team, minute window). V before is the last frame strictly before the
    objective; an objective exactly on a frame timestamp is already in that frame. When the game
    ends before the next frame, the after-value is the result (1 for a win, 0 for a loss). A take
    is even when both teams have the same number of players dead at the frame before."""
    takes = []
    for match in frames.match_list.tolist():
        start, end = frames.span[match]
        frame_ms = frames.frame_ms[start:end]
        value = frames.value[start:end]
        dead_diff = frames.dead_diff[start:end]
        context = frames.context(match)
        dragons = {100: 0, 200: 0}
        windows: dict[tuple[str, int, int], dict] = {}
        in_window: dict[int, list[tuple[str, int]]] = {}
        for event in context["objectives"]:
            kind, team, t = event["kind"], event["team"], event["timestampMs"]
            if kind == "dragon":
                dragons[team] += 1
                if dragons[team] == 4:
                    kind = "dragon_soul"
            before = int(np.searchsorted(frame_ms, t, side="left")) - 1
            if before < 0:
                continue
            in_window.setdefault(before, []).append((kind, team))
            key = (kind, team, before)
            if key in windows:
                continue
            blue = team == 100
            won = float(context["blueWin"] == (1 if blue else 0))
            v_before = value[before] if blue else 1 - value[before]
            ended = before + 1 >= len(frame_ms)
            if ended:
                v_after = won
            else:
                v_after = value[before + 1] if blue else 1 - value[before + 1]
            windows[key] = {"kind": kind, "team": team, "minute": t / 60_000, "before": v_before,
                            "delta": v_after - v_before, "excess": won - v_before, "ended": ended, "match": match,
                            "window": before, "even": bool(dead_diff[before] == 0)}
        for take in windows.values():
            others = [(kind, team) for kind, team in in_window[take["window"]] if (kind, team) != (take["kind"], take["team"])]
            take["contested"] = any(kind != take["kind"] for kind, _ in others)
            take["traded"] = any(kind == take["kind"] and team != take["team"] for kind, team in others)
            take["solo"] = not others
            takes.append(take)
    return takes


def objective_value(frames: FrameView, elder_term: dict) -> dict:
    takes = objective_takes(frames)
    kinds = np.array([take["kind"] for take in takes])
    minutes = np.array([take["minute"] for take in takes])
    before = np.array([take["before"] for take in takes])
    delta = np.array([take["delta"] for take in takes])
    excess = np.array([take["excess"] for take in takes])
    flags = {name: np.array([take[name] for take in takes]) for name in ("contested", "traded", "solo", "ended", "even")}
    _, cluster = np.unique(np.array([take["match"] for take in takes]), return_inverse=True)
    draws = np.random.default_rng(41).poisson(1.0, size=(OBJECTIVE_REPLICATES, cluster.max() + 1)).astype(np.float64)
    bucket = np.digitize(minutes, OBJECTIVE_MINUTE_EDGES)
    even = flags["even"]

    def clustered_mean(mask: np.ndarray, values: np.ndarray) -> tuple[float, float, float]:
        sums = np.bincount(cluster[mask], weights=values[mask], minlength=draws.shape[1])
        counts = np.bincount(cluster[mask], minlength=draws.shape[1])
        boot = (draws @ sums) / np.maximum(draws @ counts, 1e-12)
        return float(values[mask].mean()), float(np.quantile(boot, 0.025)), float(np.quantile(boot, 0.975))

    def mean_delta(mask: np.ndarray) -> dict | None:
        matches = len(np.unique(cluster[mask]))
        if matches < OBJECTIVE_MIN_MATCHES:
            return None
        mean, low, high = clustered_mean(mask, delta)
        return {"n": int(mask.sum()), "matches": matches, "meanDelta": round_float(mean),
                "low": round_float(low), "high": round_float(high)}

    def summarize(mask: np.ndarray) -> dict | None:
        """The headline: even takes in `mask`."""
        stats = mean_delta(mask & even)
        if stats is None:
            return None
        realized, realized_low, realized_high = clustered_mean(mask & even, excess)
        return {
            **stats,
            "realizedExcess": round_float(realized),
            "realizedExcessLow": round_float(realized_low),
            "realizedExcessHigh": round_float(realized_high),
            "meanBefore": round_float(float(before[mask & even].mean())),
            "contestedShare": round_float(float(flags["contested"][mask & even].mean())),
            "tradedShare": round_float(float(flags["traded"][mask & even].mean())),
            "gameEndedShare": round_float(float(flags["ended"][mask & even].mean())),
            "solo": mean_delta(mask & even & flags["solo"]),
        }

    rows = []
    for kind in OBJECTIVE_ORDER:
        of_kind = kinds == kind
        if not of_kind.any():
            continue
        rows.append({
            "kind": kind,
            "evenShare": round_float(float(even[of_kind].mean())),
            "even": summarize(of_kind),
            "allTakes": mean_delta(of_kind),
            "byMinute": [{"bucket": label, "even": summarize(of_kind & (bucket == i)), "allTakes": mean_delta(of_kind & (bucket == i))}
                         for i, label in enumerate(OBJECTIVE_MINUTE_LABELS)],
        })
    return {
        "method": {
            "estimand": "Change in cross-fitted V for the taking team from the last minute frame before the objective "
                        "to the first frame after it; when the game ends first, the after-value is the result",
            "even": "The main value counts only even takes: both teams had the same number of players dead at the "
                    "frame before. V counts who is dead, so when a fight ended before that frame, part of the take's "
                    "value is already in V before it, and how much depends on where the minute frame falls.",
            "allTakes": "All takes: every take, whatever the numbers dead at the frame before.",
            "comparability": "Not comparable with earlier versions of this table: V now counts deaths and buffs, and the "
                             "main value now counts even takes only.",
            "caveat": "Association, not the causal effect of choosing the objective: the minute also contains any "
                      "fight or pressure after the frame before, and V itself counts the objective.",
            "realizedExcess": "Realized: how often the taking team went on to win, minus V before the take. If V "
                              "were right about the state after the take, this would match the model change.",
            "buffNote": buff_note(elder_term),
            "interval": f"match-clustered Poisson bootstrap, {OBJECTIVE_REPLICATES} replicates, 95%",
            "grouping": "takes of the same kind by the same team within one minute window count once (a grub camp, "
                        "two towers in a push)",
            "solo": "solo takes share their minute window with no other objective by either team",
            "traded": "traded takes share their minute window with the other team taking the same kind",
            "minimumMatches": OBJECTIVE_MIN_MATCHES,
        },
        "minuteBuckets": list(OBJECTIVE_MINUTE_LABELS),
        "rows": rows,
    }


def versus_v(gap: float) -> str:
    """A result-minus-V gap in words, such as "0.7 pp less often"."""
    return f"{abs(gap) * 100:.1f} pp {'more' if gap > 0 else 'less'} often"


def buff_note(elder_term: dict) -> str:
    """What V knows about buffs, as the trees and the Elder term actually use them."""
    base = ("V sees who is dead and for how long, how many players hold the Baron buff, which team owns the Dragon "
            "Soul and, with a small effect, whether a team holds the Herald eye. ")
    if elder_term["works"]:
        held = elder_term["heldOutWith"]
        worst = max(abs(held["low"]), abs(held["high"])) * 100
        elder = ("Elder enters V through one extra term outside the trees, because too few frames hold Elder for the "
                 "trees to use it. On matches before the test split, the team holding Elder won "
                 f"{versus_v(held['estimate'])} than V with that term predicted (95% interval: "
                 f"{versus_v(held['low'])} to {versus_v(held['high'])}). That shows no clear average error, but V "
                 f"can still be off by up to {worst:.1f} pp. ")
    else:
        direction = "low" if elder_term["heldOutWith"]["estimate"] > 0 else "high"
        elder = ("Elder enters V through one extra term outside the trees, because too few frames hold Elder for the "
                 f"trees to use it, but V is still too {direction} on average while a team holds Elder. ")
    return (base + elder + "The Soul type and a summoned Herald have no effect on V. A buff that starts and ends "
            "between two minute frames is missed.")


# Comparison methods on the page, each shown in its stronger variant (raw or with our calibrator).
BENCHMARK_METHODS = (
    ("previous model", ("lightgbm-round2",)),
    ("per-player network after a 2024 thesis", ("thesis-mlp", "thesis-mlp-calibrated")),
    ("gold and XP win-rate table", ("gold-table", "gold-table-calibrated")),
)


def web_card(card: dict, benchmark: dict | None = None) -> dict:
    candidates = {}
    for family, candidate in card["candidates"].items():
        candidates[family] = {key: value for key, value in candidate.items() if key not in ("config",)}
        candidates[family]["test"] = {key: value for key, value in candidate["test"].items() if key != "slices"}
    hidden = ("candidates", "sampling", "lightgbmSearch", "benchmarkModels", "calibration")
    return ({key: value for key, value in card.items() if key not in hidden}
            | {"candidates": candidates, "benchmark": benchmark_summary(benchmark)})


def benchmark_summary(benchmark: dict | None) -> dict | None:
    """The selected model against each comparison method on the test split (the method's better
    variant): overall log loss difference with its paired interval, and in how many 4-minute
    buckets the selected model is clearly better or worse."""
    if benchmark is None:
        return None
    selected = benchmark["selected"]
    overall = benchmark["overall"]
    rows = []
    for label, variants in BENCHMARK_METHODS:
        present = [name for name in variants if name in overall["candidates"]]
        if not present:
            continue
        name = min(present, key=lambda variant: overall["candidates"][variant]["logLoss"])
        difference = paired_difference(overall, selected, name)
        buckets = [paired_difference(cell, selected, name) for cell in benchmark["fourMinute"].values()]
        rows.append({
            "model": name,
            "label": label,
            "logLoss": round_float(overall["candidates"][name]["logLoss"], 5),
            "difference": round_float(difference["difference"], 5),
            "low": round_float(difference["low"], 5),
            "high": round_float(difference["high"], 5),
            "bucketsBetter": sum(1 for row in buckets if row["high"] < 0),
            "bucketsWorse": sum(1 for row in buckets if row["low"] > 0),
            "buckets": len(buckets),
        })
    return {
        "selectedLogLoss": round_float(overall["candidates"][selected]["logLoss"], 5),
        "frames": overall["frames"],
        "matches": overall["matches"],
        "interval": "paired match-clustered bootstrap, 95%",
        "versus": rows,
    }


def paired_difference(cell: dict, selected: str, other: str) -> dict:
    """Selected minus other, log loss; negative means the selected model is better."""
    row = next(d for d in cell["differences"] if {d["first"], d["second"]} == {selected, other})
    sign = 1 if row["first"] == selected else -1
    low, high = sorted((sign * row["logLoss"]["low"], sign * row["logLoss"]["high"]))
    return {"difference": sign * row["logLoss"]["difference"], "low": low, "high": high}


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
