import itertools
import sys
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from causal_roles import PlayerKalmanTracker, RolePrior, mask_unobserved_residuals


class CausalRolesTest(unittest.TestCase):
    def _sample_prior(self) -> RolePrior:
        # 5 unambiguous role specialists + 1 flex pick (60: TOP/MID).
        counts = {
            10: np.array([100, 1, 1, 0, 0]),   # TOP
            20: np.array([1, 100, 0, 0, 0]),   # JUNGLE
            30: np.array([1, 0, 100, 0, 1]),   # MIDDLE
            40: np.array([0, 0, 0, 100, 2]),   # BOTTOM
            50: np.array([0, 0, 1, 2, 100]),   # UTILITY
            60: np.array([45, 0, 55, 0, 0]),   # FLEX TOP/MID
        }
        return RolePrior(counts, smoothing=0.5)

    def test_exact_permutation_invariance_all_120_orders(self):
        prior = self._sample_prior()
        team = [10, 20, 30, 40, 50]
        ref_assigned, ref_ent = prior.assign_team(team)
        np.testing.assert_array_equal(ref_assigned, np.array([10, 20, 30, 40, 50]))
        self.assertLess(ref_ent, 0.25)
        for perm in itertools.permutations(team):
            assigned, ent = prior.assign_team(list(perm))
            np.testing.assert_array_equal(assigned, ref_assigned)
            self.assertAlmostEqual(ent, ref_ent, places=12)

    def test_flex_pick_resolves_against_teammates_and_tie_is_order_invariant(self):
        prior = self._sample_prior()
        # With dedicated MID (30), flex (60) must be assigned to TOP.
        assigned, _ = prior.assign_team([50, 30, 60, 20, 40])
        np.testing.assert_array_equal(assigned, np.array([60, 20, 30, 40, 50]))
        # Unknown champions tie symmetrically -> canonical sort keeps output invariant to input order.
        a1, _ = prior.assign_team([901, 902, 903, 904, 905])
        a2, _ = prior.assign_team([905, 903, 901, 904, 902])
        np.testing.assert_array_equal(a1, a2)

    def test_fit_recovers_roles_from_training_matrix(self):
        rng = np.random.default_rng(11)
        rows = np.tile(np.array([1, 2, 3, 4, 5, 1, 2, 3, 4, 5]), (40, 1))
        prior = RolePrior.fit(rows)
        shuffled = np.concatenate([rng.permutation([1, 2, 3, 4, 5]), rng.permutation([1, 2, 3, 4, 5])])
        assigned, _ = prior.assign_draft(shuffled)
        np.testing.assert_array_equal(assigned, np.array([1, 2, 3, 4, 5, 1, 2, 3, 4, 5]))

    def test_mask_unobserved_residuals_avoids_one_sided_mean_shift(self):
        # Non-zero training mean mu=[2.0, 0.5] mimics has_history / winrate features.
        mu = np.array([2.0, 0.5])
        sd = np.array([0.8, 0.2])
        raw = np.zeros((2, 10, 2))
        raw[0, :5] = np.array([2.0, 0.5])  # Exactly average blue players -> 0 residual
        # Red players are unobserved (raw zeros).
        obs = np.zeros((2, 10), dtype=bool)
        obs[0, :5] = True
        masked = mask_unobserved_residuals(raw, obs, mu, sd)
        # Blue-minus-red contrast must be exactly 0.0 (not +2.5 sigma from unobserved red zeros!).
        contrast = masked[0, :5].sum(axis=0) - masked[0, 5:].sum(axis=0)
        np.testing.assert_allclose(contrast, np.zeros(2), atol=1e-12)
        # Completely unobserved draft produces exact zeros everywhere.
        np.testing.assert_array_equal(masked[1], np.zeros((10, 2)))

    def test_player_kalman_tracker_causality_and_antisymmetry(self):
        tracker = PlayerKalmanTracker()
        blue = [f"b{i}" for i in range(5)]
        red = [f"r{i}" for i in range(5)]
        self.assertEqual(tracker.predict_diff(blue, red), 0.0)
        tracker.update(blue, red, margin=1.5)
        d_ab = tracker.predict_diff(blue, red)
        d_ba = tracker.predict_diff(red, blue)
        self.assertGreater(d_ab, 0.0)
        self.assertAlmostEqual(d_ab, -d_ba, places=12)
        # Second game won by red shrinks blue's edge.
        tracker.update(blue, red, margin=-1.5)
        self.assertLess(abs(tracker.predict_diff(blue, red)), d_ab)


if __name__ == "__main__":
    unittest.main()
