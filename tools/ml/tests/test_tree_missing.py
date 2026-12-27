"""Use hand-written LightGBM splits as a CPU oracle. No fitting required."""

import lightgbm as lgb
import numpy as np
import pytest
import torch

from rift_ml.world_model import train


def _stump(missing, default_left, threshold):
    width = 11 * train._N_FIELDS - train.IDX_TOTAL_GOLD
    decision = (missing << 2) | (int(default_left) << 1)
    tree = f"""Tree=0
num_leaves=2
num_cat=0
split_feature=0
split_gain=1
threshold={threshold}
decision_type={decision}
left_child=-1
right_child=-2
leaf_value=-1 2
leaf_weight=1 1
leaf_count=1 1
internal_value=0
internal_weight=2
internal_count=2
is_linear=0
shrinkage=1

"""
    return lgb.Booster(model_str=f"""tree
version=v4
num_class=1
num_tree_per_iteration=1
label_index=0
max_feature_idx={width - 1}
objective=regression
feature_names={' '.join(f'f{i}' for i in range(width))}
feature_infos={' '.join(['none'] * width)}
tree_sizes={len(tree)}

{tree}end of trees
""")


@pytest.mark.parametrize("missing", [0, 1, 2], ids=["None", "Zero", "NaN"])
@pytest.mark.parametrize("default_left, threshold", [(True, -0.5), (False, 0.1)])
def test_fast_tree_missing_values(missing, default_left, threshold):
    booster = _stump(missing, default_left, threshold)
    values = np.array([np.nan, 0, 1e-40, -1e-40, 1e-35, 2e-35, -1, 0.1, 1], np.float32)
    rows = np.zeros((len(values), booster.num_feature()), np.float32)
    rows[:, 0] = values
    expected = booster.predict(rows, raw_score=True, num_threads=1)
    player = torch.zeros(len(values), 10, train._N_PLAYER_DYN)
    player[:, 0, 0] = torch.from_numpy(values)
    player[:, 5, 0] = torch.from_numpy(values[::-1].copy())
    fast = train._FastTreeEval(booster, "cpu")
    blue, red = fast.predict_rows_both(torch.arange(len(values)), None, None, None, player, None)
    np.testing.assert_array_equal(blue, expected)
    np.testing.assert_array_equal(red, expected[::-1])
