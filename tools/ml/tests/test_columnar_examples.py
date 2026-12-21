"""C1 examples retain exact player order, choices and float32 profiles."""

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from rift_ml import entities
from rift_ml.contracts.soloq_schema import FRAMES_SCHEMA, MATCHES_SCHEMA, ROLES


def _write(path, rows, schema):
    table = pa.Table.from_pylist(rows, schema=pa.schema([schema.field(k) for k in rows[0]]))
    pq.write_table(table, path, row_group_size=2)


def _match(i):
    return {
        "match_id": str(i),
        "end_ms": 1000 + i,
        "champions": list(range(i, i + 10)),
        "roles": list(ROLES) * 2,
        "patch": f"16.{20 + i}",
        "runes": [[i + j] * 6 for j in range(10)],
        "shards": [[j, 0, i] for j in range(10)],
        "spells": [[4, j] for j in range(10)],
        "blue_win": i % 2 == 0,
    }


def _frame(game, minute, value):
    return {
        "match_id": str(game),
        "minute": minute,
        "items": [
            [0, value, 2, 2, value, 0] if game != 2 and pos % 2 else [0] * 6
            for pos in range(10)
        ],
        "total_gold": [0] * 5 + [value, 1, 2, 3, 4],
        "cs": [value + p for p in range(10)],
        **{
            name: [0] + [value + i * pos for pos in range(1, 10)]
            for i, name in enumerate(entities.DAMAGE)
        },
    }


@pytest.mark.parametrize("batch_size", [1, 2, 3, 4, 7, 100])
def test_columnar_examples_match_reference_across_boundaries(tmp_path, batch_size):
    matches = [_match(i) for i in (2, 3, 1)]
    frames = [
        _frame(1, 5, 37),
        _frame(1, 15, 11),
        _frame(1, 0, 7),
        _frame(1, 5, 9),
        _frame(1, 15, 3),
        _frame(4, 1, 45),  # No eligible match.
        _frame(2, 0, 18),
        _frame(3, 30, 5),
        _frame(3, 20, 6),
    ]
    _write(tmp_path / "matches.parquet", matches, MATCHES_SCHEMA)
    _write(tmp_path / "frames.parquet", frames, FRAMES_SCHEMA)
    reference = entities.Examples.collect(entities.examples(tmp_path)).table
    for row in matches:
        row["blue_win"] = not row["blue_win"]
    _write(tmp_path / "matches.parquet", matches, MATCHES_SCHEMA)
    actual = entities.collect_examples(tmp_path, batch_size=batch_size).table
    assert actual.schema == reference.schema and len(actual) == 30
    assert actual.drop(["profile"]).equals(reference.drop(["profile"]))
    a, b = [t["profile"].combine_chunks().flatten().to_numpy() for t in (actual, reference)]
    np.testing.assert_array_equal(a.view(np.uint32), b.view(np.uint32))


def test_no_eligible_frames_is_an_empty_typed_table(tmp_path):
    _write(tmp_path / "matches.parquet", [_match(1)], MATCHES_SCHEMA)
    _write(tmp_path / "frames.parquet", [_frame(4, 0, 1)], FRAMES_SCHEMA)
    assert entities.collect_examples(tmp_path).table.equals(entities.Examples.collect([]).table)


def test_standalone_reader_excludes_ends_at_the_cutoff(tmp_path):
    matches = [_match(i) for i in (3, 1, 2)]
    frames = [_frame(i, 0, 4) for i in (2, 1, 3)]
    _write(tmp_path / "matches.parquet", matches, MATCHES_SCHEMA)
    _write(tmp_path / "frames.parquet", frames, FRAMES_SCHEMA)
    assert not len(entities.collect_examples(tmp_path, before_ms=1001))
    result = entities.collect_examples(tmp_path, before_ms=1002, batch_size=1)
    assert result.table["end_ms"].to_pylist() == [1001] * 10
    assert result.table["champion"].to_pylist() == list(range(1, 11))


def test_items_persist_across_games_and_move_between_slots():
    items = np.zeros((7, 10, 6), dtype=np.int32)
    items[:, 0, 0] = 7
    items[1:3, 0, 1] = 7
    items[2:4, 9, 2] = -(2**31)
    items[3, 9, 3] = 2**31 - 1
    items[4:, 9, 0] = 12
    items[5, 9, 0] = 0
    items[6, 9, 2] = 12
    items[6, 0, 3] = -1
    games = np.array([0, 0, 0, 1, 1, 1, 1])
    expected = [
        sorted(set(items[games == g, player].ravel().tolist()) - {0})
        for g in (0, 1)
        for player in range(10)
    ]
    assert entities._items_by_player(items, games, 20).to_pylist() == expected
