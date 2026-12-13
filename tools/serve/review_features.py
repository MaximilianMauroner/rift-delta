"""One causal feature extractor for archived training games and raw postgame reviews."""

from collections import Counter

import numpy as np

from .schemas import ALIASES, ROLES

STATS = [
    "abilityHaste",
    "abilityPower",
    "armor",
    "armorPen",
    "armorPenPercent",
    "attackDamage",
    "attackSpeed",
    "bonusArmorPenPercent",
    "bonusMagicPenPercent",
    "ccReduction",
    "health",
    "healthMax",
    "lifesteal",
    "magicPen",
    "magicPenPercent",
    "magicResist",
    "movementSpeed",
    "omnivamp",
    "power",
    "powerMax",
]
DAMAGE = [
    "magicDamageDoneToChampions",
    "physicalDamageDoneToChampions",
    "trueDamageDoneToChampions",
    "totalDamageTaken",
]
ECON = [
    "totalGold",
    "currentGold",
    "xp",
    "level",
    "minionsKilled",
    "jungleMinionsKilled",
]
OBJECTIVES = [
    "CHAMPION_KILL",
    "DRAGON",
    "BARON_NASHOR",
    "RIFTHERALD",
    "HORDE",
    "ATAKHAN",
    "TOWER_BUILDING",
    "INHIBITOR_BUILDING",
    "WARD_PLACED",
    "WARD_KILL",
    "CONTROL_WARD",
]
LANES = ("TOP_LANE", "MID_LANE", "BOT_LANE")
BUFFS = {"BARON_NASHOR": 180000, "ELDER_DRAGON": 150000}
WIDTH = (
    len(STATS) + len(DAMAGE) + len(ECON) + 2 * len(OBJECTIVES) + 10 + 6 + len(BUFFS) + 3
)


def roster(info):
    def order(p):
        role = p.get("teamPosition")
        role = ALIASES.get(role, role)
        return (
            p["teamId"],
            ROLES.index(role) if role in ROLES else len(ROLES),
            p["participantId"],
        )

    return sorted(info["participants"], key=order)


def loadout(p):
    perks = p.get("perks", {})
    runes = [
        s["perk"]
        for style in perks.get("styles", [])
        for s in style.get("selections", [])
    ]
    shards = [
        perks.get("statPerks", {}).get(k, 0) for k in ("offense", "flex", "defense")
    ]
    return [
        p.get("championId", 0),
        *(runes + [0] * 6)[:6],
        *shards,
        p.get("summoner1Id", 0),
        p.get("summoner2Id", 0),
    ]


def timeline_features(players, frames):
    sides = {p["participantId"]: 1 if p["teamId"] == 100 else -1 for p in players}
    events = Counter()
    expires = {}
    inhibitors = {}
    inventory = Counter()
    changes = []
    rows = []
    for i, frame in enumerate(frames):
        t = frame.get("timestamp", i * 60000)
        before = events.copy()
        for e in frame.get("events", []):
            ts = e.get("timestamp", t)
            if ts > t:
                raise ValueError("Future event in timeline frame")
            kind = e["type"]
            pid = e.get("participantId")
            if kind.startswith("ITEM_") and pid in sides:
                old = (
                    e.get("beforeId")
                    if kind == "ITEM_UNDO"
                    else e.get("itemId")
                    if kind in ("ITEM_SOLD", "ITEM_DESTROYED")
                    else None
                )
                new = (
                    e.get("afterId")
                    if kind == "ITEM_UNDO"
                    else e.get("itemId")
                    if kind == "ITEM_PURCHASED"
                    else None
                )
                for item, delta in ((old, -1), (new, 1)):
                    if item and (delta > 0 or inventory[pid, item]):
                        inventory[pid, item] += delta
                        changes.append((i, item, delta * sides[pid]))
                continue
            team = e.get("killerTeamId")
            sign = sides.get(
                e.get("killerId") or e.get("creatorId"), {100: 1, 200: -1}.get(team, 0)
            )
            if kind == "BUILDING_KILL":
                sign = {100: -1, 200: 1}.get(e.get("teamId"), sign)
                kind = e.get("buildingType")
                lane = e.get("laneType")
                if kind == "INHIBITOR_BUILDING":
                    inhibitors[sign, lane] = ts + 300000
                elif kind == "TOWER_BUILDING":
                    events[lane] += sign
            elif kind == "ELITE_MONSTER_KILL":
                kind = e.get("monsterType")
                buff = e.get("monsterSubType") if kind == "DRAGON" else kind
                if kind == "VOID_GRUB":
                    kind = "HORDE"
                if buff == "ELDER_DRAGON":
                    kind = buff
                if buff in BUFFS:
                    expires[buff] = (sign, ts + BUFFS[buff])
            elif kind == "WARD_PLACED" and e.get("wardType") == "CONTROL_WARD":
                events["CONTROL_WARD"] += sign
            if kind in OBJECTIVES:
                events[kind] += sign
        line = []
        positions = []
        for p in players:
            pid = p["participantId"]
            f = frame.get("participantFrames", {}).get(str(pid), {})
            stats = f.get("championStats", {})
            damage = f.get("damageStats", {})
            pos = f.get("position", {})
            x, y = pos.get("x", 7500), pos.get("y", 7500)
            living = int(stats.get("health", 1) > 0)
            positions.append(
                [
                    living,
                    living * (x + y - 15000) * sides[pid],
                    living * f.get("totalGold", 0),
                ]
            )
            line.append(
                [
                    *(f.get(k, 0) for k in ECON),
                    *(stats.get(k, 0) for k in STATS),
                    *(damage.get(k, 0) for k in DAMAGE),
                ]
            )
        v = np.asarray(line, dtype=np.float32)
        diff = v[:5] - v[5:]
        loc = np.asarray(positions)
        rows.append(
            [
                *diff.sum(0),
                *diff[:, 0],
                *diff[:, 2],
                *(events[k] for k in OBJECTIVES),
                *(events[k] - before[k] for k in OBJECTIVES),
                *(events[k] for k in LANES),
                *(
                    sum(s for (s, l), end in inhibitors.items() if l == k and end > t)
                    for k in LANES
                ),
                *(
                    expires[k][0] if k in expires and expires[k][1] > t else 0
                    for k in BUFFS
                ),
                *(loc[:5] - loc[5:]).sum(0),
            ]
        )
    return np.asarray(rows, dtype=np.float32).reshape(-1, WIDTH), changes
