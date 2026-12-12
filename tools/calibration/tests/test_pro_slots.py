import sys
import unittest
from itertools import product
from math import comb, factorial, prod
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from pro_slots import series, slots


class ProSlotsTest(unittest.TestCase):
    def test_only_the_first_slot_uses_the_opener(self):
        later = np.array([.2, .5, .8])
        opener = 1 - later
        p = slots(opener, later, 4)
        self.assertEqual(p.shape, (3, 7))
        np.testing.assert_array_equal(p[:, 0], opener)
        np.testing.assert_array_equal(p[:, 1], later)
        np.testing.assert_array_equal(p[:, 1:], slots(later, later, 4)[:, 1:])
        np.testing.assert_array_equal(slots(opener, later, None), np.column_stack([opener] + [later] * 6))
        self.assertEqual(slots([], [], 4).shape, (0, 7))

    def test_reach_averages_over_all_possible_scores_and_formats(self):
        # Under Beta(3, 1), a score w-l has mass proportional to C(w+l, w) B(w+3, l+1).
        p = slots([.1], [.75], 4)[0]
        for played in range(2, 7):
            reached = won = 0
            for target, prior in [(2, .70), (3, .29), (4, .01)]:
                for wins in range(played + 1):
                    losses = played - wins
                    if max(wins, losses) >= target:
                        continue
                    mass = prior * comb(played, wins) * factorial(wins + 2) * factorial(losses)
                    reached += mass
                    won += mass * (wins + 3) / (played + 4)
            self.assertAlmostEqual(p[played], won / reached)

    def test_symmetry_and_strength_limits(self):
        later = np.array([0., .1, .5, .67, 1.])
        for strength in (1e-12, .5, 20, 1e15, None):
            p = slots(later, later, strength)
            np.testing.assert_allclose(p + slots(1 - later, 1 - later, strength), 1.)
            np.testing.assert_allclose(p[[0, 2, 4]], np.repeat(later[[0, 2, 4], None], 7, axis=1))
        np.testing.assert_allclose(slots(later, later, 1e15), slots(later, later, None))
        np.testing.assert_allclose(slots([.9], [.8], 1e-12)[0], [.9, .8, .8, .8, .5, .5, .5])

    def test_constant_games_match_the_binomial_tail(self):
        for best_of in (1, 3, 5, 7):
            for p in (0., .25, .5, .9, 1.):
                expected = sum(comb(best_of, w) * p**w * (1 - p)**(best_of - w)
                               for w in range(best_of // 2 + 1, best_of + 1))
                self.assertAlmostEqual(series(np.full(7, p), best_of), expected)

    def test_series_matches_independent_outcome_enumeration(self):
        p = np.array([.6, .2, .35, .9, .78, .01, .11])
        for best_of in (1, 3, 5, 7):
            expected = sum(prod(q if win else 1 - q for q, win in zip(p, outcomes))
                           for outcomes in product([0, 1], repeat=best_of) if sum(outcomes) > best_of // 2)
            self.assertAlmostEqual(series(p, best_of), expected)
            self.assertAlmostEqual(series(1 - p, best_of), 1 - expected)

    def test_invalid_inputs(self):
        for strength in (0, -1, np.inf, np.nan):
            with self.assertRaises(ValueError):
                slots([.5], [.5], strength)
        for opener, later in [([.2], []), ([[.5]], [[.5]]), ([-.1], [.5]), ([.2], [np.nan])]:
            with self.assertRaises(ValueError):
                slots(opener, later, None)
        for p, best_of in [([.5] * 7, 2), ([.5] * 3, 3), ([1.1] * 7, 7)]:
            with self.assertRaises(ValueError):
                series(p, best_of)
