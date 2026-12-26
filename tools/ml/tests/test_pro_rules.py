"""Pro tables built under other rules must be refused, not mixed with new scores."""

import pyarrow.parquet as pq
import pytest
from rift_ml.lake import pro
from rift_ml.pro import state_space


def test_only_tables_of_the_current_rules_are_read(tmp_path, monkeypatch):
    empty = pro.PRO_GAMES_SCHEMA.empty_table()
    monkeypatch.setattr(pro, "read_games", lambda root: empty.select(pro.OE_COLUMNS))
    monkeypatch.setattr(pro, "metadata", lambda root: ({}, {}, {}))
    assert pro.build(tmp_path, tmp_path / "lake") == {"pro_games": 0, "pro_series": 0}
    assert state_space.read_games(tmp_path / "lake") == []

    path = tmp_path / "lake/pro_games.parquet"
    for metadata, found in ((None, "none"), ({pro.RULES_KEY: "1"}, "1")):
        pq.write_table(empty.replace_schema_metadata(metadata), path)
        with pytest.raises(ValueError, match=f"Pro rules {found}, .*Rebuild"):
            state_space.read_games(tmp_path / "lake")
