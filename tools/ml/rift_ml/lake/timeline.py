"""Replay in Riot event order. A frame includes events at its timestamp."""

from math import ceil, floor

import orjson

from rift_ml.contracts.soloq_schema import LANES, OBJECTIVES

BASE_RESPAWN_SECONDS = (10, 10, 12, 12, 14, 16, 20, 25, 28, 32.5, 35, 37.5, 40, 42.5, 45, 47.5, 50, 52.5)
BUFF_MS = {"baron": 180000, "elder": 150000}
MONSTERS = {
    "BARON_NASHOR": "baron",
    "ELDER_DRAGON": "elder",
    "DRAGON": "dragon",
    "HORDE": "grub",
    "RIFTHERALD": "herald",
    "ATAKHAN": "atakhan",
}


def respawn_seconds(level, minute):
    def steps(start, end):
        return ceil(max(0, min(minute, end) - start) * 2)

    impact = min(0.5, steps(15, 30) * 0.00425 + steps(30, 45) * 0.003 + steps(45, 55) * 0.0145)
    return BASE_RESPAWN_SECONDS[min(18, max(1, floor(level + 0.5))) - 1] * (1 + impact)


def mirror_xy(x, y):
    return (0, 0) if x == y == 0 else (14870 - y, 14870 - x)


class Inventory:
    """Track components consumed in the same transaction so undo restores them."""

    def __init__(self, catalog):
        self.catalog = catalog
        self.items = []
        self.consumed = []
        self.at = None
        self.transactions = []

    def apply(self, e):
        if self.at != e["timestamp"]:
            self.consumed.clear()
            self.at = e["timestamp"]
        kind = e["type"]
        item = e.get("itemId")
        gold = self.catalog.get(str(item), {}).get("gold", {})
        if kind == "ITEM_UNDO":
            before, after = e.get("beforeId"), e.get("afterId")
            if self.transactions and self.transactions[-1][:2] == (before, after):
                self.items = self.transactions.pop()[2]
            else:
                if before in self.items:
                    self.items.remove(before)
                if after:
                    self.items.append(after)
            return e.get("goldGain")
        if kind == "ITEM_SOLD":
            self.transactions.append((0, item, self.items.copy()))
            if item in self.items:
                self.items.remove(item)
            return gold.get("sell")
        if kind == "ITEM_DESTROYED" and item in self.items:
            self.items.remove(item)
            self.consumed.append(item)
        if kind == "ITEM_PURCHASED":
            self.transactions.append((item, 0, self.items + self.consumed))
            self.items.append(item)
            prices = [self.catalog.get(str(i), {}).get("gold", {}).get("total") for i in self.consumed]
            self.consumed.clear()
            if "total" in gold and None not in prices:
                return -max(0, gold["total"] - sum(prices))
        return None

    def slots(self):
        slots = []
        for item in self.items:
            desc = self.catalog.get(str(item), {})
            if item in (3340, 3363, 3364, 2052) or "Trinket" in desc.get("tags", []):
                continue
            if desc.get("stacks", 1) > 1 and item in slots:
                continue
            slots.append(item)
        return (slots + [0] * 6)[:6]


class LiveState:
    def __init__(self, catalog=None):
        self.level = [1] * 10
        self.until = [0] * 10
        self.buff = {k: [0] * 10 for k in BUFF_MS}
        self.kda = {k: [0] * 10 for k in ("kills", "deaths", "assists")}
        self.items = [Inventory(catalog or {}) for _ in range(10)]
        self.count = {k: [0, 0] for k in OBJECTIVES}
        self.last = {k: [None, None] for k in OBJECTIVES}
        self.turrets = [[3] * 3 for _ in range(2)]
        self.inhib = [[0] * 3 for _ in range(2)]

    def apply(self, e):
        t, kind = e["timestamp"], e["type"]
        pid = e.get("participantId", 0)
        if pid:
            if kind == "LEVEL_UP":
                self.level[pid - 1] = max(self.level[pid - 1], e["level"])
            if kind.startswith("ITEM_"):
                return self.items[pid - 1].apply(e)
        if kind == "CHAMPION_KILL" and e.get("victimId"):
            i = e["victimId"] - 1
            self.until[i] = t + 1000 * respawn_seconds(self.level[i], t / 60000)
            for buff in self.buff.values():
                buff[i] = 0
            self.kda["deaths"][i] += 1
            if e.get("killerId"):
                self.kda["kills"][e["killerId"] - 1] += 1
            for aid in e.get("assistingParticipantIds", []):
                self.kda["assists"][aid - 1] += 1
        if kind == "BUILDING_KILL" and e.get("laneType") in LANES and e.get("teamId") in (100, 200):
            team, lane = e["teamId"] // 100 - 1, LANES.index(e["laneType"])
            if e["buildingType"] == "INHIBITOR_BUILDING":
                self.inhib[team][lane] = t + 300000
            elif e["buildingType"] == "TOWER_BUILDING" and e.get("towerType") != "NEXUS_TURRET":
                self.turrets[team][lane] = max(0, self.turrets[team][lane] - 1)
        if kind == "DRAGON_SOUL_GIVEN":
            obj, team_id = "soul", e.get("teamId")
        elif kind == "ELITE_MONSTER_KILL":
            obj = "elder" if e.get("monsterSubType") == "ELDER_DRAGON" else MONSTERS.get(e.get("monsterType"))
            team_id = e.get("killerTeamId")
            if team_id not in (100, 200) and e.get("killerId"):
                team_id = 100 if e["killerId"] <= 5 else 200
        else:
            return
        if not obj or team_id not in (100, 200):
            return
        team = team_id // 100 - 1
        self.count[obj][team] += 1
        self.last[obj][team] = t
        if obj in BUFF_MS:
            for i in range(team * 5, team * 5 + 5):
                self.buff[obj][i] = t + BUFF_MS[obj] if self.until[i] <= t else 0

    def snapshot(self, t):
        def remaining(end):
            return max(0, end - t) / 1000

        row = {key: v.copy() for key, v in self.kda.items()}
        row.update(
            living=[u <= t for u in self.until],
            respawn_s=list(map(remaining, self.until)),
            items=[inv.slots() for inv in self.items],
            turrets_remaining=[v.copy() for v in self.turrets],
            inhibitor_respawn_s=[list(map(remaining, v)) for v in self.inhib],
        )
        for k in OBJECTIVES:
            row[k + "_count"] = self.count[k].copy()
            row[k + "_last_ms"] = self.last[k].copy()
        for k, buff in self.buff.items():
            row["has_" + k] = [end > t for end in buff]
            row[k + "_buff_s"] = [remaining(max(buff[:5])), remaining(max(buff[5:]))]
        return row


def event_row(mid, idx, n, e):
    pos = e.get("position", {})
    return dict(
        match_id=mid,
        frame_idx=idx,
        event_idx=n,
        timestamp_ms=e["timestamp"],
        event_type=e["type"],
        participant_id=e.get("participantId", e.get("creatorId")),
        team_id=e.get("teamId", e.get("killerTeamId")),
        item_id=e.get("itemId"),
        before_id=e.get("beforeId"),
        after_id=e.get("afterId"),
        killer_id=e.get("killerId"),
        victim_id=e.get("victimId"),
        assisting_ids=e.get("assistingParticipantIds", []),
        building_type=e.get("buildingType"),
        lane_type=e.get("laneType"),
        monster_type=e.get("monsterType"),
        monster_subtype=e.get("monsterSubType"),
        ward_type=e.get("wardType"),
        gold_delta=e.get("goldGain", e.get("bounty")),
        level=e.get("level"),
        pos_x=pos.get("x"),
        pos_y=pos.get("y"),
        raw_json=orjson.dumps(e),
    )


def replay(mid, frames, catalog=None):
    state = LiveState(catalog)
    events = sorted((e for f in frames for e in f["events"]), key=lambda e: e["timestamp"])
    rows, log = [], []
    for idx, f in enumerate(frames):
        t = f["timestamp"]
        while len(log) < len(events) and events[len(log)]["timestamp"] <= t:
            e = events[len(log)]
            delta = state.apply(e)
            event = event_row(mid, idx, len(log), e)
            if delta is not None:
                event["gold_delta"] = delta
            log.append(event)
        row = state.snapshot(t)
        row.update(
            match_id=mid,
            frame_idx=idx,
            timestamp_ms=t,
            minute=t // 60000,
            is_terminal_partial=bool(
                idx and idx == len(frames) - 1 and t - frames[idx - 1]["timestamp"] < 60000
            ),
            last_event_ms=log[-1]["timestamp_ms"] if log else None,
        )
        players = [f["participantFrames"][str(i)] for i in range(1, 11)]
        row["champion_stats"] = [p.get("championStats") for p in players]
        for p in players:
            damage = p.get("damageStats", {})
            pos = p.get("position", {})
            stats = dict(
                total_gold=p["totalGold"],
                current_gold=p["currentGold"],
                xp=p["xp"],
                level=p["level"],
                cs=p["minionsKilled"] + p["jungleMinionsKilled"],
                pos_x=pos.get("x"),
                pos_y=pos.get("y"),
                damage_taken=damage.get("totalDamageTaken"),
            )
            for k in ("physical", "magic", "true"):
                stats[k + "_damage_to_champions"] = damage.get(k + "DamageDoneToChampions")
            for key, v in stats.items():
                row.setdefault(key, []).append(v)
        rows.append(row)
    if len(log) != len(events):
        raise ValueError(f"{mid}: event after last frame")
    return rows, log


# Event types whose raw Riot payload LiveState or gold replay reads beyond the typed columns.
RAW_EVENT_TYPES = ("CHAMPION_KILL", "BUILDING_KILL", "ELITE_MONSTER_KILL", "DRAGON_SOUL_GIVEN")


def event_json(row):
    """The Riot event behind a lake event row.

    Rows whose raw_json was dropped (slim lakes keep it only for RAW_EVENT_TYPES) are rebuilt
    from the typed columns with every key LiveState reads. Lake rows lack towerType, so nexus
    turrets come from the turret position, and a rebuilt CHAMPION_KILL has no shutdownBounty.
    """
    raw = row.get("raw_json")
    if raw:
        event = orjson.loads(raw)
        if "timestamp" in event and "type" in event:
            return event
    if row.get("timestamp_ms") is None or not row.get("event_type"):
        raise ValueError(
            f"Event {row.get('match_id')}/{row.get('event_idx')} has neither raw_json nor "
            "timestamp_ms and event_type"
        )
    kind = row["event_type"]
    event = {"timestamp": row["timestamp_ms"], "type": kind}
    keys = {
        "participant_id": "participantId",
        "item_id": "itemId",
        "before_id": "beforeId",
        "after_id": "afterId",
        "killer_id": "killerId",
        "victim_id": "victimId",
        "building_type": "buildingType",
        "lane_type": "laneType",
        "monster_type": "monsterType",
        "monster_subtype": "monsterSubType",
        "ward_type": "wardType",
        "level": "level",
    }
    for column, key in keys.items():
        if row.get(column) is not None:
            event[key] = row[column]
    if row.get("assisting_ids"):
        event["assistingParticipantIds"] = list(row["assisting_ids"])
    if row.get("team_id") is not None:
        event["killerTeamId" if kind == "ELITE_MONSTER_KILL" else "teamId"] = row["team_id"]
    if kind == "ITEM_UNDO" and row.get("gold_delta") is not None:
        event["goldGain"] = row["gold_delta"]
    if row.get("pos_x") is not None and row.get("pos_y") is not None:
        event["position"] = {"x": row["pos_x"], "y": row["pos_y"]}
    if kind == "BUILDING_KILL" and row.get("building_type") == "TOWER_BUILDING":
        nexus = is_nexus_position(row.get("team_id"), row.get("lane_type"), row.get("pos_x"),
                                  row.get("pos_y"))
        event["towerType"] = "NEXUS_TURRET" if nexus else "LANE_TURRET"
    return event


def state_before(events, timestamp_ms, catalog=None):
    """Replay one match's event rows through timestamp_ms - 1, excluding the entire transaction."""
    state = LiveState(catalog)
    for row in sorted(events, key=lambda e: (e["timestamp_ms"], e["event_idx"])):
        if row["timestamp_ms"] >= timestamp_ms:
            break
        state.apply(event_json(row))
    return state.snapshot(timestamp_ms - 1)




DRAGON_TYPES = ("FIRE_DRAGON", "WATER_DRAGON", "EARTH_DRAGON", "AIR_DRAGON", "HEXTECH_DRAGON", "CHEMTECH_DRAGON")
STRUCTURE_EVENTS = ("BUILDING_KILL", "TURRET_PLATE_DESTROYED", "ELITE_MONSTER_KILL")
STRUCTURE_COLUMNS = (
    "match_id",
    "timestamp_ms",
    "event_idx",
    "event_type",
    "team_id",
    "killer_id",
    "lane_type",
    "building_type",
    "monster_subtype",
    "pos_x",
    "pos_y",
)
# Lake event rows drop towerType. Nexus turrets are the mid-lane towers inside each base corner
# (blue x+y ~ 4000, red ~ 25700); the mid base turrets sit at ~7350 and ~22340.


def is_nexus_position(team_id, lane, x, y):
    if lane != "MID_LANE" or x is None or y is None:
        return False
    return x + y < 5500 if team_id == 100 else team_id == 200 and x + y > 24000
# Counters: plates lost [team][lane] (outer and inner turrets carry plates), nexus turrets down
# [team] (they respawn), elemental dragons taken [team][type].
STRUCTURE_SIZE = 6 + 2 + 2 * len(DRAGON_TYPES)
NEXUS = slice(6, 8)
NEXUS_RESPAWN_MS = 180000


def structure_code(kind, team_id, lane=None, building=None, nexus=False, subtype=None, killer=None):
    """Counter index an event increments, or None. teamId owns buildings and kills monsters."""
    if kind == "TURRET_PLATE_DESTROYED" and team_id in (100, 200) and lane in LANES:
        return 3 * (team_id // 100 - 1) + LANES.index(lane)
    if kind == "BUILDING_KILL" and team_id in (100, 200) and building == "TOWER_BUILDING" and nexus:
        return 6 + team_id // 100 - 1
    if kind == "ELITE_MONSTER_KILL" and subtype in DRAGON_TYPES:
        if team_id not in (100, 200) and killer:
            team_id = 100 if killer <= 5 else 200
        if team_id in (100, 200):
            return 8 + len(DRAGON_TYPES) * (team_id // 100 - 1) + DRAGON_TYPES.index(subtype)
    return None


def raw_structure_code(e):
    pos = e.get("position") or {}
    return structure_code(
        e["type"],
        e.get("teamId", e.get("killerTeamId")),
        e.get("laneType"),
        e.get("buildingType"),
        e["towerType"] == "NEXUS_TURRET"
        if "towerType" in e
        else is_nexus_position(e.get("teamId"), e.get("laneType"), pos.get("x"), pos.get("y")),
        e.get("monsterSubType"),
        e.get("killerId"),
    )


def row_structure_code(row):
    return structure_code(
        row["event_type"],
        row.get("team_id"),
        row.get("lane_type"),
        row.get("building_type"),
        is_nexus_position(row.get("team_id"), row.get("lane_type"), row.get("pos_x"), row.get("pos_y")),
        row.get("monster_subtype"),
        row.get("killer_id"),
    )


def structure_timeline(events):
    """Sorted (timestamps, codes) from lake event rows or raw Riot events."""
    pairs = []
    for e in events:
        if "event_type" in e:
            code, t = row_structure_code(e), e["timestamp_ms"]
        else:
            code, t = raw_structure_code(e), e["timestamp"]
        if code is not None:
            pairs.append((t, code))
    pairs.sort()
    return [t for t, _ in pairs], [c for _, c in pairs]


def structure_at(times, codes, timestamp_ms):
    """Counters from events with timestamp <= timestamp_ms, matching frame replay order."""
    counts = [0] * STRUCTURE_SIZE
    for t, c in zip(times, codes):
        if t > timestamp_ms:
            break
        if NEXUS.start <= c < NEXUS.stop and t <= timestamp_ms - NEXUS_RESPAWN_MS:
            continue
        counts[c] += 1
    for c in range(NEXUS.start, NEXUS.stop):
        counts[c] = min(counts[c], 2)
    return counts


def attach_structure(frames, events):
    """Copy frames with the structure counters known at each frame timestamp."""
    times, codes = structure_timeline(events)
    return [dict(f, structure=structure_at(times, codes, f["timestamp_ms"])) for f in frames]


def structure_codes(table):
    """Vectorized structure_timeline for an Arrow table of STRUCTURE_COLUMNS rows.

    Returns {match_id: (int64 timestamps, int8 codes)} sorted by (timestamp, event_idx).
    """
    import numpy as np
    import pyarrow.compute as pc

    def col(name, fill):
        return np.asarray(pc.fill_null(table[name], fill).to_numpy(zero_copy_only=False))

    kind = col("event_type", "")
    team = col("team_id", 0).astype(np.int64)
    killer = col("killer_id", 0).astype(np.int64)
    lane = col("lane_type", "")
    building = col("building_type", "")
    subtype = col("monster_subtype", "")
    px, py = col("pos_x", -1).astype(np.int64), col("pos_y", -1).astype(np.int64)
    side = np.where(np.isin(team, (100, 200)), team // 100 - 1, -1)
    code = np.full(len(kind), -1, np.int64)
    lane_i = np.full(len(kind), -1, np.int64)
    for i, name in enumerate(LANES):
        lane_i[lane == name] = i
    plate = (kind == "TURRET_PLATE_DESTROYED") & (side >= 0) & (lane_i >= 0)
    code[plate] = 3 * side[plate] + lane_i[plate]
    corner = np.where(side == 0, (px + py < 5500) & (px >= 0), (px + py > 24000) & (side == 1))
    at_nexus = (lane == "MID_LANE") & corner & (py >= 0)
    nexus = (kind == "BUILDING_KILL") & (side >= 0) & (building == "TOWER_BUILDING") & at_nexus
    code[nexus] = 6 + side[nexus]
    dragon_i = np.full(len(kind), -1, np.int64)
    for i, name in enumerate(DRAGON_TYPES):
        dragon_i[subtype == name] = i
    taker = np.where(side >= 0, side, np.where(killer > 0, (killer > 5).astype(np.int64), -1))
    dragon = (kind == "ELITE_MONSTER_KILL") & (dragon_i >= 0) & (taker >= 0)
    code[dragon] = 8 + len(DRAGON_TYPES) * taker[dragon] + dragon_i[dragon]
    keep = code >= 0
    ids = np.asarray(table["match_id"].to_numpy(zero_copy_only=False))[keep]
    stamp = col("timestamp_ms", 0).astype(np.int64)[keep]
    order_idx = col("event_idx", 0).astype(np.int64)[keep]
    code = code[keep].astype(np.int8)
    order = np.lexsort((order_idx, stamp, ids))
    ids, stamp, code = ids[order], stamp[order], code[order]
    out = {}
    if not len(ids):
        return out
    cuts = np.flatnonzero(ids[1:] != ids[:-1]) + 1
    for lo, hi in zip(np.r_[0, cuts], np.r_[cuts, len(ids)]):
        out[ids[lo]] = (stamp[lo:hi], code[lo:hi])
    return out
