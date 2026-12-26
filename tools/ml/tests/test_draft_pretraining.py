"""Check the exact examples entering C1, stopping before any fit."""

from types import SimpleNamespace

import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from rift_ml import coach_train as coach
from rift_ml.draft.model import splits


@pytest.mark.parametrize("first", [0, 600])
def test_pretraining_precedes_draft_calibration(tmp_path, monkeypatch, first):
    matches = [dict(creation_ms=i * 10, end_ms=i * 10 + 5) for i in range(1000)]
    matches[639]["end_ms"] = 6400  # Completion exactly at the first calibration lobby.
    pq.write_table(pa.Table.from_pylist(matches), tmp_path / "matches.parquet")
    _, cal, test = splits(matches)
    assert cal[0] == 640 and test[0] == 800
    games = [SimpleNamespace(match=m) for m in matches[first:]]
    monkeypatch.setattr(coach, "read_games", lambda *_: games)
    monkeypatch.setattr(coach.entities, "catalog", lambda *_: {})
    monkeypatch.setattr(coach.torch, "set_num_threads", lambda _: None)

    class StopBeforeFit(Exception):
        pass

    def capture(rows, *args, **kwargs):
        raise StopBeforeFit(rows.table)

    monkeypatch.setattr(coach.entities, "pretrain", capture)

    def inputs(damage):
        rows = coach.entities.Examples.collect(
            dict(end_ms=m["end_ms"], patch="16.23", profile=[damage if 800 <= i < 840 else 0] * 10)
            for i, m in enumerate(matches) if i >= first
        )
        monkeypatch.setattr(coach.entities, "collect_examples", lambda _: rows)
        with pytest.raises(StopBeforeFit) as stopped:
            coach.train_world(tmp_path, tmp_path, tmp_path, tmp_path)
        return stopped.value.args[0]

    before = inputs(0)
    assert before.equals(inputs(1))
    assert before["end_ms"].to_pylist() == [m["end_ms"] for m in matches[first:639 if first else 600]]
