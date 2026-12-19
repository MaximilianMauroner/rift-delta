import os
import subprocess
from pathlib import Path

import duckdb
import numpy as np
import orjson
import pyarrow.parquet as pq
import pytest
from rift_ml.contracts.manifest import verify_manifest, write_manifest
from rift_ml.contracts.metrics import (
    assert_no_future_leakage,
    assert_placebo_centered,
    assert_side_swap_consistency,
    clustered_poisson_ci,
    ece,
    log_loss,
    purged_splits,
)
from rift_ml.contracts.pro_schema import OE_COLUMNS, PRO_GAMES_SCHEMA, PRO_SERIES_SCHEMA
from rift_ml.contracts.soloq_schema import SCHEMAS
from rift_ml.lake.ddragon import load_kit_catalog, validate_rune_page
from rift_ml.lake.history import STATS, HistoryStream, causal_ranks
from rift_ml.lake.pro import infer_pre_series_format
from rift_ml.lake.soloq import read
from rift_ml.lake.timeline import Inventory, LiveState, mirror_xy, respawn_seconds


@pytest.fixture(scope="module")
def retained():
    common = subprocess.check_output(["git", "rev-parse", "--git-common-dir"], text=True).strip()
    return Path(os.getenv("RIFT_DATA_DIR", Path(common).resolve().parent / "data"))


@pytest.mark.parametrize(
    "monster,buff,duration", [("BARON_NASHOR", "baron", 180000), ("DRAGON", "elder", 150000)]
)
def test_death_rules(monster, buff, duration):
    state = LiveState()
    state.apply(dict(type="LEVEL_UP", timestamp=0, participantId=1, level=10))

    def kill(t, i):
        state.apply(dict(type="CHAMPION_KILL", timestamp=t, victimId=i))

    kill(500, 1)
    t = 1000
    state.apply(
        dict(
            type="ELITE_MONSTER_KILL",
            timestamp=t,
            monsterType=monster,
            monsterSubType="ELDER_DRAGON" if buff == "elder" else None,
            killerTeamId=100,
        )
    )
    kill(t, 2)
    kill(t + 1, 3)
    assert state.snapshot(32999)["respawn_s"][0] == 0.001
    assert state.snapshot(33000)["living"][0]
    assert state.snapshot(t + duration - 1)["has_" + buff] == [False] * 3 + [True] * 2 + [False] * 5
    assert not any(state.snapshot(t + duration)["has_" + buff])


def test_repeat_death_replaces_the_predicted_respawn():
    state = LiveState()
    for timestamp in (1000, 9000):
        state.apply(dict(type="CHAMPION_KILL", timestamp=timestamp, victimId=1))
    frame = state.snapshot(10000)
    assert frame["deaths"][0] == 2
    assert frame["living"].count(False) == 1
    assert frame["respawn_s"] == [9] + [0] * 9
    assert not state.snapshot(11000)["living"][0]
    assert state.snapshot(19000)["living"][0]


def test_patch_timers_and_mirror():
    assert [respawn_seconds(i, 15) for i in range(1, 19)] == [
        10,
        10,
        12,
        12,
        14,
        16,
        20,
        25,
        28,
        32.5,
        35,
        37.5,
        40,
        42.5,
        45,
        47.5,
        50,
        52.5,
    ]
    for minute, factor in [
        (15.001, 0.00425),
        (30, 0.1275),
        (45, 0.2175),
        (45.001, 0.232),
        (55, 0.5),
        (60, 0.5),
    ]:
        assert respawn_seconds(18, minute) == pytest.approx(52.5 * (1 + factor))
    assert mirror_xy(0, 0) == (0, 0)
    for pit in [(5007, 10471), (9866, 4414)]:
        x, y = mirror_xy(*pit)
        assert mirror_xy(x, y) == pit
        assert abs(x - pit[0]) < 650 and abs(y - pit[1]) < 650
    assert mirror_xy(100, 300) == (14570, 14770)


def test_inventory_undo():
    inv = Inventory({"1": {"gold": {"total": 350}}, "2": {"gold": {"total": 900}}})
    for t in (1, 2):
        assert inv.apply(dict(timestamp=t, type="ITEM_PURCHASED", itemId=1)) == -350
    for _ in range(2):
        inv.apply(dict(timestamp=3, type="ITEM_DESTROYED", itemId=1))
    assert inv.apply(dict(timestamp=3, type="ITEM_PURCHASED", itemId=2)) == -200
    assert inv.slots() == [2, 0, 0, 0, 0, 0]
    inv.apply(dict(timestamp=4, type="ITEM_UNDO", beforeId=2, afterId=0))
    assert inv.slots() == [1, 1, 0, 0, 0, 0]


def test_strict_history():
    stream = HistoryStream()
    p = dict(puuid="p", teamPosition="TOP", championId=1, win=True, **dict.fromkeys(STATS, 2))

    def observe(start, end):
        ranks = causal_ranks(
            [
                dict(puuid="p", asOf=stamp, tier="MASTER", leaguePoints=stamp)
                for stamp in [start, start - 1, start + 1]
            ],
            ["p"],
            start,
        )
        return stream.observe(
            dict(match_id=str(start), creation_ms=start, end_ms=end, duration_s=60), [p], ranks
        )[0]

    assert observe(10, 40)["games"] == 0
    assert observe(20, 30)["games"] == 0
    assert observe(30, 90)["games"] == 0
    a = observe(40, 100)
    assert (a["games"], a["last_end_ms"], a["rank_as_of_ms"], a["pregame_rank_mmr"]) == (1, 30, 39, 2839)
    assert observe(41, 110)["games"] == 2
    assert causal_ranks([dict(puuid="p", tier="MASTER", asOf=20)], ["p"], 20) == [(None, None)]


def test_runes(tmp_path):
    page = [8230, 8226, 8210, 8237, 8017, 9104]
    shards = [5008, 5008, 5011]
    assert validate_rune_page(page, shards)
    for illegal in [
        [8230, 8210, 8210, 8237, 8017, 9104],
        page[:4] + [8017, 8014],
        page[:4] + [8210, 8236],
        page[:4] + [8005, 9104],
        page[:5] + [8135],
    ]:
        assert not validate_rune_page(illegal, shards)
    assert not validate_rune_page(page, [5011, 5008, 5011])
    trees = [
        dict(id=i, slots=[dict(runes=[dict(id=v)]) for v in group])
        for i, group in enumerate(([1, 2, 3, 4], [5, 6, 7, 8]))
    ]
    (tmp_path / "runesReforged.json").write_bytes(orjson.dumps(trees))
    assert validate_rune_page([1, 2, 3, 4, 6, 8], shards, ddragon_root=tmp_path)
    assert not validate_rune_page(page, shards, ddragon_root=tmp_path)


def test_retained_pages(retained):
    root = retained / "derived/soloq/mirror/EUW1/matches"
    if not root.exists():
        pytest.skip("Retained mirror unavailable")
    trees = set()
    for path in sorted(root.glob("*.json.gz"))[:30]:
        _, info, _, _ = read(path)
        for p in info["participants"]:
            assert validate_rune_page(p["perks"])
            trees.add(p["perks"]["styles"][0]["style"])
    assert trees == {8000, 8100, 8200, 8300, 8400}
    catalog = load_kit_catalog(retained / "raw/ddragon", "16.23")
    assert catalog.patch.startswith("16.23.") and catalog.champions and catalog.items
    with pytest.raises(FileNotFoundError):
        load_kit_catalog(retained / "raw/ddragon", "16.99")


def test_manifest(tmp_path):
    slot = "c2_world"
    model = tmp_path / "model.txt"
    model.write_text("model")
    np.savez(tmp_path / "arrays.npz", a=np.arange(4))
    data = write_manifest(tmp_path, slot)
    assert verify_manifest(tmp_path, slot) == data
    model.write_text("altered")
    with pytest.raises(ValueError):
        verify_manifest(tmp_path)
    (tmp_path / "weights.pkl").write_bytes(b"pickle")
    with pytest.raises(ValueError):
        write_manifest(tmp_path, slot)


def test_poisson_interval_draws_whole_matches_and_weights_each_frame():
    # Match sums/counts are 0/1, 1/2, 3/3. Seed 41 draws match weights
    # (2,2,1), (0,3,1), (2,1,0), (2,1,2), (0,1,2). Sorted frame means
    # are 1/4, 5/9, 2/3, 7/10, 7/8, so the quartiles are exact draws.
    values = [1, 0, 1, 1, 0, 1]
    matches = [30, 10, 20, 30, 20, 30]
    for order in (slice(None), slice(None, None, -1)):
        interval = clustered_poisson_ci(values[order], matches[order], draws=5, confidence=0.5, seed=41)
        assert interval == (5 / 9, 7 / 10)


def test_metrics():
    p = [0.1, 0.9, 0.9, 0.9]
    y = [1] * 4
    assert log_loss(y, p) == pytest.approx(-np.log(p).mean())
    assert ece(y, p) == pytest.approx(0.3)
    assert clustered_poisson_ci(p, [1, 2, 2, 2]) == pytest.approx((0.1, 0.9))
    starts = np.array([50, 10, 20, 30, 40, 50])
    ends = np.array([60, 30, 29, 55, 50, 61])
    for train, test in purged_splits(starts, ends, 2):
        assert_no_future_leakage(ends[train], starts[test].min())
        assert train.size
    with pytest.raises(AssertionError):
        assert_no_future_leakage(1, 1)
    assert_side_swap_consistency([0.9], [0.1])
    assert_placebo_centered([-0.3, 0.3])


@pytest.mark.parametrize(
    "league,split,stage,best",
    [
        ("LCK", "Cup", "Week 1", 3),
        ("LCK", "Cup", "Playoffs Round 1", 5),
        ("LEC", "Winter", "Round 2", 3),
        ("MSI", "", "Play-In", 5),
        ("WLDs", "", "Swiss Round 2", 1),
        ("LTA", "", "Split 1 Quarterfinals", 3),
    ],
)
def test_formats(league, split, stage, best):
    assert infer_pre_series_format(league, 2025, split, league == "LEC", stage=stage)[0] == best


def test_smoke_integrity(retained):
    root = Path(os.getenv("RIFT_SMOKE_DIR", retained.parent / ".agents/artifacts/ml-lake-smoke"))
    if not root.exists():
        pytest.skip("Build retained smoke lakes first")
    with duckdb.connect() as db:
        for name, schema in (
            SCHEMAS | {"pro_games": PRO_GAMES_SCHEMA, "pro_series": PRO_SERIES_SCHEMA}
        ).items():
            path = root / (name + ".parquet")
            assert pq.read_schema(path) == schema
            db.read_parquet(str(path)).create_view(name)

        def count(sql):
            return db.sql("select count(*) from " + sql).fetchall()[0][0]

        assert count("matches") == 200 and count("history") == 2000
        assert (
            count(
                "history join matches using(match_id) where last_end_ms>=creation_ms or rank_as_of_ms>=creation_ms or pregame_rank_observed != (rank_as_of_ms is not null)"
            )
            == 0
        )
        assert (
            count(
                "events e left join frames f using(match_id,frame_idx) where e.timestamp_ms>f.timestamp_ms or f.timestamp_ms is null"
            )
            == 0
        )
        assert count("frames where last_event_ms>timestamp_ms") == 0
        assert len(OE_COLUMNS) == 165 and count("pro_games") >= 16154
        assert (
            count(
                "pro_games where end_ms<=creation_ms or schedule_as_of_ms>=creation_ms or list_max(home_as_of_ms)>=creation_ms or lineup_confirmed_preplay or side_known_preplay or list_has_any(home_leagues,['MSI','WLDs'])"
            )
            == 0
        )
        assert (
            count(
                "pro_games join pro_series using(series_id) where pro_games.creation_ms<pro_series.creation_ms or pro_games.end_ms>pro_series.end_ms"
            )
            == 0
        )


def test_duplicate_timeline_and_pre_purchase(tmp_path):
    from rift_ml.contracts.soloq_schema import ROLES
    from rift_ml.lake.soloq import build
    from rift_ml.lake.timeline import state_before

    players = []
    for i in range(10):
        players.append(
            dict(
                participantId=i + 1,
                teamId=100 if i < 5 else 200,
                win=i < 5,
                puuid=str(i),
                championId=i + 1,
                teamPosition=ROLES[i % 5],
                summoner1Id=4,
                summoner2Id=12,
                perks=dict(
                    styles=[
                        dict(selections=[dict(perk=v) for v in group])
                        for group in [[8230, 8226, 8210, 8237], [8017, 9104]]
                    ],
                    statPerks=dict(offense=5008, flex=5008, defense=5011),
                ),
                **dict.fromkeys(STATS, 1),
            )
        )
    info = dict(
        gameCreation=100,
        gameEndTimestamp=60100,
        gameDuration=60,
        gameVersion="16.23.1",
        queueId=420,
        mapId=11,
        participants=players,
        teams=[],
    )
    match = dict(metadata=dict(matchId="NA1_1"), info=info)
    pf = dict.fromkeys(
        map(str, range(1, 11)),
        dict(totalGold=500, currentGold=500, xp=0, level=1, minionsKilled=0, jungleMinionsKilled=0),
    )
    events = [
        dict(type="ITEM_PURCHASED", timestamp=1, participantId=1, itemId=1),
        dict(type="ITEM_DESTROYED", timestamp=30000, participantId=1, itemId=1),
        dict(type="ITEM_PURCHASED", timestamp=30000, participantId=1, itemId=2),
    ]
    frames = [
        dict(timestamp=0, events=[], participantFrames=pf),
        dict(timestamp=60000, events=events, participantFrames=pf),
    ]
    record = dict(
        match=match,
        timeline=dict(info=dict(frames=frames)),
        lobbyRanks=[dict(puuid="0", tier="MASTER", asOf=99), dict(puuid="1", tier="MASTER", asOf=100)],
    )
    for folder, data in [
        ("derived/soloq/mirror/NA1/matches", match),
        ("raw/riot-archive-na1/matches", record),
    ]:
        path = tmp_path / folder
        path.mkdir(parents=True)
        (path / "NA1_1.json").write_bytes(orjson.dumps(data))
    out = tmp_path / "out"
    assert build(tmp_path, out, 1) == dict(matches=1, frames=2, events=3, history=10)
    history = pq.read_table(out / "history.parquet").to_pylist()
    assert history[0]["pregame_rank_observed"] and not history[1]["pregame_rank_observed"]
    log = pq.read_table(out / "events.parquet").to_pylist()
    assert state_before(log, 30000)["items"][0][0] == 1
    assert state_before(log, 30001)["items"][0][0] == 2
    snapshots = pq.read_table(out / "frames.parquet").to_pylist()
    assert snapshots[0]["items"][0] == [0] * 6 and snapshots[1]["items"][0][0] == 2
