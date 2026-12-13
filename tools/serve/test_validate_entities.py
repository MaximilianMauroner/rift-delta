import unittest

import numpy as np

from tools.serve.validate_entities import split, token_losses


class EntityValidationTests(unittest.TestCase):
    def test_purge_entire_hidden_games_and_overlapping_boundaries(self):
        starts = np.arange(100) * 100
        ends = starts + 10
        champions = np.ones((100, 10), int)
        champions[1, 9] = 81
        champions[2, 0] = 145
        champions[3, 5] = 804
        _, _, inner, outer = split(starts, ends, champions)
        ends[4] = inner
        ends[90] = outer
        fit, test, inner, outer = split(starts, ends, champions)
        self.assertFalse(fit[1:5].any())
        self.assertFalse(test[90])
        self.assertTrue(fit.any() and test.any())
        self.assertLess(ends[fit].max(), starts[test].min())
        self.assertLess(ends[test].max(), outer)

    def test_affinity_rewards_aligned_choices_and_counts_unseen_targets(self):
        training = np.array([[1, 0], [1, 2], [2, 0]])
        held = np.array([[1, 0], [2, 0], [99, 1]])
        table = np.array([[0, 0], [1, 0], [-1, 0]])
        loss = token_losses(training, held, np.array([1, 1, 99]), table, table)
        self.assertLess(loss[0, 1], loss[0, 0])
        self.assertGreater(loss[1, 1], loss[1, 0])
        self.assertAlmostEqual(loss[2, 1], loss[2, 0])
        self.assertEqual(loss[2, 2], 0.5)
