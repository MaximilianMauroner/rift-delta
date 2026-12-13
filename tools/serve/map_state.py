"""Causal pressure and resource features, signed from blue's perspective."""

import argparse
import hashlib
from multiprocessing import get_context
from pathlib import Path

import numpy as np
import orjson

from .archive_index import read

TOWERS = ("OUTER_TURRET", "INNER_TURRET", "BASE_TURRET", "NEXUS_TURRET")
FIELDS = (
    "plates",
    *TOWERS,
    "soulPoint",
    "soul",
    "bounty",
    "recentDeaths",
    "deadLevels",
    "invaders",
    "deepInvaders",
    "baseSiege",
    "nexusSiege",
    "front",
    "secondFront",
    "fieldHealth",
    "invadingHealth",
    "fountain",
    "richest",
    "poorest",
    "topThree",
    "spent",
    "richestAlive",
    "levelLeader",
    "minXp",
    "baronSeconds",
    "elderSeconds",
    "baronPlayers",
    "elderPlayers",
)


def pressure(players, frames):
    teams = {p["participantId"]: p["teamId"] for p in players}
    by_team = {
        side: [str(pid) for pid, team in teams.items() if team == side]
        for side in (100, 200)
    }
    buildings = {side: dict.fromkeys(TOWERS, 0) for side in by_team}
    plates, dragons, bounty = ({100: 0, 200: 0} for _ in range(3))
    last_death = {}
    buffs = {}
    result = np.empty((len(frames), len(FIELDS)), np.float32)
    for i, frame in enumerate(frames):
        now = frame.get("timestamp", i * 60000)
        for event in frame.get("events", ()):
            ts = event.get("timestamp", now)
            if ts > now:
                raise ValueError("Future event in pressure frame")
            kind = event["type"]
            team = event.get("teamId")
            if kind == "CHAMPION_KILL":
                last_death[str(event.get("victimId"))] = ts
            elif kind == "ELITE_MONSTER_KILL":
                killer = event.get("killerTeamId") or teams.get(event.get("killerId"))
                if killer not in by_team:
                    continue
                monster = event.get("monsterType")
                if event.get("monsterSubType") == "ELDER_DRAGON":
                    buffs["elder"] = (killer, ts, ts + 150000)
                elif monster == "BARON_NASHOR":
                    buffs["baron"] = (killer, ts, ts + 180000)
                elif monster == "DRAGON":
                    dragons[killer] += 1
            elif team in by_team:
                if kind == "TURRET_PLATE_DESTROYED":
                    plates[300 - team] += 1
                elif kind == "BUILDING_KILL" and event.get("towerType") in TOWERS:
                    buildings[300 - team][event["towerType"]] += 1
                elif kind.startswith("OBJECTIVE_BOUNTY_"):
                    bounty[team] = int(kind == "OBJECTIVE_BOUNTY_PRESTART")
        sides = []
        snap = frame.get("participantFrames", {})
        for side, ids in by_team.items():
            recent = dead = invaders = deep = 0
            base = nexus = health = invading = home = 0
            front, spent, alive = [], [], []
            min_xp, max_level = float("inf"), 0
            for pid in ids:
                p = snap.get(pid, {})
                stats = p.get("championStats", {})
                pos = p.get("position", {})
                level = p.get("level", 0)
                min_xp = min(min_xp, p.get("xp", 0))
                max_level = max(max_level, level)
                spent.append(p.get("totalGold", 0) - p.get("currentGold", 0))
                hp = stats.get("health", 0)
                if hp <= 0:
                    dead += level
                    recent += max(0, 1 - (now - last_death.get(pid, -60000)) / 60000)
                    continue
                alive.append(spent[-1])
                x, y = pos.get("x", 7500), pos.get("y", 7500)
                if side == 200:
                    x, y = 15000 - x, 15000 - y
                distance = ((x - 14500) ** 2 + (y - 14500) ** 2) ** 0.5
                front.append(20500 - distance)
                home += int(x * x + y * y < 1800**2)
                invaders += int(x + y > 15000)
                deep += int(x + y > 20000)
                base += int(distance < 4400)
                nexus += int(distance < 2350)
                fraction = hp / max(1, stats.get("healthMax", hp))
                health += fraction
                if x + y > 15000:
                    invading += fraction
            front = sorted([0, 0, *front])
            spent.sort()
            times, holders = [], []
            for key in ("baron", "elder"):
                owner, start, end = buffs.get(key, (0, 0, 0))
                active = owner == side and end > now
                times.append((end - now) / 1000 if active else 0)
                holders.append(
                    sum(last_death.get(pid, -1) < start for pid in ids) if active else 0
                )
            sides.append(
                [
                    plates[side],
                    *buildings[side].values(),
                    int(dragons[side] >= 3),
                    int(dragons[side] >= 4),
                    bounty[side],
                    recent,
                    dead,
                    invaders,
                    deep,
                    base,
                    nexus,
                    front[-1],
                    front[-2],
                    health,
                    invading,
                    home,
                    spent[-1],
                    spent[0],
                    sum(spent[-3:]),
                    sum(spent),
                    max(alive, default=0),
                    max_level,
                    min_xp,
                    *times,
                    *holders,
                ]
            )
        result[i] = np.subtract(*sides)
    return result


def extract(row):
    rec = read(Path(row["path"]))
    if rec["match"]["metadata"]["matchId"] != row["match_id"]:
        raise ValueError("Archive game changed")
    return pressure(
        rec["match"]["info"]["participants"], rec["timeline"]["info"]["frames"][:-1]
    )


def prepare(root, out, workers):
    out.mkdir(exist_ok=True, parents=True)
    source = (root / "index.json").read_bytes()
    rows = orjson.loads(source)
    with np.load(root / "games.npz") as g:
        counts = g["counts"]
        if not np.array_equal(g["match_id"], [r["match_id"] for r in rows]):
            raise ValueError("Index and corpus disagree")
    target = out / "pressure.partial.npy"
    x = np.lib.format.open_memmap(
        target, mode="w+", dtype="f4", shape=(int(counts.sum()), len(FIELDS))
    )
    offsets = np.r_[0, counts.cumsum()]
    ids = np.flatnonzero(counts)
    with get_context("spawn").Pool(workers) as pool:
        blocks = pool.imap(extract, (rows[i] for i in ids), 32)
        for n, (i, block) in enumerate(zip(ids, blocks, strict=True), 1):
            if len(block) != counts[i]:
                raise ValueError("Timeline changed")
            x[offsets[i] : offsets[i + 1]] = block
            if n % 10000 == 0:
                print(n, flush=True)
    x.flush()
    target.replace(out / "pressure.npy")
    (out / "pressure.sha256").write_text(hashlib.sha256(source).hexdigest())


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--workers", type=int, default=2)
    prepare(**vars(parser.parse_args()))
