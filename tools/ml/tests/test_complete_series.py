import pytest
from rift_ml.pro import state_space


@pytest.mark.parametrize("numbers, results, complete", [
    ([2, 3], [1, 1], False),
    ([1, 3], [1, 1], False),
    ([1, 2, 3], [1, 1, 0], False),
    ([1, 2], [1, 1], True),
    ([1, 2, 3], [0, 1, 1], True),
])
def test_score_only_complete_series(numbers, results, complete):
    games = [
        dict(game=number, year=2026, best_of=3, league="LCK", home_leagues=["LCK"] * 2,
             teamname=[""] * 10 + ["A", "B"], result=[0] * 10 + [won, 1 - won],
             side_known_preplay=False, lineup_confirmed_preplay=False)
        for number, won in zip(numbers, results, strict=True)
    ]
    rows = [dict(p=0.5, raw=0.5, z=0.0, edge=0.0)] * len(games)
    report = state_space.evaluate(games, rows, {"s": list(range(len(games)))}, {})["2026"]
    assert report["game"]["count"] == len(games)
    assert (report["series"] is not None) == complete
