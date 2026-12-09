#!/usr/bin/env python3
"""Train and compare minute-by-minute win-probability models V(S_t) on an extracted dataset.

Candidates for V share the time-forward, match-grouped splits written by extract-dataset.ts:
  gold-baseline       team gold difference only, slope varying smoothly with minute
  logistic            regularized-logistic-v1 (train-state-model.ts semantics, TS-scorable artifact)
  lightgbm            gradient-boosted trees on every feature; settings picked from a small grid
Benchmark-only models, never selected:
  lightgbm-round2     the round-2 model: round-2 features and settings (state_frames.ROUND2_FEATURES) and its
                      cubic calibrator without the minute-35 slope bend
  thesis-mlp          per-player feed-forward network (state_baselines.py), raw and calibrated
  gold-table          minute x gold x XP win-rate table with objective terms, raw and calibrated
The train split is cut again by time: the oldest part fits each model (plus its team-swapped
mirror) and the newest part early-stops it and picks settings and the family. The calibrate split
only fits the minute calibrator, whose intercept is the blue-side term (P(blue) + P(red) = 1, but
an even state need not be 50%). The test split is only scored. Every frame counts once.
Outputs go to --out: state-model.json (selected), state-model.logistic.json, state-model.lgb.txt
(when selected), model-card.json, test-predictions.npz (every candidate on the test split, read by
benchmark_state_models.py) and raw-predictions.npz (uncalibrated V candidates on every split).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable

import numpy as np

import state_baselines as baselines
import state_frames as sf

STATE_MODEL_ARTIFACT_VERSION = "state-model-v2"
MODEL_CARD_VERSION = "game-state-model-card-v3"
INSTALL_HINT = "Install the model dependencies with: pip install -r tools/analytics/requirements-ml.txt"
FAMILIES = ("gold-baseline", "logistic", "lightgbm")
BENCHMARK_FAMILIES = ("lightgbm-round2", "thesis-mlp", "gold-table")
CALIBRATOR_DEGREE = 3
CALIBRATOR_LAMBDA = 1.0
EARLY_STOP_SHARE = 0.15
BOUNDARY_PAIRS = ((14, 15), (15, 16), (19, 20))
BOUNDARY_SAMPLE = 20_000
EVEN_STATE_MINUTES = (2, 5, 10, 15, 20, 25, 30, 35, 40)
LATE_MINUTE_EDGES = (25, 30, 35, 40)
LATE_MINUTE_LABELS = ("25-30", "30-35", "35-40", "40+")
STAT_TOTAL_FEATURES = ("attackDamageDiff", "abilityPowerDiff", "armorDiff", "magicResistDiff",
                       "maxHealthDiff", "abilityHasteDiff")
LIGHTGBM_PARAMS = {
    "objective": "binary",
    "learning_rate": 0.05,
    "num_leaves": 63,
    "min_data_in_leaf": 400,
    "feature_fraction": 0.8,
    "bagging_fraction": 0.8,
    "bagging_freq": 1,
    "lambda_l2": 5.0,
    "max_bin": 255,
    "verbose": -1,
    "seed": 42,
    "deterministic": True,
    "force_row_wise": True,
}
LIGHTGBM_MAX_ROUNDS = 3000
LIGHTGBM_EARLY_STOP = 100
# Settings tried for the lightgbm family; the early-stop split picks one (uncalibrated log loss).
LIGHTGBM_GRID = (
    {},
    {"num_leaves": 127, "min_data_in_leaf": 1000},
    {"num_leaves": 31, "min_data_in_leaf": 200},
    {"num_leaves": 63, "min_data_in_leaf": 2000, "feature_fraction": 0.6},
    {"num_leaves": 63, "min_data_in_leaf": 5000, "feature_fraction": 0.5},
    {"num_leaves": 127, "min_data_in_leaf": 3000, "feature_fraction": 0.5, "lambda_l2": 20.0},
)


@dataclass
class Candidate:
    """A V model: `raw` maps full feature rows (sf.FEATURE_NAMES) to P(blue wins)."""

    family: str
    raw: Callable[[np.ndarray], np.ndarray]
    calibrator: dict
    config: dict
    artifact_fields: dict = field(default_factory=dict)
    booster: object | None = None

    def neutral(self, x: np.ndarray) -> np.ndarray:
        """Side-neutral probability: f(S) and 1 - f(swap S) averaged."""
        return sf.antisymmetric(self.raw, x)

    def score(self, x: np.ndarray, blue: bool = True) -> np.ndarray:
        """P(win) for the side whose perspective `x` is written from (blue unless blue=False)."""
        return sf.apply_calibrator(self.calibrator, self.neutral(x), x[:, sf.FEATURE_INDEX["minute"]], blue)


@dataclass
class Splits:
    fit: np.ndarray
    stop: np.ndarray
    calibrate: np.ndarray
    test: np.ndarray


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--dataset", required=True, help="Directory written by extract-dataset.ts")
    parser.add_argument("--out", required=True, help="Output directory for models and model-card.json")
    parser.add_argument("--families", default=",".join(FAMILIES), help=f"Comma list from {FAMILIES}")
    parser.add_argument("--benchmark", default="none",
                        help=f"Comma list of benchmark-only models from {BENCHMARK_FAMILIES} (run-game-state.ts passes all), or none")
    parser.add_argument("--platform", default="unknown", help="Platform label for the model card, e.g. EUW1")
    parser.add_argument("--population", default="unspecified", help="Population label for the model card")
    parser.add_argument("--lambda", dest="lam", type=float, default=1.0, help="Logistic L2 penalty")
    parser.add_argument("--threads", type=int, default=3)
    args = parser.parse_args(argv)
    families = [name.strip() for name in args.families.split(",") if name.strip()]
    benchmark = [name.strip() for name in args.benchmark.split(",") if name.strip() and name.strip() != "none"]
    unknown = [name for name in families if name not in FAMILIES] + [name for name in benchmark if name not in BENCHMARK_FAMILIES]
    if unknown:
        raise SystemExit(f"Unknown families {unknown}; choose from {FAMILIES} and {BENCHMARK_FAMILIES}")
    if "lightgbm" in families or "lightgbm-round2" in benchmark:
        import_lightgbm()

    started = time.time()
    dataset_dir = Path(args.dataset)
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    table = sf.load_frames(dataset_dir)
    log(f"loaded {len(table.y)} frames in {time.time() - started:.0f}s")
    fit, stop = time_forward_holdout(table, table.rows("train"), EARLY_STOP_SHARE)
    splits = Splits(fit, stop, table.rows("calibrate"), table.rows("test"))
    if min(len(splits.fit), len(splits.stop), len(splits.calibrate), len(splits.test)) == 0:
        raise SystemExit("Every split (train, calibrate, test) needs minute frames")

    candidates: dict[str, Candidate] = {}
    timings: dict[str, float] = {}
    searches: dict[str, list[dict]] = {}
    for family in [*families, *(name for name in benchmark if name == "lightgbm-round2")]:
        family_started = time.time()
        if family == "lightgbm":
            candidates[family], searches[family] = tune_lightgbm(table, splits, args.threads)
        else:
            candidates[family] = fit_candidate(family, table, splits.fit, splits.stop, splits.calibrate,
                                               lam=args.lam, threads=args.threads)
        timings[family] = round(time.time() - family_started, 1)
        log(f"fit {family} in {timings[family]}s")

    evaluations = {family: evaluate(candidate, table, splits) for family, candidate in candidates.items()}
    selectable = [family for family in candidates if family in FAMILIES and family != "gold-baseline"] or list(candidates)
    selected = min(selectable, key=lambda family: evaluations[family]["earlyStopUncalibrated"]["logLoss"])
    log(f"selected {selected}")

    test_predictions = {family: evaluation["_testPredictions"] for family, evaluation in evaluations.items()}
    benchmark_only: dict[str, dict] = {}
    for family in (name for name in benchmark if name != "lightgbm-round2"):
        family_started = time.time()
        fitted = (baselines.fit_thesis_mlp(table, splits.fit, splits.stop, args.threads, log) if family == "thesis-mlp"
                  else baselines.fit_gold_table(table, splits.fit, splits.stop, log))
        calibrator = sf.fit_calibrator(fitted.predict(splits.calibrate), table.minute[splits.calibrate],
                                       table.y[splits.calibrate], CALIBRATOR_DEGREE, CALIBRATOR_LAMBDA)
        raw_test = fitted.predict(splits.test)
        test_predictions[family] = raw_test
        test_predictions[f"{family}-calibrated"] = sf.apply_calibrator(calibrator, raw_test, table.minute[splits.test])
        benchmark_only[family] = {"config": fitted.config, "search": fitted.search, "earlyStopLogLoss": fitted.stop_log_loss,
                                  "calibrator": calibrator, "fitSeconds": round(time.time() - family_started, 1)}
        log(f"fit {family} in {benchmark_only[family]['fitSeconds']}s")
    if "lightgbm-round2" in candidates:
        benchmark_only["lightgbm-round2"] = {
            "config": candidates["lightgbm-round2"].config,
            "earlyStopLogLoss": evaluations["lightgbm-round2"]["earlyStopUncalibrated"]["logLoss"],
            "fitSeconds": timings["lightgbm-round2"],
            "calibrator": candidates["lightgbm-round2"].calibrator,
            "lateMinutes": evaluations["lightgbm-round2"]["lateMinutes"],
        }

    contexts = sf.read_contexts(dataset_dir)
    card = model_card(table, contexts, splits, candidates, evaluations, timings, selected, args)
    card["lightgbmSearch"] = searches.get("lightgbm", [])
    card["benchmarkModels"] = benchmark_only
    for family, candidate in candidates.items():
        if family == "logistic":
            write_json(out_dir / "state-model.logistic.json", artifact(candidate, table, splits, evaluations[family]))
    selected_candidate = candidates[selected]
    if selected == "lightgbm":
        model_path = out_dir / "state-model.lgb.txt"
        selected_candidate.booster.save_model(str(model_path))
        selected_candidate.artifact_fields["gbdtModel"] = {
            "format": "lightgbm-text",
            "file": model_path.name,
            "sha256": hashlib.sha256(model_path.read_bytes()).hexdigest(),
            "bestIteration": selected_candidate.config["bestIteration"],
            "featureNames": list(selected_candidate.config["features"]),
        }
    write_json(out_dir / "state-model.json", artifact(selected_candidate, table, splits, evaluations[selected]))
    write_json(out_dir / "model-card.json", card)
    np.savez(out_dir / "test-predictions.npz", rows=splits.test, **test_predictions)
    np.savez(out_dir / "raw-predictions.npz", **{
        f"{family}-{part}": candidate.neutral(table.x[rows]) for family, candidate in candidates.items()
        for part, rows in (("stop", splits.stop), ("calibrate", splits.calibrate), ("test", splits.test))
    }, stop=splits.stop, calibrate=splits.calibrate, test=splits.test)
    print(json.dumps({
        "out": str(out_dir),
        "selected": selected,
        "earlyStopUncalibrated": {family: evaluations[family]["earlyStopUncalibrated"]["logLoss"] for family in candidates},
        "seconds": round(time.time() - started),
    }, indent=2))
    return 0


def time_forward_holdout(table: sf.FrameTable, rows: np.ndarray, share: float) -> tuple[np.ndarray, np.ndarray]:
    """Split `rows` by match into the oldest (1 - share) and the newest `share` by game creation."""
    matches, first = np.unique(table.match[rows], return_index=True)
    order = np.lexsort((matches, table.created[rows][first]))
    newest = matches[order[len(matches) - int(round(len(matches) * share)):]]
    held = np.isin(table.match[rows], newest)
    return rows[~held], rows[held]


def feature_set(family: str, drop: tuple[str, ...] = ()) -> tuple[str, ...]:
    names = sf.ROUND2_FEATURES if family == "lightgbm-round2" else tuple(sf.FEATURE_NAMES)
    return tuple(name for name in names if name not in drop)


def columns(names: tuple[str, ...]) -> np.ndarray:
    return np.array([sf.FEATURE_INDEX[name] for name in names])


def fit_candidate(family: str, table: sf.FrameTable, fit_rows: np.ndarray, stop_rows: np.ndarray,
                  calibrate_rows: np.ndarray, lam: float = 1.0, threads: int = 3,
                  drop: tuple[str, ...] = (), params: dict | None = None) -> Candidate:
    """Fit one family on `fit_rows` (plus mirror), early-stop LightGBM on `stop_rows`, and fit the
    minute calibrator on `calibrate_rows`. Features named in `drop` are left out. `params`
    overrides LightGBM settings (the tuned lightgbm config)."""
    names = feature_set(family, drop)
    cols = columns(names)
    if family == "gold-baseline":
        x_train, y_train = augmented(table, fit_rows)
        beta = sf.fit_logistic(gold_design(x_train), y_train, np.ones(len(y_train)), np.zeros(CALIBRATOR_DEGREE + 1))
        candidate = Candidate(family, lambda x: sf.sigmoid(gold_design(x) @ beta), sf.identity_calibrator(),
                              {"features": "teamGoldDiff/1000 x cubic(minute)", "coefficients": beta.tolist()})
    elif family == "logistic":
        x_train, y_train = augmented(table, fit_rows, cols)
        means = x_train.mean(axis=0, dtype=np.float64)
        stds = x_train.std(axis=0, dtype=np.float64)
        stds = np.where(stds > 1e-12, stds, 1.0)
        design = np.empty((len(x_train), x_train.shape[1] + 1), dtype=np.float32)
        design[:, 0] = 1.0
        np.subtract(x_train, means.astype(np.float32), out=design[:, 1:])
        design[:, 1:] /= stds.astype(np.float32)
        del x_train
        penalty = np.full(design.shape[1], lam)
        penalty[0] = 0.0
        beta = sf.fit_logistic(design, y_train, np.ones(len(y_train)), penalty)
        del design
        bias, weights = float(beta[0]), beta[1:]
        # Dropped features keep their slot with weight 0, so the artifact stays TS-scorable.
        full_means, full_stds, full_weights = np.zeros(len(sf.FEATURE_NAMES)), np.ones(len(sf.FEATURE_NAMES)), np.zeros(len(sf.FEATURE_NAMES))
        full_means[cols], full_stds[cols], full_weights[cols] = means, stds, weights
        candidate = Candidate(family, lambda x: sf.sigmoid(bias + ((x[:, cols] - means) / stds) @ weights),
                              sf.identity_calibrator(), {"lambda": lam, "dropped": list(drop)},
                              {"standardization": {"means": full_means.tolist(), "stds": full_stds.tolist()},
                               "weights": full_weights.tolist(), "bias": bias})
    elif family in ("lightgbm", "lightgbm-round2"):
        lgb = import_lightgbm()
        train_set, valid = lightgbm_datasets(lgb, table, fit_rows, stop_rows, names)
        candidate = train_lightgbm(lgb, train_set, valid, family, names, {**(params or {})}, threads, drop)
    else:
        raise SystemExit(f"Unknown family {family}")
    knots = () if family == "lightgbm-round2" else sf.CALIBRATOR_SLOPE_KNOTS
    candidate.calibrator = sf.fit_calibrator(candidate.neutral(table.x[calibrate_rows]), table.minute[calibrate_rows],
                                             table.y[calibrate_rows], CALIBRATOR_DEGREE, CALIBRATOR_LAMBDA, knots)
    return candidate


def lightgbm_datasets(lgb, table: sf.FrameTable, fit_rows: np.ndarray, stop_rows: np.ndarray, names: tuple[str, ...]):
    """Binned train (fit rows plus mirror) and early-stop sets; the float copies are freed once binned."""
    cols = columns(names)
    x_train, y_train = augmented(table, fit_rows, cols)
    # feature_pre_filter off: one binned set serves every min_data_in_leaf in the grid.
    train_set = lgb.Dataset(x_train, label=y_train, feature_name=list(names), free_raw_data=True,
                            params={"max_bin": LIGHTGBM_PARAMS["max_bin"], "feature_pre_filter": False, "verbose": -1})
    train_set.construct()
    del x_train
    x_stop, y_stop = augmented(table, stop_rows, cols)
    valid = lgb.Dataset(x_stop, label=y_stop, reference=train_set, free_raw_data=True)
    valid.construct()
    del x_stop
    return train_set, valid


def train_lightgbm(lgb, train_set, valid, family: str, names: tuple[str, ...], overrides: dict, threads: int,
                   drop: tuple[str, ...] = ()) -> Candidate:
    params = {**LIGHTGBM_PARAMS, **overrides, "num_threads": threads, "feature_pre_filter": False}
    booster = lgb.train(params, train_set, num_boost_round=LIGHTGBM_MAX_ROUNDS, valid_sets=[valid],
                        callbacks=[lgb.early_stopping(LIGHTGBM_EARLY_STOP, verbose=False)])
    best = booster.best_iteration or booster.current_iteration()
    cols = columns(names)
    return Candidate(family, lambda x: booster.predict(x[:, cols], num_iteration=best, num_threads=threads),
                     sf.identity_calibrator(),
                     {"params": {key: value for key, value in params.items() if key != "num_threads"},
                      "bestIteration": int(best), "dropped": list(drop), "features": list(names)},
                     booster=booster)


def tune_lightgbm(table: sf.FrameTable, splits: "Splits", threads: int) -> tuple[Candidate, list[dict]]:
    """Fit every LIGHTGBM_GRID setting on the fit split; keep the lowest uncalibrated early-stop log loss."""
    lgb = import_lightgbm()
    names = feature_set("lightgbm")
    train_set, valid = lightgbm_datasets(lgb, table, splits.fit, splits.stop, names)
    y_stop = table.y[splits.stop]
    x_stop = table.x[splits.stop]
    search, best = [], None
    for overrides in LIGHTGBM_GRID:
        started = time.time()
        candidate = train_lightgbm(lgb, train_set, valid, "lightgbm", names, overrides, threads)
        loss = sf.summarize(y_stop, candidate.neutral(x_stop))["logLoss"]
        row = {"overrides": overrides, "bestIteration": candidate.config["bestIteration"], "earlyStopLogLoss": loss,
               "seconds": round(time.time() - started, 1)}
        search.append(row)
        log(f"lightgbm {row}")
        if best is None or loss < best[0]:
            best = (loss, candidate)
        else:
            del candidate
    candidate = best[1]
    candidate.calibrator = sf.fit_calibrator(candidate.neutral(table.x[splits.calibrate]), table.minute[splits.calibrate],
                                             table.y[splits.calibrate], CALIBRATOR_DEGREE, CALIBRATOR_LAMBDA)
    return candidate, search


def augmented(table: sf.FrameTable, rows: np.ndarray, cols: np.ndarray | None = None,
              chunk: int = 200_000) -> tuple[np.ndarray, np.ndarray]:
    """Rows plus their team-swapped mirror, keeping only `cols`, built in chunks to cap memory."""
    cols = np.arange(len(sf.FEATURE_NAMES)) if cols is None else cols
    out = np.empty((2 * len(rows), len(cols)), dtype=np.float32)
    for start in range(0, len(rows), chunk):
        x = table.x[rows[start:start + chunk]]
        out[start:start + len(x)] = x[:, cols]
        out[len(rows) + start:len(rows) + start + len(x)] = sf.swap_features(x)[:, cols]
    return out, np.concatenate([table.y[rows], 1 - table.y[rows]])


def gold_design(x: np.ndarray) -> np.ndarray:
    gold = x[:, sf.FEATURE_INDEX["teamGoldDiff"]].astype(np.float64) / 1000.0
    return sf.minute_basis(x[:, sf.FEATURE_INDEX["minute"]], CALIBRATOR_DEGREE) * gold[:, None]


def evaluate(candidate: Candidate, table: sf.FrameTable, splits: Splits) -> dict:
    gold = table.x[:, sf.FEATURE_INDEX["teamGoldDiff"]]
    test = splits.test
    x_test = table.x[test]
    p_test = candidate.score(x_test)
    red_view = candidate.score(sf.swap_features(x_test), blue=False)
    antisymmetry = float(np.max(np.abs(p_test + red_view - 1)))
    sample = x_test[np.random.default_rng(11).choice(len(x_test), size=min(BOUNDARY_SAMPLE, len(x_test)), replace=False)]
    boundary = 0.0
    for left, right in BOUNDARY_PAIRS:
        shifted_left, shifted_right = sample.copy(), sample.copy()
        shifted_left[:, sf.FEATURE_INDEX["minute"]] = left
        shifted_right[:, sf.FEATURE_INDEX["minute"]] = right
        boundary = max(boundary, float(np.max(np.abs(candidate.score(shifted_right) - candidate.score(shifted_left)))))
    y_test, minute_test, match_test = table.y[test], table.minute[test], table.match[test]
    buckets = sf.minute_bucket(minute_test)
    return {
        # Selection reads the uncalibrated early-stop score: the calibrator is fit on the later calibrate split.
        "earlyStopUncalibrated": sf.summarize(table.y[splits.stop], candidate.neutral(table.x[splits.stop])),
        "earlyStop": sf.summarize(table.y[splits.stop], candidate.score(table.x[splits.stop])),
        "calibrate": sf.summarize(table.y[splits.calibrate], candidate.score(table.x[splits.calibrate])),
        "test": sf.calibration_slices(y_test, p_test, minute_test, gold[test]),
        "reliability": sf.reliability_table(y_test, p_test, match_test),
        "reliabilityByMinute": [
            {"bucket": label, "bins": sf.reliability_table(y_test[buckets == i], p_test[buckets == i], match_test[buckets == i])}
            for i, label in enumerate(sf.MINUTE_BUCKETS) if np.any(buckets == i)
        ],
        "sides": side_calibration(y_test, p_test, minute_test, match_test),
        "lateMinutes": late_minute_calibration(y_test, p_test, minute_test, match_test),
        "evenState": [
            {"minute": m, "blue": float(sf.apply_calibrator(candidate.calibrator, np.array([0.5]), np.array([m]))[0])}
            for m in EVEN_STATE_MINUTES
        ],
        "maxAntisymmetryError": antisymmetry,
        "maxMinuteBoundaryJump": boundary,
        "_testPredictions": p_test,
    }


def late_minute_calibration(y: np.ndarray, p: np.ndarray, minute: np.ndarray, match: np.ndarray) -> list[dict]:
    """Test-split calibration in long games. Platt slope is the slope of a logistic fit of the
    outcome on logit(p): 1 is calibrated, below 1 means the predictions are too confident.
    Favoured is the side the model gives 50% or more."""
    bucket = np.digitize(minute, LATE_MINUTE_EDGES)
    rows = []
    for index, label in enumerate(LATE_MINUTE_LABELS, start=1):
        mask = bucket == index
        if not mask.any():
            continue
        yb, pb = y[mask].astype(np.float64), p[mask]
        design = np.stack([np.ones(len(pb)), sf.logit(pb)], axis=1)
        platt = sf.fit_logistic(design, yb, np.ones(len(yb)), np.zeros(2))
        favoured = np.maximum(pb, 1 - pb)
        favoured_won = np.where(pb >= 0.5, yb, 1 - yb)
        rows.append({
            "bucket": label,
            "frames": int(mask.sum()),
            "matches": int(len(np.unique(match[mask]))),
            "plattSlope": float(platt[1]),
            "favouredPredicted": float(favoured.mean()),
            "favouredObserved": float(favoured_won.mean()),
            "ece": sf.summarize(yb, pb)["ece"],
        })
    return rows


def side_calibration(y: np.ndarray, p: np.ndarray, minute: np.ndarray, match: np.ndarray,
                     replicates: int = 1000) -> list[dict]:
    """Calibration-in-the-large from each side's perspective, overall and by minute bucket, with
    match-clustered 95% intervals on observed minus predicted."""
    _, cluster = np.unique(match, return_inverse=True)
    clusters = int(cluster.max()) + 1
    draws = np.random.default_rng(13).poisson(1.0, size=(replicates, clusters)).astype(np.float64)
    buckets = sf.minute_bucket(minute)

    def gap(mask: np.ndarray, outcome: np.ndarray, predicted: np.ndarray) -> dict:
        frames = np.bincount(cluster[mask], minlength=clusters)
        residual = np.bincount(cluster[mask], weights=outcome[mask] - predicted[mask], minlength=clusters)
        boot = (draws @ residual) / np.maximum(draws @ frames, 1e-12)
        return {
            "meanPredicted": float(predicted[mask].mean()),
            "observed": float(outcome[mask].mean()),
            "gapLow": float(np.quantile(boot, 0.025)),
            "gapHigh": float(np.quantile(boot, 0.975)),
            "ece": sf.summarize(outcome[mask], predicted[mask])["ece"],
            "frames": int(mask.sum()),
        }

    rows = []
    for side, outcome, predicted in (("blue", y.astype(np.float64), p), ("red", 1.0 - y, 1.0 - p)):
        everything = np.ones(len(y), dtype=bool)
        rows.append({
            "side": side,
            **gap(everything, outcome, predicted),
            "byMinute": [{"bucket": label, **gap(buckets == i, outcome, predicted)}
                         for i, label in enumerate(sf.MINUTE_BUCKETS) if np.any(buckets == i)],
        })
    return rows


def artifact(candidate: Candidate, table: sf.FrameTable, splits: Splits, evaluation: dict) -> dict:
    family = "regularized-logistic-v1" if candidate.family == "logistic" else (
        "gbdt-json-v1" if candidate.family == "lightgbm" else "gold-baseline-v1")
    config = {key: value for key, value in candidate.config.items() if key != "coefficients"}
    test = evaluation["test"]
    return {
        "schemaVersion": STATE_MODEL_ARTIFACT_VERSION,
        "modelFamily": family,
        "modelConfigHash": hashlib.sha256(json.dumps({
            "modelFamily": family, **config, "featureNames": sf.FEATURE_NAMES, "trainedPatch": table.manifest["patch"],
        }, sort_keys=True, default=str).encode("utf8")).hexdigest(),
        "datasetSchemaVersion": sf.DATASET_SCHEMA_VERSION,
        "trainedPatch": table.manifest["patch"],
        "featureNames": sf.FEATURE_NAMES,
        "standardization": None,
        "weights": [],
        "bias": 0,
        **candidate.artifact_fields,
        "calibrator": candidate.calibrator,
        "evaluation": {
            "overall": test["overall"],
            "slices": test["slices"],
            "maxAntisymmetryError": evaluation["maxAntisymmetryError"],
            "maxMinuteBoundaryJump": evaluation["maxMinuteBoundaryJump"],
            "trainMatchCount": int(len(np.unique(table.match[np.concatenate([splits.fit, splits.stop])]))),
            "calibrateMatchCount": int(len(np.unique(table.match[splits.calibrate]))),
            "testMatchCount": int(len(np.unique(table.match[splits.test]))),
        },
    }


def model_card(table: sf.FrameTable, contexts: list[dict], splits: Splits, candidates: dict[str, Candidate],
               evaluations: dict, timings: dict, selected: str, args: argparse.Namespace) -> dict:
    summaries = {}
    for name, rows in (("train", splits.fit), ("earlyStop", splits.stop), ("calibrate", splits.calibrate),
                       ("test", splits.test)):
        ids = np.unique(table.match[rows])
        created = table.created[rows]
        summaries[name] = {
            "matches": int(len(ids)),
            "frames": int(len(rows)),
            "firstGameCreation": int(created.min()) if len(rows) else None,
            "lastGameCreation": int(created.max()) if len(rows) else None,
        }
    in_patch = [context for context in contexts if context["split"] != "out_of_patch"]
    covered = sum(1 for context in in_patch if context["observedLobbyRank"]["lobbyRankCoverage"] > 0)
    baseline_ll = evaluations.get("gold-baseline", {}).get("test", {}).get("overall", {}).get("logLoss")
    paired = paired_logloss_gain(table, splits.test, evaluations, selected) if "gold-baseline" in evaluations else None
    polls = table.manifest.get("rankPolls")
    return {
        "schemaVersion": MODEL_CARD_VERSION,
        "createdAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "platform": args.platform,
        "population": args.population,
        "patch": table.manifest["patch"],
        "datasetSchemaVersion": table.manifest["schemaVersion"],
        "datasetFramesSha256": table.manifest["files"]["minuteFramesSha256"],
        "scope": scope(table, in_patch, polls),
        "splitMethod": "time-forward by gameCreation, grouped by match: 65% train (its newest "
                       f"{EARLY_STOP_SHARE:.0%} early-stops and picks the model) / 15% calibrate / 20% test",
        "weighting": "every minute frame counts once; no weight depends on game length or outcome",
        "splits": summaries,
        "outOfPatchMatches": table.manifest["matchCountsBySplit"]["out_of_patch"],
        "sampling": table.manifest.get("sampling"),
        "lobbyRank": {
            "status": "missing-not-used",
            "matchesWithAnyObservedRank": covered,
            "inPatchMatches": len(in_patch),
            "pollsFrom": polls["firstCapturedAt"] if polls else None,
            "pollsTo": polls["lastCapturedAt"] if polls else None,
            "note": "Most archived games predate the first rank poll, so lobby rank is not a model feature.",
        },
        "selected": selected,
        "featureCount": len(candidates[selected].config.get("features", sf.FEATURE_NAMES)),
        "selectionRule": "lowest uncalibrated early-stop-split log loss among the logistic and LightGBM candidates "
                         "(LightGBM settings also picked there); calibrate split only fits the calibrator; test split "
                         "only scored",
        "sideTerm": side_term_note(candidates[selected].calibrator),
        "calibratorClamp": {
            "sideMinuteMax": candidates[selected].calibrator["sideMinuteMax"],
            "slopeMinuteMax": candidates[selected].calibrator["minuteMax"],
            "sideSupportMatches": sf.CALIBRATOR_SIDE_SUPPORT_MATCHES,
            "slopeSupportMatches": sf.CALIBRATOR_SLOPE_SUPPORT_MATCHES,
        },
        "candidates": {
            family: {
                "config": candidates[family].config,
                "fitSeconds": timings[family],
                **{key: value for key, value in evaluations[family].items() if not key.startswith("_")},
            }
            for family in candidates if family in FAMILIES
        },
        "baselineComparison": None if baseline_ll is None else {
            "baseline": "gold-baseline",
            "model": selected,
            **paired,
        },
    }


def side_term_note(calibrator: dict) -> str:
    return ("The calibrator is fit on every calibration minute. Its intercept is the blue-side term, linear in "
            "minute, added for blue and subtracted for red. Past minute "
            f"{calibrator['sideMinuteMax']:g} (the last minute with {sf.CALIBRATOR_SIDE_SUPPORT_MATCHES} calibration "
            "matches still running) the side term keeps that minute's value. The slope on the model's log-odds is "
            f"cubic in minute{bend_note(calibrator)} and keeps its minute-{calibrator['minuteMax']:g} value after "
            f"that minute (the last with {sf.CALIBRATOR_SLOPE_SUPPORT_MATCHES} matches).")


def bend_note(calibrator: dict) -> str:
    knots = calibrator.get("slopeKnots", [])
    return f", with a bend at minute {' and '.join(f'{knot:g}' for knot in knots)}," if knots else ""


def scope(table: sf.FrameTable, in_patch: list[dict], polls: dict | None) -> dict:
    """Facts that bound who the results describe, computed from the dataset."""
    created = [context["gameCreation"] for context in in_patch]
    skipped = table.manifest.get("skippedArchives", {})
    return {
        "queue": "Ranked Solo/Duo (queue 420) on Summoner's Rift",
        "firstGameCreation": min(created) if created else None,
        "lastGameCreation": max(created) if created else None,
        "inPatchMatches": len(in_patch),
        "seedTiers": sorted(polls["playersByTier"]) if polls else [],
        "seedPlayers": polls["players"] if polls else 0,
        "masterMinLp": polls["masterMinLp"] if polls else None,
        "excludedRemakes": int(skipped.get("remake", 0)),
        "exclusionRule": "Remakes and early surrenders (games under 5:00) are excluded; every longer game is kept.",
        "samplingNote": "Matches come from the histories of players on the apex ladders, so frequent players and "
                        "all-apex lobbies are over-represented.",
        "generalization": "Results describe this population and patch. They do not carry over to other ranks, "
                          "regions, patches or pro play.",
    }


def paired_logloss_gain(table: sf.FrameTable, rows: np.ndarray, evaluations: dict, selected: str,
                        replicates: int = 1000) -> dict:
    """Test log-loss reduction of the selected model over the gold baseline, match-clustered bootstrap CI."""
    y = table.y[rows].astype(np.float64)

    def frame_loss(p: np.ndarray) -> np.ndarray:
        p = np.clip(p, sf.PROB_EPS, 1 - sf.PROB_EPS)
        return -(y * np.log(p) + (1 - y) * np.log(1 - p))

    gain = frame_loss(evaluations["gold-baseline"]["_testPredictions"]) - frame_loss(evaluations[selected]["_testPredictions"])
    _, cluster = np.unique(table.match[rows], return_inverse=True)
    per_match_gain = np.bincount(cluster, weights=gain)
    per_match_frames = np.bincount(cluster).astype(np.float64)
    draws = np.random.default_rng(5).poisson(1.0, size=(replicates, len(per_match_gain)))
    boot = (draws @ per_match_gain) / np.maximum(draws @ per_match_frames, 1e-12)
    estimate = float(per_match_gain.sum() / per_match_frames.sum())
    baseline = evaluations["gold-baseline"]["test"]["overall"]["logLoss"]
    return {
        "logLossReduction": estimate,
        "logLossReductionLow": float(np.quantile(boot, 0.025)),
        "logLossReductionHigh": float(np.quantile(boot, 0.975)),
        "relativeReduction": estimate / baseline if baseline else None,
    }


def import_lightgbm():
    try:
        import lightgbm as lgb
    except ImportError:
        raise SystemExit(INSTALL_HINT) from None
    return lgb


def write_json(path: Path, value: dict, compact: bool = False) -> None:
    def clean(node):
        if isinstance(node, dict):
            return {key: clean(item) for key, item in node.items() if not key.startswith("_")}
        if isinstance(node, list):
            return [clean(item) for item in node]
        if isinstance(node, (np.floating, np.integer)):
            return node.item()
        return node

    text = json.dumps(clean(value), separators=(",", ":")) if compact else json.dumps(clean(value), indent=2)
    path.write_text(text + "\n", encoding="utf8")


def log(message: str) -> None:
    print(f"[train] {message}", file=sys.stderr, flush=True)


if __name__ == "__main__":
    sys.exit(main())
