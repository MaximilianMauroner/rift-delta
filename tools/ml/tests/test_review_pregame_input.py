"""Performance scores in a match review use the same pregame prediction as their training rows."""

import pytest
from rift_ml.contracts.soloq_schema import ROLES
from rift_ml.ratings import review as module


class Model:
    impact_grid = [0.0, 1.0]

    def performance(self, row):
        return row["pregame_prob"]


def scored(monkeypatch, *, games, with_history):
    for name, value in (("attribute", ({i: {} for i in range(1, 11)}, 0, [])), ("conversion", None)):
        monkeypatch.setattr(module, name, lambda *_, value=value: value)
    match = dict(champions=list(range(1, 11)), roles=list(ROLES) * 2, patch="16.24", duration_s=1800)
    frame = dict(timestamp_ms=600000, total_gold=[5000] * 10, kills=[1] * 10, assists=[1] * 10)
    # One player has a ladder rank from before the game, which the full prediction uses.
    history = [dict(games=games, pregame_rank_mmr=2400 if i == 0 else None) for i in range(10)]
    replay = dict(
        timelineCurve=[dict(second=0, blueProb=0.5)], boundaries={}, economy=[],
        championOnlyProb=0.5, pregameWithHistoryProb=with_history,
    )
    out = module.review(Model(), None, "M", replay, None, rows=(match, [frame], [], history))
    return [p["performance"] for p in out["players"]], out["pregameWithHistoryProb"]


@pytest.mark.parametrize("games", [0, 3])
def test_scores_use_the_full_prediction_even_without_earlier_games(monkeypatch, games):
    scores, shown = scored(monkeypatch, games=games, with_history=0.75)
    assert scores == [0.75] * 5 + [0.25] * 5
    # The page still shows no history-based prediction when nobody has earlier games.
    assert shown == (0.75 if games else None)


def test_scores_fall_back_to_champions_when_there_is_no_full_prediction(monkeypatch):
    assert scored(monkeypatch, games=3, with_history=None) == ([0.5] * 10, None)
