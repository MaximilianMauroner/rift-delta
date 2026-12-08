#!/usr/bin/env python3
"""Train and compare minute-by-minute win-probability models V(S_t) on an extracted dataset.

Candidates share the time-forward, match-grouped splits written by extract-dataset.ts:
  gold-baseline       team gold difference only, slope varying smoothly with minute
  logistic            regularized-logistic-v1 (train-state-model.ts semantics, TS-scorable artifact)
  lightgbm            gradient-boosted trees on the same features
Each is fit on train (plus its team-swapped mirror), early-stopped and calibrated on the
calibrate split, scored antisymmetrically, and selected by calibrate-split log loss.
The test split is only scored. Outputs go to --out: state-model.json (selected),
state-model.logistic.json, state-model.lgb.txt (when selected), and model-card.json.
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

import state_frames as sf

STATE_MODEL_ARTIFACT_VERSION = "state-model-v1"
MODEL_CARD_VERSION = "game-state-model-card-v1"
INSTALL_HINT = "Install LightGBM with: pip install -r tools/analytics/requirements-ml.txt"
FAMILIES = ("gold-baseline", "logistic", "lightgbm")
CALIBRATOR_DEGREE = 3
CALIBRATOR_LAMBDA = 1.0
BOUNDARY_PAIRS = ((14, 15), (15, 16), (19, 20))
BOUNDARY_SAMPLE = 20_000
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


@dataclass
class Candidate:
    family: str
    raw: Callable[[np.ndarray], np.ndarray]
    calibrator: dict
    config: dict
    artifact_fields: dict = field(default_factory=dict)
    booster: object | None = None

    def calibrated(self, x: np.ndarray) -> np.ndarray:
        return sf.apply_calibrator(self.calibrator, self.raw(x), x[:, sf.FEATURE_INDEX["minute"]])

    def score(self, x: np.ndarray) -> np.ndarray:
        return sf.antisymmetric(self.calibrated, x)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--dataset", required=True, help="Directory written by extract-dataset.ts")
    parser.add_argument("--out", required=True, help="Output directory for models and model-card.json")
    parser.add_argument("--families", default=",".join(FAMILIES), help=f"Comma list from {FAMILIES}")
    parser.add_argument("--platform", default="unknown", help="Platform label for the model card, e.g. EUW1")
    parser.add_argument("--population", default="unspecified", help="Population label for the model card")
    parser.add_argument("--lambda", dest="lam", type=float, default=1.0, help="Logistic L2 penalty")
    parser.add_argument("--threads", type=int, default=3)
    args = parser.parse_args(argv)
    families = [name.strip() for name in args.families.split(",") if name.strip()]
    unknown = [name for name in families if name not in FAMILIES]
    if unknown:
        raise SystemExit(f"Unknown families {unknown}; choose from {FAMILIES}")
    if "lightgbm" in families:
        import_lightgbm()

    started = time.time()
    dataset_dir = Path(args.dataset)
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    table = sf.load_frames(dataset_dir)
    log(f"loaded {len(table.y)} frames in {time.time() - started:.0f}s")
    train, calibrate, test = table.rows("train"), table.rows("calibrate"), table.rows("test")
    if len(train) == 0 or len(calibrate) == 0 or len(test) == 0:
        raise SystemExit("Every split (train, calibrate, test) needs minute frames")

    candidates: dict[str, Candidate] = {}
    timings: dict[str, float] = {}
    for family in families:
        family_started = time.time()
        candidates[family] = fit_candidate(family, table, train, calibrate, lam=args.lam, threads=args.threads)
        timings[family] = round(time.time() - family_started, 1)
        log(f"fit {family} in {timings[family]}s")

    evaluations = {family: evaluate(candidate, table, calibrate, test) for family, candidate in candidates.items()}
    selectable = [family for family in candidates if family != "gold-baseline"] or list(candidates)
    selected = min(selectable, key=lambda family: evaluations[family]["calibrate"]["logLoss"])
    log(f"selected {selected}")

    contexts = sf.read_contexts(dataset_dir)
    card = model_card(table, contexts, candidates, evaluations, timings, selected, args)
    for family, candidate in candidates.items():
        if family == "logistic":
            write_json(out_dir / "state-model.logistic.json", artifact(candidate, table, evaluations[family]))
    selected_candidate = candidates[selected]
    if selected == "lightgbm":
        model_path = out_dir / "state-model.lgb.txt"
        selected_candidate.booster.save_model(str(model_path))
        selected_candidate.artifact_fields["gbdtModel"] = {
            "format": "lightgbm-text",
            "file": model_path.name,
            "sha256": hashlib.sha256(model_path.read_bytes()).hexdigest(),
            "bestIteration": selected_candidate.config["bestIteration"],
        }
    write_json(out_dir / "state-model.json", artifact(selected_candidate, table, evaluations[selected]))
    write_json(out_dir / "model-card.json", card)
    print(json.dumps({
        "out": str(out_dir),
        "selected": selected,
        "test": {family: evaluations[family]["test"]["overall"] for family in candidates},
        "seconds": round(time.time() - started),
    }, indent=2))
    return 0


def fit_candidate(family: str, table: sf.FrameTable, train: np.ndarray, calibrate: np.ndarray,
                  lam: float = 1.0, threads: int = 3, rounds: int | None = None) -> Candidate:
    """Fit one family on `train` (plus mirror) and its minute calibrator on `calibrate`."""
    x_train, y_train, w_train = augmented(table, train)
    if family == "gold-baseline":
        beta = sf.fit_logistic(gold_design(x_train), y_train, w_train, np.zeros(CALIBRATOR_DEGREE + 1))
        candidate = Candidate(family, lambda x: sf.sigmoid(gold_design(x) @ beta), sf.identity_calibrator(),
                              {"features": "teamGoldDiff/1000 x cubic(minute)", "coefficients": beta.tolist()})
    elif family == "logistic":
        means = x_train.mean(axis=0, dtype=np.float64)
        stds = x_train.std(axis=0, dtype=np.float64)
        stds = np.where(stds > 1e-12, stds, 1.0)
        design = np.empty((len(x_train), x_train.shape[1] + 1), dtype=np.float32)
        design[:, 0] = 1.0
        np.subtract(x_train, means.astype(np.float32), out=design[:, 1:])
        design[:, 1:] /= stds.astype(np.float32)
        penalty = np.full(design.shape[1], lam)
        penalty[0] = 0.0
        beta = sf.fit_logistic(design, y_train, w_train, penalty)
        bias, weights = float(beta[0]), beta[1:]
        candidate = Candidate(family, lambda x: sf.sigmoid(bias + ((x - means) / stds) @ weights),
                              sf.identity_calibrator(), {"lambda": lam},
                              {"standardization": {"means": means.tolist(), "stds": stds.tolist()},
                               "weights": weights.tolist(), "bias": bias})
    elif family == "lightgbm":
        lgb = import_lightgbm()
        params = {**LIGHTGBM_PARAMS, "num_threads": threads}
        train_set = lgb.Dataset(x_train, label=y_train, weight=w_train, feature_name=sf.FEATURE_NAMES,
                                free_raw_data=True)
        if rounds is None:
            x_cal, y_cal, w_cal = augmented(table, calibrate)
            valid = lgb.Dataset(x_cal, label=y_cal, weight=w_cal, reference=train_set)
            booster = lgb.train(params, train_set, num_boost_round=LIGHTGBM_MAX_ROUNDS, valid_sets=[valid],
                                callbacks=[lgb.early_stopping(LIGHTGBM_EARLY_STOP, verbose=False)])
        else:
            booster = lgb.train(params, train_set, num_boost_round=rounds)
        best = booster.best_iteration or booster.current_iteration()
        candidate = Candidate(family, lambda x: booster.predict(x, num_iteration=best), sf.identity_calibrator(),
                              {"params": params, "bestIteration": int(best)}, booster=booster)
    else:
        raise SystemExit(f"Unknown family {family}")
    raw_cal = candidate.raw(table.x[calibrate])
    candidate.calibrator = sf.fit_calibrator(raw_cal, table.minute[calibrate], table.y[calibrate],
                                             table.weight[calibrate], CALIBRATOR_DEGREE, CALIBRATOR_LAMBDA)
    return candidate


def augmented(table: sf.FrameTable, rows: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    x = table.x[rows]
    return (np.concatenate([x, sf.swap_features(x)]),
            np.concatenate([table.y[rows], 1 - table.y[rows]]),
            np.concatenate([table.weight[rows], table.weight[rows]]))


def gold_design(x: np.ndarray) -> np.ndarray:
    gold = x[:, sf.FEATURE_INDEX["teamGoldDiff"]].astype(np.float64) / 1000.0
    return sf.minute_basis(x[:, sf.FEATURE_INDEX["minute"]], CALIBRATOR_DEGREE) * gold[:, None]


def evaluate(candidate: Candidate, table: sf.FrameTable, calibrate: np.ndarray, test: np.ndarray) -> dict:
    gold = table.x[:, sf.FEATURE_INDEX["teamGoldDiff"]]
    p_cal = candidate.score(table.x[calibrate])
    p_test = candidate.score(table.x[test])
    x_test = table.x[test]
    antisymmetry = float(np.max(np.abs(p_test + candidate.score(sf.swap_features(x_test)) - 1)))
    sample = x_test[np.random.default_rng(11).choice(len(x_test), size=min(BOUNDARY_SAMPLE, len(x_test)), replace=False)]
    boundary = 0.0
    for left, right in BOUNDARY_PAIRS:
        shifted_left, shifted_right = sample.copy(), sample.copy()
        shifted_left[:, sf.FEATURE_INDEX["minute"]] = left
        shifted_right[:, sf.FEATURE_INDEX["minute"]] = right
        boundary = max(boundary, float(np.max(np.abs(candidate.score(shifted_right) - candidate.score(shifted_left)))))
    return {
        "calibrate": sf.summarize(table.y[calibrate], p_cal, table.weight[calibrate]),
        "test": sf.calibration_slices(table.y[test], p_test, table.weight[test], table.minute[test], gold[test]),
        "reliability": sf.reliability_table(table.y[test], p_test, table.weight[test], table.match[test]),
        "maxAntisymmetryError": antisymmetry,
        "maxMinuteBoundaryJump": boundary,
        "_testPredictions": p_test,
    }


def artifact(candidate: Candidate, table: sf.FrameTable, evaluation: dict) -> dict:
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
            "trainMatchCount": int(len(np.unique(table.match[table.rows("train")]))),
            "calibrateMatchCount": int(len(np.unique(table.match[table.rows("calibrate")]))),
            "testMatchCount": int(len(np.unique(table.match[table.rows("test")]))),
        },
    }


def model_card(table: sf.FrameTable, contexts: list[dict], candidates: dict[str, Candidate], evaluations: dict,
               timings: dict, selected: str, args: argparse.Namespace) -> dict:
    created = {context["matchId"]: context["gameCreation"] for context in contexts}
    splits = {}
    for name in ("train", "calibrate", "test"):
        rows = table.rows(name)
        ids = np.unique(table.match[rows])
        times = [created[table.match_ids[i]] for i in ids if table.match_ids[i] in created]
        splits[name] = {
            "matches": int(len(ids)),
            "frames": int(len(rows)),
            "firstGameCreation": int(min(times)) if times else None,
            "lastGameCreation": int(max(times)) if times else None,
        }
    in_patch = [context for context in contexts if context["split"] != "out_of_patch"]
    covered = sum(1 for context in in_patch if context["observedLobbyRank"]["lobbyRankCoverage"] > 0)
    test_rows = table.rows("test")
    baseline_ll = evaluations.get("gold-baseline", {}).get("test", {}).get("overall", {}).get("logLoss")
    paired = paired_logloss_gain(table, test_rows, evaluations, selected) if "gold-baseline" in evaluations else None
    return {
        "schemaVersion": MODEL_CARD_VERSION,
        "createdAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "platform": args.platform,
        "population": args.population,
        "patch": table.manifest["patch"],
        "datasetSchemaVersion": table.manifest["schemaVersion"],
        "datasetFramesSha256": table.manifest["files"]["minuteFramesSha256"],
        "splitMethod": "time-forward by gameCreation, grouped by match: 65% train / 15% calibrate / 20% test",
        "weighting": "each match weighs 1 in total (inverse match length per frame)",
        "splits": splits,
        "outOfPatchMatches": table.manifest["matchCountsBySplit"]["out_of_patch"],
        "sampling": table.manifest.get("sampling"),
        "lobbyRank": {
            "status": "missing-not-used",
            "matchesWithAnyObservedRank": covered,
            "inPatchMatches": len(in_patch),
            "note": "Apex rank polls began 2026-12-05; most archived games predate them, so lobby rank is not a model feature.",
        },
        "selected": selected,
        "selectionRule": "lowest calibrate-split log loss among non-baseline candidates; test split only scored",
        "candidates": {
            family: {
                "config": candidates[family].config,
                "fitSeconds": timings[family],
                "calibrate": evaluations[family]["calibrate"],
                "test": evaluations[family]["test"],
                "reliability": evaluations[family]["reliability"],
                "maxAntisymmetryError": evaluations[family]["maxAntisymmetryError"],
                "maxMinuteBoundaryJump": evaluations[family]["maxMinuteBoundaryJump"],
            }
            for family in candidates
        },
        "baselineComparison": None if baseline_ll is None else {
            "baseline": "gold-baseline",
            "model": selected,
            **paired,
        },
    }


def paired_logloss_gain(table: sf.FrameTable, rows: np.ndarray, evaluations: dict, selected: str,
                        replicates: int = 400) -> dict:
    """Test log-loss reduction of the selected model over the gold baseline, match-clustered bootstrap CI."""
    y = table.y[rows].astype(np.float64)
    w = table.weight[rows].astype(np.float64)

    def frame_loss(p: np.ndarray) -> np.ndarray:
        p = np.clip(p, sf.PROB_EPS, 1 - sf.PROB_EPS)
        return -(y * np.log(p) + (1 - y) * np.log(1 - p))

    gain = frame_loss(evaluations["gold-baseline"]["_testPredictions"]) - frame_loss(evaluations[selected]["_testPredictions"])
    _, cluster = np.unique(table.match[rows], return_inverse=True)
    per_match_gain = np.bincount(cluster, weights=w * gain)
    per_match_weight = np.bincount(cluster, weights=w)
    draws = np.random.default_rng(5).poisson(1.0, size=(replicates, len(per_match_gain)))
    boot = (draws @ per_match_gain) / np.maximum(draws @ per_match_weight, 1e-12)
    estimate = float(per_match_gain.sum() / per_match_weight.sum())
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
