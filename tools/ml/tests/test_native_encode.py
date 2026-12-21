"""Parity of rift-ml-encode, the columnar reader and the legacy `read_games`."""

import json
import os
import subprocess
from pathlib import Path

import numpy as np
import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq
import pytest
from rift_ml import native
from rift_ml.world_model import features as F
from rift_ml.world_model import games_io

ROOT = (
    Path(subprocess.check_output(["git", "rev-parse", "--git-common-dir"], text=True).strip())
    .resolve()
    .parent
)
ARTIFACTS = ROOT / ".agents/artifacts"
SMOKE = Path(os.getenv("RIFT_SMOKE_DIR", ARTIFACTS / "ml-lake-smoke"))
V2 = ARTIFACTS / "models-v2/work/soloq"
V2_CATALOG = ARTIFACTS / "models-v2/c1_entities/embeddings.npz"
CATALOG = ARTIFACTS / "models-full/c1_entities/embeddings.npz"
LEGACY_PRIOR = ARTIFACTS / "models-v2/c2_world/metadata.json"
BINARY = native.binary("ml-encode")

pytestmark = [
    pytest.mark.skipif(BINARY is None, reason="rift-ml-encode is not built"),
    pytest.mark.skipif(not CATALOG.exists(), reason="no retained C1 catalog"),
]


@pytest.fixture(scope="module")
def data():
    with np.load(CATALOG) as archive:
        return dict(archive)


def assert_same(expected, actual, label):
    assert [g.match for g in expected] == [g.match for g in actual], label
    assert [g.frame_idx for g in expected] == [g.frame_idx for g in actual], label
    worst = 0.0
    for a, b in zip(expected, actual):
        assert isinstance(b.x, np.ndarray) and b.x.dtype == np.float32
        assert a.x.shape == b.x.shape, label
        assert np.allclose(a.x, b.x, atol=1e-5, equal_nan=True), label
        diff = np.abs(a.x.astype(np.float64) - b.x)
        worst = max(worst, float(np.nanmax(diff, initial=0.0)))
        np.testing.assert_array_equal(a.x.view(np.uint32), np.asarray(b.x).view(np.uint32))
    print(f"{label}: {len(expected)} games, max abs diff {worst}")
    return worst


def slice_lake(source, out, n_matches):
    """Copy the first `n_matches` matches (frames file order) of a lake."""
    out.mkdir(parents=True, exist_ok=True)
    ids = []
    for batch in pq.ParquetFile(source / "frames.parquet").iter_batches(columns=["match_id"]):
        for m in pc.unique(batch["match_id"]).to_pylist():
            if m not in ids:
                ids.append(m)
        if len(ids) > n_matches:
            break
    keep = pa.array(ids[:n_matches])
    for name in ("matches", "frames", "history"):
        pf = pq.ParquetFile(source / f"{name}.parquet")
        with pq.ParquetWriter(out / f"{name}.parquet", pf.schema_arrow) as writer:
            for rg in range(pf.metadata.num_row_groups):
                t = pf.read_row_group(rg)
                t = t.filter(pc.is_in(t["match_id"], value_set=keep))
                if t.num_rows:
                    writer.write_table(t, row_group_size=2048)
    return out


@pytest.fixture(scope="module")
def v2_slice(tmp_path_factory):
    if not V2.exists():
        pytest.skip("models-v2 lake not retained")
    return slice_lake(V2, tmp_path_factory.mktemp("v2slice"), 600)


@pytest.mark.parametrize("lake", ["smoke", "v2"])
def test_backends_match_legacy(lake, data, request, tmp_path):
    # A missing optional v2 corpus must not skip the independent smoke control.
    # The smoke catalog can cover only recent patches. The retained v2 slice
    # starts on earlier patches and must use its own embeddings when present.
    if lake == "v2" and V2_CATALOG.is_file():
        with np.load(V2_CATALOG) as archive:
            data = dict(archive)
    lake = SMOKE if lake == "smoke" else request.getfixturevalue("v2_slice")
    assert not F.unknown_patches(lake, data)
    legacy = F._read_games_legacy(lake, data)
    assert legacy and len({g.match["match_id"] for g in legacy}) == len(legacy)
    assert_same(legacy, games_io.read_games_columnar(lake, data), f"columnar {lake.name}")
    assert_same(legacy, games_io.read_games_native(lake, data, threads=3), f"native {lake.name}")

    out = games_io.materialize_games(lake, data, tmp_path / "enc", threads=2)
    header = json.loads((out / "games_x.json").read_text())
    assert header["n_fields"] == len(F.FIELDS) and header["fields"] == F.FIELDS
    index = pq.read_table(out / "games_index.parquet")
    assert index["n_features"].to_pylist() == [len(F.FIELDS)] * len(legacy)
    for mmap in (True, False):
        loaded = F.load_games(out, mmap=mmap)
        assert_same(legacy, loaded, f"load_games mmap={mmap}")
    readonly = games_io.load_games(out, read_only=True)
    assert_same(legacy, readonly, "read-only encoded input")
    assert readonly[0].x.mode == "r" and not readonly[0].x.flags.writeable
    with pytest.raises(ValueError):
        readonly[0].x[:] = 7
    with pytest.raises(ValueError, match="read_only"):
        games_io.load_games(out, writable=True, read_only=True)
    with pytest.raises(ValueError, match="read_only"):
        games_io.load_games(out, mmap=False, read_only=True)
    # Copy-on-write: in-place edits (assign_roles) never reach the file.
    loaded = F.load_games(out)
    before = np.fromfile(out / "games_x.f32", np.float32)[: loaded[0].x.size].copy()
    loaded[0].x[:] = 7
    np.testing.assert_array_equal(np.fromfile(out / "games_x.f32", np.float32)[: before.size], before)


def test_read_games_dispatch(data, monkeypatch):
    # This exercises automatic selection even when the calling benchmark
    # forces its native backend for the timed run.
    monkeypatch.delenv("RIFT_ML_READ_GAMES", raising=False)
    calls = []
    real = games_io.read_games_native
    monkeypatch.setattr(games_io, "read_games_native", lambda *a, **k: calls.append(1) or real(*a, **k))
    native_games = F.read_games(SMOKE, data)
    assert calls == [1]
    monkeypatch.setenv("RIFT_ML_NATIVE", "0")
    assert_same(native_games, F.read_games(SMOKE, data), "dispatch without native")
    assert calls == [1]
    monkeypatch.setenv("RIFT_ML_READ_GAMES", "native")
    with pytest.raises(FileNotFoundError, match="rift-ml-encode"):
        F.read_games(SMOKE, data)


@pytest.mark.parametrize("kind", ["legacy", "daily"])
def test_role_prior_parity(kind, data, tmp_path):
    base = F._read_games_legacy(SMOKE, data)
    if kind == "legacy":
        if not LEGACY_PRIOR.exists():
            pytest.skip("no legacy prior checkpoint")
        prior = json.loads(LEGACY_PRIOR.read_text())["role_prior"]
        assert "format" not in prior
    else:
        prior = json.loads(json.dumps(F.fit_role_prior(base[: len(base) // 2])))
    for game in base:
        F.assign_roles(game, prior)
    out = games_io.materialize_games(SMOKE, data, tmp_path / kind, prior=prior)
    assert_same(base, F.load_games(out), f"prior {kind}")


def write_lake(source, out, frames=None, history=None, matches=None, n=6):
    """Small editable lake from the first `n` smoke matches."""
    sliced = slice_lake(source, out, n)
    for name, edit in (("frames", frames), ("history", history), ("matches", matches)):
        if edit is not None:
            pq.write_table(edit(pq.read_table(sliced / f"{name}.parquet")), sliced / f"{name}.parquet")
    return sliced


def _swap_frames(t):
    rows = t.to_pylist()
    rows[1], rows[2] = rows[2], rows[1]
    return pa.Table.from_pylist(rows, schema=t.schema)


def _future_history(t):
    rows = t.to_pylist()
    for r in rows:
        r["games"], r["last_end_ms"] = 3, 10**15
    return pa.Table.from_pylist(rows, schema=t.schema)


def _absent_champion(t):
    rows = t.to_pylist()
    rows[-1]["champions"] = [999999] * 10
    return pa.Table.from_pylist(rows, schema=t.schema)


def _split_match(t):
    rows = t.to_pylist()
    first = rows[0]["match_id"]
    assert any(r["match_id"] != first for r in rows)
    rows.append(dict(rows[0], frame_idx=10**6, is_terminal_partial=False))
    return pa.Table.from_pylist(rows, schema=t.schema)


def _null_inhibitor(t):
    rows = t.to_pylist()
    rows[3]["inhibitor_respawn_s"] = [[None, 0.0, 0.0], [0.0, 0.0, 0.0]]
    rows[4]["turrets_remaining"] = [[None, 1, 1], [1, 1, 1]]
    return pa.Table.from_pylist(rows, schema=t.schema)


@pytest.mark.parametrize(
    "edit,kind,expected",
    [
        ({"frames": _swap_frames}, ValueError, "Unordered frames"),
        ({"history": _future_history}, ValueError, "Future history"),
        ({"matches": _absent_champion}, ValueError, "Champion absent on patch"),
        ({"frames": _split_match}, ValueError, "Expected contiguous matches"),
        ({"frames": _null_inhibitor}, TypeError, None),
    ],
)
def test_errors_match_legacy(edit, kind, expected, data, tmp_path):
    lake = write_lake(SMOKE, tmp_path / "lake", **edit)
    for reader in (F._read_games_legacy, games_io.read_games_columnar, games_io.read_games_native):
        with pytest.raises(kind) as info:
            reader(lake, data)
        if expected:
            assert str(info.value) == expected, reader.__name__


def test_nulls_that_become_nan_match_legacy(data, tmp_path):
    def frames(t):
        rows = t.to_pylist()
        rows[0]["turrets_remaining"] = [[None, 1, 1], [1, 1, 1]]
        rows[1]["respawn_s"] = [None, float("nan"), float("inf")] + [0.0] * 7
        rows[2]["champion_stats"] = [None] + rows[2]["champion_stats"][1:]
        rows[3]["dragon_count"] = [None, 2]
        rows[4]["is_terminal_partial"] = True
        return pa.Table.from_pylist(rows, schema=t.schema)

    def history(t):
        rows = t.to_pylist()
        rows[0]["skill"] = None
        rows[1]["pregame_rank_observed"] = None
        rows[2]["player_slot"] = -1
        return pa.Table.from_pylist(rows, schema=t.schema)

    lake = write_lake(SMOKE, tmp_path / "lake", frames=frames, history=history)
    legacy = F._read_games_legacy(lake, data)
    assert any(np.isnan(g.x).any() for g in legacy)
    assert_same(legacy, games_io.read_games_columnar(lake, data), "columnar nulls")
    assert_same(legacy, games_io.read_games_native(lake, data), "native nulls")
