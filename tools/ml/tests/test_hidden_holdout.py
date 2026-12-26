"""Inspect diagnostic inputs without running any fits."""

from types import SimpleNamespace

import numpy as np
import pytest
from rift_ml.choices import validation


@pytest.mark.parametrize("arrays", [False, True])
def test_hidden_champion_excludes_scored_matches(monkeypatch, arrays):
    champions = np.repeat(np.arange(1, 6), 4)
    matches = [f"game-{i}" for i in range(len(champions))]
    matches[4] = matches[0]
    actions = np.arange(len(champions))
    wins = actions % 2
    vectors = {
        ("p", "champion"): {c: np.ones(6) for c in champions},
        ("p", "item"): {i: np.full(6, i) for i in actions},
    }
    entities = SimpleNamespace(
        vectors=vectors,
        champion=lambda p, c: vectors[p, "champion"][c],
        action=lambda p, kind, a: vectors[p, "item"][a[0]],
    )
    monkeypatch.setattr(validation, "Entities", lambda *_: entities)
    inputs = []

    def spy(x, y, offsets, cells):
        inputs.append((set(x[:, 0].astype(int)), offsets))
        return np.zeros(x.shape[1]), 0

    monkeypatch.setattr(validation, "empirical_fit", spy)
    kits = {"p": SimpleNamespace(champions=champions, items=actions)}
    if arrays:
        validation.hidden_champion_ll_arrays(
            ["p"] * len(actions), champions, actions, wins, kits, matches=matches
        )
    else:
        rows = [SimpleNamespace(kind="legendary", patch="p", match=matches[i],
                                champion=champions[i], action=(i,), win=wins[i])
                for i in actions]
        validation.hidden_champion_ll(rows, kits)

    assert len(inputs) == 5
    for champion in set(champions):
        held = {matches[i] for i in actions if champions[i] == champion}
        expected = {i for i in actions if matches[i] not in held}
        offsets = [offset for train, offset in inputs if train == expected]
        assert len(offsets) == 1, f"wrong training rows for champion {champion}"
        p = wins[list(expected)].mean()
        np.testing.assert_allclose(offsets[0], np.log(p / (1 - p)))
