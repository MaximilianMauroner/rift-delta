"""Decompose a supplied review curve with a local additive log-odds surrogate.

Each event, lane resource change and unexplained state change is one coalition
member. Credits are descriptive. A shared event is split once among reported
participants. Opposing losses and unassigned changes stay on the team ledger.
"""

import math
from bisect import bisect_left
from functools import lru_cache
from itertools import pairwise

import numpy as np


@lru_cache(maxsize=10)
def _coalitions(n):
    codes = np.arange(2**n)[:, None]
    masks = (codes >> np.arange(n)) & 1
    cardinality = masks.sum(1)
    weights = np.array([1 / (n * math.comb(n - 1, k)) for k in range(n)] + [0])
    return masks, weights[cardinality]


def shapley(logit, increments):
    """Exact through ten terms, then deterministic antithetic permutation estimates."""
    x = np.asarray(increments, dtype=float)
    n = len(x)
    if not n:
        return np.empty(0)
    if n <= 10:
        masks, weights = _coalitions(n)
        value = 1 / (1 + np.exp(-np.clip(logit + masks @ x, -700, 700)))
        result = []
        for j in range(n):
            before = np.flatnonzero(masks[:, j] == 0)
            result.append(weights[before] @ (value[before + (1 << j)] - value[before]))
        return np.asarray(result)
    rng = np.random.default_rng(42)
    orders = rng.permuted(np.broadcast_to(np.arange(n), (48, n)), axis=1)
    orders = np.concatenate((orders, orders[:, ::-1]))
    paths = np.cumsum(x[orders], axis=1)
    p = 1 / (1 + np.exp(-np.clip(logit + np.pad(paths, ((0, 0), (1, 0))), -700, 700)))
    return np.bincount(orders.ravel(), weights=np.diff(p, axis=1).ravel()) / len(orders)


def event_key(ev):
    kind = ev["type"]
    if kind == "ELITE_MONSTER_KILL":
        if ev.get("monsterSubType") == "ELDER_DRAGON":
            return "ELDER_DRAGON"
        return (
            "HORDE" if ev.get("monsterType") == "VOID_GRUB" else ev.get("monsterType")
        )
    if kind == "BUILDING_KILL":
        return ev.get("buildingType")
    return kind


def actors(ev, teams):
    kid = ev.get("killerId") or ev.get("creatorId")
    side = teams.get(kid) or ev.get("killerTeamId")
    if ev["type"] in ("BUILDING_KILL", "TURRET_PLATE_DESTROYED") and ev.get(
        "teamId"
    ) in (100, 200):
        side = 300 - ev["teamId"]
    if ev["type"] == "CHAMPION_KILL" and ev.get("victimId") in teams:
        side = 300 - teams[ev["victimId"]]
    participants = {kid, *ev.get("assistingParticipantIds", [])}
    return side, sorted(
        pid for pid in participants if pid in teams and teams[pid] == side
    )


def _logit(p):
    p = min(1 - 1e-12, max(1e-12, float(p)))
    return math.log(p / (1 - p))


def _event_term(ev, weights, importance):
    if weights is None:
        return 0.04 * importance(ev)
    effect = weights.get(event_key(ev), 0.0)
    if ev["type"] == "WARD_PLACED" and ev.get("wardType") == "CONTROL_WARD":
        effect += weights.get("CONTROL_WARD", 0.0)
    return effect


def _resource_terms(earlier, later, pairs, weights, events):
    previous, current = (
        earlier.get("participantFrames", {}),
        later.get("participantFrames", {}),
    )
    gains = {}
    for pair in pairs:
        for key in ("totalGold", "xp"):
            if all(
                key in frame.get(str(pid), {})
                for frame in (previous, current)
                for pid in pair
            ):
                for pid in pair:
                    gains[pid, key] = current[str(pid)][key] - previous[str(pid)][key]

    # Recorded bounties belong to the kill. Exclude them from the lane economy
    # only when they can be reconciled with the killer's observed income.
    bounty = []
    for ev in events:
        key = (ev.get("killerId"), "totalGold")
        amount = 0
        if key in gains and ev["type"] == "CHAMPION_KILL":
            reward = sum(
                v
                for v in (ev.get("bounty"), ev.get("shutdownBounty"))
                if isinstance(v, (float, int)) and 0 < v < 10000
            )
            amount = min(max(gains[key], 0), reward)
            gains[key] -= amount
        bounty.append(weights["totalGold"] * amount / 1000)
    econ = []
    for blue, red in pairs:
        value = (
            sum(
                weights[key] * (gains.get((blue, key), 0) - gains.get((red, key), 0))
                for key in ("totalGold", "xp")
            )
            / 1000
        )
        if value:
            econ.append((blue, red, value))
    return econ, bounty


def decompose(archive, minutes, probabilities, *, weights, importance):
    if len(minutes) != len(probabilities) or any(b <= a for a, b in pairwise(minutes)):
        raise ValueError("Expected one probability per increasing minute")
    frames = sorted(archive["timeline"]["info"]["frames"], key=lambda f: f["timestamp"])
    players = archive["match"]["info"]["participants"]
    teams = {p["participantId"]: p["teamId"] for p in players}
    pairs = []
    for p in players:
        role = p.get("teamPosition")
        if role and p["teamId"] == 100:
            lane = [q for q in players if q.get("teamPosition") == role]
            if len(lane) == 2 and sum(q["teamId"] for q in lane) == 300:
                pairs.append(
                    (
                        p["participantId"],
                        next(q["participantId"] for q in lane if q["teamId"] == 200),
                    )
                )
    by_minute = {}
    for frame in frames[:-1]:
        minute = round(frame["timestamp"] / 60000)
        if abs(frame["timestamp"] - minute * 60000) <= 5000:
            by_minute.setdefault(minute, frame)
    selected = [by_minute[m] for m in minutes]
    timestamps = [f["timestamp"] for f in selected]
    intervals = [[] for _ in selected]
    for f in frames:
        for ev in f.get("events", []):
            if ev["type"] not in (
                "CHAMPION_KILL",
                "ELITE_MONSTER_KILL",
                "BUILDING_KILL",
                "TURRET_PLATE_DESTROYED",
                "WARD_KILL",
                "WARD_PLACED",
            ):
                continue
            i = bisect_left(timestamps, ev["timestamp"])
            if 0 < i < len(minutes):
                intervals[i].append(ev)

    accounts = {pid: [] for pid in teams}
    windows = []
    shared_total = 0.0
    team_only = {100: 0.0, 200: 0.0}
    for i in range(1, len(minutes)):
        minute = int(minutes[i])
        phase = weights[int(minute >= 15) + int(minute >= 25)] if weights else None
        events = sorted(intervals[i], key=lambda e: e["timestamp"])
        participants = [actors(ev, teams) for ev in events]
        econ, bounty = _resource_terms(
            selected[i - 1],
            selected[i],
            pairs,
            phase or {"totalGold": 0.22, "xp": 0.10},
            events,
        )
        changes = []
        for ev, (side, _), paid in zip(events, participants, bounty, strict=True):
            logit = _event_term(ev, phase, importance) + paid
            changes.append({100: logit, 200: -logit}.get(side, 0.0))
        changes.extend(x for _, _, x in econ)
        p0, p1 = map(float, probabilities[i - 1 : i + 1])
        offset = _logit(p0)
        changes.append(_logit(p1) - offset - sum(changes))
        phi = shapley(offset, changes).tolist()
        entries = []
        for j, (ev, (side, group)) in enumerate(zip(events, participants)):
            kind = ev["type"]
            credit = phi[j] if side == 100 else -phi[j]
            event_id = f"{minute}-{j}"
            shared = len(group) > 1
            if shared and bounty[j] and ev["killerId"] in group:
                direct = credit * bounty[j] / abs(changes[j])
                accounts[ev["killerId"]].append(
                    (event_id + "-bounty", "fights", direct, False, ev["timestamp"])
                )
            else:
                direct = 0.0
            shared_credit = credit - direct if shared else 0.0
            shared_total += shared_credit
            if not group and side in team_only:
                team_only[side] += credit
            component = (
                "fights"
                if kind == "CHAMPION_KILL"
                else "vision"
                if kind.startswith("WARD")
                else "objectives"
            )
            for pid in group:
                accounts[pid].append(
                    (
                        event_id,
                        component,
                        (credit - direct) / len(group),
                        shared,
                        ev["timestamp"],
                    )
                )
            victim = ev.get("victimId")
            if kind == "CHAMPION_KILL" and victim in accounts:
                accounts[victim].append(
                    (event_id, "deaths", -credit, False, ev["timestamp"])
                )
            entries.append(
                {
                    "id": event_id,
                    "type": event_key(ev),
                    "participants": group,
                    "team": side,
                    "blueDelta": phi[j],
                    "timestamp": ev["timestamp"],
                    "shared": shared,
                    "sharedCredit": shared_credit,
                    "event": ev,
                }
            )
        economic = 0.0
        for j, (blue, red, _) in enumerate(econ):
            v = phi[len(events) + j]
            economic += v
            for pid, val in ((blue, v), (red, -v)):
                accounts[pid].append(
                    (f"{minute}-economy-{blue}", "economy", val, False, timestamps[i])
                )
        windows.append(
            {
                "minute": minute,
                "timestamp": timestamps[i],
                "before": p0,
                "after": p1,
                "events": entries,
                "economy": economic,
                "unexplained": phi[-1],
                "error": abs(sum(phi) - (p1 - p0)),
            }
        )

    rated = []
    for pid, rows in sorted(accounts.items()):
        components = dict.fromkeys(
            ("fights", "deaths", "economy", "objectives", "vision"), 0.0
        )
        shared = 0.0
        contributions = []
        for event_id, component, value, is_shared, ts in rows:
            components[component] += value
            if is_shared:
                shared += value
            if value:
                contributions.append(
                    {
                        "eventId": event_id,
                        "timestampMs": ts,
                        "component": component,
                        "deltaPp": 100 * value,
                        "shared": is_shared,
                    }
                )
        net = sum(components.values())
        rated.append(
            {
                "participant_id": pid,
                "net_impact": net,
                "individual_impact": net - shared,
                "shared_team_impact": shared,
                "components": components,
                "contributions": contributions,
                "impact_score": 100 / (1 + math.exp(min(700, -6 * net))),
            }
        )
    allocated = sum(p["shared_team_impact"] for p in rated)
    return (
        rated,
        {
            "team_only": team_only,
            "shared_budget_total": shared_total,
            "shared_allocated_total": allocated,
            "conservation_error": abs(shared_total - allocated),
            "max_window_error": max((w["error"] for w in windows), default=0.0),
            "unexplained_blue": sum(w["unexplained"] for w in windows),
            "model": "fitted-surrogate" if weights else "domain-prior",
        },
        windows,
    )


def rating_details(rated, points):
    """Expose the same windows in Coach's public review response and diagnostic ledger."""
    minutes = {}
    for pt in points:
        minutes.setdefault(round(pt["minute"]), pt["minute"])
    moments = []
    for rank, moment in enumerate(rated["decisive_moments"], 1):
        trade = moment["cross_map_trade"]
        gains = {"blue": trade["blue_gains"], "red": trade["red_gains"]}
        deaths = moment["death_costs"]
        swing = moment["delta_v"] * 100
        ts = moment["timestamp"]
        moments.append(
            {
                "rank": rank,
                "minute": minutes.get(moment["minute"], ts / 60000),
                "timestampMs": ts,
                "title": "Cross-map trade"
                if trade["is_cross_map_trade"]
                else "Win probability swing",
                "before": moment["win_prob_before"],
                "after": moment["win_prob_after"],
                "swingPp": swing,
                "deltaBlue": swing,
                "eventIds": moment["event_ids"],
                "deathCost": deaths,
                "deathCostPp": -100 * sum(d["death_cost_delta_v"] for d in deaths),
                "economicPp": moment["economic_delta"] * 100,
                "unexplainedPp": moment["unexplained_delta"] * 100,
                "crossMapTrades": gains,
                "crossMap": {
                    "blueGained": [g["type"] for g in gains["blue"]],
                    "redGained": [g["type"] for g in gains["red"]],
                    "netBluePp": swing,
                },
            }
        )
    shared = {
        side: 100 * credit
        for side, credit in rated["shared_impact_conservation"]["team_only"].items()
    }
    for window in rated["windows"]:
        for ev in window["events"]:
            if ev["shared"]:
                side = ev["team"]
                shared[side] += ev["sharedCredit"] * 100
    result = {"sharedTeamImpact": shared, "impactWindows": rated["windows"]}
    if moments:
        result["decisiveMoments"] = moments
    return result
