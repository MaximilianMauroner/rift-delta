from types import SimpleNamespace

import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from rift_ml.choices import extract as c3


@pytest.mark.parametrize("frames,events", [
    ("BAC", "ABC"), ("ABC", "BAC"), ("ABC", "ABCA"), ("ABC", "AC"),
])
def test_stream_requires_order_but_allows_missing_groups(tmp_path, monkeypatch, frames, events):
    pq.write_table(pa.table({"match_id": [], "player_slot": [], "skill": []}),
                   tmp_path / "history.parquet")
    (tmp_path / "item.json").write_text('{"data":{}}')
    monkeypatch.setattr(c3, "_read_matches", lambda lake: [
        dict(match_id=mid, patch="16.24") for mid in "ABC"
    ])
    monkeypatch.setattr(c3, "load_kit_catalog", lambda *args: {})
    monkeypatch.setattr(c3, "resolve_ddragon_patch_dir", lambda *args: tmp_path)
    monkeypatch.setattr(c3, "patch_changes", lambda *args: {})
    monkeypatch.setattr(c3.pq, "ParquetFile", lambda path: SimpleNamespace(
        metadata=SimpleNamespace(num_rows=500001)))

    def groups(path, columns, **kwargs):
        for mid in frames if path.name == "frames.parquet" else events:
            yield mid, [{"id": [mid]}]

    monkeypatch.setattr(c3, "_iter_groups", groups)
    monkeypatch.setattr(c3, "extract_match", lambda m, fs, es, *args:
                        [(m["match_id"], fs[0]["id"] if fs else None, bool(es))])
    if events == "AC":
        assert c3.extract_python(tmp_path, tmp_path, workers=1)[0] == [
            ("A", "A", True), ("B", "B", False), ("C", "C", True),
        ]
    else:
        with pytest.raises(ValueError, match="order"):
            c3.extract_python(tmp_path, tmp_path, workers=1)
    assert c3._EXTRACT_CTX is None
