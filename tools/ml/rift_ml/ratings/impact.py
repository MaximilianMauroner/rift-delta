"""Attribute C2 boundary predictions in blue probability units, display team-relative pp."""

import numpy as np

from .performance import percentile

OBJECTIVES = {"TURRET_PLATE_DESTROYED", "BUILDING_KILL", "ELITE_MONSTER_KILL"}


def sign(pid):
    return 1 if pid <= 5 else -1


def event_side(event):
    if event.get("killer_id"):
        return sign(event["killer_id"])
    if event["event_type"] == "CHAMPION_KILL":
        return -sign(event["victim_id"])
    side = 1 if event["team_id"] == 100 else -1
    return side if event["event_type"] == "ELITE_MONSTER_KILL" else -side


def title(event):
    return (
        event.get("monster_subtype")
        or event.get("monster_type")
        or event.get("building_type")
        or event["event_type"]
    )


def attribute(start, end, events, economy, grid):
    """Each event has a C2 before/after pair. Economy rows are isolated gold interventions."""
    players = {pid: dict(events=[], economyPp=0.0) for pid in range(1, 11)}
    shared = []
    individual = team = 0.0
    for i, e in enumerate(events):
        kind = e["event_type"]
        if kind not in OBJECTIVES | {"CHAMPION_KILL"}:
            continue
        side = event_side(e)
        swing = e["after"] - e["before"]
        actors = sorted(set([e.get("killer_id"), *(e.get("assisting_ids") or [])]) - {None, 0})
        victim = e["victim_id"] if kind == "CHAMPION_KILL" else None
        # A contrary swing cannot establish personal credit for the scoring side.
        if side * swing <= 0 or not (actors or victim):
            team += swing
            shared.append(
                dict(
                    eventId=f"team-{i}",
                    deltaPp=100 * side * swing,
                    evidence=title(e),
                    side="Blue" if side == 1 else "Red",
                )
            )
            continue
        contributors = actors + ([victim] if victim else [])
        for pid in contributors:
            share = swing / len(contributors)
            individual += share
            players[pid]["events"].append(
                dict(
                    eventId=f"{i}-{pid}",
                    deltaPp=100 * sign(pid) * share,
                    evidence="Death" if pid == victim else title(e),
                )
            )
    for row in economy:
        pid = row["participant_id"]
        change = row["after"] - row["before"]
        individual += change
        players[pid]["economyPp"] += 100 * sign(pid) * change
    for player in players.values():
        pp = player["economyPp"] + sum(e["deltaPp"] for e in player["events"])
        player["score"] = percentile(grid, pp)
    return (
        players,
        shared,
        dict(individual=individual, shared=team, unexplained=end - start - individual - team),
    )


def economic_interventions(frames):
    """Remove each player's excess gain over the lobby mean, one slot at a time."""
    gold = np.array([f["total_gold"] for f in frames], float)
    gain = np.diff(gold, axis=0)
    changed = np.repeat(gold[1:, None, :], 10, axis=1)
    slots = np.arange(10)
    changed[:, slots, slots] -= gain - gain.mean(axis=1, keepdims=True)
    return changed


def economic_drift(frames, predict):
    for cur, states in zip(frames[1:], economic_interventions(frames)):
        observed = predict(cur)
        for j, changed in enumerate(states):
            yield dict(
                participant_id=j + 1,
                before=predict(dict(cur, total_gold=changed.tolist())),
                after=observed,
            )


def conversion(frames, events, duo=None):
    times = np.array([f["timestamp_ms"] for f in frames])
    gold = np.array([f["total_gold"] for f in frames])
    lead = gold[:, :5].sum(1) - gold[:, 5:].sum(1)
    objectives = [
        (e["timestamp_ms"], event_side(e)) for e in events if e["event_type"] in OBJECTIVES
    ]
    teams = {side: dict(leads=0, objectives=0) for side in ("Blue", "Red")}
    for i, t in enumerate(times[:-1]):
        if not lead[i]:
            continue
        side = int(np.sign(lead[i]))
        row = teams["Blue" if side > 0 else "Red"]
        row["leads"] += 1
        row["objectives"] += int(any(t < s <= times[i + 1] and d == side for s, d in objectives))
    gains = []
    if duo:
        a, b = duo
        if a == b or sign(a) != sign(b):
            raise ValueError("Expected teammates")
        for e in events:
            if e["event_type"] != "CHAMPION_KILL" or e["killer_id"] not in duo:
                continue
            if (a + b - e["killer_id"]) not in (e.get("assisting_ids") or []):
                continue
            i = times.searchsorted(e["timestamp_ms"], side="right") - 1
            j = times.searchsorted(e["timestamp_ms"] + 60000)
            if 0 <= i < j < len(times):
                gains.append(float(sign(a) * (lead[j] - lead[i])))
    return dict(
        leads=sum(t["leads"] for t in teams.values()),
        objectives=sum(t["objectives"] for t in teams.values()),
        bySide=teams,
        duoKills=len(gains),
        followUpGold=float(np.mean(gains)) if gains else None,
    )
