"""Minute-frame matrices for state-value models.

Mirrors tools/analytics/state-features.ts and train-state-model.ts with NumPy so that
million-frame datasets fit in memory: one float32 row per frame in MINUTE_STATE_FEATURE_NAMES
order, the anti-diagonal team swap as a column permutation, the smooth minute calibrator,
and the calibration metrics the TypeScript tools report. Every frame counts once: no weight
may depend on the match's future (its length or outcome).
"""

from __future__ import annotations

import json
import math
from dataclasses import dataclass
from pathlib import Path

import numpy as np

DATASET_SCHEMA_VERSION = "rift-delta-dataset-v5"
SUMMONERS_RIFT_MAP_MAX = 14870.0
PROB_EPS = 1e-15
MINUTE_SHIFT = 15.0
MINUTE_SCALE = 10.0
# The calibrator is fit on every calibration minute. When it is applied, each term is held at the
# last minute the calibration data supports: the side term (an additive shift, linear in minute)
# needs at least 400 matches still running; the cubic slope, which must keep falling in long games
# where the raw model is overconfident, needs at least 50. A cubic side term fit to the thin tail
# moved blue's even state by 7 pp at 40+ minutes; a slope frozen at minute 33 left 40+ minute
# predictions overconfident (test Platt slope 0.61).
# The slope may also bend at a knot (a hinge max(0, minute - knot) / scale). Out-of-fold validation
# decides whether V's calibrator bends at minute 35 (train_state_models.choose_slope_knots). In v5
# the bend did not lower held-out 40+ log loss, so the default form has no bend.
CALIBRATOR_SIDE_DEGREE = 1
CALIBRATOR_SIDE_SUPPORT_MATCHES = 400
CALIBRATOR_SLOPE_SUPPORT_MATCHES = 50
CALIBRATOR_SLOPE_KNOTS: tuple[float, ...] = ()
SPLITS = ("train", "calibrate", "test", "out_of_patch")
SIDES = ("blue", "red")

ROLE_ORDER = ("TOP", "JUNGLE", "MIDDLE", "BOTTOM", "UTILITY")
ROLE_FIELDS = (
    "totalGold", "itemizedGold", "currentGold", "xp", "level", "cs",
    "ultSpike6", "ultSpike11", "ultSpike16", "kills", "deaths", "assists",
)
SCALAR_FIELDS = (
    "minute", "teamGoldDiff", "attackDamageDiff", "abilityPowerDiff", "armorDiff", "magicResistDiff",
    "maxHealthDiff", "abilityHasteDiff", "top1CarryGoldShareDiff", "top2CarryGoldShareDiff",
    "carryVsSupportGoldLeadDiff", "dragonPitBlueCount", "dragonPitRedCount", "baronPitBlueCount",
    "baronPitRedCount", "inBaseBlueCount", "inBaseRedCount", "meanDistanceToEnemyNexusDiff",
    "blueMeanX", "blueMeanY", "redMeanX", "redMeanY", "platesTakenBlue", "platesTakenRed",
    "platesTakenDiff", "outerTurretsBlue", "outerTurretsRed", "outerTurretsDiff", "innerTurretsBlue",
    "innerTurretsRed", "innerTurretsDiff", "inhibTurretsBlue", "inhibTurretsRed", "inhibTurretsDiff",
    "nexusTurretsBlue", "nexusTurretsRed", "nexusTurretsDiff", "inhibsDownBlue", "inhibsDownRed",
    "inhibsDownDiff", "dragonKillsBlue", "dragonKillsRed", "dragonKillsDiff", "soulPointsBlue",
    "soulPointsRed", "soulPointsDiff", "soulOwner", "voidgrubsBlue", "voidgrubsRed", "voidgrubsDiff",
    "heraldBlue", "heraldRed", "heraldDiff", "baronBlue", "baronRed", "baronDiff", "elderBlue",
    "elderRed", "elderDiff", "wardPlacedDiff", "wardKilledDiff",
)
# What is active at the frame timestamp (tools/analytics/live-state.ts): pairs swap under the team
# swap, soul types change sign.
LIVE_SWAPPED_PAIRS = (
    ("deadBlue", "deadRed"), ("respawnSecondsBlue", "respawnSecondsRed"),
    ("baronBuffPlayersBlue", "baronBuffPlayersRed"), ("baronBuffSecondsBlue", "baronBuffSecondsRed"),
    ("elderBuffPlayersBlue", "elderBuffPlayersRed"), ("elderBuffSecondsBlue", "elderBuffSecondsRed"),
    ("heraldEyeBlue", "heraldEyeRed"), ("heraldSummonedBlue", "heraldSummonedRed"),
    ("inhibRespawnSecondsBlue", "inhibRespawnSecondsRed"), ("objectiveBountyBlue", "objectiveBountyRed"),
)
LIVE_NEGATED = ("soulInfernal", "soulOcean", "soulMountain", "soulCloud", "soulHextech", "soulChemtech")
V4_SCALAR_FIELDS = (
    "teamXpDiff", "goldDiffShare", "xpDiffShare",
    *(name for pair in LIVE_SWAPPED_PAIRS for name in pair), *LIVE_NEGATED,
)
FEATURE_NAMES = [
    *(f"roles.{role}.{field}" for role in ROLE_ORDER for field in ROLE_FIELDS),
    *SCALAR_FIELDS,
    *V4_SCALAR_FIELDS,
]
# The round-2 model's inputs: every feature before the live state and normalized leads.
ROUND2_FEATURES = tuple(FEATURE_NAMES[:len(FEATURE_NAMES) - len(V4_SCALAR_FIELDS)])
# Per-player benchmark block (not a V feature): blue TOP..UTILITY then red, PER_PLAYER_FIELDS each,
# then PER_TEAM_FIELDS as (blue, red) pairs.
PER_PLAYER_FIELDS = ("level", "totalGold", "kills", "deaths", "assists", "damageDealt", "damageTaken", "x", "y")
PER_TEAM_FIELDS = ("voidgrubs", "dragons", "barons", "turrets", "inhibitors")
PLAYER_BLOCK_WIDTH = 2 * len(ROLE_ORDER) * len(PER_PLAYER_FIELDS) + 2 * len(PER_TEAM_FIELDS)
FEATURE_INDEX = {name: index for index, name in enumerate(FEATURE_NAMES)}
CENTROID_FIELDS = ("blueMeanX", "blueMeanY", "redMeanX", "redMeanY")

_NEGATED_SCALARS = (
    "teamGoldDiff", "attackDamageDiff", "abilityPowerDiff", "armorDiff", "magicResistDiff",
    "maxHealthDiff", "abilityHasteDiff", "top1CarryGoldShareDiff", "top2CarryGoldShareDiff",
    "carryVsSupportGoldLeadDiff", "meanDistanceToEnemyNexusDiff", "platesTakenDiff", "outerTurretsDiff",
    "innerTurretsDiff", "inhibTurretsDiff", "nexusTurretsDiff", "inhibsDownDiff", "dragonKillsDiff",
    "soulPointsDiff", "voidgrubsDiff", "heraldDiff", "baronDiff", "elderDiff", "wardPlacedDiff",
    "wardKilledDiff", "soulOwner", "teamXpDiff", "goldDiffShare", "xpDiffShare", *LIVE_NEGATED,
)
_SWAPPED_PAIRS = (
    ("dragonPitBlueCount", "dragonPitRedCount"), ("baronPitBlueCount", "baronPitRedCount"),
    ("inBaseBlueCount", "inBaseRedCount"), ("platesTakenBlue", "platesTakenRed"),
    ("outerTurretsBlue", "outerTurretsRed"), ("innerTurretsBlue", "innerTurretsRed"),
    ("inhibTurretsBlue", "inhibTurretsRed"), ("nexusTurretsBlue", "nexusTurretsRed"),
    ("inhibsDownBlue", "inhibsDownRed"), ("dragonKillsBlue", "dragonKillsRed"),
    ("soulPointsBlue", "soulPointsRed"), ("voidgrubsBlue", "voidgrubsRed"), ("heraldBlue", "heraldRed"),
    ("baronBlue", "baronRed"), ("elderBlue", "elderRed"), *LIVE_SWAPPED_PAIRS,
)


def _swap_plan() -> tuple[np.ndarray, np.ndarray]:
    permutation = np.arange(len(FEATURE_NAMES))
    sign = np.ones(len(FEATURE_NAMES), dtype=np.float32)
    for role in ROLE_ORDER:
        for field in ROLE_FIELDS:
            sign[FEATURE_INDEX[f"roles.{role}.{field}"]] = -1
    for name in _NEGATED_SCALARS:
        sign[FEATURE_INDEX[name]] = -1
    for blue, red in _SWAPPED_PAIRS:
        permutation[FEATURE_INDEX[blue]] = FEATURE_INDEX[red]
        permutation[FEATURE_INDEX[red]] = FEATURE_INDEX[blue]
    return permutation, sign


# Column order and sign of the red-perspective row; swap_features also mirrors the team centroids.
SWAP_PERMUTATION, SWAP_SIGN = _swap_plan()


@dataclass
class FrameTable:
    """Blue-perspective minute frames; `match` indexes `match_ids`. `players` is the per-player
    benchmark block (PLAYER_BLOCK_WIDTH columns), memory-mapped from disk."""

    x: np.ndarray
    y: np.ndarray
    minute: np.ndarray
    split: np.ndarray
    match: np.ndarray
    frame_ms: np.ndarray
    created: np.ndarray
    match_ids: list[str]
    manifest: dict
    players: np.ndarray | None = None

    def rows(self, *splits: str) -> np.ndarray:
        codes = [SPLITS.index(name) for name in splits]
        return np.flatnonzero(np.isin(self.split, codes))


def read_manifest(dataset_dir: Path) -> dict:
    manifest = json.loads((dataset_dir / "dataset-manifest.json").read_text(encoding="utf8"))
    if manifest.get("schemaVersion") != DATASET_SCHEMA_VERSION:
        raise SystemExit(
            f"Dataset schema version {manifest.get('schemaVersion')!r} is incompatible with {DATASET_SCHEMA_VERSION!r}"
        )
    return manifest


def load_frames(dataset_dir: Path, cache_dir: Path | None = None) -> FrameTable:
    """Stream minute_frames.ndjson into arrays, caching the result next to it by file hash."""
    manifest = read_manifest(dataset_dir)
    digest = manifest["files"]["minuteFramesSha256"]
    cache = (cache_dir or dataset_dir) / f"frames-{digest[:16]}.npz"
    players = (cache_dir or dataset_dir) / f"players-{digest[:16]}.npy"
    if cache.exists() and players.exists():
        stored = np.load(cache, allow_pickle=False)
        table = FrameTable(
            x=stored["x"], y=stored["y"], minute=stored["minute"], split=stored["split"], match=stored["match"],
            frame_ms=stored["frame_ms"], created=stored["created"],
            match_ids=[str(value) for value in stored["match_ids"]], manifest=manifest,
        )
    else:
        table = _read_frames(dataset_dir, manifest, players)
        np.savez(cache, x=table.x, y=table.y, minute=table.minute, split=table.split, match=table.match,
                 frame_ms=table.frame_ms, created=table.created, match_ids=np.asarray(table.match_ids))
    table.players = np.load(players, mmap_mode="r")
    centroids = table.x[:, [FEATURE_INDEX[name] for name in CENTROID_FIELDS]]
    if not np.array_equal(centroids, np.round(centroids)):
        raise SystemExit("Team centroids must be whole map units so the side swap is exact; "
                         "re-extract the dataset with the current extract-dataset.ts")
    return table


def _read_frames(dataset_dir: Path, manifest: dict, players_path: Path) -> FrameTable:
    count = int(manifest["frameCount"])
    width = len(FEATURE_NAMES)
    x = np.empty((count, width), dtype=np.float32)
    partial = players_path.with_suffix(".partial.npy")
    players = np.lib.format.open_memmap(partial, mode="w+", dtype=np.float32, shape=(count, PLAYER_BLOCK_WIDTH))
    y = np.empty(count, dtype=np.int8)
    minute = np.empty(count, dtype=np.int16)
    split = np.empty(count, dtype=np.int8)
    match = np.empty(count, dtype=np.int32)
    frame_ms = np.empty(count, dtype=np.int32)
    created = np.empty(count, dtype=np.int64)
    match_ids: list[str] = []
    match_index: dict[str, int] = {}
    split_codes = {name: code for code, name in enumerate(SPLITS)}
    row = 0
    with (dataset_dir / "minute_frames.ndjson").open(encoding="utf8") as handle:
        for line in handle:
            if not line.strip():
                continue
            frame = json.loads(line)
            duration = frame.get("gameDurationMinutes")
            if not (_finite(duration) and duration > 0) or not (_finite(frame.get("frameTimestampMs")) and frame["frameTimestampMs"] >= 0):
                raise SystemExit(f"Minute frame {frame.get('matchId')}:{frame.get('minute')} fails the dataset schema")
            x[row] = vectorize(frame)
            players[row] = player_block(frame)
            y[row] = int(frame["y"])
            minute[row] = frame["minute"]
            split[row] = split_codes[frame["split"]]
            match_id = frame["matchId"]
            if match_id not in match_index:
                match_index[match_id] = len(match_ids)
                match_ids.append(match_id)
            match[row] = match_index[match_id]
            frame_ms[row] = frame["frameTimestampMs"]
            created[row] = frame["gameCreation"]
            row += 1
    if row != count:
        raise SystemExit(f"Manifest frameCount {count} does not match {row} frames on disk")
    players.flush()
    del players
    partial.rename(players_path)
    return FrameTable(x=x, y=y, minute=minute, split=split, match=match, frame_ms=frame_ms, created=created,
                      match_ids=match_ids, manifest=manifest)


def read_contexts(dataset_dir: Path) -> list[dict]:
    with (dataset_dir / "match_context.ndjson").open(encoding="utf8") as handle:
        return [json.loads(line) for line in handle if line.strip()]


def vectorize(frame: dict) -> list[float]:
    roles = frame.get("roles") or {}
    values = [_number((roles.get(role) or {}).get(field)) for role in ROLE_ORDER for field in ROLE_FIELDS]
    values.extend(_number(frame.get(field)) for field in (*SCALAR_FIELDS, *V4_SCALAR_FIELDS))
    return values


def player_block(frame: dict) -> list[float]:
    values = [_number(value) for value in (frame.get("perPlayer") or [])] + [_number(value) for value in (frame.get("perTeam") or [])]
    if len(values) != PLAYER_BLOCK_WIDTH:
        raise SystemExit(f"Minute frame {frame.get('matchId')}:{frame.get('minute')} has a per-player block of "
                         f"{len(values)} values, not {PLAYER_BLOCK_WIDTH}")
    return values


def swap_features(x: np.ndarray) -> np.ndarray:
    """Red-perspective copy of blue-perspective rows (TypeScript swapTeamPerspective)."""
    swapped = x[:, SWAP_PERMUTATION] * SWAP_SIGN
    blue_x, blue_y = x[:, FEATURE_INDEX["blueMeanX"]], x[:, FEATURE_INDEX["blueMeanY"]]
    red_x, red_y = x[:, FEATURE_INDEX["redMeanX"]], x[:, FEATURE_INDEX["redMeanY"]]
    swapped[:, FEATURE_INDEX["blueMeanX"]], swapped[:, FEATURE_INDEX["blueMeanY"]] = _mirror(red_x, red_y)
    swapped[:, FEATURE_INDEX["redMeanX"]], swapped[:, FEATURE_INDEX["redMeanY"]] = _mirror(blue_x, blue_y)
    return swapped


def _mirror(x: np.ndarray, y: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    origin = (x == 0) & (y == 0)
    return (
        np.where(origin, 0, SUMMONERS_RIFT_MAP_MAX - y).astype(np.float32),
        np.where(origin, 0, SUMMONERS_RIFT_MAP_MAX - x).astype(np.float32),
    )


def antisymmetric(raw: callable, x: np.ndarray) -> np.ndarray:
    """V(S) = (f(S) + 1 - f(swap S)) / 2, so V(S) + V(swap S) = 1 exactly."""
    return 0.5 * (raw(x) + 1.0 - raw(swap_features(x)))


def minute_basis(minute: np.ndarray, degree: int, shift: float = MINUTE_SHIFT, scale: float = MINUTE_SCALE) -> np.ndarray:
    t = (np.asarray(minute, dtype=np.float64) - shift) / scale
    return np.stack([t ** power for power in range(degree + 1)], axis=1)


def slope_basis(minute: np.ndarray, degree: int, knots, shift: float = MINUTE_SHIFT,
                scale: float = MINUTE_SCALE) -> np.ndarray:
    """Polynomial minute basis plus one hinge max(0, minute - knot) / scale per knot."""
    minute = np.asarray(minute, dtype=np.float64)
    hinges = [np.maximum(0.0, (minute - knot) / scale) for knot in knots]
    return np.concatenate([minute_basis(minute, degree, shift, scale), *(h[:, None] for h in hinges)], axis=1)


def identity_calibrator(degree: int = 3, knots=CALIBRATOR_SLOPE_KNOTS) -> dict:
    slope = [0.0] * (degree + 1 + len(knots))
    slope[0] = 1.0
    return {"degree": degree, "intercept": [0.0] * (degree + 1), "slope": slope, "slopeKnots": list(knots),
            "minuteShift": MINUTE_SHIFT, "minuteScale": MINUTE_SCALE, "minuteMin": 0.0, "minuteMax": 60.0,
            "sideMinuteMax": 60.0}


def supported_minute(minute: np.ndarray, matches: int) -> float:
    """Last whole minute that at least `matches` calibration frames sit on (one frame per match and
    minute, so: matches still running). With fewer matches than 2 x `matches`, half of the busiest
    minute counts as support."""
    values, counts = np.unique(np.floor(minute), return_counts=True)
    need = min(matches, counts.max() / 2)
    return float(values[counts >= need].max())


def fit_calibrator(p: np.ndarray, minute: np.ndarray, y: np.ndarray, degree: int = 3, lam: float = 1.0,
                   knots=CALIBRATOR_SLOPE_KNOTS) -> dict:
    """Fit on blue-perspective frames scored side-neutrally, every minute as it is. The intercept
    is the blue-side term, linear in minute: apply_calibrator adds it for blue and subtracts it for
    red, so P(blue) + P(red) = 1 while an even state need not be 50%. The slope on logit(p) is
    cubic in minute plus a hinge at each knot. The returned bounds say where apply_calibrator holds
    each term (sideMinuteMax for the side term, minuteMax for the slope)."""
    if len(y) < 8:
        return identity_calibrator(degree, knots)
    minute = np.asarray(minute, dtype=np.float64)
    bounds = {"minuteMin": float(minute.min()),
              "minuteMax": supported_minute(minute, CALIBRATOR_SLOPE_SUPPORT_MATCHES),
              "sideMinuteMax": supported_minute(minute, CALIBRATOR_SIDE_SUPPORT_MATCHES)}
    side_terms = min(degree, CALIBRATOR_SIDE_DEGREE) + 1
    design = np.concatenate([minute_basis(minute, degree)[:, :side_terms],
                             slope_basis(minute, degree, knots) * logit(p)[:, None]], axis=1)
    penalty = np.full(design.shape[1], lam)
    penalty[0] = 0.0
    fitted = fit_logistic(design, y, np.ones(len(y)), penalty)
    intercept = [*fitted[:side_terms].tolist(), *[0.0] * (degree + 1 - side_terms)]
    return {"degree": degree, "intercept": intercept, "slope": fitted[side_terms:].tolist(), "slopeKnots": list(knots),
            "minuteShift": MINUTE_SHIFT, "minuteScale": MINUTE_SCALE, **bounds}


def elder_holders(x: np.ndarray) -> np.ndarray:
    """(Elder holders on the row's side minus on the other side) / 5. The team swap negates it."""
    return (x[:, FEATURE_INDEX["elderBuffPlayersBlue"]].astype(np.float64)
            - x[:, FEATURE_INDEX["elderBuffPlayersRed"]].astype(np.float64)) / 5.0


def fit_elder_term(p: np.ndarray, holders: np.ndarray, y: np.ndarray) -> float:
    """One log-odds coefficient on `holders` (elder_holders), with logit(p) as a fixed offset. The
    trees cannot split on a buff that fewer rows hold than a leaf needs, so this term carries it."""
    held = holders != 0
    if np.unique(y[held]).size < 2:
        return 0.0
    return float(fit_logistic(holders[held, None], y[held], np.ones(int(held.sum())), np.zeros(1),
                              offset=logit(p[held]))[0])


def apply_elder_term(coefficient: float, p: np.ndarray, holders: np.ndarray) -> np.ndarray:
    """Shift the log-odds of p by coefficient x holders. Both come from one team's view and the
    swap negates holders, so P(blue) + P(red) = 1 still holds."""
    if coefficient == 0.0:
        return p
    return sigmoid(logit(p) + coefficient * holders)


def apply_calibrator(calibrator: dict, p: np.ndarray, minute: np.ndarray, blue: bool = True) -> np.ndarray:
    minute = np.asarray(minute, dtype=np.float64)
    degree, shift, scale = int(calibrator["degree"]), calibrator["minuteShift"], calibrator["minuteScale"]
    side_minute = np.clip(minute, calibrator["minuteMin"], calibrator["sideMinuteMax"])
    slope_minute = np.clip(minute, calibrator["minuteMin"], calibrator["minuteMax"])
    intercept = minute_basis(side_minute, degree, shift, scale) @ np.asarray(calibrator["intercept"], dtype=np.float64)
    slope = (slope_basis(slope_minute, degree, calibrator.get("slopeKnots", []), shift, scale)
             @ np.asarray(calibrator["slope"], dtype=np.float64))
    return sigmoid((intercept if blue else -intercept) + slope * logit(p))


def fit_logistic(x: np.ndarray, y: np.ndarray, weight: np.ndarray, penalty: np.ndarray,
                 offset: np.ndarray | None = None, max_iter: int = 60, chunk: int = 262_144) -> np.ndarray:
    """Minimise sum w*logloss + 0.5*sum(penalty*beta^2). Accumulates in float64 chunks."""
    width = x.shape[1]
    beta = np.zeros(width)
    y64 = np.asarray(y, dtype=np.float64)
    w64 = np.asarray(weight, dtype=np.float64)

    def loss_of(candidate: np.ndarray) -> float:
        total = 0.5 * float(np.sum(penalty * candidate ** 2))
        for start in range(0, x.shape[0], chunk):
            eta = x[start:start + chunk] @ candidate
            if offset is not None:
                eta = eta + offset[start:start + chunk]
            total += float(np.sum(w64[start:start + chunk] * (np.logaddexp(0, eta) - y64[start:start + chunk] * eta)))
        return total

    loss = loss_of(beta)
    for _ in range(max_iter):
        gradient = penalty * beta
        hessian = np.diag(penalty + 1e-9)
        for start in range(0, x.shape[0], chunk):
            block = np.asarray(x[start:start + chunk], dtype=np.float64)
            eta = block @ beta
            if offset is not None:
                eta = eta + offset[start:start + chunk]
            p = sigmoid(eta)
            w = w64[start:start + chunk]
            gradient += block.T @ (w * (p - y64[start:start + chunk]))
            hessian += (block * (w * np.maximum(p * (1 - p), 1e-10))[:, None]).T @ block
        step = np.linalg.solve(hessian, gradient)
        scale = 1.0
        candidate = beta - step
        candidate_loss = loss_of(candidate)
        while candidate_loss > loss and scale > 1 / 1024:
            scale /= 2
            candidate = beta - scale * step
            candidate_loss = loss_of(candidate)
        if candidate_loss > loss:
            break
        beta, loss = candidate, candidate_loss
        if np.max(np.abs(scale * step)) < 1e-8:
            break
    return beta


MINUTE_BUCKETS = ("0-10", "10-15", "15-20", "20-25", "25+")
GOLD_BUCKETS = ("behind-hard", "behind", "ahead", "ahead-hard")


def minute_bucket(minute: np.ndarray) -> np.ndarray:
    return np.digitize(minute, [10, 15, 20, 25])


def gold_bucket(gold_diff: np.ndarray) -> np.ndarray:
    return np.digitize(gold_diff, [-3000, 0, 3000])


def summarize(y: np.ndarray, p: np.ndarray) -> dict:
    """Log loss, Brier and 10-bin ECE with every frame counted once."""
    if len(y) == 0:
        return {"logLoss": 0.0, "brier": 0.0, "ece": 0.0, "n": 0}
    p = np.clip(p, PROB_EPS, 1 - PROB_EPS)
    log_loss = float(np.mean(-(y * np.log(p) + (1 - y) * np.log(1 - p))))
    brier = float(np.mean((p - y) ** 2))
    bins = np.minimum(9, np.floor(p * 10).astype(int))
    gap = np.abs(np.bincount(bins, weights=y, minlength=10) - np.bincount(bins, weights=p, minlength=10))
    ece = float(gap.sum() / len(y))
    return {"logLoss": log_loss, "brier": brier, "ece": ece, "n": int(len(y))}


def calibration_slices(y: np.ndarray, p: np.ndarray, minute: np.ndarray, gold_diff: np.ndarray) -> dict:
    minutes = minute_bucket(minute)
    golds = gold_bucket(gold_diff)
    by_minute = [{"bucket": label, **summarize(y[minutes == i], p[minutes == i])}
                 for i, label in enumerate(MINUTE_BUCKETS)]
    by_gold = [{"bucket": label, **summarize(y[golds == i], p[golds == i])}
               for i, label in enumerate(GOLD_BUCKETS)]
    cells = []
    for i, minute_label in enumerate(MINUTE_BUCKETS):
        for j, gold_label in enumerate(GOLD_BUCKETS):
            mask = (minutes == i) & (golds == j)
            if mask.any():
                cells.append({"minuteBucket": minute_label, "goldDiffBucket": gold_label, **summarize(y[mask], p[mask])})
    return {"overall": summarize(y, p), "byMinute": by_minute, "byGoldDiff": by_gold, "slices": cells}


def reliability_table(y: np.ndarray, p: np.ndarray, match: np.ndarray,
                      bins: int = 10, replicates: int = 1000, seed: int = 7) -> list[dict]:
    """Observed win rate per predicted-probability bin (every frame counts once) with
    match-clustered bootstrap 95% intervals."""
    index = np.minimum(bins - 1, np.floor(np.clip(p, 0, 1) * bins).astype(int))
    _, cluster = np.unique(match, return_inverse=True)
    clusters = int(cluster.max()) + 1
    draws = np.random.default_rng(seed).poisson(1.0, size=(replicates, clusters)).astype(np.float64)
    rows = []
    for b in range(bins):
        mask = index == b
        if not mask.any():
            continue
        frames = np.bincount(cluster[mask], minlength=clusters)
        wins = np.bincount(cluster[mask], weights=y[mask], minlength=clusters)
        boot = (draws @ wins) / np.maximum(draws @ frames, 1e-12)
        rows.append({
            "bin": b, "lower": b / bins, "upper": (b + 1) / bins,
            "meanPredicted": float(p[mask].mean()), "observed": float(y[mask].mean()),
            "observedLow": float(np.quantile(boot, 0.025)), "observedHigh": float(np.quantile(boot, 0.975)),
            "frames": int(mask.sum()), "matches": int(np.count_nonzero(frames)),
        })
    return rows


def sigmoid(z: np.ndarray) -> np.ndarray:
    return 1.0 / (1.0 + np.exp(-np.clip(z, -30, 30)))


def logit(p: np.ndarray) -> np.ndarray:
    q = np.clip(np.asarray(p, dtype=np.float64), PROB_EPS, 1 - PROB_EPS)
    return np.log(q / (1 - q))


def _number(value) -> float:
    try:
        result = float(value)
    except (TypeError, ValueError):
        return 0.0
    return result if math.isfinite(result) else 0.0


def _finite(value) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)
