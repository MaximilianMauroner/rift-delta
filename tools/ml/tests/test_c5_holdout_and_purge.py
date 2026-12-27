"""Stop at the C5 fit boundary. No model or retained match is needed."""

import hashlib
import json

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from rift_ml import specialists


def _probe(tmp_path, monkeypatch, *, count=100, first=50, overlap=None, sentinel=0,
           arrow=True, metadata=True, missing=None):
    roles = list("ABCDE")
    matches = [
        dict(match_id=f"m{i}", creation_ms=i * 100, end_ms=i * 100 + 50,
             duration_s=60, patch="16.24", champions=list(range(10)), roles=roles * 2)
        for i in range(count)
    ]
    holdout = [m["match_id"] for m in matches[first + int(0.9 * (count - first)):]]
    if overlap is not None:
        matches[overlap]["end_ms"] = matches[count - (len(holdout) + 1) // 2]["creation_ms"] + 1
    world = tmp_path / "c2_world"
    world.mkdir(exist_ok=True)
    receipt = dict(count=len(holdout), sha256=hashlib.sha256(json.dumps(holdout).encode()).hexdigest())
    (world / "metadata.json").write_text(json.dumps({"holdout": receipt} if metadata else {}))
    (tmp_path / "item.json").write_text('{"data":{}}')
    mids = [m["match_id"] for m in matches[first:] if m["match_id"] != missing]
    oof = tmp_path / "oof.parquet"
    pq.write_table(pa.table(dict(match_id=mids, with_history=[0.6] * len(mids))), oof)
    requested, replayed, grid = [], [], []

    def stats(lake, eligible, replay_mids):
        requested.extend(replay_mids)
        rows = {mid: (dict(match_id=mid), [], [], []) for mid in replay_mids}
        return ({}, roles, *[np.zeros((len(eligible), 10)) for _ in range(7)], rows)

    def replay(runtime, data, rows, store):
        mid = rows[0]["match_id"]
        replayed.append(mid)
        amount = sentinel if mid == f"m{overlap}" else 0.01
        return None, dict(timelineCurve=[dict(blueProb=0.5)], boundaries={},
                          economy=[dict(participant_id=1, before=0, after=amount)])

    class StopBeforeFit(Exception):
        pass

    def stop(x_train, y_train, x_cal, y_cal, samples):
        grid.extend(samples)
        raise StopBeforeFit

    monkeypatch.setattr(specialists, "_stream_rating_stats", stats)
    monkeypatch.setattr(specialists.Runtime, "load", lambda *a, **k: object())
    monkeypatch.setattr(specialists, "resolve_ddragon_patch_dir", lambda *args: tmp_path)
    monkeypatch.setattr(specialists, "replay", replay)
    monkeypatch.setattr(specialists.Ratings, "fit_arrays", stop)
    with pytest.raises(StopBeforeFit):
        specialists.ratings(tmp_path, tmp_path, tmp_path, oof,
                            pa.Table.from_pylist(matches) if arrow else matches, {})
    return requested, replayed, grid


@pytest.mark.parametrize("arrow", [False, True])
def test_sparse_timelines_use_exact_world_holdout(tmp_path, monkeypatch, arrow):
    requested, replayed, grid = _probe(tmp_path, monkeypatch, arrow=arrow)
    assert requested == replayed == [f"m{i}" for i in range(95, 100)]
    assert len(grid) == 20


@pytest.mark.parametrize("options", [dict(metadata=False), dict(missing="m97")])
def test_reject_unverifiable_world_holdout(tmp_path, monkeypatch, options):
    message = "c2_world.*predates.*holdout.*retrain.*Colab" if "metadata" in options else "holdout"
    with pytest.raises(ValueError, match=message):
        _probe(tmp_path, monkeypatch, **options)


def test_purge_before_sampling_impact_grid(tmp_path, monkeypatch):
    def run(sentinel):
        return _probe(tmp_path, monkeypatch, count=300, first=0, overlap=270, sentinel=sentinel)
    requested, replayed, grid = run(0.1)
    assert grid == run(0.9)[2]
    assert requested == replayed == [f"m{i}" for i in (*range(271, 283), *range(285, 297))]
