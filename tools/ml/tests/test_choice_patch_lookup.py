from types import SimpleNamespace

import numpy as np
import pytest

from rift_ml.choices.transfer import Entities
from rift_ml.choices.validation import _PackedEntityLookup


def test_patch_specific_actions_only_need_vectors_where_available():
    patches = ["16.20", "16.21"]
    entities = SimpleNamespace(kits={}, vectors={})
    for patch, item in zip(patches, (3001, 9999)):
        entities.kits[patch] = SimpleNamespace(champions={})
        entities.vectors[patch, "champion"] = {}
        entities.vectors[patch, "item"] = {item: np.full(6, item), 1001: np.ones(6)}
    entities.action = lambda *args: Entities._vector(entities, *args)
    options = [(3001,), (9999,), (1001,), (1001, 9999)]
    lookup = _PackedEntityLookup(entities, patches, "legendary", options)
    for pi, patch in enumerate(patches):
        for oi, option in enumerate(options):
            if all(item in entities.vectors[patch, "item"] for item in option):
                expected = entities.action(patch, "legendary", option)
            else:
                expected = np.zeros(6)
            np.testing.assert_array_equal(lookup.act_vecs[pi, oi], expected)
    for kind in ("runes", "spells"):
        tokens = _PackedEntityLookup(entities, patches, kind, [(4, 14)])
        np.testing.assert_array_equal(tokens.act_vecs[0, 0], entities.action(patches[0], kind, (4, 14)))
    with pytest.raises(ValueError, match="unavailable"):
        lookup.design({"patch_idx": np.array([0]), "action_idx": np.array([1])})
