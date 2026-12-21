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
        if n % 2:
            record = {"schemaVersion": "riot-match-timeline-v1", **record}
        if n == 1:
            # A different filename can still collide by match ID. Compare
            # timeline lengths before replacing the first indexed copy.
            short = {**record, "timeline": {"info": {"frames": []}}}
            (mirror / "alias.json.gz").write_bytes(gzip.compress(orjson.dumps(short)))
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


def review_build(native, data, store, *, stream=None, compact=False, max_partitions=None, error=None):
    """Run the actual publisher and verify the identity of every committed file."""
    import hashlib

    command = [native, "--data-dir", data, "--review-root", store, "--workers", "2"]
    if stream is not None:
        command.append("--stream")
    if compact:
        command.append("--compact")
    if max_partitions is not None:
        command.extend(["--max-partitions", str(max_partitions)])
    head = store / "head.json"
    old = head.read_bytes() if head.exists() else None
    run = subprocess.run(command, input=stream, capture_output=True, timeout=30, check=False)
    if error is not None:
        assert run.returncode != 0 and error in run.stderr, run.stderr
        assert (head.read_bytes() if head.exists() else None) == old
        return None
    assert run.returncode == 0, run.stderr
    pointer = orjson.loads(run.stdout)
    assert pointer == orjson.loads(head.read_bytes()) and pointer["version"] == 1
    generation = pointer["generation"]
    folder = store / "generations" / generation
    raw = (folder / "manifest.json").read_bytes()
    assert hashlib.sha256(raw).hexdigest() == generation
    manifest = orjson.loads(raw)
    for name, digest in manifest["files"].items():
        assert hashlib.sha256((folder / name).read_bytes()).hexdigest() == digest
    return generation, manifest


def assert_full_parity(native, data, store, result, *, merged=False):
    """The full tables are byte-identical. Compare every timeline column in stable partition order."""
    generation, manifest = result
    full = store / "full"
    counts = orjson.loads(subprocess.check_output([native, "--data-dir", data, "--out-dir", full, "--workers", "2"]))
    assert counts == manifest["counts"]
    folder = store / "generations" / generation
    for name in ("matches.parquet", "history.parquet"):
        assert (folder / name).read_bytes() == (full / name).read_bytes()
    assert manifest["partitions"][-1] == "self"
    groups = [store / "generations" / part for part in manifest["partitions"][:-1]] + [folder]
    for name in ("frames.parquet", "events.parquet"):
        expected = pq.read_table(full / name)
        seen = set()
        for group in groups:
            got = pq.read_table(group / name)
            assert expected.schema.equals(got.schema, check_metadata=True)
            mids = set(got["match_id"].to_pylist())
            assert seen.isdisjoint(mids)
            seen.update(mids)
            actual_rows = got.to_pylist()
            reference = [row for row in expected.to_pylist() if row["match_id"] in mids]
            if merged:
                # Compressed groups stay in partition order. Stable sort by game
                # only, so a change of row order inside a game still fails.
                actual_rows.sort(key=lambda row: row["match_id"])
                reference.sort(key=lambda row: row["match_id"])
            assert actual_rows == reference
        assert seen == set(expected["match_id"].to_pylist())


def framed(raw):
    return len(raw).to_bytes(4, "little") + raw


def test_review_rank_bounds_track_future_games_ties_and_replacements(native, tmp_path):
    import hashlib

    data, store = tmp_path / "data", tmp_path / "store"
    write_synthetic(data)
    root = data / "raw/riot-archive-na1"
    path = root / "lobby-ranks/later.jsonl"
    at = 1_791_000_000_000
    players = [f"p{i}" for i in range(14)]
    raw = b"".join(orjson.dumps({"puuid": pid, "asOf": at, "tier": "MASTER", "leaguePoints": lp}) + b"\n"
                   for pid in players for lp in [125, 225])
    path.write_bytes(raw)
    first = review_build(native, data, store)
    proof = first[1]["dependencies"]["rank_files"][str(path.relative_to(data))]
    assert proof["earliest_ms"] == at and bytes(proof["sha256"]) == hashlib.sha256(raw).digest()
    assert review_build(native, data, store) == first

    def history(result, mid):
        table = pq.read_table(store / "generations" / result[0] / "history.parquet")
        return [r for r in table.to_pylist() if r["match_id"] == mid]

    for i, t in enumerate((at, at + 1), 410):
        game = synthetic_record(random.Random(i), i, players, t, "16.23.1.5", 4)
        game.pop("lobbyRanks")
        (root / f"matches/NA1_{i}.json").write_bytes(orjson.dumps(game))
        update = review_build(native, data, store)
        assert_full_parity(native, data, store, update)
        assert update[1]["dependencies"]["ranks"] == first[1]["dependencies"]["ranks"]
    assert all(r["rank_as_of_ms"] != at for r in history(update, "NA1_410"))
    assert {r["pregame_rank_mmr"] for r in history(update, "NA1_411")} == {2925.0}

    # A same-size edit with the old mtime still invalidates the saved proof.
    before = path.stat()
    path.write_bytes(raw.replace(b'":125}', b'":325}'))
    os.utime(path, ns=(before.st_atime_ns, before.st_mtime_ns))
    changed = review_build(native, data, store)
    assert changed[1]["dependencies"]["ranks"] != update[1]["dependencies"]["ranks"]
    assert {r["pregame_rank_mmr"] for r in history(changed, "NA1_411")} == {3125.0}
    assert_full_parity(native, data, store, changed)
    path.write_bytes(b"{broken\n")
    review_build(native, data, store, error=b"parse ")


def test_review_late_rank_errors_still_apply_to_new_players(native, tmp_path):
    data, store = tmp_path / "data", tmp_path / "store"
    write_synthetic(data)
    root = data / "raw/riot-archive-na1"
    (root / "lobby-ranks/bad.jsonl").write_bytes(
        orjson.dumps({"puuid": "new-player", "asOf": 1_792_000_000_000, "tier": 1}) + b"\n")
    review_build(native, data, store)
    game = synthetic_record(random.Random(51), 450, [f"p{i}" for i in range(14)],
                            1_791_000_000_000, "16.23.1.5", 4)
    game["match"]["info"]["participants"][0]["puuid"] = "new-player"
    (root / "matches/NA1_450.json").write_bytes(orjson.dumps(game))
    review_build(native, data, store, error=b"AttributeError")


def test_review_late_insertion_ranks_and_compaction(native, tmp_path):
    data, store = tmp_path / "data", tmp_path / "store"
    write_synthetic(data)
    initial = review_build(native, data, store)
    assert_full_parity(native, data, store, initial)
    assert review_build(native, data, store) == initial
    # A late match alters history for existing players. Also admit a game
    # missed by the speculative stream, in a different region.
    rng = random.Random(32)
    players = [f"p{i}" for i in range(14)]
    old = synthetic_record(rng, 300, players, 1_789_990_000_000, "16.23.1.5", 5)
    body = orjson.dumps(old)
    archive = gzip.compress(body)
    (data / "raw/riot-archive-na1/matches/NA1_300.json.gz").write_bytes(archive)
    mirror = data / "derived/soloq/mirror/EUW1/matches"
    mirror.mkdir(parents=True)
    record = synthetic_record(rng, 320, players, 1_789_975_000_000, "16.23.1.5", 5)
    record["match"]["metadata"]["matchId"] = "EUW1_320"
    (mirror / "EUW1_320.json").write_bytes(orjson.dumps(record))
    embargoed = synthetic_record(rng, 321, players, 1_789_965_000_000, "16.24.1.5", 4)
    embargoed["match"]["metadata"]["matchId"] = "EUW1_321"
    excluded = orjson.dumps(embargoed)
    (mirror / "EUW1_321.json").write_bytes(excluded)
    result = review_build(native, data, store, stream=framed(archive) + framed(excluded) + bytes(4))
    mid, manifest = result
    assert manifest["counts"]["matches"] == initial[1]["counts"]["matches"] + 2
    assert manifest["partitions"] == [initial[0], "self"] and manifest["parent"] == initial[0]
    assert manifest["probes"]["new"] == "NA1_300"
    assert manifest["probes"]["changed"] is not None
    assert_full_parity(native, data, store, result)
    assert review_build(native, data, store, stream=framed(body) + bytes(4)) == result

    # A different global rank observation invalidates history, never old timelines.
    ranks = data / "raw/riot-archive-na1/lobby-ranks/new.jsonl"
    rank = {"puuid": players[0], "asOf": 1_789_989_000_000, "entry": {"tier": "MASTER", "leaguePoints": 350}}
    ranks.write_bytes(orjson.dumps(rank) + b"\n")
    update = review_build(native, data, store)
    assert update[1]["partitions"][-2] == mid
    assert update[1]["dependencies"]["ranks"] != manifest["dependencies"]["ranks"]
    assert update[1]["files"]["history.parquet"] != manifest["files"]["history.parquet"]
    assert pq.ParquetFile(store / "generations" / update[0] / "events.parquet").metadata.num_rows == 0
    assert_full_parity(native, data, store, update)

    # Merge an initial partition, a late arrival, an empty rank-only partition
    # and another late arrival. Then extend the merged output once more.
    for limit in (0, 65):
        review_build(native, data, store, max_partitions=limit, error=b"max-partitions")
    for i in range(2):
        arrival = synthetic_record(rng, 330 + i, players, 1_789_966_000_000 + i, "16.23.1.5", 5)
        raw = orjson.dumps(arrival)
        (mirror / f"NA1_{330 + i}.json").write_bytes(raw)
        result = review_build(native, data, store, stream=framed(raw) + bytes(4), max_partitions=3)
        if not i:
            merged = result[0]
            assert result[1]["partitions"] == ["self"] and result[1]["parent"] == update[0]
        else:
            assert result[1]["partitions"] == [merged, "self"]
        assert_full_parity(native, data, store, result, merged=True)
    compact = review_build(native, data, store, compact=True)
    assert compact[1]["partitions"] == ["self"] and compact[1]["parent"] == result[0]
    assert_full_parity(native, data, store, compact)
    catalog = data / "raw/ddragon/16.23.1/item.json"
    catalog.write_bytes(catalog.read_bytes() + b"\n")
    fresh = review_build(native, data, store)
    assert fresh[1]["partitions"] == ["self"]
    assert fresh[1]["dependencies"]["catalog"] != compact[1]["dependencies"]["catalog"]
    assert_full_parity(native, data, store, fresh)


def test_review_duplicate_precedence_and_recovery(native, tmp_path):
    data, store = tmp_path / "data", tmp_path / "store"
    write_synthetic(data)
    first, _ = review_build(native, data, store)
    raw = data / "raw/riot-archive-na1/matches"
    mirror = data / "derived/soloq/mirror/NA1/matches"
    record = orjson.loads(gzip.decompress((raw / "NA1_1.json.gz").read_bytes()))
    record["match"]["info"]["participants"][0]["championId"] = 571
    # Equal frames but lexically earlier file stem in the preferred source.
    (mirror / "0-alias.json").write_bytes(orjson.dumps(record))
    replacement = review_build(native, data, store)
    assert replacement[1]["partitions"] == ["self"] and replacement[1]["parent"] == first
    assert_full_parity(native, data, store, replacement)
    better = synthetic_record(random.Random(2), 1, [f"p{i}" for i in range(14)], 1_790_000_000_000, "16.23.1.5", 12)
    (raw / "later-alias.json").write_bytes(orjson.dumps(better))
    latest = review_build(native, data, store)
    assert latest[1]["partitions"] == ["self"]
    assert_full_parity(native, data, store, latest)
    # Mutating a previously committed file must invalidate the parent even at the same size.
    timeline = store / "generations" / latest[0] / "events.parquet"
    with timeline.open("r+b") as output:
        output.write(b"xxxx")
    restored = review_build(native, data, store)
    assert restored[1]["partitions"] == ["self"] and restored[0] != latest[0]
    assert_full_parity(native, data, store, restored)
    (raw / "NA1_2.json").rename(tmp_path / "lost")
    review_build(native, data, store, error=b"previously eligible games are missing")


def test_review_second_region_publishes_during_stream(native, tmp_path):
    """A slow regional intake holds no writer lock and must rebase on the new head."""
    import fcntl

    data, store = tmp_path / "data", tmp_path / "store"
    write_synthetic(data)
    original, _ = review_build(native, data, store)
    stream = [native, "--data-dir", data, "--review-root", store, "--stream", "--workers", "2"]
    rng = random.Random(84)
    players = [f"p{i}" for i in range(14)]
    with subprocess.Popen(stream, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as slow:
        # A frame larger than the pipe forces the reader to begin intake
        # against the original head before we let the second builder start.
        capacity = fcntl.fcntl(slow.stdin, fcntl.F_GETPIPE_SZ) if hasattr(fcntl, "F_GETPIPE_SZ") else 1 << 20
        record = synthetic_record(rng, 600, players, 1_789_951_000_000, "16.23.1.5", 4)
        raw = orjson.dumps(record) + b" " * capacity
        slow.stdin.write(framed(raw))
        slow.stdin.flush()
        fast = synthetic_record(rng, 601, players, 1_789_941_000_000, "16.23.1.5", 5)
        fast["match"]["metadata"]["matchId"] = "EUW1_601"
        mirror = data / "derived/soloq/mirror/EUW1/matches"
        mirror.mkdir(parents=True)
        (mirror / "EUW1_601.json").write_bytes(orjson.dumps(fast))
        middle, manifest = review_build(native, data, store)
        assert manifest["partitions"] == [original, "self"] and manifest["probes"]["new"] == "EUW1_601"
        (data / "raw/riot-archive-na1/matches/NA1_600.json").write_bytes(raw)
        output, error = slow.communicate(input=bytes(4), timeout=30)
        assert slow.returncode == 0, error
    head, manifest = review_build(native, data, store)
    assert head == orjson.loads(output)["generation"]
    assert manifest["partitions"] == [original, middle, "self"]
    assert manifest["parent"] == middle and manifest["probes"]["new"] == "NA1_600"
    assert_full_parity(native, data, store, (head, manifest))
    with (store / ".builder.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        review_build(native, data, store, error=b"another review build is active")


def test_review_interruption_framing_and_bad_inputs(native, tmp_path):
    data, store = tmp_path / "data", tmp_path / "store"
    write_synthetic(data)
    initial = review_build(native, data, store)
    raw = (data / "raw/riot-archive-na1/matches/NA1_2.json").read_bytes()
    review_build(native, data, store, stream=framed(raw), error=b"interrupted review batch")
    review_build(native, data, store, stream=framed(raw + b" ") + bytes(4), error=b"matching durable archive")
    review_build(native, data, store, stream=framed(gzip.compress(raw + b" ")) + bytes(4), error=b"matching durable archive")
    review_build(native, data, store, stream=framed(gzip.compress(b"x" * ((32 << 20) + 1))) + bytes(4), error=b"oversized")
    review_build(native, data, store, stream=(33 << 20).to_bytes(4, "little"), error=b"oversized")
    review_build(native, data, store, stream=framed(raw) * 129 + bytes(4), error=b"oversized")
    assert review_build(native, data, store) == initial
    (store / "oof_c2.parquet").write_bytes(b"stale")
    review_build(native, data, store, error=b"out-of-fold")


def test_review_damaged_parent_and_catalog_cannot_hide_missing_data(native, tmp_path):
    data, store = tmp_path / "data", tmp_path / "store"
    write_synthetic(data)
    first, _ = review_build(native, data, store)
    (data / "raw/riot-archive-na1/matches/NA1_2.json").rename(tmp_path / "lost")
    catalog = data / "raw/ddragon/16.23.1/item.json"
    catalog.write_bytes(catalog.read_bytes() + b"\n")
    review_build(native, data, store, error=b"previously eligible games are missing")
    root = store / "generations" / first
    (root / "events.parquet").write_bytes(b"corrupt")
    review_build(native, data, store, error=b"previously eligible games are missing")
    (root / "sources.json").write_bytes(b"[]")
    review_build(native, data, store, error=b"cannot verify prior review coverage")
