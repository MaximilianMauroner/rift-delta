"""The columnar out-of-fold evaluation must equal the row-by-row original exactly."""

import hashlib

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from rift_ml.contracts.metrics import ece, log_loss
from rift_ml.pipeline import evaluate_oof

KEYS = ("champion_only", "with_history", "probability")


def reference(lake, path):
    matches = pq.read_table(lake / "matches.parquet")
    labels = dict(zip(matches["match_id"].to_pylist(), matches["blue_win"].to_pylist()))
    table = pq.read_table(path)
    ids = table["match_id"].to_pylist()
    y = np.array([labels[i] for i in ids])
    _, first = np.unique(ids, return_index=True)
    result = dict(sha256=hashlib.sha256(path.read_bytes()).hexdigest(), folds=len(set(table["fold"].to_pylist())))
    for key in KEYS:
        index = slice(None) if key == "probability" else first
        p = table[key].to_numpy()[index]
        result[key] = dict(n=len(p), logLoss=log_loss(y[index], p), ece=ece(y[index], p))
    return result


def write(tmp_path, ids, rng, games):
    pq.write_table(
        pa.table({"match_id": games, "blue_win": rng.random(len(games)) < 0.5}), tmp_path / "matches.parquet"
    )
    path = tmp_path / "oof.parquet"
    columns = {key: rng.random(len(ids)) for key in KEYS}
    pq.write_table(
        pa.table({"match_id": ids, "fold": rng.integers(0, 5, len(ids)), **columns}), path, row_group_size=997
    )
    return path


@pytest.mark.parametrize("shuffled", [False, True])
def test_matches_reference_exactly(tmp_path, shuffled):
    rng = np.random.default_rng(7)
    games = [f"{region}_{i}" for i in range(400) for region in ("KR", "EUW1")]
    rng.shuffle(games)
    # Leave some games unscored. Rows of a match differ, so its first row matters.
    ids = np.repeat(games[50:], rng.integers(1, 30, len(games) - 50))
    if shuffled:
        rng.shuffle(ids)
    path = write(tmp_path, ids.tolist(), rng, games)
    assert evaluate_oof(tmp_path, path) == reference(tmp_path, path)


def test_rejects_unknown_and_duplicate_matches(tmp_path):
    rng = np.random.default_rng(1)
    with pytest.raises(KeyError):
        evaluate_oof(tmp_path, write(tmp_path, ["a", "missing"], rng, ["a", "b"]))
    with pytest.raises(ValueError, match="Duplicate"):
        evaluate_oof(tmp_path, write(tmp_path, ["a"], rng, ["a", "a"]))
