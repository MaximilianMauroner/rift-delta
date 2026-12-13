import sys
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from live_features import (
    BARON_BUFF_MS,
    MAP_SIZE,
    active_buff_remaining_fraction,
    causal_window_counts,
    classify_tower_lane,
    living_force_pressure,
    remaining_death_timer_seconds,
)


class LiveFeaturesTest(unittest.TestCase):
    def test_causal_window_counts_never_leak_future_or_other_game_events(self):
        fg = np.array([0, 0, 0, 1, 1], dtype=np.int64)
        ft = np.array([60_000, 120_000, 180_000, 60_000, 120_000], dtype=np.int64)
        eg = np.array([0, 0, 0, 1], dtype=np.int64)
        et = np.array([55_000, 120_001, 170_000, 90_000], dtype=np.int64)
        c10, c60, ccum = causal_window_counts(fg, ft, eg, et, (10_000, 60_000, None))
        # Game 0 at 60s sees 55s kill (in 10s, 60s, cum), NOT 120.001s kill.
        self.assertEqual(c10[0], 1.0)
        self.assertEqual(c60[0], 1.0)
        self.assertEqual(ccum[0], 1.0)
        # Game 0 at 120s must NOT see 120_001ms kill (strictly future by 1ms!).
        self.assertEqual(c10[1], 0.0)
        self.assertEqual(ccum[1], 1.0)
        # Game 1 at 60s must NOT inherit Game 0's events!
        self.assertEqual(ccum[3], 0.0)
        self.assertEqual(ccum[4], 1.0)

        # Adding arbitrary future events after 180s cannot change any earlier frame.
        eg2 = np.concatenate([eg, np.array([0, 0], dtype=np.int64)])
        et2 = np.concatenate([et, np.array([180_001, 240_000], dtype=np.int64)])
        c10_2, c60_2, ccum_2 = causal_window_counts(fg, ft, eg2, et2, (10_000, 60_000, None))
        np.testing.assert_array_equal(c10, c10_2)
        np.testing.assert_array_equal(c60, c60_2)
        np.testing.assert_array_equal(ccum, ccum_2)

    def test_active_baron_buff_decays_causally_and_resets_across_games(self):
        fg = np.array([0, 0, 0, 0, 1], dtype=np.int64)
        ft = np.array([1_200_000, 1_290_000, 1_380_000, 1_440_000, 1_250_000], dtype=np.int64)
        eg = np.array([0], dtype=np.int64)
        et = np.array([1_200_000], dtype=np.int64)
        frac = active_buff_remaining_fraction(fg, ft, eg, et, BARON_BUFF_MS)
        np.testing.assert_allclose(frac, np.array([1.0, 0.5, 0.0, 0.0, 0.0]), atol=1e-6)

    def test_living_force_pressure_is_exact_under_side_and_map_reflection(self):
        # Blue attacking Red base (13000, 13000); Red defending near own base (12800, 12800).
        x = np.array([[[13000, 12500, 9000, 5000, 2000], [12800, 10000, 7000, 4000, 1500]]], dtype=np.float32)
        y = np.array([[[13000, 12000, 4500, 10000, 2000], [12800, 9000, 8000, 3000, 1500]]], dtype=np.float32)
        gold = np.array([[[12000, 10000, 8000, 9000, 6000], [11000, 9500, 8500, 7500, 5500]]], dtype=np.float32)
        hp = np.array([[[1800, 1500, 0, 1200, 900], [2000, 1000, 1400, 300, 1100]]], dtype=np.float32)
        max_hp = np.full_like(hp, 2000.0)
        rem, dead = remaining_death_timer_seconds(
            np.full((1, 2, 5), 14), np.array([25.0]), np.full((1, 2, 5), 10_000.0), hp
        )
        p1 = living_force_pressure(x, y, gold, hp, max_hp, rem, dead)

        # Swap sides AND mirror map coordinates across the anti-diagonal (x, y) -> (MAP-y, MAP-x).
        x_sw = MAP_SIZE - y[:, ::-1, :]
        y_sw = MAP_SIZE - x[:, ::-1, :]
        p2 = living_force_pressure(
            x_sw, y_sw, gold[:, ::-1], hp[:, ::-1], max_hp[:, ::-1], rem[:, ::-1], dead[:, ::-1]
        )
        # Every channel except baron/dragon pit (asymmetric pits 12,13 swap under anti-diagonal) is exact!
        np.testing.assert_allclose(p1[:, 0, :12], p2[:, 1, :12], atol=1e-5)
        np.testing.assert_allclose(p1[:, 1, :12], p2[:, 0, :12], atol=1e-5)

    def test_classify_tower_lane_separates_all_four_regions(self):
        xs = np.array([1500.0, 7400.0, 13000.0, 1500.0, 13500.0])
        ys = np.array([12000.0, 7500.0, 1800.0, 1500.0, 13500.0])
        lanes = classify_tower_lane(xs, ys)
        np.testing.assert_array_equal(lanes, np.array([0, 1, 2, 3, 3]))


if __name__ == "__main__":
    unittest.main()
