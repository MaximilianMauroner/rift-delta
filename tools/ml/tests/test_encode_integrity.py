"""Small synthetic C2 inputs. No retained catalogs or model fits."""

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from rift_ml import native
from rift_ml.contracts.soloq_schema import SCHEMAS
from rift_ml.world_model import features as F, games_io
from rift_ml.world_model.train import _PackedGames


def _empty(t):
    if pa.types.is_fixed_size_list(t):
        return [_empty(t.value_type)] * t.list_size
    if pa.types.is_struct(t):
        return {field.name: _empty(field.type) for field in t}
    if pa.types.is_boolean(t):
        return False
    return "" if pa.types.is_string(t) else 0


@pytest.fixture
def lake(tmp_path):
    if native.binary("ml-encode") is None:
        pytest.skip("build rift-ml-encode first")
    root = tmp_path / "lake"
    root.mkdir()

    def write(name, rows):
        schema = SCHEMAS[name]
        base = {field.name: _empty(field.type) for field in schema}
        base["match_id"] = "fixture"
        pq.write_table(pa.Table.from_pylist([base | row for row in rows], schema=schema), root / f"{name}.parquet")

    players = [f"p{i}" for i in range(10)]
    write("matches", [dict(patch="16.1", creation_ms=1000, end_ms=121000, blue_win=True,
                           champions=list(range(1, 11)), puuids=players)])
    write("history", [dict(player_slot=i, puuid=p) for i, p in enumerate(players)])
    write("frames", [dict(frame_idx=1, timestamp_ms=60000, items=[[1, 0, 0, 0, 0, 0]] * 10)])
    return root


def catalog(champ=11, item=2):
    return dict(
        patches=np.array(["16.0", "16.1"]),
        champions_ids=np.arange(champ), champions_raw=np.ones((2, champ, 1)),
        items_ids=np.arange(item), items_raw=np.zeros((2, item, F.LEGENDARY + 1)),
    )


@pytest.mark.parametrize("column", [2, 3])
def test_python_packed_id_limit(column):
    x = np.zeros((2, 10, len(F.FIELDS)), np.float32)
    game = F.Game({"blue_win": True}, [1], x)
    x[:, 0, column] = 32767
    assert _PackedGames([game]).reconstruct_game_x(0)[0, 0, column] == 32767
    x[:, 0, column] = 33000
    with pytest.raises(ValueError, match="packed .*ID"):
        _PackedGames([game])


@pytest.mark.parametrize("kind", ["champ", "item"])
def test_native_packed_id_limit(lake, tmp_path, kind):
    data = catalog(**{kind: 32999})
    flat = games_io.materialize_games(lake, data, tmp_path / "flat", threads=1)
    assert games_io.load_games(flat)[0].x[-1, 0, 2 if kind == "champ" else 3] == 33000
    with pytest.raises(ValueError, match="packed .*ID"):
        games_io.materialize_games(lake, data, tmp_path / "packed", packed=True, threads=1)


@pytest.mark.parametrize("packed", [False, True])
def test_interrupted_replacement_is_not_readable(lake, tmp_path, packed):
    out = games_io.materialize_games(lake, catalog(), tmp_path / "out", threads=1, packed=packed)
    load = games_io.load_packed_index if packed else games_io.load_games
    # A single-file Parquet dataset still reads as the old index, but the
    # encoder cannot rename a regular file over it. Fail after replacing data.
    index = out / "games_index.parquet"
    old = index.rename(out / "old.parquet")
    index.mkdir()
    old.rename(index / "part.parquet")
    assert load(out)
    tensor = out / ("packed_champ.i16" if packed else "games_x.f32")
    before = tensor.read_bytes()
    with pytest.raises(RuntimeError, match="directory"):
        games_io.materialize_games(lake, catalog(champ=12), out, threads=1, packed=packed)
    assert tensor.read_bytes() != before
    with pytest.raises(FileNotFoundError, match="games_x.json"):
        load(out)
    # A later clean retry must publish a usable generation.
    (index / "part.parquet").unlink()
    index.rmdir()
    games_io.materialize_games(lake, catalog(champ=12), out, threads=1, packed=packed)
    assert load(out)


@pytest.mark.parametrize("packed", [False, True])
def test_optional_terminal_partial(lake, tmp_path, packed):
    path = lake / "frames.parquet"
    frame = pq.read_table(path)
    data = catalog()
    expected, = games_io.read_games_columnar(lake, data)
    # A true flag still filters the final partial frame in pass one.
    partial = frame.set_column(1, "frame_idx", pa.array([2], pa.int32()))
    partial = partial.set_column(frame.schema.get_field_index("is_terminal_partial"),
                                 "is_terminal_partial", pa.array([True]))
    for name, frames in (("flagged", pa.concat_tables([frame, partial])),
                         ("absent", frame.drop(["is_terminal_partial"]))):
        pq.write_table(frames, path)
        out = games_io.materialize_games(lake, data, tmp_path / name, threads=1, packed=packed)
        if packed:
            games, lengths, offsets, _ = games_io.load_packed_index(out)
            actual = _PackedGames.from_packed_dir(out, games, lengths, offsets).reconstruct_game_x(0)
        else:
            games = games_io.load_games(out, read_only=True)
            actual = games[0].x
        assert games[0].frame_idx == expected.frame_idx == [1]
        np.testing.assert_array_equal(actual.view(np.uint32), expected.x.view(np.uint32))
