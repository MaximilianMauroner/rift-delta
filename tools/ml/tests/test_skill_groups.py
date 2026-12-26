"""Rust flushes each batch but skips empty frame and event batches."""

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from rift_ml.choices import skills


def lake(path, missing):
    path.mkdir()
    (path / "championFull.json").write_text('{"data": {}}')
    ids = [f"EUW1_{i}" for i in range(256)]
    matches = [
        dict(match_id=mid, region="EUW1", patch="16.23", creation_ms=skills.MAX_CREATION_MS,
             player_ids=list(range(1, 11)), champions=list(range(1, 11)), roles=list(skills.ROLES) * 2,
             runes=[[1]] * 10, puuids=list(map(str, range(10))), blue_win=True)
        for mid in ids
    ]
    history = [
        dict(match_id=mid, player_slot=i, pregame_rank_observed=False, games=0, wins=0, champ_games=0,
             champ_wins=0, skill=0, skill_var=1, recent_wins=0, recent_games=0, session_games=0)
        for mid in ids for i in range(10)
    ]
    stats = dict(abilityPower=0, attackDamage=50, abilityHaste=0, healthMax=600)
    frames = [
        dict(match_id=mid, timestamp_ms=0, champion_stats=[stats] * 10,
             **{k: [1] * 10 for k in ("total_gold", "xp", "level", "cs", "kills", "deaths", "assists")})
        for mid in ids[missing:]
    ]
    events = [
        dict(match_id=mid, event_type="SKILL_LEVEL_UP", participant_id=1, timestamp_ms=i * 60000,
             raw_json=b'{"skillSlot":%d}' % slot)
        for mid in ids[missing:] for i, slot in enumerate([1, 2, 3, 1, 1])
    ]
    for name, rows, size in (("matches", matches, 128), ("history", history, 1280),
                             ("frames", frames, 128), ("events", events, 640)):
        pq.write_table(pa.Table.from_pylist(rows), path / f"{name}.parquet", row_group_size=size)
    return path


def test_shifted_timeline_groups(tmp_path):
    aligned = lake(tmp_path / "aligned", 0)
    shifted = lake(tmp_path / "shifted", 128)
    expected = skills.save_rows(aligned, aligned, aligned, 1, None)
    actual = skills.save_rows(shifted, shifted, shifted, 1, None)
    assert len(actual["match"]) == 256
    for key in expected:
        np.testing.assert_equal(actual[key], expected[key][256:])


def test_limited_run_without_decisions(tmp_path):
    shifted = lake(tmp_path / "shifted", 128)
    with pytest.raises(ValueError, match="No skill decisions"):
        skills.save_rows(shifted, shifted, shifted, 1, 1)
    assert not (shifted / "rows.npz").exists()
