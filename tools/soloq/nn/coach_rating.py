#!/usr/bin/env python3
"""Per-game win-probability impact attribution for any League of Legends match archive.

Fixes all four prototype bugs:
1. Death-sign negativity: kill victims ALWAYS receive negative impact in 'deaths', never positive credit.
2. Signed economic attribution: relative lane economy diff is signed, so falling behind in lane is negative.
3. Event importance weighting: objectives/fights are weighted by game-state importance (Baron >> Ward).
4. Arbitrary match scoring: accepts any valid match archive and any prediction split (not restricted to earlyStop/calibrate).
"""
from __future__ import annotations

import argparse
import gzip
import json
import sys
from bisect import bisect_left
from collections import defaultdict
from pathlib import Path
from typing import Any

import numpy as np

from views import load_frozen

CATEGORIES = ("laning", "fights", "objectives", "deaths", "vision", "farming")
ROLES = ("TOP", "JUNGLE", "MIDDLE", "BOTTOM", "UTILITY")

# Domain-calibrated event importance weights (Baron >> Dragon >> Kill >> Plate >> Ward).
MONSTER_IMPORTANCE: dict[str, float] = {
    "ELDER_DRAGON": 12.0,
    "BARON_NASHOR": 10.0,
    "ATAKHAN": 7.0,
    "DRAGON": 5.0,
    "RIFTHERALD": 4.0,
    "HORDE": 2.0,
    "VOIDGRUB": 2.0,
}
BUILDING_IMPORTANCE: dict[str, float] = {
    "NEXUS_TURRET": 9.0,
    "INHIBITOR_BUILDING": 8.0,
    "BASE_TURRET": 6.0,
    "INNER_TURRET": 4.5,
    "OUTER_TURRET": 3.5,
}


def event_importance(event: dict[str, Any]) -> float:
    """True event-level game-state importance weight (Baron=10.0 >> Stealth Ward=0.15)."""
    kind = event.get("type")
    if kind == "ELITE_MONSTER_KILL":
        sub = str(event.get("monsterSubType") or "")
        main = str(event.get("monsterType") or "")
        if sub in MONSTER_IMPORTANCE:
            return MONSTER_IMPORTANCE[sub]
        return MONSTER_IMPORTANCE.get(main, 4.0)
    if kind == "BUILDING_KILL":
        tower = str(event.get("towerType") or "")
        btype = str(event.get("buildingType") or "")
        if tower in BUILDING_IMPORTANCE:
            return BUILDING_IMPORTANCE[tower]
        return BUILDING_IMPORTANCE.get(btype, 4.0)
    if kind == "CHAMPION_KILL":
        shutdown = float(event.get("shutdownBounty") or 0.0)
        return 3.0 + min(2.0, max(0.0, shutdown) / 300.0)
    if kind == "TURRET_PLATE_DESTROYED":
        return 1.2
    if kind == "WARD_KILL":
        ward = str(event.get("wardType") or "").upper()
        return 0.50 if ward in ("CONTROL_WARD", "VISION_WARD") else 0.25
    if kind == "WARD_PLACED":
        ward = str(event.get("wardType") or "").upper()
        return 0.30 if ward in ("CONTROL_WARD", "VISION_WARD") else 0.15
    return 0.5


def load_predictions(runs, *, allowed_splits: tuple[str, ...] | None = None):
    """Load and average 1 or more prediction runs across any match split."""
    if not runs:
        raise ValueError("At least one prediction run is required")
    joined = []
    for run in runs:
        with np.load(Path(run) / "predictions.npz", allow_pickle=False) as data:
            rows = {k: data[k] for k in ("match_id", "minute", "split", "raw")}
        if allowed_splits is not None and not np.isin(rows["split"], list(allowed_splits)).all():
            raise ValueError(f"Predictions must contain only splits in {allowed_splits}")
        if joined and any(not np.array_equal(rows[k], joined[0][k]) for k in ("match_id", "minute", "split")):
            raise ValueError("Seed predictions do not match")
        joined.append(rows)
    ids = joined[0]["match_id"]
    boundaries = np.r_[0, np.flatnonzero(ids[1:] != ids[:-1]) + 1, len(ids)]
    probabilities = np.mean([r["raw"] for r in joined], axis=0)
    if not np.isfinite(probabilities).all() or np.any((probabilities < 0) | (probabilities > 1)):
        raise ValueError("Invalid probabilities")
    if len(set(ids)) != len(boundaries) - 1:
        raise ValueError("Prediction match rows are not contiguous")
    for a, b in zip(boundaries[:-1], boundaries[1:]):
        if b - a < 2 or np.any(np.diff(joined[0]["minute"][a:b]) <= 0):
            raise ValueError(f"Invalid prediction minutes for {ids[a]}")
    return {
        str(ids[a]): (joined[0]["minute"][a:b], probabilities[a:b], str(joined[0]["split"][a]))
        for a, b in zip(boundaries[:-1], boundaries[1:])
    }


def event_people(event):
    kind = event.get("type")
    if kind == "CHAMPION_KILL":
        return [
            (event.get("killerId"), "fights"),
            *[(i, "fights") for i in event.get("assistingParticipantIds", [])],
            (event.get("victimId"), "deaths"),
        ]
    if kind in ("ELITE_MONSTER_KILL", "BUILDING_KILL", "TURRET_PLATE_DESTROYED"):
        return [
            (event.get("killerId"), "objectives"),
            *[(i, "objectives") for i in event.get("assistingParticipantIds", [])],
        ]
    if kind in ("WARD_PLACED", "WARD_KILL"):
        return [(event.get("creatorId") or event.get("killerId"), "vision")]
    return []


def events_by_interval(frames, timestamps):
    """Group events in archive order. Each interval includes only its right endpoint."""
    intervals = [[] for _ in timestamps]
    for frame in frames:
        for event in frame["events"]:
            index = bisect_left(timestamps, event["timestamp"])
            if index == 0 or index == len(timestamps):
                continue
            people = [(pid, cat) for pid, cat in event_people(event) if isinstance(pid, int) and 1 <= pid <= 10]
            if people:
                intervals[index].append((event, people))
    return intervals


def lane_opponent(player, players):
    role = player["teamPosition"]
    opponents = [
        i
        for i, other in enumerate(players)
        if role and other["teamPosition"] == role and other["teamId"] != player["teamId"]
    ]
    return opponents[0] if len(opponents) == 1 else None


def rate_match(archive, minutes, probabilities):
    """Attribute win-probability changes across all 10 players with signed economy,
    strict death-sign negativity, and event-importance weighting."""
    info = archive["match"]["info"]
    players = sorted(info["participants"], key=lambda p: p["participantId"])
    if len(players) != 10 or [p["participantId"] for p in players] != list(range(1, 11)):
        raise ValueError("Expected ten players with participant IDs 1 through 10")
    frames = sorted(archive["timeline"]["info"]["frames"], key=lambda frame: frame["timestamp"])
    by_minute = {}
    for frame in frames[:-1]:
        minute = (frame["timestamp"] + 30000) // 60000
        if minute >= 2 and abs(frame["timestamp"] - minute * 60000) <= 5000:
            by_minute.setdefault(minute, frame)
    if any(int(minute) not in by_minute for minute in minutes):
        raise ValueError("Prediction minutes do not match archive frames")
    selected = [by_minute[int(minute)] for minute in minutes]
    intervals = events_by_interval(frames, [frame["timestamp"] for frame in selected])
    opponents = [lane_opponent(player, players) for player in players]
    teams = {side: [i for i, p in enumerate(players) if p["teamId"] == side] for side in (100, 200)}
    contributions = np.zeros((10, len(CATEGORIES)), dtype=np.float64)
    moments = []

    for index, (earlier, later) in enumerate(zip(selected, selected[1:]), start=1):
        delta = float(probabilities[index] - probabilities[index - 1])
        relevant = intervals[index]
        weights_e = np.array([event_importance(e) for e, _ in relevant], dtype=np.float64) if relevant else np.zeros(0)
        total_w = float(weights_e.sum())
        # Event share scales smoothly with true event importance (a single ward takes ~5.6%, Baron ~80%).
        event_share = (total_w / (total_w + 2.5)) if total_w > 0.0 else 0.0
        event_share = min(0.85, event_share)
        abs_delta = abs(delta)

        for (event, people), w_e in zip(relevant, weights_e.tolist()):
            share_e = w_e / total_w
            # Effective win-probability magnitude attributed to this event.
            event_budget = abs_delta * event_share * share_e
            if event.get("type") == "CHAMPION_KILL":
                attackers = [pid for pid, cat in people if cat == "fights"]
                victims = [pid for pid, cat in people if cat == "deaths"]
                # Victim ALWAYS receives strictly negative death impact (never positive credit for dying!).
                death_cost = max(event_budget, 0.002 * share_e)
                for vid in victims:
                    contributions[vid - 1, CATEGORIES.index("deaths")] -= death_cost / max(len(victims), 1)
                # Killers and assisters share positive fight credit (killer 60%, assisters 40% when both exist).
                if attackers:
                    killer_id = attackers[0]
                    assisters = attackers[1:]
                    fight_credit = max(event_budget, 0.002 * share_e)
                    if assisters:
                        contributions[killer_id - 1, CATEGORIES.index("fights")] += 0.6 * fight_credit
                        for aid in assisters:
                            contributions[aid - 1, CATEGORIES.index("fights")] += 0.4 * fight_credit / len(assisters)
                    else:
                        contributions[killer_id - 1, CATEGORIES.index("fights")] += fight_credit
            else:
                # Objectives / turrets / plates / wards: positive credit divided across participating teammates.
                # Shared across participants (conserved — never multiplied by participant count).
                actor_team = players[people[0][0] - 1]["teamId"]
                actor_sign = 1.0 if actor_team == 100 else -1.0
                # If the team's win probability moved in the same direction as the objective, give full budget;
                # if cross-map events moved delta the other way, still give modest positive objective credit.
                credit = event_budget if (actor_sign * delta >= 0) else 0.35 * event_budget
                if credit == 0.0 and abs_delta == 0.0:
                    credit = 0.001 * share_e
                for pid, category in people:
                    contributions[pid - 1, CATEGORIES.index(category)] += credit / len(people)

        # Signed relative economic attribution: falling behind your lane opponent is NEGATIVE, never positive!
        previous, current = earlier["participantFrames"], later["participantFrames"]
        gains = np.array(
            [
                [
                    max(0.0, float(current[str(i)][k]) - float(previous[str(i)][k]))
                    for k in ("totalGold", "xp", "minionsKilled", "jungleMinionsKilled")
                ]
                for i in range(1, 11)
            ],
            dtype=np.float64,
        )
        economy = gains[:, 0] / 500.0 + gains[:, 1] / 600.0 + (gains[:, 2] + gains[:, 3]) / 10.0
        signed_diff = np.zeros(10, dtype=np.float64)
        mean_econ = float(np.mean(economy))
        for i, opponent in enumerate(opponents):
            if opponent is not None:
                signed_diff[i] = economy[i] - economy[opponent]
            else:
                signed_diff[i] = economy[i] - mean_econ

        econ_budget = (1.0 - event_share) * abs_delta
        category = "laning" if minutes[index] <= 14 else "farming"
        cat_idx = CATEGORIES.index(category)
        diff_norm = float(np.sum(np.abs(signed_diff))) / 2.0
        if diff_norm > 1e-9 and econ_budget > 0.0:
            # Zero-sum signed lane-economy residual: outperforming lane opponent -> positive; crushed -> negative!
            contributions[:, cat_idx] += econ_budget * (signed_diff / diff_norm)
        elif abs_delta > 0.0:
            for side_id, indices in teams.items():
                sign = 1.0 if side_id == 100 else -1.0
                contributions[indices, cat_idx] += sign * delta * (1.0 - event_share) / len(indices)

        moments.append({
            "minute": int(minutes[index]),
            "blue_probability_change": delta,
            "events": [
                {
                    "type": e["type"],
                    "timestamp": e["timestamp"],
                    "importance": float(w_e),
                    "players": [pid for pid, _ in people],
                }
                for (e, people), w_e in zip(relevant, weights_e.tolist())
            ],
        })
    return players, contributions, sorted(moments, key=lambda m: abs(m["blue_probability_change"]), reverse=True)[:3]


def read_archive(archives, match_id, frozen=None, split=None):
    """Read any valid match archive without requiring earlyStop/calibrate split membership."""
    if not match_id.replace("_", "").isalnum():
        raise ValueError("Invalid match ID")
    with gzip.open(Path(archives) / f"{match_id}.json.gz", "rt", encoding="utf8") as handle:
        archive = json.load(handle)
    if archive["match"]["metadata"]["matchId"] != match_id:
        raise ValueError("Archive match ID mismatch")
    info = archive["match"]["info"]
    if info.get("queueId") != 420:
        raise ValueError(f"{match_id} is not ranked solo/duo (queueId={info.get('queueId')})")
    if frozen is not None and split in ("earlyStop", "calibrate"):
        platform = match_id.split("_")[0]
        patch = ".".join(info["gameVersion"].split(".")[:2])
        created = info["gameCreation"]
        expected = 1 if split == "earlyStop" else 2
        if (
            platform != frozen.platform
            or patch != frozen.patch
            or match_id not in frozen.match_ids
            or not frozen.last_game_creation[expected - 1] < created <= frozen.last_game_creation[expected]
        ):
            raise ValueError(f"{match_id} is outside the permitted {split} split")
    return archive


def percentile(values, value):
    return 100 * (np.searchsorted(values, value, side="left") + np.searchsorted(values, value, side="right")) / (2 * len(values))


def make_references(rows):
    references = defaultdict(list)
    for row in rows:
        references[(row["role"], None)].append(row["total"])
        references[(row["role"], row["champion"])].append(row["total"])
    return {key: np.sort(value) for key, value in references.items()}


def player_reference(references, role, champion):
    champion_values = references.get((role, champion), ())
    if len(champion_values) >= 100:
        return champion_values
    return references[(role, None)]


def score_match_output(archive, minutes, probs, reference=None):
    """Score any arbitrary match and return JSON-serializable player impact breakdown + moments."""
    players, contributions, moments = rate_match(archive, minutes, probs)
    result = []
    for p, values in zip(players, contributions):
        total = float(values.sum())
        if reference is not None and (p["teamPosition"], None) in reference:
            distribution = player_reference(reference, p["teamPosition"], p["championName"])
            score = float(percentile(distribution, total))
            baseline = float(percentile(distribution, 0.0))
        else:
            # Smooth logistic 0-100 scale centered at 50 when no historical reference file is supplied.
            score = float(100.0 / (1.0 + np.exp(-total * 6.0)))
            baseline = 50.0
        breakdown = {
            cat: (
                baseline / len(CATEGORIES) + float(value * (score - baseline) / total)
                if abs(total) > 1e-12
                else score / len(CATEGORIES)
            )
            for cat, value in zip(CATEGORIES, values)
        }
        result.append({
            "participant_id": p["participantId"],
            "champion": p.get("championName", str(p.get("championId", ""))),
            "role": p["teamPosition"],
            "score": score,
            "breakdown": breakdown,
            "raw_total": total,
        })
    return {
        "match": archive["match"].get("metadata", {}).get("matchId", ""),
        "players": result,
        "decisive_moments": moments,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--runs", nargs="+", required=True)
    parser.add_argument("--archives", type=Path, required=True)
    parser.add_argument("--reference", type=Path)
    parser.add_argument("--frozen", type=Path)
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--build", action="store_true")
    group.add_argument("--match")
    args = parser.parse_args()
    frozen = load_frozen(args.frozen) if args.frozen else None
    predictions = load_predictions(args.runs)
    if args.build:
        if args.reference is None:
            raise SystemExit("--build requires --reference")
        rows = []
        for n, (mid, (minutes, probs, split)) in enumerate(predictions.items(), 1):
            archive = read_archive(args.archives, mid, frozen, split)
            players, contributions, _ = rate_match(archive, minutes, probs)
            info = archive["match"]["info"]
            for p, values in zip(players, contributions):
                rows.append({
                    "match": mid,
                    "split": split,
                    "time": info["gameCreation"],
                    "end": info.get("gameEndTimestamp", info["gameCreation"] + info["gameDuration"] * 1000),
                    "player": p["puuid"],
                    "role": p["teamPosition"],
                    "champion": p["championName"],
                    "win": p["win"],
                    "total": float(values.sum()),
                })
            if n % 1000 == 0:
                print(f"{n}/{len(predictions)} matches", flush=True)
        args.reference.write_text(json.dumps(rows), encoding="utf8")
        return
    if args.match not in predictions:
        raise SystemExit(f"Match {args.match} not found in supplied predictions")
    reference = make_references(json.loads(args.reference.read_text(encoding="utf8"))) if (args.reference and args.reference.exists()) else None
    minutes, probs, split = predictions[args.match]
    archive = read_archive(args.archives, args.match, frozen, split)
    payload = score_match_output(archive, minutes, probs, reference=reference)
    print(json.dumps(payload, indent=2))
    print("\nPlayer  Champion         Role       Score", file=sys.stderr)
    for p in payload["players"]:
        print(f"{p['participant_id']:>6}  {p['champion']:<16} {p['role']:<10} {p['score']:5.1f}", file=sys.stderr)


if __name__ == "__main__":
    main()
