"""Verify that a disconnected timing stream leaves only matching private records."""

import json
import os
from copy import deepcopy
from pathlib import Path

import pytest


@pytest.fixture
def capture(monkeypatch):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[1] / "bench"))
    import capture_fit
    import train_check

    original, = json.loads(train_check.DEFAULT.read_bytes())["coach"]
    return capture_fit, original


def record(module, report, boot="first"):
    stage = {k: v for k, v in report.items() if k not in ("totalSec", "peakRssKiB")}
    marker = dict(inputs=dict(boot=boot), timings=module.fingerprint(stage), start=15)
    return json.dumps([report, marker]).encode() + b"\n"


def test_capture_tolerates_rename_gap_and_delivers_final_pair(capture, tmp_path, monkeypatch, capsys):
    module, final = capture
    first = {"product": "coach", "stages": final["stages"][:1]}
    marker = tmp_path / ".continuity.json"
    timing = tmp_path / "timings.json"
    marker.write_bytes(module.encoded(json.loads(record(module, first))[1]))
    timing.write_bytes(module.encoded(first))
    complete = json.loads(record(module, final))[1]
    writes = iter([
        lambda: None,  # no new checkpoint
        lambda: timing.write_bytes(module.encoded(final)),  # stale marker
        lambda: marker.write_bytes(module.encoded(complete)),
    ])
    monkeypatch.setattr(module.time, "sleep", lambda _: next(writes)())
    module.emit(tmp_path, os.getpid())
    lines = capsys.readouterr().out.encode().splitlines(keepends=True)
    assert len(lines) == 2
    out = tmp_path / "results"
    module.save(lines, out)
    assert (out / "0001/timings.json").read_bytes() == module.encoded(first)
    assert (out / "0002/timings.json").read_bytes() == timing.read_bytes()
    assert (out / "0002/.continuity.json").read_bytes() == marker.read_bytes()
    assert not (out.stat().st_mode & 0o077)
    with pytest.raises(FileExistsError):
        module.save(lines, out)


@pytest.mark.parametrize("failure", ["disconnect", "truncated", "boot", "digest", "stage",
                                     "shard", "browser", "final"])
def test_capture_keeps_prior_record_and_rejects_bad_successor(capture, tmp_path, failure):
    module, final = capture
    first = {"product": "coach", "stages": final["stages"][:1], "choiceShards": {"a": "b"}}
    out = tmp_path / "saved"
    broken = deepcopy(first)
    if failure == "stage":
        broken["stages"][0]["wallSec"] = 1
    elif failure == "shard":
        broken["choiceShards"].clear()
    elif failure in ("browser", "final"):
        broken = dict(final, choiceShards=first["choiceShards"])
        if failure == "browser":
            broken["browser"]["render"] = "invalid"
        else:
            broken.pop("peakRssKiB")
    second = record(module, broken, boot="new" if failure == "boot" else "first")
    if failure == "digest":
        report, marker = json.loads(second)
        second = json.dumps([report, dict(marker, timings="f" * 64)]).encode() + b"\n"
    if failure == "truncated":
        second = second[:-24]
    rows = [record(module, first)] + ([] if failure == "disconnect" else [second])
    expected = {"disconnect": SystemExit, "truncated": ValueError}.get(failure, AssertionError)
    with pytest.raises(expected):
        module.save(rows, out)
    assert [p.name for p in out.iterdir()] == ["0001"]
    assert json.loads((out / "0001/timings.json").read_bytes()) == first
