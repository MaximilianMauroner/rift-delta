"""Exact parity between rift-ml-choices and the Python C3 extractor."""

import json
import subprocess
from dataclasses import fields
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq
import pytest
from rift_ml import native
from rift_ml.choices import extract as c3

pytestmark = pytest.mark.skipif(
    native.binary("ml-choices") is None, reason="rift-ml-choices is not built"
)

ROOT = (
    Path(subprocess.check_output(["git", "rev-parse", "--git-common-dir"], text=True).strip())
    .resolve()
    .parent
)
DDRAGON = ROOT / "data/raw/ddragon"
ARTIFACTS = ROOT / ".agents/artifacts"
SMOKE = ARTIFACTS / "ml-lake-smoke"
V2 = ARTIFACTS / "models-v2/work"


def _need(*paths):
    for p in paths:
        if not p.exists():
            pytest.skip(f"{p} unavailable")


def _first_difference(expected, actual):
    for i, (a, b) in enumerate(zip(expected, actual)):
        if a != b:
            diff = {
                f.name: (getattr(a, f.name), getattr(b, f.name))
                for f in fields(c3.Decision)
                if getattr(a, f.name) != getattr(b, f.name)
            }
            return i, diff
    return None


def assert_parity(lake, oof, tmp_path):
    expected, kits = c3.extract_python(lake, DDRAGON, oof, workers=3)
    out = c3.extract_native(lake, DDRAGON, oof, out=tmp_path / "c3_decisions.parquet", threads=3)
    actual = c3.load_decisions(out)
    assert len(actual) == len(expected)
    assert _first_difference(expected, actual) is None
    assert actual == expected
    assert all(not h.history for r in actual for h in r.history)
    rows, native_kits = c3.extract(lake, DDRAGON, oof, decisions=out)
    assert rows == expected and set(native_kits) == set(kits)
    return expected


def _slice(src, dst, match_ids):
    dst.mkdir()
    value_set = pa.array(match_ids, type=pa.string())
    for name in ("matches", "frames", "events", "history"):
        source = pq.ParquetFile(src / f"{name}.parquet")
        with pq.ParquetWriter(dst / f"{name}.parquet", source.schema_arrow) as writer:
            for batch in source.iter_batches(batch_size=65536):
                batch = batch.filter(pc.is_in(batch.column("match_id"), value_set=value_set))
                if batch.num_rows:
                    writer.write_batch(batch)


def test_smoke_lake_parity(tmp_path):
    _need(SMOKE, DDRAGON)
    rows = assert_parity(SMOKE, None, tmp_path)
    assert {r.kind for r in rows} >= {"spells", "runes", "start", "shop", "legendary", "component"}
    assert any(r.history for r in rows)


def test_shards_hold_the_combined_rows_in_order(tmp_path, monkeypatch):
    _need(SMOKE, DDRAGON)
    monkeypatch.setattr(c3.uuid, "uuid4", lambda: SimpleNamespace(hex="run1"))
    out = tmp_path / "c3_decisions.parquet"
    combined = pq.read_table(c3.extract_native(SMOKE, DDRAGON, out=out, threads=3))
    # A sharded run replaces the combined file, and thread count does not change any byte.
    files = []
    for threads in (1, 3):
        c3.extract_native(SMOKE, DDRAGON, out=out, threads=threads, sharded=True)
        assert not out.exists() and c3.decision_count(out) == len(combined)
        files.append({p.name: p.read_bytes() for p in c3.shards_dir(out).iterdir()})
    assert files[0] == files[1]
    for (role, kind, slot), (file, rows) in c3.read_shards(out).items():
        mask = pc.and_(
            pc.and_(pc.equal(combined["role"], role), pc.equal(combined["kind"], kind)),
            pc.equal(combined["slot"], slot),
        )
        expected = combined.filter(mask)
        assert len(expected) == rows and pq.read_table(file).equals(expected)


def test_new_and_resumed_shards_match_in_memory_fit(tmp_path, monkeypatch):
    """Keep the original rows and weights through a partially completed, parallel fit."""
    _need(SMOKE, DDRAGON)
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[1] / "bench"))
    from coach_fit import ChoiceProgress
    from rift_ml.choices.serve import fit_choices, fit_choices_parquet

    source = c3.extract_native(SMOKE, DDRAGON, out=tmp_path / "source.parquet", threads=1)
    # Keep several groups so that multiprocessing runs before and after the interruption.
    table = pq.read_table(source)
    table = table.filter(pc.is_in(table["kind"], value_set=pa.array(["spells", "start", "legendary"])))
    path = tmp_path / "decisions.parquet"
    pq.write_table(table, path, row_group_size=317)
    rows, kits = c3.extract(SMOKE, DDRAGON, decisions=path)
    groups = {(r.role, r.kind, r.slot) for r in rows}
    assert len(groups) > 6 and any(r.history for r in rows)
    monkeypatch.setenv("RIFT_ML_WORKERS", "1")
    expected = fit_choices(rows, kits)

    def interrupt():
        if len(clock.report["choiceShards"]) == 2:
            raise InterruptedError

    clock = SimpleNamespace(args=SimpleNamespace(work=tmp_path), report={}, save=interrupt)
    monkeypatch.setenv("RIFT_ML_WORKERS", "2")
    with pytest.raises(InterruptedError):
        fit_choices_parquet(path, kits, progress=ChoiceProgress(clock))
    partial = dict(clock.report["choiceShards"])
    assert len(partial) == 2
    clock.save = lambda: None
    for _ in range(2):
        actual = fit_choices_parquet(path, kits, progress=ChoiceProgress(clock))
        assert json.loads(json.dumps(actual.cells, allow_nan=False)) == json.loads(
            json.dumps(expected.cells, allow_nan=False)
        )
        assert actual.arrays.keys() == expected.arrays.keys()
        for key in actual.arrays:
            np.testing.assert_array_equal(actual.arrays[key], expected.arrays[key])
        assert len(clock.report["choiceShards"]) == len(groups)
        assert partial.items() <= clock.report["choiceShards"].items()
    progress = ChoiceProgress(clock)
    key = next(iter(groups))
    manifest = progress.root / progress.key(key) / "manifest.json"
    manifest.write_bytes(manifest.read_bytes() + b"\n")
    with pytest.raises(AssertionError):
        progress.load(key)


def test_wave_fixture_parity_with_offsets(tmp_path):
    """The single-match lake and synthetic C2 series from test_c3_choices.test_wave_inputs."""
    _need(SMOKE, DDRAGON)
    mid = next(pq.ParquetFile(SMOKE / "matches.parquet").iter_batches(1)).to_pylist()[0]["match_id"]
    lake = tmp_path / "lake"
    _slice(SMOKE, lake, [mid])
    oof = tmp_path / "oof_c2.parquet"
    pq.write_table(
        pa.table(
            {
                "match_id": [mid, mid],
                "frame_idx": [0, 1],
                "with_history": [0.6, 0.6],
                "probability": [0.3, 0.8],
            }
        ),
        oof,
    )
    rows = assert_parity(lake, oof, tmp_path)
    assert any(r.z0 for r in rows)


def test_shard_of_another_extraction_is_refused(tmp_path):
    """Two runs of the real extractor over one match write the same bytes but for the run ID."""
    _need(SMOKE, DDRAGON)
    mid = next(pq.ParquetFile(SMOKE / "matches.parquet").iter_batches(1)).to_pylist()[0]["match_id"]
    lake = tmp_path / "lake"
    _slice(SMOKE, lake, [mid])
    first, second = (
        c3.extract_native(lake, DDRAGON, out=tmp_path / name, threads=1, sharded=True)
        for name in ("a.parquet", "b.parquet")
    )
    shards, others = c3.read_shards(first), c3.read_shards(second)
    assert shards.keys() == others.keys() and len(shards) > 1
    key = next(iter(shards))
    own, foreign = shards[key][0], others[key][0]
    assert pq.read_table(own).equals(pq.read_table(foreign))
    assert own.stat().st_size == foreign.stat().st_size
    own.write_bytes(foreign.read_bytes())
    with pytest.raises(c3.DecisionFilesError, match="not the file"):
        c3.read_shards(first)


def test_invalid_probability_fails_like_python(tmp_path):
    _need(SMOKE, DDRAGON)
    mid = next(pq.ParquetFile(SMOKE / "matches.parquet").iter_batches(1)).to_pylist()[0]["match_id"]
    lake = tmp_path / "lake"
    _slice(SMOKE, lake, [mid])
    oof = tmp_path / "oof_c2.parquet"
    pq.write_table(
        pa.table({"match_id": [mid], "frame_idx": [0], "with_history": [1.0], "probability": [0.5]}),
        oof,
    )
    with pytest.raises(ValueError, match="Invalid C2 probability"):
        c3.extract_python(lake, DDRAGON, oof, workers=1)
    with pytest.raises(subprocess.CalledProcessError):
        c3.extract_native(lake, DDRAGON, oof, out=tmp_path / "out.parquet", threads=1)


def test_retained_soloq_slice_parity(tmp_path):
    """600 held-out matches from models-v2: >500k events, so Python takes its streaming path."""
    lake, oof = V2 / "soloq", V2 / "oof_c2.parquet"
    _need(lake, oof, DDRAGON)
    held_out = set(pq.read_table(oof, columns=["match_id"]).column(0).to_pylist())
    order = pq.read_table(lake / "matches.parquet", columns=["match_id"]).column(0).to_pylist()
    wanted = [m for m in order if m in held_out][:600]
    # Keep a few matches outside the C2 slice to check the selection.
    wanted_lake = wanted + [m for m in order if m not in held_out][:20]
    sliced = tmp_path / "soloq"
    _slice(lake, sliced, wanted_lake)
    assert pq.ParquetFile(sliced / "events.parquet").metadata.num_rows > 500_000
    rows = assert_parity(sliced, oof, tmp_path)
    assert {r.match for r in rows} <= set(wanted)
    assert any(r.z0 for r in rows)
