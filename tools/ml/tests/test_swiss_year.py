import pyarrow as pa
import pytest
from rift_ml.lake.pro import enrich


@pytest.mark.parametrize("second_win, expected", [(1, 3), (0, 1)])
def test_worlds_round_three_uses_only_current_year(second_win, expected):
    games, calendar = [], {}
    for year in (2025, 2026):
        for number, won in enumerate((1, second_win, 1), 1):
            date = f"{year}-10-0{number}"
            calendar[date, "WLDs"] = {f"Main Event_Round {number}"}
            games.append(dict(
                gameid=date, league="WLDs", year=year, split="Worlds", playoffs=0,
                date=date + " 12:00:00", game=1, participantid=[*range(1, 11), 100, 200],
                teamname=["x"] * 10 + ["A", f"B{number}"], gamelength=[1800] * 12,
                result=[won] * 10 + [won, 1 - won],
            ))
    _, series = enrich(pa.Table.from_pylist(games), {}, {}, calendar)
    assert [s["best_of"] for s in series] == [1, 1, expected] * 2
