"""Decision files stay trustworthy after damage, reruns and failures. No extractor build needed."""

import json
import shutil
import subprocess
from pathlib import Path

import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from rift_ml.choices import extract as c3


def _extractor_output(root, run="run0", first=0, slots=(1, 2), rows=3):
    """What `rift-ml-choices --shards-dir` leaves behind, written with the same options.

    It turns statistics off, so a footer says nothing about the values in the file."""
    root.mkdir()
    entries = []
    for k, slot in enumerate(slots):
        values = list(range(first + 10 * k, first + 10 * k + rows))
        label = {c3.SHARD_LABEL: f"{run}|TOP|shop|{slot}"} if run else None
        pq.write_table(
            pa.table({"x": values}).replace_schema_metadata(label),
            root / f"part-{k}.parquet",
            compression="snappy",
            row_group_size=262144,
            write_statistics=False,
        )
        entries.append(
            {"role": "TOP", "kind": "shop", "slot": slot, "file": f"part-{k}.parquet", "rows": rows}
        )
    (root / "manifest.json").write_text(json.dumps(entries))
    (root / "meta.json").write_text(json.dumps({"sourceRows": rows * len(slots)}))


@pytest.fixture
def extract(tmp_path, monkeypatch):
    """Run `extract_native` with a stand-in for the extractor binary."""
    monkeypatch.setattr(c3.native, "binary", lambda name: "rift-ml-choices")
    out = tmp_path / "c3_decisions.parquet"

    def run(work, *, sharded=True):
        def binary(args, check):
            # Nothing older is readable while the extractor runs, and its own files are not yet.
            assert not out.exists() and not c3.shards_dir(out).exists()
            folder = Path(args[args.index("--shards-dir" if sharded else "--out") + 1])
            work(folder, *([args[args.index("--run-id") + 1]] if sharded else []))

        monkeypatch.setattr(c3.subprocess, "run", binary)
        return c3.extract_native("lake", "ddragon", out=out, catalog=tmp_path, sharded=sharded)

    return run


def _rejected(out, match):
    for read in (c3.read_shards, c3.decision_count):
        with pytest.raises(c3.DecisionFilesError, match=match):
            read(out)


def test_complete_set_is_readable(extract):
    out = extract(_extractor_output)
    root = c3.shards_dir(out)
    assert c3.read_shards(out) == {
        ("TOP", "shop", 1): (root / "part-0.parquet", 3),
        ("TOP", "shop", 2): (root / "part-1.parquet", 3),
    }
    assert c3.decision_count(out) == 6
    assert {p.name for p in root.iterdir()} == {"manifest.json", "part-0.parquet", "part-1.parquet"}


@pytest.mark.parametrize("stage", ["start", "middle", "afterLists", "badLists"])
def test_failed_sharded_run_leaves_nothing(extract, tmp_path, stage):
    extract(_extractor_output)

    def failing(root, run):
        if stage == "start":
            raise subprocess.CalledProcessError(1, "rift-ml-choices")
        _extractor_output(root, run, first=100)
        if stage == "middle":
            (root / "manifest.json").unlink()
            (root / "meta.json").unlink()
        if stage == "badLists":
            (root / "meta.json").write_text(json.dumps({"sourceRows": 7}))
            return
        raise subprocess.CalledProcessError(1, "rift-ml-choices")

    with pytest.raises((subprocess.CalledProcessError, c3.DecisionFilesError)):
        extract(failing)
    assert list(tmp_path.iterdir()) == []
    out = tmp_path / "c3_decisions.parquet"
    assert c3.read_shards(out) is None
    with pytest.raises(FileNotFoundError, match="missing"):
        c3.decision_count(out)


def test_killed_run_is_not_readable_and_the_next_one_replaces_it(extract, tmp_path):
    out = tmp_path / "c3_decisions.parquet"
    _extractor_output(tmp_path / (c3.shards_dir(out).name + ".partial"), first=100)
    assert c3.read_shards(out) is None
    extract(_extractor_output)
    assert c3.decision_count(out) == 6 and list(tmp_path.iterdir()) == [c3.shards_dir(out)]


def test_doubled_shard_is_rejected(extract):
    out = extract(_extractor_output)
    root = c3.shards_dir(out)
    shutil.copyfile(root / "part-0.parquet", root / "part-1.parquet")
    _rejected(out, "part-1.parquet is not the file")

    extract(_extractor_output)
    manifest = root / "manifest.json"
    whole = json.loads(manifest.read_text())
    first, second = whole["files"]
    for files in ([first, dict(first, slot=2)], [first, dict(second, slot=1)], [first, first]):
        manifest.write_text(json.dumps(dict(whole, files=files)))
        _rejected(out, "listed twice")


def test_shard_from_another_run_is_rejected(extract, tmp_path):
    out = extract(_extractor_output)
    own = c3.shards_dir(out) / "part-1.parquet"
    other = tmp_path / "other"
    _extractor_output(other, run="f" * 32, first=1)
    foreign = other / "part-1.parquet"
    # Same group, rows, size and footer, apart from the run: only the values differ.
    assert foreign.stat().st_size == own.stat().st_size
    mine, theirs = pq.read_metadata(own), pq.read_metadata(foreign)
    assert mine.num_rows == theirs.num_rows and not mine.row_group(0).column(0).is_stats_set
    assert pq.read_table(own) != pq.read_table(foreign)
    shutil.copyfile(foreign, own)
    _rejected(out, "part-1.parquet is not the file")


def test_extractor_that_does_not_name_the_run_is_refused(extract, tmp_path):
    with pytest.raises(c3.DecisionFilesError, match="not the file"):
        extract(lambda root, run: _extractor_output(root, run=None))
    assert list(tmp_path.iterdir()) == []


def test_damaged_or_older_shards_are_rejected(extract):
    out = extract(_extractor_output)
    root = c3.shards_dir(out)
    part = root / "part-0.parquet"
    whole = part.read_bytes()
    for damaged in (whole[: len(whole) // 2], whole[:3], b""):
        part.write_bytes(damaged)
        _rejected(out, "part-0")
    part.unlink()
    _rejected(out, "part-0")
    part.write_bytes(whole)
    assert c3.decision_count(out) == 6
    (root / "manifest.json").unlink()
    _rejected(out, "manifest.json")
    shutil.rmtree(root)
    _extractor_output(root)
    _rejected(out, "older format")


@pytest.mark.parametrize("fails", [False, True])
def test_combined_run_replaces_shards_and_publishes_only_on_success(extract, tmp_path, fails):
    extract(_extractor_output)

    def combined(partial):
        partial.write_bytes(b"new")
        if fails:
            raise subprocess.CalledProcessError(1, "rift-ml-choices")

    if fails:
        with pytest.raises(subprocess.CalledProcessError):
            extract(combined, sharded=False)
    else:
        extract(combined, sharded=False)
    assert [p.read_bytes() for p in tmp_path.iterdir()] == ([] if fails else [b"new"])
