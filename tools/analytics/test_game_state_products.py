"""Properties of the game-state product estimators that the published numbers depend on.

Run with: python3 -m unittest discover -s tools/analytics -p "test_*.py"
"""

import unittest
from types import SimpleNamespace

import numpy as np

import game_state_products as gsp
import state_frames as sf


class ChampionCurveTest(unittest.TestCase):
    def test_flat_shift_gives_no_shape_even_when_late_minutes_are_thin(self):
        """A constant log-odds shift must read as a flat curve. A per-knot ridge toward 50% pulls
        thin late knots harder and fakes a rising curve for a losing champion (+0.34 pp here)."""
        games = 200
        win = np.arange(games) % 20 < 7  # exactly 35% winners in every block of 20 games
        length = np.where(np.arange(games) // 20 >= 8, 40, 16 + (np.arange(games) // 20) * 2)
        minute = np.concatenate([np.arange(2, n) for n in length]).astype(np.float64)
        game = np.concatenate([np.full(n - 2, g) for g, n in enumerate(length)])
        y = win[game].astype(np.float64)
        v = np.full(len(minute), 0.5)  # the state carries no signal, so the true curve is 35% throughout
        beta, replicates = gsp.fit_champion_curve(minute, v, y, game, np.random.default_rng(1), replicates=400)
        self.assertLess(abs(gsp.shape_of(beta)[0]), 0.001)
        self.assertAlmostEqual(float(sf.sigmoid(beta[0])), 0.35, delta=0.01)
        boot = gsp.shape_of(replicates)
        self.assertLess(np.quantile(boot, 0.025), 0)
        self.assertGreater(np.quantile(boot, 0.975), 0)

    def test_effective_players_and_unknowns(self):
        distinct, effective, top = gsp.effective_players(["a"] * 8 + ["b", "c"])
        self.assertEqual(distinct, 3)
        self.assertAlmostEqual(effective, 100 / 66)
        self.assertAlmostEqual(top, 0.8)
        self.assertEqual(gsp.effective_players(["", ""])[0], 2)

    def test_benjamini_hochberg_matches_the_step_up_rule(self):
        q = gsp.benjamini_hochberg(np.array([0.01, 0.04, 0.03, 0.2]))
        np.testing.assert_allclose(q, [0.04, 0.16 / 3, 0.16 / 3, 0.2], rtol=1e-12)


class ObjectiveTakesTest(unittest.TestCase):
    def frames(self, objectives, blue_win=1):
        frame_ms = np.array([120_000, 180_000, 240_000], dtype=np.int64)
        return SimpleNamespace(
            match_list=np.array([0]), span={0: (0, 3)}, frame_ms=frame_ms, value=np.array([0.5, 0.6, 0.7]),
            context=lambda match: {"objectives": objectives, "blueWin": blue_win},
        )

    def test_objective_on_a_frame_timestamp_counts_after_that_frame(self):
        takes = gsp.objective_takes(self.frames([{"kind": "dragon", "team": 100, "timestampMs": 180_000}]))
        self.assertEqual(len(takes), 1)
        self.assertAlmostEqual(takes[0]["before"], 0.5)
        self.assertAlmostEqual(takes[0]["delta"], 0.1)

    def test_game_ending_take_uses_the_result(self):
        takes = gsp.objective_takes(self.frames([{"kind": "nexus_turret", "team": 200, "timestampMs": 250_000}], blue_win=0))
        self.assertTrue(takes[0]["ended"])
        self.assertAlmostEqual(takes[0]["before"], 0.3)
        self.assertAlmostEqual(takes[0]["delta"], 0.7)

    def test_same_kind_trade_is_flagged_and_not_solo(self):
        takes = gsp.objective_takes(self.frames([
            {"kind": "voidgrub", "team": 100, "timestampMs": 130_000},
            {"kind": "voidgrub", "team": 200, "timestampMs": 150_000},
        ]))
        self.assertEqual([take["traded"] for take in takes], [True, True])
        self.assertEqual([take["solo"] for take in takes], [False, False])
        self.assertEqual([take["contested"] for take in takes], [False, False])


class CalibratorSideTest(unittest.TestCase):
    def test_side_term_survives_and_sides_sum_to_one(self):
        calibrator = {"degree": 0, "intercept": [-0.1], "slope": [1.0], "minuteShift": 15.0, "minuteScale": 10.0,
                      "minuteMin": 2.0, "minuteMax": 35.0}
        minute = np.array([10.0, 20.0])
        blue = sf.apply_calibrator(calibrator, np.array([0.5, 0.8]), minute, True)
        red = sf.apply_calibrator(calibrator, np.array([0.5, 0.2]), minute, False)
        self.assertLess(blue[0], 0.49)
        np.testing.assert_allclose(blue + red, 1.0, atol=1e-12)

    def test_minutes_past_the_calibration_range_use_the_edge_value(self):
        """A cubic side term fit to a thin tail must not extrapolate: blue at 50 min equals blue at the edge."""
        rng = np.random.default_rng(3)
        minute = np.concatenate([rng.integers(2, 31, 4000), rng.integers(31, 45, 60)]).astype(np.float64)
        y = (rng.random(len(minute)) < np.where(minute > 38, 0.9, 0.48)).astype(np.float64)
        calibrator = sf.fit_calibrator(np.full(len(minute), 0.5), minute, y, degree=3)
        self.assertLess(calibrator["minuteMax"], 38)
        edge, late = sf.apply_calibrator(calibrator, np.array([0.5, 0.5]), np.array([calibrator["minuteMax"], 50.0]))
        self.assertAlmostEqual(edge, late, places=12)
        self.assertLess(abs(late - 0.48), 0.05)


if __name__ == "__main__":
    unittest.main()
