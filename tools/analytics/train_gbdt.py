#!/usr/bin/env python3
"""Train a match-grouped GBDT state model from an offline extracted dataset."""

from __future__ import annotations

import argparse
import copy
import hashlib
import json
import math
import sys
import tempfile
from pathlib import Path

try:
    import numpy as np
except ImportError:
    raise SystemExit("Install NumPy with: pip install -r tools/analytics/requirements-ml.txt") from None

DATASET_SCHEMA_VERSION = "rift-delta-dataset-v2"
STATE_MODEL_ARTIFACT_VERSION = "state-model-v1"
INSTALL_HINT = "Install LightGBM with: pip install -r tools/analytics/requirements-ml.txt"
CATBOOST_HINT = "Install CatBoost with: pip install -r tools/analytics/requirements-ml.txt"
SUMMONERS_RIFT_MAP_MAX = 14870
PROB_EPS = 1e-15
ANTISYMMETRY_TOLERANCE = 1e-12
MINUTE_SHIFT = 15
MINUTE_SCALE = 10
MINUTE_BOUNDARY_PAIRS = ((14, 15), (15, 16), (19, 20))

ROLE_ORDER = ("TOP", "JUNGLE", "MIDDLE", "BOTTOM", "UTILITY")
ROLE_FIELDS = (
    "totalGold",
    "itemizedGold",
    "currentGold",
    "xp",
    "level",
    "cs",
    "ultSpike6",
    "ultSpike11",
    "ultSpike16",
    "kills",
    "deaths",
    "assists",
)
SCALAR_FIELDS = (
    "minute",
    "teamGoldDiff",
    "attackDamageDiff",
    "abilityPowerDiff",
    "armorDiff",
    "magicResistDiff",
    "maxHealthDiff",
    "abilityHasteDiff",
    "top1CarryGoldShareDiff",
    "top2CarryGoldShareDiff",
    "carryVsSupportGoldLeadDiff",
    "dragonPitBlueCount",
    "dragonPitRedCount",
    "baronPitBlueCount",
    "baronPitRedCount",
    "inBaseBlueCount",
    "inBaseRedCount",
    "meanDistanceToEnemyNexusDiff",
    "blueMeanX",
    "blueMeanY",
    "redMeanX",
    "redMeanY",
    "platesTakenBlue",
    "platesTakenRed",
    "platesTakenDiff",
    "outerTurretsBlue",
    "outerTurretsRed",
    "outerTurretsDiff",
    "innerTurretsBlue",
    "innerTurretsRed",
    "innerTurretsDiff",
    "inhibTurretsBlue",
    "inhibTurretsRed",
    "inhibTurretsDiff",
    "nexusTurretsBlue",
    "nexusTurretsRed",
    "nexusTurretsDiff",
    "inhibsDownBlue",
    "inhibsDownRed",
    "inhibsDownDiff",
    "dragonKillsBlue",
    "dragonKillsRed",
    "dragonKillsDiff",
    "soulPointsBlue",
    "soulPointsRed",
    "soulPointsDiff",
    "soulOwner",
    "voidgrubsBlue",
    "voidgrubsRed",
    "voidgrubsDiff",
    "heraldBlue",
    "heraldRed",
    "heraldDiff",
    "baronBlue",
    "baronRed",
    "baronDiff",
    "elderBlue",
    "elderRed",
    "elderDiff",
    "wardPlacedDiff",
    "wardKilledDiff",
)
DIFF_FIELDS = (
    "teamGoldDiff",
    "attackDamageDiff",
    "abilityPowerDiff",
    "armorDiff",
    "magicResistDiff",
    "maxHealthDiff",
    "abilityHasteDiff",
    "top1CarryGoldShareDiff",
    "top2CarryGoldShareDiff",
    "carryVsSupportGoldLeadDiff",
    "meanDistanceToEnemyNexusDiff",
    "platesTakenDiff",
    "outerTurretsDiff",
    "innerTurretsDiff",
    "inhibTurretsDiff",
    "nexusTurretsDiff",
    "inhibsDownDiff",
    "dragonKillsDiff",
    "soulPointsDiff",
    "voidgrubsDiff",
    "heraldDiff",
    "baronDiff",
    "elderDiff",
    "wardPlacedDiff",
    "wardKilledDiff",
)
BLUE_RED_PAIRS = (
    ("dragonPitBlueCount", "dragonPitRedCount"),
    ("baronPitBlueCount", "baronPitRedCount"),
    ("inBaseBlueCount", "inBaseRedCount"),
    ("platesTakenBlue", "platesTakenRed"),
    ("outerTurretsBlue", "outerTurretsRed"),
    ("innerTurretsBlue", "innerTurretsRed"),
    ("inhibTurretsBlue", "inhibTurretsRed"),
    ("nexusTurretsBlue", "nexusTurretsRed"),
    ("inhibsDownBlue", "inhibsDownRed"),
    ("dragonKillsBlue", "dragonKillsRed"),
    ("soulPointsBlue", "soulPointsRed"),
    ("voidgrubsBlue", "voidgrubsRed"),
    ("heraldBlue", "heraldRed"),
    ("baronBlue", "baronRed"),
    ("elderBlue", "elderRed"),
)
FEATURE_NAMES = [
    *(f"roles.{role}.{field}" for role in ROLE_ORDER for field in ROLE_FIELDS),
    *SCALAR_FIELDS,
]


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Train a GBDT antisymmetric state-value model")
    parser.add_argument("--dataset", required=True, help="Directory with minute_frames.ndjson")
    parser.add_argument("--out", required=True, help="Output state-model JSON path")
    parser.add_argument("--backend", default="lightgbm", choices=("lightgbm", "catboost"))
    parser.add_argument("--patch", default=None)
    args = parser.parse_args(argv)
    if args.backend == "lightgbm":
        import_lightgbm()
    else:
        import_catboost()

    dataset_dir = Path(args.dataset)
    frames = read_ndjson(dataset_dir / "minute_frames.ndjson")
    manifest_path = dataset_dir / "dataset-manifest.json"
    manifest = read_json(manifest_path) if manifest_path.exists() else {}
    if manifest.get("schemaVersion") != DATASET_SCHEMA_VERSION:
        raise SystemExit(
            f"Dataset schema version {manifest.get('schemaVersion')!r} is incompatible with {DATASET_SCHEMA_VERSION!r}"
        )
    validate_frames(frames)
    trained_patch = args.patch or manifest.get("patch") or majority_patch(frames)
    train = [frame for frame in frames if frame.get("split") == "train"]
    calibrate = [frame for frame in frames if frame.get("split") == "calibrate"]
    test = [frame for frame in frames if frame.get("split") == "test"]
    if not train:
        raise SystemExit("Train split has no minute frames")

    augmented = augment_train(train)
    train_x = [vectorize(frame) for frame in augmented]
    train_y = [number(frame.get("y")) for frame in augmented]
    train_w = [number(frame.get("inverseMatchLengthWeight"), 1) for frame in augmented]
    booster, dump = train_backend(args.backend, train_x, train_y, train_w)
    raw_calibrate = [
        {
            "y": number(frame.get("y")),
            "p": predict_raw(booster, args.backend, vectorize(frame)),
            "minute": number(frame.get("minute")),
            "goldDiff": number(frame.get("teamGoldDiff")),
            "weight": number(frame.get("inverseMatchLengthWeight"), 1),
        }
        for frame in calibrate
    ]
    calibrator = fit_smooth_minute_calibrator(raw_calibrate)
    evaluation = evaluate(booster, args.backend, calibrator, train, calibrate, test)
    if evaluation["maxAntisymmetryError"] >= ANTISYMMETRY_TOLERANCE:
        raise SystemExit(
            f"Antisymmetry error {evaluation['maxAntisymmetryError']} exceeds {ANTISYMMETRY_TOLERANCE}"
        )
    artifact = {
        "schemaVersion": STATE_MODEL_ARTIFACT_VERSION,
        "modelFamily": "gbdt-json-v1",
        "modelConfigHash": sha256_json({
            "modelFamily": "gbdt-json-v1",
            "backend": args.backend,
            "featureNames": FEATURE_NAMES,
            "trainedPatch": trained_patch,
        }),
        "datasetSchemaVersion": DATASET_SCHEMA_VERSION,
        "trainedPatch": trained_patch,
        "featureNames": FEATURE_NAMES,
        "standardization": None,
        "weights": [],
        "bias": 0,
        "calibrator": calibrator,
        "evaluation": evaluation,
        "gbdtModel": dump,
    }
    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(artifact, indent=2) + "\n", encoding="utf8")
    print(json.dumps({
        "out": str(out_path),
        "modelFamily": artifact["modelFamily"],
        "modelConfigHash": artifact["modelConfigHash"],
        "evaluation": evaluation["overall"],
        "maxAntisymmetryError": evaluation["maxAntisymmetryError"],
        "maxMinuteBoundaryJump": evaluation["maxMinuteBoundaryJump"],
    }, indent=2))
    return 0


def train_backend(backend: str, x: list[list[float]], y: list[float], w: list[float]):
    features = np.asarray(x, dtype=np.float64)
    labels = np.asarray(y, dtype=np.float64)
    weights = np.asarray(w, dtype=np.float64)
    if backend == "lightgbm":
        lgb = import_lightgbm()
        dataset = lgb.Dataset(features, label=labels, weight=weights, feature_name=FEATURE_NAMES, free_raw_data=False)
        params = {
            "objective": "binary",
            "metric": "binary_logloss",
            "learning_rate": 0.05,
            "num_leaves": 15,
            "min_data_in_leaf": 5,
            "lambda_l2": 1.0,
            "verbose": -1,
            "seed": 42,
            "feature_pre_filter": False,
        }
        model = lgb.train(params, dataset, num_boost_round=50)
        return model, model.dump_model()
    catboost = import_catboost()
    model = catboost.CatBoostClassifier(
        loss_function="Logloss",
        iterations=50,
        depth=4,
        l2_leaf_reg=3,
        learning_rate=0.05,
        random_seed=42,
        verbose=False,
    )
    model.fit(features, labels, sample_weight=weights)
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "model.json"
        model.save_model(str(path), format="json")
        dump = json.loads(path.read_text(encoding="utf8"))
    return model, dump


def import_lightgbm():
    try:
        import lightgbm as lgb
    except ImportError:
        raise SystemExit(INSTALL_HINT) from None
    return lgb


def import_catboost():
    try:
        import catboost
    except ImportError:
        raise SystemExit(CATBOOST_HINT) from None
    return catboost


def predict_raw(model, backend: str, features: list[float]) -> float:
    row = np.asarray([features], dtype=np.float64)
    if backend == "lightgbm":
        value = model.predict(row)[0]
        return clip_prob(float(value))
    value = model.predict_proba(row)[0][1]
    return clip_prob(float(value))


def score_frame(model, backend: str, calibrator: dict, frame: dict) -> float:
    raw = apply_calibrator(calibrator, predict_raw(model, backend, vectorize(frame)), number(frame.get("minute")))
    swapped = apply_calibrator(
        calibrator,
        predict_raw(model, backend, vectorize(swap_team_perspective(frame))),
        number(frame.get("minute")),
    )
    return 0.5 * (raw + 1 - swapped)


def evaluate(model, backend: str, calibrator: dict, train: list[dict], calibrate: list[dict], test: list[dict]) -> dict:
    scored = [
        {
            "y": number(frame.get("y")),
            "p": score_frame(model, backend, calibrator, frame),
            "minute": number(frame.get("minute")),
            "goldDiff": number(frame.get("teamGoldDiff")),
            "weight": number(frame.get("inverseMatchLengthWeight"), 1),
        }
        for frame in test
    ]
    report = evaluate_calibration_slices(scored)
    max_error = 0.0
    for frame in test:
        p = score_frame(model, backend, calibrator, frame)
        p_swap = score_frame(model, backend, calibrator, swap_team_perspective(frame))
        max_error = max(max_error, abs(p + p_swap - 1))
    return {
        "overall": report["overall"],
        "slices": report["slices"],
        "maxAntisymmetryError": max_error,
        "maxMinuteBoundaryJump": minute_boundary_jump(model, backend, calibrator, test),
        "trainMatchCount": unique_matches(train),
        "calibrateMatchCount": unique_matches(calibrate),
        "testMatchCount": unique_matches(test),
    }


def augment_train(train: list[dict]) -> list[dict]:
    rows = []
    for frame in train:
        rows.append(frame)
        swapped = swap_team_perspective(frame)
        swapped["split"] = frame.get("split")
        swapped["patch"] = frame.get("patch")
        swapped["gameCreation"] = frame.get("gameCreation")
        swapped["observedLobbyRank"] = frame.get("observedLobbyRank")
        swapped["samplingRegime"] = frame.get("samplingRegime")
        rows.append(swapped)
    return rows


def vectorize(frame: dict) -> list[float]:
    values = []
    roles = frame.get("roles") or {}
    for role in ROLE_ORDER:
        row = roles.get(role) or {}
        for field in ROLE_FIELDS:
            values.append(number(row.get(field)))
    for field in SCALAR_FIELDS:
        values.append(number(frame.get(field)))
    return values


def swap_team_perspective(frame: dict) -> dict:
    swapped = copy.deepcopy(frame)
    swapped["side"] = 0 if number(frame.get("side"), 1) == 1 else 1
    swapped["y"] = 1 - number(frame.get("y"))
    roles = frame.get("roles") or {}
    swapped["roles"] = {
        role: {field: -number((roles.get(role) or {}).get(field)) for field in ROLE_FIELDS}
        for role in ROLE_ORDER
    }
    for field in DIFF_FIELDS:
        swapped[field] = -number(frame.get(field))
    for blue, red in BLUE_RED_PAIRS:
        swapped[blue] = number(frame.get(red))
        swapped[red] = number(frame.get(blue))
    soul = number(frame.get("soulOwner"))
    swapped["soulOwner"] = 0 if soul == 0 else -soul
    blue_x, blue_y = mirror_point(number(frame.get("blueMeanX")), number(frame.get("blueMeanY")))
    red_x, red_y = mirror_point(number(frame.get("redMeanX")), number(frame.get("redMeanY")))
    swapped["blueMeanX"], swapped["blueMeanY"] = red_x, red_y
    swapped["redMeanX"], swapped["redMeanY"] = blue_x, blue_y
    return swapped


def mirror_point(x: float, y: float) -> tuple[float, float]:
    if x == 0 and y == 0:
        return 0.0, 0.0
    return SUMMONERS_RIFT_MAP_MAX - y, SUMMONERS_RIFT_MAP_MAX - x


def fit_smooth_minute_calibrator(rows: list[dict], degree: int = 3, lam: float = 1.0) -> dict:
    intercept = [0.0] * (degree + 1)
    slope = [0.0] * (degree + 1)
    slope[0] = 1.0
    identity = {
        "degree": degree,
        "intercept": intercept,
        "slope": slope,
        "minuteShift": MINUTE_SHIFT,
        "minuteScale": MINUTE_SCALE,
    }
    weights = []
    for row in rows:
        weight = number(row.get("weight"), 1)
        if not math.isfinite(weight) or weight < 0:
            raise ValueError("Calibration weights must be finite and non-negative")
        weights.append(weight)
    if sum(1 for weight in weights if weight > 0) < 8:
        return identity
    features = []
    y = []
    for row in rows:
        basis = minute_basis(number(row.get("minute")), degree)
        logit_p = logit(number(row.get("p"), 0.5))
        features.append([*basis, *(value * logit_p for value in basis)])
        y.append(number(row.get("y")))
    fitted = fit_logistic(features, y, weights, lam)
    if fitted is None:
        return identity
    return {
        "degree": degree,
        "intercept": fitted[: degree + 1],
        "slope": fitted[degree + 1 :],
        "minuteShift": MINUTE_SHIFT,
        "minuteScale": MINUTE_SCALE,
    }


def apply_calibrator(calibrator: dict, p: float, minute: float) -> float:
    basis = minute_basis(minute, int(calibrator["degree"]))
    intercept = 0.0
    slope = 0.0
    for i, value in enumerate(basis):
        intercept += number(calibrator["intercept"][i] if i < len(calibrator["intercept"]) else 0) * value
        slope += number(calibrator["slope"][i] if i < len(calibrator["slope"]) else 0) * value
    return sigmoid(intercept + slope * logit(p))


def minute_basis(minute: float, degree: int) -> list[float]:
    t = (minute - MINUTE_SHIFT) / MINUTE_SCALE
    return [t ** power for power in range(degree + 1)]


def fit_logistic(x: list[list[float]], y: list[float], sample_weights: list[float], lam: float) -> list[float] | None:
    n = len(x)
    p = len(x[0]) if n else 0
    if n == 0 or p == 0:
        return None
    weights = [0.0] * p
    loss = logistic_loss(x, y, sample_weights, weights, lam)
    for _ in range(40):
        grad = [0.0] * p
        hessian = [[0.0] * p for _ in range(p)]
        for i, row in enumerate(x):
            pi = sigmoid(dot(row, weights))
            residual = sample_weights[i] * (pi - y[i])
            curvature = sample_weights[i] * max(pi * (1 - pi), 1e-8)
            for j in range(p):
                grad[j] += row[j] * residual
                for k in range(j + 1):
                    hessian[j][k] += row[j] * row[k] * curvature
        for j in range(1, p):
            grad[j] += lam * weights[j]
            hessian[j][j] += lam
        for j in range(p):
            for k in range(j + 1, p):
                hessian[j][k] = hessian[k][j]
        hessian[0][0] += 1e-6
        step = solve_linear_system(hessian, grad)
        if step is None:
            break
        scale = 1.0
        next_weights = [value - step[j] for j, value in enumerate(weights)]
        next_loss = logistic_loss(x, y, sample_weights, next_weights, lam)
        while next_loss > loss and scale > 1 / 1024:
            scale /= 2
            next_weights = [value - scale * step[j] for j, value in enumerate(weights)]
            next_loss = logistic_loss(x, y, sample_weights, next_weights, lam)
        if next_loss > loss:
            break
        weights = next_weights
        loss = next_loss
        if max(abs(scale * value) for value in step) < 1e-8:
            break
    return weights


def logistic_loss(x: list[list[float]], y: list[float], sample_weights: list[float], weights: list[float], lam: float) -> float:
    loss = 0.0
    for i, row in enumerate(x):
        z = dot(row, weights)
        loss += sample_weights[i] * (max(z, 0) + math.log1p(math.exp(-abs(z))) - y[i] * z)
    for j in range(1, len(weights)):
        loss += 0.5 * lam * weights[j] ** 2
    return loss


def solve_linear_system(matrix: list[list[float]], vector: list[float]) -> list[float] | None:
    n = len(vector)
    a = [row[:] + [vector[i]] for i, row in enumerate(matrix)]
    for col in range(n):
        pivot = col
        for row in range(col + 1, n):
            if abs(a[row][col]) > abs(a[pivot][col]):
                pivot = row
        if abs(a[pivot][col]) < 1e-12:
            return None
        if pivot != col:
            a[col], a[pivot] = a[pivot], a[col]
        divisor = a[col][col]
        for j in range(col, n + 1):
            a[col][j] /= divisor
        for row in range(n):
            if row == col:
                continue
            factor = a[row][col]
            if factor == 0:
                continue
            for j in range(col, n + 1):
                a[row][j] -= factor * a[col][j]
    return [row[n] for row in a]


def evaluate_calibration_slices(rows: list[dict]) -> dict:
    overall = summarize_metrics(rows)
    groups: dict[str, list[dict]] = {}
    for row in rows:
        key = f"{minute_bucket(number(row.get('minute')))}|{gold_diff_bucket(number(row.get('goldDiff')))}"
        groups.setdefault(key, []).append(row)
    slices = []
    for key in sorted(groups):
        minute, gold = key.split("|")
        summary = summarize_metrics(groups[key])
        slices.append({
            "minuteBucket": minute,
            "goldDiffBucket": gold,
            **summary,
        })
    return {"overall": overall, "slices": slices}


def summarize_metrics(rows: list[dict]) -> dict:
    if not rows:
        return {"logLoss": 0, "brier": 0, "ece": 0, "n": 0}
    weight_sum = 0.0
    log_loss = 0.0
    brier = 0.0
    bins = [{"weight": 0.0, "p": 0.0, "y": 0.0} for _ in range(10)]
    for row in rows:
        weight = number(row.get("weight"), 1)
        p = clip_prob(number(row.get("p"), 0.5))
        y = number(row.get("y"))
        weight_sum += weight
        log_loss += -weight * (y * math.log(p) + (1 - y) * math.log(1 - p))
        brier += weight * (p - y) ** 2
        bin_index = min(9, math.floor(p * 10))
        bins[bin_index]["weight"] += weight
        bins[bin_index]["p"] += weight * p
        bins[bin_index]["y"] += weight * y
    ece = 0.0
    if weight_sum > 0:
        for bucket in bins:
            if bucket["weight"] <= 0:
                continue
            ece += (bucket["weight"] / weight_sum) * abs(bucket["y"] / bucket["weight"] - bucket["p"] / bucket["weight"])
        log_loss /= weight_sum
        brier /= weight_sum
    return {"logLoss": log_loss, "brier": brier, "ece": ece, "n": len(rows)}


def minute_bucket(minute: float) -> str:
    if minute < 10:
        return "0-10"
    if minute < 15:
        return "10-15"
    if minute < 20:
        return "15-20"
    if minute < 25:
        return "20-25"
    return "25+"


def gold_diff_bucket(gold_diff: float) -> str:
    if gold_diff < -3000:
        return "behind-hard"
    if gold_diff < 0:
        return "behind"
    if gold_diff < 3000:
        return "ahead"
    return "ahead-hard"


def minute_boundary_jump(model, backend: str, calibrator: dict, frames: list[dict]) -> float:
    max_jump = 0.0
    for frame in frames:
        for left, right in MINUTE_BOUNDARY_PAIRS:
            p_left = score_frame(model, backend, calibrator, clone_with_minute(frame, left))
            p_right = score_frame(model, backend, calibrator, clone_with_minute(frame, right))
            max_jump = max(max_jump, abs(p_right - p_left))
    return max_jump


def clone_with_minute(frame: dict, minute: float) -> dict:
    cloned = dict(frame)
    cloned["minute"] = minute
    return cloned


def validate_frames(frames: list[dict]) -> None:
    """Fail closed on minute frames that do not satisfy the current dataset schema."""
    for frame in frames:
        label = f"{frame.get('matchId')}:{frame.get('minute')}"
        duration = frame.get("gameDurationMinutes")
        if not (is_finite_number(duration) and duration > 0):
            raise SystemExit(f"Minute frame {label} has invalid gameDurationMinutes {duration!r}")
        timestamp = frame.get("frameTimestampMs")
        if not (is_finite_number(timestamp) and timestamp >= 0):
            raise SystemExit(f"Minute frame {label} has invalid frameTimestampMs {timestamp!r}")


def is_finite_number(value) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def unique_matches(frames: list[dict]) -> int:
    return len({frame.get("matchId") for frame in frames})


def majority_patch(frames: list[dict]) -> str:
    counts: dict[str, int] = {}
    for frame in frames:
        patch = frame.get("patch")
        if not patch:
            continue
        counts[patch] = counts.get(patch, 0) + 1
    best = ""
    best_count = -1
    for patch in sorted(counts):
        if counts[patch] > best_count:
            best = patch
            best_count = counts[patch]
    return best


def read_ndjson(path: Path) -> list[dict]:
    rows = []
    for line in path.read_text(encoding="utf8").splitlines():
        if line:
            rows.append(json.loads(line))
    return rows


def read_json(path: Path):
    return json.loads(path.read_text(encoding="utf8"))


def sha256_json(value: object) -> str:
    return hashlib.sha256(json.dumps(value, separators=(",", ":")).encode("utf8")).hexdigest()


def number(value, default: float = 0.0) -> float:
    try:
        result = float(value)
    except (TypeError, ValueError):
        return default
    return result if math.isfinite(result) else default


def clip_prob(p: float) -> float:
    return min(1 - PROB_EPS, max(PROB_EPS, p))


def sigmoid(z: float) -> float:
    if z >= 30:
        return 1 - PROB_EPS
    if z <= -30:
        return PROB_EPS
    return 1 / (1 + math.exp(-z))


def logit(p: float) -> float:
    q = clip_prob(p)
    return math.log(q / (1 - q))


def dot(left: list[float], right: list[float]) -> float:
    return sum(a * b for a, b in zip(left, right))


if __name__ == "__main__":
    sys.exit(main())
