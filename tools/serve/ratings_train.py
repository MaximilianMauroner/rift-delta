"""Fit a private C5 adapter and audit held-out performances and impact ledgers."""

import argparse
import json
from collections import Counter, defaultdict
from datetime import UTC, datetime
from pathlib import Path

import numpy as np
from scipy.optimize import nnls
from scipy.special import logit
from scipy.stats import rankdata

from .archive_index import read
from .live_adapters import LiveRatingAdapter
from .raw_hybrid import RawHybrid
from .review_features import DAMAGE, ECON, OBJECTIVES, STATS, roster
from .schemas import ROLES
from .train import write_checkpoint


def fit_curve_changes(root, oof, counts, train):
    """Distill prior-only C2 movement into the event and economy terms available at review."""
    with (
        np.load(oof.with_name("alignment.npz")) as aligned,
        np.load(root / "games.npz") as games,
    ):
        for key in ("counts", "match_id"):
            if not np.array_equal(aligned[key], games[key]):
                raise ValueError("Impact forecasts and corpus disagree")
    frames = np.load(root / "frames.npy", mmap_mode="r")
    p = np.load(oof, mmap_mode="r")
    if len(frames) != counts.sum() or p.shape != (len(frames),):
        raise ValueError("Impact forecast length mismatch")
    # Only differences within a single fit game. Do not assign pregame adjustments to events.
    eligible = np.repeat(train, counts) & np.isfinite(p) & (frames[:, 0] > 0)
    valid = eligible[1:] & eligible[:-1] & (frames[1:, 0] > frames[:-1, 0])
    at = np.flatnonzero(valid) + 1
    phase = np.searchsorted([15, 25], np.round(frames[at, 0]), side="right")
    offset = 1 + len(ECON) + len(STATS) + len(DAMAGE) + 10
    columns = [1, 3, *range(offset, offset + len(OBJECTIVES))]
    names = ["totalGold", "xp", *OBJECTIVES, "ELDER_DRAGON"]
    models = []
    for stage in range(3):
        idx = at[phase == stage]
        if not len(idx):
            raise ValueError("Missing out-of-fold impact windows")
        x = (frames[idx[:, None], columns] - frames[idx[:, None] - 1, columns]).astype(
            float
        )
        x[:, :2] /= 1000
        # A buff timing out is not an Elder kill.
        elder = frames[idx, -4]
        x = np.column_stack([x, elder * (elder != frames[idx - 1, -4])])
        pair = p[np.column_stack((idx - 1, idx))].astype(float).clip(1e-5, 1 - 1e-5)
        target = np.diff(logit(pair), axis=1).ravel()
        # Prioritize errors in percentage points over changes in already saturated logits.
        weight = (pair * (1 - pair)).mean(axis=1)
        x *= weight[:, None]
        target *= weight
        gram = x.T @ x + np.eye(x.shape[1])
        factor = np.linalg.cholesky(gram)
        coef, _ = nnls(factor.T, np.linalg.solve(factor, x.T @ target))
        models.append(dict(zip(names, coef.tolist(), strict=True)))
    return models


def peer_arrays(x, champions, patches, ranks):
    gold = x[:, :, 1].astype(float)
    team_margin = gold[:, :5].sum(1) - gold[:, 5:].sum(1)
    for k, role in enumerate(ROLES):
        diff = team_margin - gold[:, k] + gold[:, k + 5]
        pair = [k, k + 5]
        metrics = x[:, pair, 2:].reshape(-1, x.shape[-1] - 2)
        yield (
            role,
            metrics,
            champions[:, pair].ravel(),
            champions[:, pair[::-1]].ravel(),
            np.repeat(patches, 2),
            ranks[:, pair].ravel(),
            x[:, pair, 0].ravel(),
            np.column_stack((diff, -diff)).ravel(),
            np.zeros(len(metrics)),
        )


def fit_peers(baseline, x, champions, patches, ranks, tables=None):
    for arrays in peer_arrays(x, champions, patches, ranks):
        baseline.fit_role(*arrays, tables=tables)


def coverage(baseline, x, champions, patches, ranks):
    """Rescore every timeline for coverage only. Includes training observations."""
    counts = Counter()
    for role, y, ids, opponents, patch, rank, duration, context, _ in peer_arrays(
        x, champions, patches, ranks
    ):
        residual = np.empty_like(y, dtype=float)
        spread = np.empty_like(residual)
        for j in range(len(y)):
            expected, spread[j], meta = baseline.predict(
                champion_id=ids[j],
                matchup_champion_id=opponents[j],
                patch=patch[j],
                role=role,
                rank_mmr=rank[j],
                duration_min=duration[j],
                team_gold_context=context[j],
            )
            residual[j] = y[j] - expected
            counts["roleFallback"] += int(meta["used_fallback"])
            counts["domainPrior"] += int(meta["distribution"] == "domain-prior")
            counts["unseenChampionRole"] += int(not meta["champion_role_support"])
            counts["unseenMatchup"] += int(not meta["matchup_support"])
            counts["unobservedRank"] += int(not meta["rank_observed"])
        z, _, _ = baseline.metric_scores(role, residual, spread)
        if not np.all(np.isfinite(z)):
            raise ValueError(f"Unable to score {role}")
        counts["scored"] += len(z)
    return dict(counts)


def summary(rows):
    x = np.asarray(rows)
    scores = x[:, 0]
    wins = x[:, 1].astype(bool)
    n = int(wins.sum())
    auc = (
        (rankdata(scores)[wins].sum() - n * (n + 1) / 2) / (n * (len(rows) - n))
        if 0 < n < len(rows)
        else None
    )
    return {
        "players": len(rows),
        "mean": float(scores.mean()),
        "sd": float(scores.std()),
        "winAuc": None if auc is None else float(auc),
        "unseenChampionRole": int(x[:, 2].sum()),
        "fallback": int(x[:, 3].sum()),
        "metricCentral80Coverage": float(x[:, 4].mean()),
    }


def validate(root, review, adapter, indices, ranks):
    """Audit the same raw archives and probabilities used at inference."""
    rows = json.loads((root / "index.json").read_bytes())
    groups = defaultdict(list)
    totals = Counter()
    error = 0.0
    delta = residual = 0.0
    for i in indices:
        record = read(Path(rows[i]["path"]))
        info = record["match"]["info"]
        ordered = roster(info)
        mmr = np.full(10, np.nan)
        for p, r in zip(ordered, ranks[i], strict=True):
            mmr[p["participantId"] - 1] = r
        points = review.predict(record)["timeline"][:-1]
        valid = [
            pt
            for pt in points
            if pt["minute"] >= 0.9 and abs(pt["minute"] - round(pt["minute"])) <= 5 / 60
        ]
        minutes = [round(pt["minute"]) for pt in valid]
        probs = [pt["winProbability"] for pt in valid]
        rated = adapter.engine.rate_match(
            record, minutes=minutes, probabilities=probs, rank_mmr_by_slot=mmr
        )
        expected = sorted(
            range(1, len(valid)), key=lambda j: -abs(probs[j] - probs[j - 1])
        )[:3]
        if [minutes[j] for j in expected] != [
            m["minute"] for m in rated["decisive_moments"]
        ]:
            raise AssertionError("Wrong decisive window")
        totals["games"] += 1
        totals["moments"] += len(expected)
        totals["crossMap"] += sum(
            m["cross_map_trade"]["is_cross_map_trade"]
            for m in rated["decisive_moments"]
        )
        ledger = rated["shared_impact_conservation"]
        error = max(error, ledger["max_window_error"], ledger["conservation_error"])
        for window in rated["windows"]:
            delta += abs(window["after"] - window["before"])
            residual += abs(window["unexplained"])
            totals["windows"] += 1
            totals["events"] += len(window["events"])
            totals["sharedEvents"] += sum(e["shared"] for e in window["events"])
        participants = sorted(info["participants"], key=lambda p: p["participantId"])
        for p in participants:
            p["win"] = not p["win"]
        flipped = adapter.engine._compute_performance_ratings(
            record, rank_mmr_by_slot=mmr
        )
        for p, score, check, rank in zip(
            participants, rated["players"], flipped, mmr, strict=True
        ):
            if score["performance_score"] != check["performance_score"]:
                raise AssertionError("Player score reads win flag")
            if not np.isfinite(score["performance_score"]) or not np.isfinite(
                score["impact_score"]
            ):
                raise ValueError("Invalid player score")
            perf = score["performance"]
            central = np.mean(
                [abs(m["z"]) <= 1.2815515655 for m in perf["metrics"].values()]
            )
            obs = (
                score["performance_score"],
                not p["win"],
                perf["baseline_meta"]["champion_role_support"] == 0,
                perf["used_fallback"],
                central,
            )
            tier = (
                "IRON",
                "BRONZE",
                "SILVER",
                "GOLD",
                "PLATINUM",
                "EMERALD",
                "DIAMOND",
                "MASTER+",
            )
            label = tier[min(7, int(rank // 400))] if np.isfinite(rank) else "unknown"
            for key in ("all", score["role"], label):
                groups[key].append(obs)
    if error > 1e-8:
        raise AssertionError("Attribution did not conserve the curve or shared credit")
    return {
        "counts": dict(totals),
        "maxConservationError": error,
        "absoluteResidualToSwing": residual / delta if delta else None,
        "outcomeFlipChanges": 0,
        "groups": {k: summary(v) for k, v in groups.items()},
    }


def train(root, models, out, oof, history=None):
    from .review_alignment import file_hash, validate_forecasts

    corpus = validate_forecasts(root, oof)
    evaluation = json.loads((models / "review-evaluation.json").read_bytes())
    x = np.load(root / "ratings.npy", mmap_mode="r")
    with np.load(root / "games.npz") as data:
        if not np.array_equal(data["match_id"], np.load(root / "ratings.ids.npy")):
            raise ValueError("Metrics and review corpus disagree")
        champions = data["loadouts"][:, :, 0]
        patches = data["patch"]
        counts = data["counts"]
        with np.load(history or (root / "games.npz")) as history_data:
            if not np.array_equal(data["match_id"], history_data["match_id"]):
                raise ValueError("Ranks and review corpus disagree")
            ranks = history_data["history"][:, :, -2:]
        ranks = np.where(ranks[:, :, 1] > 0, ranks[:, :, 0] * 1000 + 2000, np.nan)
        train = (data["end"] < evaluation["cutoff"]) & (counts > 0)
        test = (data["creation"] >= evaluation["testStart"]) & (counts > 0)
        through = datetime.fromtimestamp(
            data["end"][train].max() / 1000, UTC
        ).isoformat()
    eligible = counts > 0
    if (
        not np.array_equal(eligible, np.all(x[:, :, 0] > 0, axis=1))
        or not np.isfinite(x).all()
    ):
        raise ValueError("Incomplete postgame metrics")
    adapter = LiveRatingAdapter()
    adapter.MODEL_VERSION = "conditional-rating-shapley-v2"
    adapter.engine.impact_weights = fit_curve_changes(root, oof, counts, train)
    world_meta = json.loads((models / "inference.json").read_bytes())["world_model"]
    review = RawHybrid(models, world_meta)
    fit_peers(
        adapter.engine.performance_baseline,
        x[train],
        champions[train],
        patches[train],
        ranks[train],
        {patch: review.params[patch + "/champion"] for patch in review.patches},
    )
    meta = write_checkpoint(out, "rating", adapter, int(train.sum()), through)
    (out / "inference.json").write_text(json.dumps({"rating": meta}, indent=2))
    report = {
        "worldModel": world_meta["sha256"],
        "corpus": corpus,
        "forecasts": file_hash(oof),
        "games": int(eligible.sum()),
        "metricRows": int(eligible.sum() * 10),
        "fitGames": int(train.sum()),
        "rankedFitRows": int(np.isfinite(ranks[train]).sum()),
        "impactTarget": "forwardCurveChanges",
        "surrogate": adapter.engine.impact_weights,
    }
    print(json.dumps(meta), flush=True)
    report["coverage"] = coverage(
        adapter.engine.performance_baseline,
        x[eligible],
        champions[eligible],
        patches[eligible],
        ranks[eligible],
    )
    print(report["coverage"], flush=True)
    report["held"] = validate(root, review, adapter, np.flatnonzero(test), ranks)
    (out / "ratings-report.json").write_text(json.dumps(report, indent=2))
    print(report["held"], flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("root", "models", "out"):
        parser.add_argument("--" + name, type=Path, required=True)
    parser.add_argument("--history", type=Path)
    parser.add_argument("--oof", type=Path, required=True)
    args = parser.parse_args()
    train(args.root, args.models, args.out, args.oof, args.history)
