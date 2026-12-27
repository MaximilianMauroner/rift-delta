import json
import os
import subprocess
from pathlib import Path

import numpy as np
import pyarrow as pa
import pytest
from rift_ml.contracts.manifest import verify_manifest
from rift_ml.lake import pro as lake
from rift_ml.pro import draft_and_style as ds
from rift_ml.pro import rapm
from rift_ml.pro import state_space as ss
from rift_ml.pro.publish import leaderboard, publish, restore_state
from scipy.sparse import csr_matrix


def fixture():
    return {
        "teamname": ["Blue", "Red"],
        "home_leagues": ["A", "A"],
        "league": "A",
        "patch": "1",
        "creation_ms": ss.DAY,
        "end_ms": ss.DAY + 1,
        "side_known_preplay": False,
        "lineup_confirmed_preplay": False,
        "position": ["top", "jng", "mid", "bot", "sup"] * 2,
        "playerid": list("abcdefghij"),
        "firstPick": [1] * 12,
        "result": [1] * 11 + [0],
        "golddiffat15": [0] * 12,
        "xpdiffat15": [0] * 12,
    }


def test_hidden_inputs_and_inactivity():
    g = fixture()
    model = ss.StateSpace()
    model.observe(g)
    t = 2
    g.update(creation_ms=t * ss.DAY)
    before = model.predict(g)
    g.update(playerid=list("klmnopqrst"), firstPick=[0] * 12)
    assert model.predict(g) == before
    assert model.predict(dict(g, lineup_confirmed_preplay=True))["p"] != before["p"]
    assert model.predict(dict(g, side_known_preplay=True))["p"] != before["p"]
    flipped = dict(g, teamname=g["teamname"][::-1])
    assert model.predict(flipped)["p"] == pytest.approx(1 - before["p"])
    _, m, v, _ = model.snapshot("Blue", t)
    _, later, uncertainty, _ = model.snapshot("Blue", t + 150)
    assert abs(later) < abs(m) and uncertainty > v
    with pytest.raises(ValueError):
        model.snapshot("Blue", np.nan)
    assert model.edge("1", t, 1) == {"side/1": 1, "pick/1": 1}
    assert model.edge("1", t, 0)["pick/1"] == -1
    assert model.edge("1", t)["pick/1"] == pytest.approx(1 / 3)
    for n in (1, 3, 5):
        assert ss.series_probability(0.8, n, 0.1) + ss.series_probability(
            -0.8, n, 0.1
        ) == pytest.approx(1)


def test_game_history_records_each_games_own_update(monkeypatch):
    # The fixture has no full rows for the validation report; only the replay matters here.
    monkeypatch.setattr(ss, "evaluate", lambda *args: {})
    games = [
        dict(
            fixture(),
            gameid=f"g{i}",
            date="1970-01-02 00:00:00",
            series_id="s",
            creation_ms=ss.DAY + 10 * i,
            end_ms=ss.DAY + 10 * i + 5,
            golddiffat15=[None] * 12,
            year=1970,
        )
        for i in range(2)
    ]
    model, _, _ = ss.replay(games)
    for team, sign in (("Blue", 1), ("Red", -1)):
        rows = model.game_history[team]
        assert list(rows) == ["g0", "g1"]
        assert all(sign * (after - before) > 0 for before, after in rows.values())
    # The day's closing rating is the last game's post-game rating.
    assert model.daily_history["Blue"]["1970-01-02"] == model.game_history["Blue"]["g1"][1]


def test_no_overlapping_outcomes():
    g = fixture()
    first = dict(g, end_ms=10)
    games = [
        first,
        dict(g, creation_ms=10, end_ms=12),
        dict(g, creation_ms=11, end_ms=13),
    ]
    seen = []
    assert [seen.copy() for _ in ss.chronology(games, seen.append)] == [[], [], [0]]


def test_collinear_players_and_transfer():
    def cov(rows):
        return rapm.covariance(csr_matrix(rows * 100), np.zeros(200), 0, np.ones(2))

    together = cov([[1, 1], [-1, -1]])
    independent = cov([[1, 1], [-1, 1]])
    assert together[0, 0] > independent[0, 0]
    delta = rapm.transfer(np.array([1.0, 0.0]), together, 0, 1)
    assert delta["se"] ** 2 == pytest.approx(together.trace() - 2 * together[0, 1])
    assert delta["ci95"][0] < 0 < delta["ci95"][1]


def test_role_neutrality():
    games = [
        dict(
            fixture(),
            creation_ms=i * 2,
            end_ms=i * 2 + 1,
            damageshare=[0.25, 0.25, 0.25, 0.25, 0.05] * 2,
            vspm=[1, 1, 1, 1, 3] * 2,
        )
        for i in range(50)
    ]
    assert set(
        rapm.role_scores(games, [{"rosters": [[], []]}] * len(games))[-1].values()
    ) == {0.0}


def test_bans_and_flex():
    d = ds.Draft()
    d.counts.update({"A": 4, "B": 2, "C": 1})
    d.weights = {"pick/A": 1, "pick/B": -1, "proficiency": 1}
    rosters = [["top:a", "sup:b"], ["sup:c"]]
    d.experience["sup:b"]["A"] = 4
    actions = [(0, "ban", "A"), (1, "pick", "B")]
    first = next(d.grade(actions, rosters, {"C"}))
    assert first["deltaPp"] > 0
    assert first == next(d.grade(actions[:1], [rosters[0][::-1], rosters[1]], {"C"}))
    with pytest.raises(ValueError, match="Illegal"):
        list(d.grade(actions, rosters, {"B"}))


def test_style_attribution():
    pairs = [(0, 1), (0, 2)]
    left, right = [2, 1, 0, 0, 0, 0], [1, 1, 0, 0, 0, 0]
    drivers = ds.drivers(["Left", "Right"], left, right, [1, 0], pairs)
    assert [
        (d["contrib"], d["beneficiary"], d["axis"], d["opponent"]) for d in drivers
    ] == [(2, "Left", "Fight tempo", "Right"), (-1, "Right", "Fight tempo", "Left")]
    reversed_driver = ds.drivers(["Left", "Right"], left, right, [-1, 0], pairs)[0]
    assert (
        reversed_driver["beneficiary"],
        reversed_driver["axis"],
        reversed_driver["opponentAxis"],
    ) == ("Right", "Damage", "Fight tempo")


def test_style_gate_keeps_profiles_descriptive():
    model = {
        "profiles": {"A": [0, 0, 0, 0, 2, 0], "B": [0, 0, 0, 0, 0, 1]},
        "pairs": [[4, 5]],
        "beta": [0.5],
        "blendWeight": 0.0,
    }
    gated = ds.upset(model, "A", "B", 0.4)
    assert gated["probability"] == pytest.approx(0.4) and gated["upsetDeltaPp"] == 0
    assert gated["drivers"][0]["axis"] == "Early leads"
    assert gated["drivers"][0]["opponentAxis"] == "Late scaling"
    assert ds.upset(dict(model, blendWeight=1.0), "A", "B", 0.4)["probability"] > 0.4
    # v0.1 checkpoints have four axes, every pair and no blend weight.
    legacy = {"profiles": {"A": [1, 0, 0, 0], "B": [0, 1, 0, 0]}, "beta": [1] + [0] * 5}
    assert ds.upset(legacy, "A", "B", 0.5)["probability"] > 0.5


def test_late_scaling_axis():
    g = {
        "ckpm": [0] * 12,
        "dpm": [0] * 12,
        "dragons": [0] * 12,
        "towers": [0] * 12,
        "golddiffat15": [0] * 10 + [1000, -1000],
        "totalgold": [0] * 10 + [60000, 55000],
        "gamelength": [2100] * 12,
    }
    # The blue team grew a 1,000 gold lead at 15 into 5,000 over 20 more minutes.
    assert ds.axis_values(g, 0)[4:] == pytest.approx([1000, 200])
    assert ds.axis_values(g, 1)[4:] == pytest.approx([-1000, -200])


def test_fearless_pool_context():
    d = ds.Draft()
    for champ in "AB":
        d.observe_pick(champ, 0)
    d.experience["mid:x"].update({"A": 5, "B": 5})
    d.experience["mid:y"].update({"A": 5})
    rosters = [["mid:x"], ["mid:y"]]
    open_pool = d.context(rosters, set(), 1)
    assert (
        open_pool["pool/coverage"] == pytest.approx(5)
        and "fearless/burned" not in open_pool
    )
    burned = d.context(rosters, {"A"}, 1)
    # Both lose A. Red's only champion is gone, blue keeps B.
    assert burned["pool/coverage"] == open_pool["pool/coverage"]
    assert burned["fearless/burned"] == pytest.approx(0)
    assert d.context(rosters, {"B"}, 1)["fearless/burned"] == pytest.approx(5)
    assert ds.Draft().context(rosters, {"A"}, 1) == {}
    broken, check = ds.fearless_rules([])
    check({"league": "L", "year": 2025, "champion": ["A"] * 10}, {"B"})
    assert not broken
    check({"league": "L", "year": 2025, "champion": ["A"] * 10}, {"A"})
    assert broken == {("L", 2025)}


def test_lobby_provenance():
    def game(gid, start, number, length=1800):
        return {
            "gameid": gid,
            "league": "LCK",
            "year": 2025,
            "split": "Spring",
            "playoffs": False,
            "date": start,
            "game": number,
            "participantid": [*range(1, 11), 100, 200],
            "teamname": ["x"] * 10 + ["Blue", "Red"],
            "gamelength": [length] * 12,
            "result": [1] * 10 + [1, 0],
        }

    rows, series = lake.enrich(
        pa.Table.from_pylist(
            [
                game("g1", "2025-01-01 10:00:00", 1),
                game("g2", "2025-01-01 11:00:00", 2),
                # Starts before game 2 ends, so its lobby cannot be confirmed.
                game("g3", "2025-01-01 11:10:00", 3),
                game("b1", "2025-01-03 10:00:00", 1),
            ]
        ),
        {},
        {},
        {},
    )
    assert [r["side_known_preplay"] for r in rows] == [False, True, False, False]
    assert [r["lineup_confirmed_preplay"] for r in rows] == [False, True, False, False]
    assert not any(s["side_known_preplay"] for s in series)


def test_online_rapm_roster_delta():
    online = rapm.Online()
    g = fixture()
    for i in range(30):
        online.observe(dict(g, result=[1] * 11 + [0]), i, 0, 0)
    online.refit()
    blue = ss.played(g, 0)
    assert online.delta("Blue", blue) == pytest.approx(0, abs=1e-9)
    swapped = [*blue[:4], "sup:z"]
    assert online.delta("Blue", swapped) < 0
    assert online.delta("New", blue) == pytest.approx(
        sum(online.player[p] for p in blue)
    )


def test_retained_stack(tmp_path):
    common = (
        Path(
            subprocess.check_output(
                ["git", "rev-parse", "--git-common-dir"], text=True
            ).strip()
        )
        .resolve()
        .parent
    )
    data = Path(os.getenv("RIFT_DATA_DIR", common / "data"))
    if not any((data / "raw/oracles-elixir").glob("*.csv")):
        pytest.skip("Retained Pro archive unavailable")
    built = tmp_path / "lake"
    assert lake.build(data, built)["pro_games"] >= 16154
    out = tmp_path / "models"
    report = publish(built, out, "a" * 64)
    print(json.dumps(report))
    assert sum(r["game"]["count"] for r in report["p1"].values()) >= 16154
    for row in report["p1"].values():
        assert row["knownSides"] == row["confirmedLineups"] > 0
        assert row["known"]["count"] + row["unknown"]["count"] == row["game"]["count"]
        assert row["knownWithoutLobby"]["count"] == row["known"]["count"]
        assert row["unknown"]["logLoss"] < row["raw"]["logLoss"]
        assert row["series"]["count"] > 0
    for slot in ("p1_state_space", "p2_rapm", "p3_pro_draft", "p4_style"):
        verify_manifest(out / slot, slot)
    for cohort in ("all", "transfers"):
        for baseline in ("team", "teamAndRole"):
            assert report["p2"][cohort][baseline]["ci95"][0] > 0
    assert report["p1Gate"]["rapmDelta"] == all(
        v > 0 for v in report["p1Gate"]["rapmDeltaLift"].values()
    )
    for year in ("2025", "2026"):
        p3 = report["p3"][year]
        assert p3["logLoss"] < p3["baselineLogLoss"]
        assert report["p3"][year + "/fearlessLater"]["games"] > 0
    lift = report["p4"]["lift"]
    assert report["p4BlendWeight"] == float(
        all(v["ci95"][0] > 0 for v in lift.values())
    )
    web = json.loads((out / "pro.json").read_text())
    assert web["modelVersion"] == "p1-state-space-v1" and len(web["meta"]) == 3
    assert web["gamePredictions"] and all(
        isinstance(v[0], str) and 0 < v[1] < 1 for v in web["gamePredictions"].values()
    )
    restored = restore_state(out / "p1_state_space")
    assert leaderboard(restored, web["asOfMs"]) == web["teams"]
    assert web["uncertaintyLevel"] == "1sigma-68"
    assert web["priorDefault"]["predictiveRating"] == 1500.0
    assert web["uncertaintyHistory"] and web["withinLeagueUncertaintyHistory"]
    assert ("styleMatchups" in web) == bool(report["p4BlendWeight"])
    style = json.loads((out / "p4_style/model.json").read_text())
    assert style["profiles"] and style["blendWeight"] == report["p4BlendWeight"]


def test_covariance_filter_tightens_composite_variance():
    model = ss.StateSpace()
    for i in range(40):
        g = dict(
            fixture(),
            creation_ms=(i + 1) * ss.DAY,
            end_ms=(i + 1) * ss.DAY + 1000,
            result=[1] * 11 + [0] if i % 2 == 0 else [0] * 11 + [1],
        )
        model.observe(g)
    t_days = 41.0
    keys, _, total_var, within_var, league_var, _ = model.snapshot_decomposed("Blue", t_days)
    diag_within = sum(model.state(k, t_days)[1] for k in keys[1:])
    # Joint covariance captures negative team-player correlation, tightening composite variance.
    assert within_var < diag_within * 0.7
    assert total_var >= within_var >= 0.0
    assert league_var >= 0.0


def test_series_predictions_exports_confirmed_game1_only():
    from rift_ml.pro.publish import series_predictions

    games = [
        dict(fixture(), gameid="bo3_g1", game=1, best_of=3, side_known_preplay=True),
        dict(fixture(), gameid="bo3_g2", game=2, best_of=3, side_known_preplay=True),
        dict(fixture(), gameid="bo5_g1", game=1, best_of=5, side_known_preplay=False),
        dict(fixture(), gameid="bo1_g1", game=1, best_of=1, side_known_preplay=True),
        dict(fixture(), gameid="unknown_g1", game=1, best_of=0, side_known_preplay=True),
        dict(fixture(), gameid="bo2_g1", game=1, best_of=2, side_known_preplay=True),
    ]
    rows = [
        {"z": 0.45, "edge": 0.12},
        {"z": 0.80, "edge": 0.12},
        {"z": -0.30, "edge": 0.10},
        {"z": 0.25, "edge": 0.08},
        {"z": 0.40, "edge": 0.10},
        {"z": 0.40, "edge": 0.10},
    ]
    exported = series_predictions(games, rows)
    assert set(exported.keys()) == {"bo3_g1", "bo5_g1", "bo1_g1"}
    assert exported["bo3_g1"] == [
        "Blue",
        3,
        round(ss.series_probability(0.45, 3, 0.12, True), 6),
    ]
    assert exported["bo5_g1"] == [
        "Blue",
        5,
        round(ss.series_probability(-0.30, 5, 0.10, False), 6),
    ]
    assert exported["bo1_g1"] == [
        "Blue",
        1,
        round(ss.series_probability(0.25, 1, 0.08, True), 6),
    ]
