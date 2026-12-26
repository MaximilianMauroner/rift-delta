"""Only exercise report assembly. Both Pro pipeline stages are stubs."""

import json
import sys

from rift_ml import pipeline
from rift_ml.contracts.manifest import write_manifest
from rift_ml.lake import pro
from rift_ml.pro import publish


def test_pro_only_refresh_preserves_only_matching_coach_scores(tmp_path, monkeypatch):
    monkeypatch.setattr(pipeline, "require_colab", lambda: None)
    monkeypatch.setattr(pro, "build", lambda *_: {})
    monkeypatch.setattr(publish, "publish", lambda *_: {"score": 0.6})
    monkeypatch.setattr(sys, "argv", ["pipeline", "--data-dir", str(tmp_path),
                        "--models-dir", str(tmp_path), "--work-dir", str(tmp_path), "--pro"])
    world = tmp_path / "c2_world"
    world.mkdir()
    model = world / "model.json"
    model.write_text('{"run":"A"}')
    hashes = write_manifest(world, world.name)["sha256"]
    path = tmp_path / "evaluation.json"
    coach = {"score": 0.4}
    path.write_text(json.dumps({"coach": coach, "sha256": {world.name: hashes}}))
    pipeline.main()
    assert json.loads(path.read_text())["coach"] == coach

    # Interrupted replacement exported a valid checkpoint but no evaluation.
    model.write_text('{"run":"B"}')
    write_manifest(world, world.name)
    pipeline.main()
    report = json.loads(path.read_text())
    assert report["pro"] == {"score": 0.6}
    assert "coach" not in report
