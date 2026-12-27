"""Row counts and shard discovery for decisions written without a combined file."""

import json

import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from rift_ml.choices.extract import (
    DecisionFilesError,
    SHARD_LABEL,
    _seal_shards,
    decision_count,
    read_shards,
    shards_dir,
)


def _write(path, counts, *, total=None, meta=True, seal=True):
    root = shards_dir(path)
    root.mkdir()
    entries = []
    for k, (key, rows) in enumerate(counts.items()):
        name = f"part-{k}.parquet"
        label = "|".join(map(str, ("run1", *key)))
        table = pa.table({"slot": [key[2]] * rows}).replace_schema_metadata({SHARD_LABEL: label})
        pq.write_table(table, root / name)
        entries.append(dict(zip(("role", "kind", "slot"), key)) | {"file": name, "rows": rows})
    (root / "manifest.json").write_text(json.dumps(entries))
    if meta:
        total = sum(counts.values()) if total is None else total
        (root / "meta.json").write_text(json.dumps({"sourceRows": total}))
    if seal:
        _seal_shards(root, "run1")
    return root


COUNTS = {("TOP", "legendary", 1): 3, ("MIDDLE", "shop", 2): 4}


def test_shards_alone_provide_files_and_count(tmp_path):
    path = tmp_path / "c3_decisions.parquet"
    root = _write(path, COUNTS)
    assert read_shards(path) == {
        key: (root / f"part-{k}.parquet", rows) for k, (key, rows) in enumerate(COUNTS.items())
    }
    assert decision_count(path) == 7


def test_incomplete_shards_are_rejected(tmp_path):
    # Files the extractor wrote but nobody sealed, including every set from before the manifest.
    for name, options in {"noMeta": {"meta": False}, "old": {}}.items():
        path = tmp_path / name
        _write(path, COUNTS, seal=False, **options)
        for read in (read_shards, decision_count):
            with pytest.raises(DecisionFilesError, match="Extract the decisions again"):
                read(path)
    with pytest.raises(DecisionFilesError, match="rows are missing"):
        _write(tmp_path / "short", COUNTS, total=8)
    path = tmp_path / "lost"
    (_write(path, COUNTS) / "part-1.parquet").unlink()
    with pytest.raises(DecisionFilesError, match="part-1"):
        read_shards(path)


def test_combined_file_still_counts_without_shards(tmp_path):
    path = tmp_path / "c3_decisions.parquet"
    pq.write_table(pa.table({"slot": [1] * 5}), path)
    assert read_shards(path) is None and decision_count(path) == 5


def test_reject_ambiguous_decisions_even_with_equal_row_counts(tmp_path):
    from rift_ml.specialists import _load_legendary_slot1_arrays

    def table(item):
        row = dict(match="test", player="fixture", champion=1, role="TOP", patch="16.24",
                   win=True, kind="legendary", slot=1, action=[item], ts=1, available_gold=1,
                   inventory_gold=0, component_gold=0, inventory=[1], kills=0, plates=0,
                   monsters=0, lead=0, damage="magic", enemy=[0] * 3, ally=[0] * 3, z0=0, skill=0)
        return pa.Table.from_pylist([row])

    pq.write_table(pa.table({"match_id": ["test"]}), tmp_path / "matches.parquet")
    path = tmp_path / "decisions.parquet"
    root = _write(path, {("TOP", "legendary", 1): 1}, seal=False)
    label = {SHARD_LABEL: b"run1|TOP|legendary|1"}
    pq.write_table(table(1001).replace_schema_metadata(label), root / "part-0.parquet")
    _seal_shards(root, "run1")
    assert _load_legendary_slot1_arrays(path, tmp_path)["action0"].tolist() == [1001]
    pq.write_table(table(2002), path)
    for read in (read_shards, decision_count, lambda p: _load_legendary_slot1_arrays(p, tmp_path)):
        with pytest.raises(DecisionFilesError) as error:
            read(path)
        message = str(error.value)
        assert f"Remove {path} " in message and f"remove {root} " in message
