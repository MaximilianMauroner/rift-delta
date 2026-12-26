"""Decision files stay trustworthy after damage, reruns and failures. No extractor build needed."""

import json
import subprocess
from pathlib import Path

import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from rift_ml.choices import extract as c3


def _write_shards(out, rows=3):
    root = c3.shards_dir(out)
    root.mkdir()
    pq.write_table(pa.table({"x": list(range(rows))}), root / "part-0.parquet")
    entry = {"role": 0, "kind": "shop", "slot": 0, "file": "part-0.parquet", "rows": rows}
    (root / "manifest.json").write_text(json.dumps([entry]))
    (root / "meta.json").write_text(json.dumps({"sourceRows": rows}))
    return root / "part-0.parquet"


def test_damaged_shards_are_rejected(tmp_path):
    out = tmp_path / "c3_decisions.parquet"
    part = _write_shards(out)
    assert c3.decision_count(out) == 3
    whole = part.read_bytes()
    part.write_bytes(whole[: len(whole) // 2])
    assert c3.read_shards(out) is None
    pq.write_table(pa.table({"x": [1]}), part)
    assert c3.read_shards(out) is None
    part.unlink()
    with pytest.raises(FileNotFoundError):
        c3.decision_count(out)


@pytest.mark.parametrize("sharded", [False, True])
@pytest.mark.parametrize("fails", [False, True])
def test_extraction_never_leaves_older_or_partial_output(tmp_path, monkeypatch, sharded, fails):
    out = tmp_path / "c3_decisions.parquet"
    out.write_bytes(b"older")
    _write_shards(out)
    monkeypatch.setattr(c3.native, "binary", lambda name: "rift-ml-choices")

    def run(args, check):
        assert not out.exists() and not c3.shards_dir(out).exists()
        if not sharded:
            Path(args[args.index("--out") + 1]).write_bytes(b"new")
        if fails:
            raise subprocess.CalledProcessError(1, args)

    monkeypatch.setattr(c3.subprocess, "run", run)
    if fails:
        with pytest.raises(subprocess.CalledProcessError):
            c3.extract_native("lake", "ddragon", out=out, catalog=tmp_path, sharded=sharded)
    else:
        c3.extract_native("lake", "ddragon", out=out, catalog=tmp_path, sharded=sharded)
    assert [p.read_bytes() for p in tmp_path.iterdir()] == ([] if sharded or fails else [b"new"])
