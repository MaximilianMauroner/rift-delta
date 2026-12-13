"""Estimate local postgame sensitivities by replaying matched states with a fitted hybrid."""

import argparse
import json
import random
from collections import Counter, defaultdict
from pathlib import Path
from statistics import mean, stdev

from tools.soloq.world_model import CoachWorldModel

from .archive_index import read
from .raw_hybrid import RawHybrid
from .review_features import OBJECTIVES

GOLD = 500
EVEN = 1500


def objective(event, teams):
    if event["type"] == "BUILDING_KILL":
        team = {100: 200, 200: 100}.get(event.get("teamId"))
        kind = event.get("buildingType")
    elif event["type"] == "ELITE_MONSTER_KILL":
        team = teams.get(event.get("killerId")) or event.get("killerTeamId")
        kind = event.get("monsterType")
    else:
        return None
    if team in (100, 200) and kind in OBJECTIVES:
        return team, event.get("monsterSubType") or kind
    return None


def compare(model, record, picks, rng):
    info = record["match"]["info"]
    players = info["participants"]
    teams = {p["participantId"]: p["teamId"] for p in players}
    frames = record["timeline"]["info"]["frames"][:-1]
    if len(frames) < 2:
        return {}

    def score(sequence, lineup=players):
        alternate = {
            "match": {**record["match"], "info": {**info, "participants": lineup}},
            "timeline": {"info": {"frames": sequence}},
        }
        return [
            point["winProbability"] for point in model.predict(alternate)["timeline"]
        ]

    observed = score(frames)
    leads = []
    for frame in frames:
        state = frame["participantFrames"]
        leads.append(
            sum(
                state[str(pid)]["totalGold"] * (1 if side == 100 else -1)
                for pid, side in teams.items()
            )
        )

    def band(team, i):
        lead = leads[i] if team == 100 else -leads[i]
        return CoachWorldModel.classify_gold_stratum(lead, (-EVEN, EVEN))

    def rescore(i, updated):
        return score([*frames[:i], updated])[-1]

    cells = defaultdict(list)
    unavailable = {p["championId"] for p in players}
    unavailable.update(
        b["championId"] for team in info.get("teams", []) for b in team.get("bans", [])
    )
    snapshots = [
        i
        for i, f in enumerate(frames)
        if i and abs(f["timestamp"] - 300000 * round(f["timestamp"] / 300000)) <= 5000
    ]
    gold_at = rng.choice(snapshots) if snapshots else None
    for p in players:
        team, role = p["teamId"], p["teamPosition"]
        factor = 100 if team == 100 else -100
        replacement = next(
            (cid for cid in picks.get(role, ()) if cid not in unavailable), None
        )
        if replacement and snapshots:
            alternate = score(
                frames,
                [{**q, "championId": replacement} if q is p else q for q in players],
            )
            for i in snapshots:
                minute = round(frames[i]["timestamp"] / 60000)
                key = (
                    "scaling",
                    role,
                    minute,
                    band(team, i),
                    p["championId"],
                    replacement,
                )
                cells[key].append(factor * (alternate[i] - observed[i]))
        if gold_at is not None:
            i = gold_at
            frame = frames[i]
            state = frame["participantFrames"]
            pid = str(p["participantId"])
            holder = state[pid]
            richer = {
                **holder,
                "totalGold": holder["totalGold"] + GOLD,
                "currentGold": holder["currentGold"] + GOLD,
            }
            new = rescore(i, {**frame, "participantFrames": {**state, pid: richer}})
            cells[
                ("gold", role, round(frame["timestamp"] / 60000), band(team, i))
            ].append(factor * (new - observed[i]))

    for i, frame in enumerate(frames[1:], 1):
        events = frame.get("events", [])
        for j, event in enumerate(events):
            credit = objective(event, teams)
            if (
                not credit
                or event.get("timestamp", frame["timestamp"]) > frame["timestamp"]
            ):
                continue
            team, kind = credit
            without = rescore(i, {**frame, "events": events[:j] + events[j + 1 :]})
            factor = 100 if team == 100 else -100
            key = (
                "objective",
                kind,
                5 * (frame["timestamp"] // 300000),
                band(team, i - 1),
            )
            cells[key].append(factor * (observed[i] - without))
    return cells


def summarize(results):
    groups = defaultdict(list)
    for cells in results:
        for key, deltas in cells.items():
            groups[key].append((mean(deltas), len(deltas)))
    tables = {"scaling": [], "gold": [], "objective": []}
    for (kind, label, minute, band, *champs), values in sorted(groups.items()):
        estimates, counts = zip(*values, strict=True)
        n = len(estimates)
        row = {
            "objective" if kind == "objective" else "role": label,
            "minute": minute,
            "band": band,
            "games": n,
            "comparisons": sum(counts),
            "meanDeltaPp": mean(estimates),
            "matchSE": stdev(estimates) / n**0.5 if n > 1 else None,
        }
        if champs:
            row.update(championId=champs[0], replacementId=champs[1])
        tables[kind].append(row)
    return tables


def run(root, models, limit, seed=42):
    meta = json.loads((models / "inference.json").read_text())["world_model"]
    if meta.get("format") != "raw-hybrid-v1":
        raise ValueError("Expected a raw hybrid checkpoint")
    model = RawHybrid(models, meta)
    rows = json.loads((root / "index.json").read_bytes())
    evaluation = models / "review-evaluation.json"
    first_review = meta["through"] + 1
    if evaluation.exists():
        first_review = max(
            first_review, json.loads(evaluation.read_text())["testStart"]
        )
    rng = random.Random(seed)
    candidates = [
        r
        for r in rows
        if r["creation"] >= first_review
        and r["timeline"]
        and r["patch"] in model.patches
    ]
    if limit < 1 or not candidates:
        raise ValueError(
            "Need a positive limit and timelines after the training cutoff"
        )
    sample = rng.sample(candidates, min(limit, len(candidates)))
    refs = {}
    for patch in sorted({r["patch"] for r in sample}):
        earlier = [
            r for r in rows if r["patch"] == patch and r["end"] <= meta["through"]
        ]
        counts = defaultdict(Counter)
        for row in rng.sample(earlier, min(128, len(earlier))):
            data = read(Path(row["path"]))
            for p in data.get("match", data)["info"]["participants"]:
                counts[p["teamPosition"]][p["championId"]] += 1
        refs[patch] = {
            role: [c for c, _ in choices.most_common()]
            for role, choices in counts.items()
        }
    results = (
        compare(model, read(Path(r["path"])), refs[r["patch"]], rng) for r in sample
    )
    return {
        "checkpoint": meta["sha256"],
        "seed": seed,
        "games": len(sample),
        "eligible": len(candidates),
        "regions": Counter(r["region"] for r in sample),
        "patches": Counter(r["patch"] for r in sample),
        "definitions": {
            "scope": "Model sensitivities in team win percentage points. Other observations stay fixed. These are not causal estimates.",
            "band": f"Team gold within {EVEN} of the opponent is even. The objective band uses the previous frame.",
            "scaling": "Replacement minus original every five minutes. Choose the most frequent available same-role pick from up to 128 earlier games on the patch. Replacement mastery is unknown.",
            "gold": f"Add {GOLD} unspent gold to each holder separately at one random five-minute checkpoint per game. Aggregate inputs can give several roles the same estimate.",
            "objective": "Recorded event minus omitting that event at its first frame. Minute marks the start of the five-minute bin.",
            "matchSE": "Standard error of per-game means in percentage points. Null for one game. Repeated players and model uncertainty are unaccounted for.",
        },
        **summarize(results),
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("root", "models", "out"):
        parser.add_argument("--" + name, type=Path, required=True)
    parser.add_argument("--limit", type=int, default=100)
    args = parser.parse_args()
    report = run(args.root, args.models, args.limit)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(report, indent=2, allow_nan=False) + "\n")
