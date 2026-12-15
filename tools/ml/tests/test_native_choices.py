"""Exact parity between rift-ml-choices and the Python C3 extractor."""

import subprocess
from dataclasses import fields
from pathlib import Path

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
