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


def state_before(events, timestamp_ms, catalog=None):
    """Replay one match's event rows through timestamp_ms - 1, excluding the entire transaction."""
    state = LiveState(catalog)
    for row in sorted(events, key=lambda e: (e["timestamp_ms"], e["event_idx"])):
        if row["timestamp_ms"] >= timestamp_ms:
            break
        state.apply(orjson.loads(row["raw_json"]))
    return state.snapshot(timestamp_ms - 1)
