from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from rift_ml.contracts.manifest import write_manifest
from rift_ml.serve import app as serving, builds


class Choices:
    def recommend(self, patch, champion, role, kind, index, *, opponent, **context):
        rune = {11: 8005, 12: 8010}.get(opponent, 8008)
        option = {
            ("runes", 0): [rune, 2, 3, 4, 5, 6, 7, 8, 9],
            ("spells", 0): [4, 14],
            ("legendary", 1): [1001],
        }.get((kind, index))
        if option:
            return dict(modelBest=option, mostPlayed=option, confidence="Lean",
                        directN=100, transferredN=0, analogs=[], ci90pp=None)


@pytest.mark.parametrize("side", ["blue", "red"])
def test_locked_runes_match_direct_builds(tmp_path, monkeypatch, side):
    for slot in ("c1_entities", "c3_choices", "c4_draft"):
        path = tmp_path / slot
        path.mkdir()
        (path / "fixture.json").write_text("{}")
        write_manifest(path, slot)
    monkeypatch.setattr(serving, "load_slot", lambda *args: Choices())
    monkeypatch.setattr(serving, "recommend", lambda *args, champions: {})
    monkeypatch.setattr(serving, "personalize", lambda body, kit: (body, {}))
    monkeypatch.setattr(serving, "load_kit_catalog", lambda *a, **k: SimpleNamespace(items={}, champions={10, 11, 12}))
    monkeypatch.setattr(builds, "analogs", lambda *args: [])
    client = TestClient(serving.create_app(tmp_path))
    board = dict(blue=[{}] * 5, red=[{}] * 5, userSide=side, userPickSlot=1,
                 userRole="MIDDLE", patch="16.24")
    board[side][0] = dict(championId=10)
    enemy = board["red" if side == "blue" else "blue"]
    for first, second, hover, expected in [
        ("MIDDLE", "TOP", False, 11), ("TOP", "MIDDLE", False, 12),
        ("MIDDLE", "MIDDLE", False, None), ("MIDDLE", "TOP", True, None),
    ]:
        enemy[:2] = [dict(championId=11, roleOverride=first, hover=hover),
                     dict(championId=12, roleOverride=second)]
        direct = client.post("/api/coach/builds/evaluate", json=dict(
            champion=10, patch="16.24", role="MIDDLE", enemyTeam=[11, 12], laneOpponent=expected))
        draft = client.post("/api/coach/draft/recommend", json=board)
        assert direct.status_code == draft.status_code == 200
        assert draft.json()["postLock"] == builds.setup(direct.json(), 10)
