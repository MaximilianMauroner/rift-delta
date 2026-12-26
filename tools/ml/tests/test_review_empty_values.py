"""Cached web pages reject a review whose duo kills or death costs are not numbers."""

from types import SimpleNamespace

import numpy as np
import pytest

from rift_ml.ratings.impact import conversion
from rift_ml.ratings.review import review

KILL = dict(event_type="CHAMPION_KILL", killer_id=1, victim_id=6, assisting_ids=[3])


def frame(minute, gold):
    return dict(
        timestamp_ms=minute * 60000,
        total_gold=[gold] * 5 + [100] * 5,
        kills=[0] * 10,
        assists=[0] * 10,
    )


FRAMES = [frame(i, 100 + i) for i in range(4)]


@pytest.mark.parametrize("duo", [None, []])
def test_no_duo_reports_zero_duo_kills(duo):
    result = conversion(FRAMES, [dict(KILL, timestamp_ms=30000)], duo)
    assert result["duoKills"] == 0 and result["followUpGold"] is None


def test_a_duo_without_kills_reports_zero():
    result = conversion(FRAMES, [], [1, 3])
    assert result["duoKills"] == 0 and result["followUpGold"] is None


def test_moments_without_a_champion_kill_report_a_zero_death_cost():
    match = dict(
        match_id="m",
        duration_s=180,
        patch="16.24",
        champions=list(range(1, 11)),
        roles=["TOP", "JUNGLE", "MIDDLE", "BOTTOM", "UTILITY"] * 2,
    )
    history = [dict(games=1, pregame_rank_mmr=0) for _ in range(10)]
    events = [dict(KILL, timestamp_ms=30000, frame_idx=0, event_idx=0)]
    replay = dict(
        timelineCurve=[
            dict(second=60 * i, blueProb=p) for i, p in enumerate((0.5, 0.6, 0.65, 0.68))
        ],
        boundaries={"0/0": (0.5, 0.58)},
        economy=[],
        championOnlyProb=0.5,
        pregameWithHistoryProb=0.5,
    )
    model = SimpleNamespace(impact_grid=np.linspace(-10, 10, 101), performance=lambda row: {})
    result = review(
        model, None, "m", replay, SimpleNamespace(items={}), rows=(match, FRAMES, events, history)
    )
    costs = {m["second"]: m["deathCostPp"] for m in result["decisiveMoments"]}
    assert costs == {60: pytest.approx(8), 120: 0, 180: 0}
