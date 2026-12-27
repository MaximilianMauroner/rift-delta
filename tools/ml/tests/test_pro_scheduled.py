import json
import subprocess
import sys
from pathlib import Path

import pytest
from rift_ml.pro import scheduled


def test_require_scheduled_railway_env_blocks_missing_vars():
    with pytest.raises(SystemExit, match="RIFT_PRO_SCHEDULED_TRAIN=1"):
        scheduled.require_scheduled_railway_env({})

    with pytest.raises(SystemExit, match="RIFT_PRO_SCHEDULED_TRAIN=1"):
        scheduled.require_scheduled_railway_env(
            {
                "RIFT_PRO_SCHEDULED_TRAIN": "true",
                "RAILWAY_SERVICE_ID": "svc-1",
                "RAILWAY_ENVIRONMENT_ID": "env-1",
            }
        )

    with pytest.raises(SystemExit, match="RAILWAY_SERVICE_ID, RAILWAY_ENVIRONMENT_ID"):
        scheduled.require_scheduled_railway_env({"RIFT_PRO_SCHEDULED_TRAIN": "1"})

    with pytest.raises(SystemExit, match="RAILWAY_ENVIRONMENT_ID"):
        scheduled.require_scheduled_railway_env(
            {"RIFT_PRO_SCHEDULED_TRAIN": "1", "RAILWAY_SERVICE_ID": "svc-1"}
        )

    with pytest.raises(SystemExit, match="RAILWAY_SERVICE_ID"):
        scheduled.require_scheduled_railway_env(
            {"RIFT_PRO_SCHEDULED_TRAIN": "1", "RAILWAY_ENVIRONMENT_ID": "env-1"}
        )

    # Whitespace-only values must also be rejected.
    with pytest.raises(SystemExit, match="RAILWAY_SERVICE_ID"):
        scheduled.require_scheduled_railway_env(
            {
                "RIFT_PRO_SCHEDULED_TRAIN": "1",
                "RAILWAY_SERVICE_ID": "   ",
                "RAILWAY_ENVIRONMENT_ID": "env-1",
            }
        )

    scheduled.require_scheduled_railway_env(
        {
            "RIFT_PRO_SCHEDULED_TRAIN": "1",
            "RAILWAY_SERVICE_ID": "svc-1",
            "RAILWAY_ENVIRONMENT_ID": "env-1",
        }
    )


def test_run_scheduled_calls_pro_lake_and_publish_only(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    calls: list[tuple[str, Path, Path]] = []

    def fake_build(data_dir: Path, lake_dir: Path) -> dict[str, int]:
        calls.append(("build", data_dir, lake_dir))
        lake_dir.mkdir(parents=True, exist_ok=True)
        return {"pro_games": 2, "pro_series": 1}

    def fake_publish(lake_dir: Path, out_dir: Path, *, as_of_ms: int | None = None) -> dict[str, object]:
        calls.append(("publish", lake_dir, out_dir))
        assert as_of_ms == 1_700_000_000_000
        (out_dir / "pro.json").write_text(
            json.dumps(
                {
                    "throughMs": 1_700_000_000_000,
                    "teams": {"Gen.G": {}, "T1": {}},
                    "gamePredictions": {"g1": ["Gen.G", 0.55], "g2": ["T1", 0.45]},
                }
            ),
            encoding="utf-8",
        )
        return {}

    monkeypatch.setattr(scheduled.pro_lake, "build", fake_build)
    monkeypatch.setattr(scheduled.pro_publish, "publish", fake_publish)

    data_dir = tmp_path / "data"
    out_dir = tmp_path / "out"
    summary = scheduled.run_scheduled(
        data_dir,
        out_dir,
        as_of_ms=1_700_000_000_000,
        env={
            "RIFT_PRO_SCHEDULED_TRAIN": "1",
            "RAILWAY_SERVICE_ID": "svc-pro",
            "RAILWAY_ENVIRONMENT_ID": "env-prod",
        },
    )
    assert calls == [
        ("build", data_dir, out_dir / "lake"),
        ("publish", out_dir / "lake", out_dir),
    ]
    assert summary["games"] == 2
    assert summary["lakeGames"] == 2
    assert summary["throughMs"] == 1_700_000_000_000
    assert summary["teams"] == 2
    assert isinstance(summary["peakRssBytes"], int) and summary["peakRssBytes"] > 0


def test_other_entrypoints_still_require_colab(tmp_path: Path):
    env = {
        "PYTHONPATH": str(Path(__file__).resolve().parents[1]),
        "RIFT_PRO_SCHEDULED_TRAIN": "1",
        "RAILWAY_SERVICE_ID": "svc-pro",
        "RAILWAY_ENVIRONMENT_ID": "env-prod",
    }
    for module, args in (
        ("rift_ml.lake.pro", ["--data-dir", str(tmp_path), "--out-dir", str(tmp_path / "out")]),
        ("rift_ml.pro.publish", [str(tmp_path), str(tmp_path / "out")]),
    ):
        result = subprocess.run(
            [sys.executable, "-m", module, *args],
            env=env,
            capture_output=True,
            text=True,
        )
        assert result.returncode != 0
        assert "Google Colab" in result.stderr
