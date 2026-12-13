"""Chronological and safety checks for the shared choice forecast."""

import unittest

import numpy as np

from tools.serve.choice_extract import VISITS
from tools.serve.choice_model import ROW, compare
from tools.serve.choice_prior import fit_offsets, fit_prior, prediction
from tools.serve.choice_validation import (
    apply_change,
    completion_predictions,
    loss,
    shop_support,
)


class ChoicePriorTests(unittest.TestCase):
    def test_zero_effect_cannot_change_loss_at_extreme_probabilities(self):
        p = np.array([0, 0.00002, 0.1, 0.5, 0.99998, 1], dtype=np.float32)
        for label in (0, 1):
            np.testing.assert_allclose(
                loss(label, p), loss(label, apply_change(p, 0)), atol=1e-9
            )

    def test_connections_reverse_sign_and_uncertain_direct_effects_shrink(self):
        offsets = fit_offsets([("1", "2", 5, 1), ("2", "3", 5, 1)])
        self.assertAlmostEqual(offsets["1"], -offsets["3"])
        self.assertLess(offsets["1"], offsets["2"])
        low = {"estimatePp": 5, "variancePp2": 1}
        high = {"estimatePp": 5, "variancePp2": 100}
        self.assertGreater(
            prediction(low, [1], [3], offsets), prediction(high, [1], [3], offsets)
        )
        self.assertEqual(prediction(high, [1], [3], {}), 5 / 101)

    def test_later_results_do_not_affect_prior_and_patches_stay_separate(self):
        rows = np.zeros((200, 1), ROW)
        flat = rows.ravel()
        flat["champion"] = 98
        flat["player"] = np.arange(200)
        flat["pregame"] = 0.5
        flat["start"] = np.arange(200) % 2 + 1
        flat["patch"][100:] = 1
        flat["win"] = (flat["start"] == 2) ^ (flat["patch"] == 1)
        fit = np.arange(200) % 100 < 80
        offsets = fit_prior(rows, fit)
        flat["win"][~fit] ^= True
        self.assertEqual(fit_prior(rows, fit), offsets)
        self.assertGreater(offsets["0"]["startingItems"]["2"], 0)
        self.assertLess(offsets["1"]["startingItems"]["2"], 0)

    def test_strong_prior_alone_cannot_recommend_an_item(self):
        rows = np.zeros(60, ROW)
        rows["player"] = np.arange(60)
        rows["pregame"] = 0.5
        rows["win"][::2] = True
        choices = np.repeat([1, 2], [40, 20])
        result = compare(rows, choices, np.ones(60), [], offsets={"2": 10.0})
        self.assertGreater(result["alternatives"][0]["forecastPp"], 0)
        self.assertEqual(result["alternatives"][0]["confidenceTier"], "Descriptive")
        self.assertEqual(result["mostPlayed"], result["modelBest"])

    def test_transfer_never_reads_held_labels_or_future_items(self):
        x = np.zeros(200, ROW)
        x["minute"][:, 0] = 10
        x["prob"][:, 0] = 0.5
        x["items"][:, 0] = 2
        x["items"][::2, 0] = 1
        x["win"] = x["items"][:, 0] == 1
        assets = {"items": {"1": ["Boot", 1000], "2": ["Other", 3000]}, "boots": [1]}
        later = x.copy()
        p0, p1 = completion_predictions(x, later, assets)
        self.assertAlmostEqual(p0[0], p0[1])
        self.assertGreater(p1[0], p1[1])
        later["win"] ^= True
        later["items"][:, 1:] = 9
        np.testing.assert_array_equal(
            (p0, p1), completion_predictions(x, later, assets)
        )

    def test_wait_bound_counts_only_same_choice_and_patch(self):
        rows = np.zeros(12, ROW)
        rows["player"] = np.arange(12)
        rows["patch"][6:] = 1
        visits = np.zeros(12, VISITS)
        visits["row"] = np.arange(12)
        visits["item"] = [0, 1, 0, 1, 0, 2] * 2
        visits["cash"] = [500, 500, 800, 800, 1200, 1200] * 2
        catalog = {
            "items": {
                "1": ["A", 500, [], "component"],
                "2": ["B", 500, [], "component"],
            }
        }
        result = shop_support(rows, visits, {"a": catalog, "b": catalog}, ["a", "b"])
        self.assertEqual(result["waitMaxPlayersPerArm"], 1)
        self.assertEqual(result["waitMaxMatchedPairs"], 2)
