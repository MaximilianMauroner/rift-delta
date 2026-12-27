"""Synthetic checkpoints exercise both boundaries of slot loading."""

import pytest
from fastapi.testclient import TestClient

from rift_ml.contracts.manifest import write_manifest
from rift_ml.serve import app as serving


@pytest.mark.parametrize("switch", ["before_read", "after_read", None])
def test_slot_activation(tmp_path, monkeypatch, switch):
    slot = "c4_draft"
    link = tmp_path / slot
    a, b = tmp_path / "a", tmp_path / "b"
    for directory, score in [(a, "0.2"), (b, "0.8")]:
        directory.mkdir()
        (directory / "score.txt").write_text(score)
        write_manifest(directory, slot)
    link.symlink_to(a)

    def move():
        link.unlink()
        link.symlink_to(b)

    def load(path, name, files):
        if switch == "before_read":
            move()
        score = float((path / "score.txt").read_text())
        if switch == "after_read":
            move()
        return score

    monkeypatch.setattr(serving, "load_slot", load)
    monkeypatch.setattr(serving, "recommend", lambda score, request, *, champions: {"score": score})
    monkeypatch.setattr(serving, "personalize", lambda body, kit: (body, {}))
    client = TestClient(serving.create_app(tmp_path))
    health = client.get("/api/models/health").json()["slots"][slot]
    board = dict(blue=[{}] * 5, red=[{}] * 5, userSide="blue", userPickSlot=1)
    result = client.post("/api/coach/draft/recommend", json=board)
    if switch:
        assert (health, result.status_code) == (dict(checkpoint=False, sha256={}), 503)
    else:
        assert health["sha256"] == serving.verify_manifest(a)["sha256"]
        assert result.status_code == 200
        assert result.json()["score"] == 0.2
