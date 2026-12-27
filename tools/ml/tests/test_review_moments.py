from types import SimpleNamespace

import pytest

from rift_ml.ratings import review as ratings_review


@pytest.mark.parametrize("times,kill_ms,second", [
    ([0, 60500, 120500], 60250, 60),
    ([0, 60500, 120500], 120250, 120),
    ([0, 60100, 60900, 120500], 60900, 60),
    ([0, 60100, 60900, 120500], 60901, 120),
])
def test_review_uses_exact_frame_boundaries(monkeypatch, times, kill_ms, second):
    monkeypatch.setattr(ratings_review, "observations", lambda *args: [])
    frames = [dict(timestamp_ms=t, total_gold=[0] * 10) for t in times]
    idx = next(i for i, t in enumerate(times) if t >= kill_ms)
    kill = dict(frame_idx=idx, event_idx=0, timestamp_ms=kill_ms,
                event_type="CHAMPION_KILL", killer_id=1, victim_id=6)
    curve = [dict(second=s, blueProb=p) for s, p in [(0, .25), (60, .5), (120, .625)]]
    replay = dict(timelineCurve=curve, boundaries={f"{idx}/0": (.25, .5)},
                  economy=[], championOnlyProb=.25)
    result = ratings_review.review(SimpleNamespace(impact_grid=list(range(101))),
                                   None, "test", replay, None, rows=({}, frames, [kill], []))
    assert result["timelineCurve"] == curve
    assert [(m["second"], m["title"], m["deathCostPp"]) for m in result["decisiveMoments"]] == [
        (s, "CHAMPION_KILL" if s == second else "State change", 25 if s == second else 0)
        for s in (60, 120)
    ]
