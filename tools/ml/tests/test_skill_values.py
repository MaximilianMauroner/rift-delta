"""Skill order decisions and rules. Tests that fit anything run only on Colab."""

from pathlib import Path

import numpy as np
import pytest
from rift_ml.choices import skills

on_colab = pytest.mark.skipif(not Path("/var/colab/hostname").is_file(), reason="fits run on Colab only")

Q, W, E, R = 1, 2, 3, 4


def points(order):
    return [("_QWER".index(key), 60_000 * i) for i, key in enumerate(order)]


def found(order, champion=1, evolutions=()):
    return {(kind, given): (choice, time) for kind, given, choice, time, _ in skills.decisions(champion, points(order), evolutions)}


def test_usual_order_splits_at_levels_four_and_eight():
    got = found("QWEQQRQWQWRWW")
    assert got["start", ()] == ((Q, W, E), 0)
    assert got["first", ()] == (Q, 3 * 60_000)
    assert got["second", (Q,)] == (W, 7 * 60_000)


def test_one_early_point_does_not_decide_the_second_skill():
    # W gets one point at level 8, but E reaches rank 3 first. The split is still level 8.
    assert found("QWEQQRQWQEREE")["second", (Q,)] == (E, 7 * 60_000)


def test_game_that_ends_after_the_split_is_kept_as_unresolved():
    rows = list(skills.decisions(1, points("QWEQQRQW")))
    assert rows[-1] == ("second", (Q,), None, 7 * 60_000, W)
    assert "second" not in {kind for kind, *_ in skills.decisions(1, points("QWEQQRQ"))}


def test_ultimate_counts_as_a_basic_skill_only_for_udyr():
    order = "RQWRRQRQQ"
    assert found(order, skills.UDYR)["first", ()][0] == R
    assert found(order)["first", ()][0] == Q


def test_free_ranks():
    assert skills.spent(skills.APHELIOS, points("QRW"), None) == [(Q, 0), (W, 120_000)]
    late = [(W, 90_000), (E, 200_000)]
    assert skills.spent(skills.ZERI, late, 80_000)[0] == (Q, 0)
    assert skills.spent(skills.ZERI, late, 95_000) == late
    assert skills.spent(1, late, 80_000) == late


def test_evolutions_depend_on_earlier_ones_and_ignore_repeats():
    got = found("QWE", skills.KHAZIX, [(Q, 5), (Q, 6), (R, 9), (W, 12)])
    assert got["evolve", ()] == (Q, 5)
    assert got["evolve", (Q,)] == (R, 9)
    assert got["evolve", (Q, R)] == (W, 12)


@pytest.mark.parametrize("match, patch, creation, ok", [
    ("EUW1_1", "16.23", skills.MAX_CREATION_MS, True),
    ("EUW1_1", "16.23", skills.MAX_CREATION_MS + 1, False),
    ("EUW1_1", "16.24", skills.REGIONAL_DAY_MS - 10**9, False),
    ("KR_1", "16.24", skills.REGIONAL_DAY_MS - 10**7, True),
    ("KR_1", "16.24", skills.REGIONAL_DAY_MS - 60_000, False),
    ("NA1_1", "16.24", skills.REGIONAL_DAY_MS + 60_000, False),
])
def test_reserved_games_stay_out(match, patch, creation, ok):
    assert skills.usable(match, match.split("_")[0], patch, creation) is ok


def row(delta, se, mean=None, **changes):
    return {"delta": delta, "se": se, "mean": delta if mean is None else mean, "sd": se, "n": 900, "imbalance": 0.02,
            "overlap": 0.8, "agreement": [0.95, 0.95], "ended": [0.01, 0.01], "halves": [[delta, se], [delta, se]]} | changes


def test_only_a_supported_repeated_difference_is_clear():
    noise = [row(0.001 * (-1) ** i, 0.02) for i in range(40)]
    strong = {"delta": 0.05, "se": 0.008}
    cases = [
        ("clear", row(**strong)),
        ("unsupported", row(**strong, n=100)),
        ("unsupported", row(**strong, imbalance=0.2)),
        ("unsupported", row(**strong, agreement=[0.95, 0.5])),
        ("unsupported", row(**strong, ended=[0.01, 0.08])),
        ("unclear", row(**strong, halves=[[0.1, 0.01], [-0.01, 0.01]])),
        ("unclear", row(**strong, halves=[[0.05, 0.01], None])),
        ("unclear", row(**strong, mean=0.004)),
        ("even", row(0.002, 0.01)),
        ("unclear", row(0.02, 0.012)),
    ]
    for verdict, one in cases:
        assert skills.judge([one, *noise])[0]["verdict"] == verdict, one


def test_discoveries_control_for_every_comparison_tried():
    assert not skills.discoveries(np.array([2.2] + [0.1] * 99)).any()
    assert skills.discoveries(np.array([5.0] + [0.1] * 99)).tolist() == [True] + [False] * 99


def test_export_shows_a_number_only_when_clear():
    base = {"champion": 1, "role": "TOP", "kind": "second", "given": [1], "a": [2], "b": [3], "games": 900, "than_games": 300,
            "mean": 0.018, "low": 0.0004, "high": 0.032}
    out = skills.export({"games": 5, "patches": {"16.23": 5}, "comparisons": [base | {"verdict": "clear"}, base | {"verdict": "unclear"}]})
    clear, unclear = out["champions"]["1"]["TOP"]
    assert (clear["points"], clear["low"], clear["high"]) == (1.8, 0.04, 3.2)
    assert "points" not in unclear


def test_a_finished_order_that_started_elsewhere_counts_against_the_comparison():
    assert skills.finished_choice("second", (Q,), [Q, W]) == W
    assert skills.finished_choice("second", (Q,), [E, W]) == skills.OTHER_ORDER
    assert skills.finished_choice("second", (Q,), [E]) == 0
    assert skills.finished_choice("first", (), [E, W]) == E
    assert skills.finished_choice("start", (), [E, W]) == 0


class Table:
    """One row group, read the way a Parquet file is."""

    def __init__(self, rows, schema=None):
        import pyarrow as pa

        self.table = pa.Table.from_pylist(rows, schema=schema)

    def read_row_group(self, _, columns=None):
        return self.table.select(columns) if columns else self.table


    read_row_groups = read_row_group


def one_match(order, level_ms=60_000):
    """Blue wins. Player 6 (red top) levels `order`; each frame's gold names its minute and player."""
    import pyarrow as pa

    mid, ten = "EUW1_1", range(10)
    match = {"match_id": mid, "region": "EUW1", "patch": "16.23", "creation_ms": skills.MAX_CREATION_MS - 1, "blue_win": True,
             "player_ids": [i + 1 for i in ten], "puuids": [f"p{i}" for i in ten], "champions": [100 + i for i in ten],
             "roles": [*skills.ROLES, *skills.ROLES], "runes": [[8000 + i] for i in ten]}
    history = [{"match_id": mid, "player_slot": i, "games": i, "wins": 0, "champ_games": 0, "champ_wins": 0, "skill": float(i),
                "skill_var": 1.0, "recent_games": 0, "recent_wins": 0, "session_games": 0, "pregame_rank_mmr": None,
                "pregame_rank_observed": False} for i in ten]
    wide = pa.list_(pa.int32(), 10)
    names = ["total_gold", "xp", "level", "cs", "kills", "deaths", "assists"]
    stat = pa.struct([(n, pa.int32()) for n in ("abilityPower", "attackDamage", "abilityHaste", "healthMax")])
    frames = [{"match_id": mid, "timestamp_ms": minute * 60_000 + 5, **{n: [1000 * minute + i for i in ten] for n in names},
               "champion_stats": [dict.fromkeys(("abilityPower", "attackDamage", "abilityHaste", "healthMax"), i) for i in ten]}
              for minute in range(20)]
    events = [{"match_id": mid, "event_type": "SKILL_LEVEL_UP", "participant_id": 6, "timestamp_ms": level_ms * i,
               "raw_json": f'{{"skillSlot":{"_QWER".index(key)},"levelUpType":"NORMAL"}}'.encode()} for i, key in enumerate(order)]
    return {"matches": Table([match]), "history": Table(history), "events": Table(events), "frames": Table(frames, pa.schema(
        [("match_id", pa.string()), ("timestamp_ms", pa.int64()), *((n, wide) for n in names), ("champion_stats", pa.list_(stat, 10))]))}


def test_extraction_reads_the_right_player_before_the_decision(monkeypatch):
    monkeypatch.setattr(skills, "_G", {"files": one_match("QWEQQRQWQWRWW"), "profiles": {}})
    got = skills.extract((0, [0], [0]))
    kinds = [skills.KINDS[k] for k in got["kind"]]
    assert kinds == ["start", "first", "second"]
    assert not got["win"].any()  # red lost
    assert got["choice"].tolist() == [123, Q, W]
    assert got["finished"].tolist() == [0, Q, W]
    assert got["cat"][0, :3].tolist() == [105, 0, 100]  # red top against blue top
    names = [*skills.NUMERIC_PRE, *skills.NUMERIC_STATE]
    first, second = (dict(zip(names, x.tolist(), strict=True)) for x in got["x"][1:])
    # Point 4 falls at 3:00 and the frame at 3:00.005 comes after it, so the 2:00 frame counts.
    assert (first["time"], first["gold"], second["time"], second["gold"]) == (3, 2005, 7, 6005)
    assert (first["gold_gap"], first["team_gold_gap"], first["blue"], first["team_skill_gap"]) == (5, 25, 0, 5)
    assert np.isnan(got["x"][0][len(skills.NUMERIC_PRE):]).all()


def test_extraction_leaves_out_reserved_games(monkeypatch):
    files = one_match("QWEQ")
    late = files["matches"].table.to_pylist()[0] | {"creation_ms": skills.MAX_CREATION_MS + 1}
    monkeypatch.setattr(skills, "_G", {"files": files | {"matches": Table([late])}, "profiles": {}})
    assert skills.extract((0, [0], [0])) is None


def test_comparisons_set_the_usual_choice_against_each_common_one(monkeypatch):
    monkeypatch.setattr(skills, "MIN_ARM", 3)
    choice = np.array([W] * 6 + [E] * 4 + [R] * 2 + [0] * 2)
    leaning = np.array([W] * 6 + [E] * 4 + [R] * 2 + [W, E])
    n = len(choice)
    data = {"kind": np.full(n, 2), "cat": np.tile([1, 0, 0, 0, 0, 0], (n, 1)), "given": np.full(n, Q), "choice": choice, "leaning": leaning}
    (task,), (meta,) = skills._tasks(data, 0)
    assert task[1:3] == (W, E)
    assert sorted(task[0].tolist()) == list(range(10))
    assert (meta["kind"], meta["given"], meta["cell_games"], meta["ended"]) == ("second", [Q], 12, [1 / 7, 1 / 5])


@on_colab
def test_pooling_pulls_thin_evidence_harder_and_is_calibrated():
    rng = np.random.default_rng(3)
    rows, truth = [], rng.normal(0.004, 0.012, 160)
    for i, t in enumerate(truth):
        se = 0.01 if i % 2 else 0.03
        rows.append({"champion": i, "a": [1], "b": [2], "delta": t + rng.normal(0, se), "se": se})
    mean, sd, spread = skills.pool(rows, {}, similar=False)
    raw = np.array([r["delta"] for r in rows])
    kept = np.abs(mean - spread["usual_gap"]) / np.abs(raw - spread["usual_gap"])
    assert np.median(kept[::2]) < np.median(kept[1::2])
    assert np.mean((mean - truth) ** 2) < np.mean((raw - truth) ** 2)
    assert 0.88 < np.mean(np.abs(mean - truth) < 1.96 * sd) <= 1


@on_colab
def test_adjustment_removes_a_lead_that_drives_the_choice():
    rng = np.random.default_rng(5)
    n = 6000
    lead = rng.normal(size=n)
    choice = np.where(rng.random(n) < 1 / (1 + np.exp(-lead)), 2, 3)
    win = rng.random(n) < 1 / (1 + np.exp(-0.8 * lead))
    ids = np.arange(n, dtype=np.uint64)
    e = skills.compare({"choice": choice, "win": win, "match": ids, "player": ids, "z": np.zeros(n), "design": lead[:, None]}, 2)
    assert win[choice == 2].mean() - win[choice == 3].mean() > 0.1
    assert abs(e.delta) < 3 * e.se
