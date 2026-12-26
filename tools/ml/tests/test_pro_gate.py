"""Model selection on synthetic reports, without fitting either candidate."""

from rift_ml.pro import publish


def test_later_loss_cannot_reselect_earlier_forecasts(monkeypatch):
    def replay(games, rapm_delta=False):
        report, rows = {}, []
        for game in games:
            year = game["year"]
            loss = (0.8 if year == 2026 else 0.4) if rapm_delta else 0.5
            report[str(year)] = {"game": {"logLoss": loss}, "series": {"logLoss": loss}}
            rows.append({"p": 0.7 if rapm_delta else 0.6})
        return rapm_delta, rows, report

    monkeypatch.setattr(publish.state_space, "replay", replay)
    games = [dict(year=y, creation_ms=y * 10, end_ms=y * 10 + 1) for y in range(2024, 2027)]
    (before, rows, scores), _ = publish.p1_gate(games[:2])
    (after, extended, report), _ = publish.p1_gate(games)
    assert before and not after
    assert rows == extended[:2]
    assert scores == {year: report[year] for year in scores}
    assert [row["p"] for row in extended] == [0.6, 0.7, 0.7]
    assert report["2026"]["game"]["logLoss"] == 0.8

    games[0]["end_ms"] = games[1]["creation_ms"]
    assert publish.p1_gate(games)[0][1][1]["p"] == 0.6
