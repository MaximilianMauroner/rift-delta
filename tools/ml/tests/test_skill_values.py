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
        ("unclear", row(**strong, n=100)),
        ("unclear", row(**strong, imbalance=0.2)),
        ("unclear", row(**strong, agreement=[0.95, 0.5])),
        ("unclear", row(**strong, ended=[0.01, 0.08])),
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
            "mean": 0.018, "low": 0.004, "high": 0.032}
    out = skills.export({"games": 5, "patches": {"16.23": 5}, "comparisons": [base | {"verdict": "clear"}, base | {"verdict": "unclear"}]})
    clear, unclear = out["champions"]["1"]["TOP"]
    assert (clear["points"], clear["low"], clear["high"]) == (1.8, 0.4, 3.2)
    assert "points" not in unclear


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
