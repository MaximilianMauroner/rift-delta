"""The Rust lake builder (worker/ml-lake) writes tables equal to the Python builder."""

import gzip
import os
import random
import subprocess
from pathlib import Path

import orjson
import pyarrow.parquet as pq
import pytest
from rift_ml.contracts.soloq_schema import CHAMPION_STATS, ROLES, SCHEMAS
from rift_ml.lake import soloq
from rift_ml.lake.history import STATS
from rift_ml.native import binary


@pytest.fixture(scope="module")
def native():
    previous = os.environ.pop("RIFT_ML_NATIVE", None)
    try:
        path = binary("ml-lake")
    finally:
        if previous is not None:
            os.environ["RIFT_ML_NATIVE"] = previous
    if path is None:
        pytest.skip("rift-ml-lake is not built (cd worker && cargo build --release -p rift-ml-lake)")
    return path


def build_both(native, monkeypatch, data, out, limit, workers):
    monkeypatch.setenv("RIFT_ML_NATIVE", "0")
    expected = soloq.build(data, out / "python", limit, workers=workers)
    monkeypatch.delenv("RIFT_ML_NATIVE")
    monkeypatch.setenv("RIFT_ML_NATIVE_DIR", str(native.parent))
    got = soloq.build(data, out / "rust", limit, workers=workers)
    assert list(got) == list(SCHEMAS) and got == expected
    for name, schema in SCHEMAS.items():
        rust = pq.read_table(out / "rust" / f"{name}.parquet")
        python = pq.read_table(out / "python" / f"{name}.parquet")
        assert rust.schema == schema == python.schema, name
        assert rust.num_rows == python.num_rows == expected[name], name
        assert rust.equals(python), name
    return expected


ITEMS = {
    "1001": {"gold": {"total": 300, "sell": 210}, "tags": ["Boots"]},
    "1036": {"gold": {"total": 350, "sell": 245}},
    "1038": {"gold": {"total": 1300, "sell": 910}},
    "3006": {"gold": {"total": 1100, "sell": 770}},
    "3031": {"gold": {"total": 3400, "sell": 2380}},
    "2003": {"gold": {"total": 50, "sell": 20}, "stacks": 10},
    "3340": {"gold": {"total": 0, "sell": 0}, "tags": ["Trinket"]},
    "3364": {"gold": {"total": 0}, "tags": ["Trinket"]},
    "1055": {"gold": {"sell": 180}},
}
EXTRA = {"realTimestamp": 1.5e20, "note": 'é "q"\n\t\x01/', "nested": {"b": 1, "a": [0.1, -0.0, 1e-7, 1e15]}}


def synthetic_event(rng, t):
    pid = rng.randint(1, 10)
    kind = rng.choice(
        "LEVEL_UP ITEM_PURCHASED ITEM_DESTROYED ITEM_SOLD ITEM_UNDO CHAMPION_KILL BUILDING_KILL "
        "ELITE_MONSTER_KILL DRAGON_SOUL_GIVEN WARD_PLACED SKILL_LEVEL_UP".split()
    )
    e = {"type": kind, "timestamp": t}
    item = int(rng.choice(list(ITEMS) + ["9999"]))
    if kind == "LEVEL_UP":
        e |= {"participantId": pid, "level": rng.randint(2, 18)}
    elif kind in ("ITEM_PURCHASED", "ITEM_DESTROYED", "ITEM_SOLD"):
        e |= {"participantId": pid, "itemId": item}
    elif kind == "ITEM_UNDO":
        e |= {"participantId": pid, "beforeId": item, "afterId": rng.choice([0, item]), "goldGain": rng.randint(0, 900)}
    elif kind == "CHAMPION_KILL":
        killer, victim = rng.sample(range(0, 11), 2)
        assists = rng.sample([i for i in range(1, 11) if i not in (killer, victim)], rng.randint(0, 3))
        e |= {"killerId": killer, "victimId": victim, "assistingParticipantIds": assists, "bounty": 300}
        e["position"] = {"x": rng.randint(0, 14870), "y": rng.randint(0, 14870)}
    elif kind == "BUILDING_KILL":
        e |= {
            "killerId": pid,
            "teamId": rng.choice([100, 200, 300]),
            "laneType": rng.choice(["TOP_LANE", "MID_LANE", "BOT_LANE", "JUNGLE"]),
            "buildingType": rng.choice(["TOWER_BUILDING", "INHIBITOR_BUILDING"]),
            "towerType": rng.choice(["OUTER_TURRET", "NEXUS_TURRET"]),
        }
    elif kind == "ELITE_MONSTER_KILL":
        e |= {"killerId": pid, "monsterType": rng.choice(["DRAGON", "BARON_NASHOR", "HORDE", "RIFTHERALD", "ATAKHAN"])}
        if rng.random() < 0.3:
            e["monsterSubType"] = rng.choice(["ELDER_DRAGON", "FIRE_DRAGON"])
        if rng.random() < 0.5:
            e["killerTeamId"] = rng.choice([100, 200, 300])
    elif kind == "DRAGON_SOUL_GIVEN":
        e |= {"teamId": rng.choice([100, 200]), "name": "Ocean"}
    elif kind == "WARD_PLACED":
        e |= {"creatorId": pid, "wardType": "YELLOW_TRINKET"}
    else:
        e |= {"participantId": pid, "skillSlot": 1, "levelUpType": "NORMAL"}
        if rng.random() < 0.1:
            e |= EXTRA
    return e


def synthetic_record(rng, n, puuids, start, patch, frames, queue=420):
    picked = rng.sample(puuids, 10)
    players = []
    for i in range(10):
        p = dict(
            participantId=i + 1,
            teamId=100 if i < 5 else 200,
            win=(i < 5) == (n % 3 != 0),
            puuid=picked[i],
            championId=rng.randint(1, 30),
            teamPosition=ROLES[i % 5],
            summoner1Id=4,
            summoner2Id=rng.choice([12, 14]),
            perks=dict(
                styles=[
                    dict(selections=[dict(perk=v) for v in group])
                    for group in [[8230, 8226, 8210, 8237], [8017, 9104]]
                ],
                statPerks=dict(offense=5008, flex=5008, defense=5011),
            ),
            **{k: rng.randint(0, 20000) for k in STATS},
        )
        players.append(p)
    rng.shuffle(players)
    duration = 60 * frames + 30
    info = dict(
        gameCreation=start,
        gameStartTimestamp=start + 1000,
        gameEndTimestamp=start + duration * 1000,
        gameDuration=duration,
        gameVersion=patch,
        queueId=queue,
        mapId=11,
        participants=players,
        teams=[dict(teamId=200, bans=[dict(championId=7)]), dict(teamId=100, bans=[dict(championId=-1), dict(championId=3)])],
    )
    tl = []
    times = [60000 * k for k in range(frames)] + [60000 * (frames - 1) + 30000]
    for k, t in enumerate(times):
        pf = {}
        for i in range(1, 11):
            row = dict(
                totalGold=500 + 100 * k,
                currentGold=rng.randint(0, 500),
                xp=rng.randint(0, 9000),
                level=rng.randint(1, 18),
                minionsKilled=rng.randint(0, 200),
                jungleMinionsKilled=rng.randint(0, 50),
                position=dict(x=rng.randint(0, 14000), y=rng.randint(0, 14000)),
                damageStats=dict(totalDamageTaken=rng.randint(0, 9999), magicDamageDoneToChampions=7),
            )
            if rng.random() < 0.8:
                row["championStats"] = {s: rng.randint(0, 500) for s in CHAMPION_STATS[: rng.choice([25, 20])]}
            pf[str(i)] = row
        previous = times[k - 1] if k else -1
        events = []
        for _ in range(rng.randint(0, 25) if k else 0):
            events.append(synthetic_event(rng, rng.choice([t, t, rng.randint(previous + 1, t)])))
        tl.append(dict(timestamp=t, events=events, participantFrames=pf))
    lobby = [dict(puuid=picked[0], asOf=start - 5, entry=dict(tier="GOLD", rank="II", leaguePoints=40))]
    match = dict(metadata=dict(matchId=f"NA1_{n}"), info=info)
    return dict(match=match, timeline=dict(info=dict(frames=tl)), lobbyRanks=lobby)


def write_synthetic(root):
    rng = random.Random(7)
    puuids = [f"p{i}" for i in range(14)]
    ddragon = root / "raw/ddragon/16.23.1"
    ddragon.mkdir(parents=True)
    (ddragon / "item.json").write_bytes(orjson.dumps({"data": ITEMS}))
    (ddragon / "championFull.json").write_bytes(b"{}")
    mirror = root / "derived/soloq/mirror/NA1/matches"
    raw = root / "raw/riot-archive-na1/matches"
    mirror.mkdir(parents=True)
    raw.mkdir(parents=True)
    start = 1_790_000_000_000
    for n in range(14):
        start += rng.choice([600_000, 2_000_000, 9_000_000])
        record = synthetic_record(rng, n, puuids, start, rng.choice(["16.23.1.5", "16.22.7"]), rng.randint(2, 6))
        if n == 3:
            record["match"]["info"]["queueId"] = 440
        if n == 4:
            record["match"]["info"]["participants"][0]["gameEndedInEarlySurrender"] = True
        if n == 5:
            record["timeline"]["info"]["frames"] = record["timeline"]["info"]["frames"][:1]
        body = orjson.dumps(record)
        if n % 2:
            (raw / f"NA1_{n}.json.gz").write_bytes(gzip.compress(body))
        else:
            (raw / f"NA1_{n}.json").write_bytes(body)
        if n % 4 == 0:
            # Same match without a timeline; the copy with more frames wins.
            (mirror / f"NA1_{n}.json").write_bytes(orjson.dumps(record["match"]))
    ranks = root / "raw/riot-archive-na1/lobby-ranks"
    ranks.mkdir(parents=True)
    lines = []
    for i, pid in enumerate(puuids):
        lines += [
            dict(puuid=pid, asOf="2026-09-01T10:00:00.123Z", entry=dict(tier="MASTER", leaguePoints=120 + i)),
            dict(puuid=pid, asOf=str(1_790_000_000_000 + i * 1_000_000), entry=dict(tier="emerald", rank="I", leaguePoints=55.5)),
            dict(puuid=pid, asOfMs=1_790_030_000_000 + i, tier="DIAMOND", rank="III", leaguePoints=None),
            dict(puuid=pid, asOf="bad", entry=dict(tier="MASTER")),
            dict(puuid=pid, asOf=1, entry=dict(tier="UNRANKED")),
        ]
    (ranks / "lobby-ranks-NA1-1.jsonl").write_bytes(b"\n".join(map(orjson.dumps, lines)) + b"\n")


def test_synthetic_parity(native, monkeypatch, tmp_path):
    data = tmp_path / "data"
    write_synthetic(data)
    counts = build_both(native, monkeypatch, data, tmp_path / "out", None, 1)
    assert counts["matches"] == 12 and counts["events"] > 0
    raw = pq.read_table(tmp_path / "out/rust/events.parquet", columns=["raw_json"]).column(0).to_pylist()
    assert any(b'"realTimestamp":1.5e+20' in r for r in raw)
    # The limit walks file stems in SOURCES order and stops once enough are chosen.
    build_both(native, monkeypatch, data, tmp_path / "limited", 5, 2)


def test_retained_slice_parity(native, monkeypatch, tmp_path):
    common = subprocess.check_output(["git", "rev-parse", "--git-common-dir"], text=True).strip()
    data = Path(os.getenv("RIFT_DATA_DIR", Path(common).resolve().parent / "data"))
    if not (data / "derived/soloq").exists():
        pytest.skip("retained data is not available")
    counts = build_both(native, monkeypatch, data, tmp_path, 200, 3)
    assert counts["matches"] == 200 and counts["history"] == 2000
