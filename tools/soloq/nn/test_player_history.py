"""Past in-game performance uses completed games and global per-role scaling constants."""

import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import numpy as np

import player_history as ph
import testing


class PerformanceHistoryTest(unittest.TestCase):
    def setUp(self):
        self.directory = Path(self.enterContext(tempfile.TemporaryDirectory()))

    def archive(self, match_id, start, end, level, duration=60, **scope):
        minutes = max(duration, 60) / 60
        stats = {"kills": 4 * level - 2, "assists": 2, "deaths": 1,
                 "totalMinionsKilled": 2 * level * minutes, "neutralMinionsKilled": level * minutes,
                 "goldEarned": 4 * level * minutes, "totalDamageDealtToChampions": 5 * level * minutes,
                 "visionScore": 6 * level * minutes, "challenges": {"killParticipation": level / 5}}
        if level == 1:
            stats["challenges"].update(laningPhaseGoldExpAdvantage=7, maxCsAdvantageOnLaneOpponent=8)
        elif level == 4:
            stats["challenges"].update(laningPhaseGoldExpAdvantage=21, maxCsAdvantageOnLaneOpponent=24)
        elif level == 3:
            stats["challenges"].update(laningPhaseGoldExpAdvantage=None, maxCsAdvantageOnLaneOpponent=None)
        # A different role's large values must not change TOP's mean or spread.
        other = {"kills": 1000, "assists": 0, "deaths": 0, "totalMinionsKilled": 1000,
                 "neutralMinionsKilled": 1000, "goldEarned": 1000, "totalDamageDealtToChampions": 1000,
                 "visionScore": 1000}
        return testing.write_match_archive(self.directory / "archives", match_id, start, end, duration=duration,
                                           stats=[stats, *[other] * 9], **scope)

    def test_completed_games_use_role_z_scores_and_per_stat_shrinkage(self):
        self.archive("EUW1_first", 0, 100, 1, duration=120)
        self.archive("EUW1_overlap", 50, 400, 2)
        self.archive("EUW1_current", 100, 200, 3, duration=30)
        self.archive("NA1_boundary", 400, 500, 4, patch="16.24")
        self.archive("EUW1_embargo", 0, 50, 999, patch="16.24")
        self.archive("EUW1_queue", 0, 50, 999, queue=400)
        self.archive("EUW1_remake", 0, 50, 999, remake=True)
        self.archive("LA1_foreign", 0, 50, 999)
        out = self.directory / "performance.npz"
        # Exercise the flag and manifest through the CLI entry point, on fixtures only.
        with mock.patch("builtins.print"):
            self.assertEqual(ph.main(["--archives", str(self.directory / "archives"), "--out", str(out),
                                      "--workers", "1", "--performance"]), 0)
        manifest = json.loads(out.with_suffix(".json").read_text())
        self.assertTrue(manifest["performance"])
        self.assertEqual(manifest["matches"], 4)
        self.assertEqual(manifest["skipped"], {"embargoed": 1, "platform": 1, "queue": 1, "remake": 1})
        self.assertEqual(manifest["names"], list(ph.FEATURE_NAMES + ph.PERFORMANCE_NAMES))
        scaling = manifest["performanceScaling"]
        self.assertIn("Global per-role", scaling["scope"])
        self.assertIn("including future games", scaling["scope"])
        self.assertEqual(scaling["names"], list(ph.PERFORMANCE_NAMES))
        np.testing.assert_allclose(scaling["roles"]["TOP"]["mean"], [5, 7.5, 10, 12.5, 15, 14, .5, 16])
        expected_std = np.array([np.sqrt(5) * factor for factor in (1, 1.5, 2, 2.5, 3)] + [7, np.sqrt(.05), 8])
        np.testing.assert_allclose(scaling["roles"]["TOP"]["std"], expected_std + 1e-9)
        with np.load(out) as stored:
            self.assertEqual(stored["features"].shape, (4, 10, 14))
            self.assertTrue(np.isfinite(stored["features"]).all())
            np.testing.assert_array_equal(stored["features"][0, :, 6:], np.zeros((10, 8)))
            current = stored["features"][stored["match_id"] == "EUW1_current"][0, 0]
            # Only first has ended. Its first five stats and participation have z = -3/sqrt(5).
            z = -3 / np.sqrt(5)
            np.testing.assert_allclose(current[6:], np.array([z, z, z, z, z, -1, z, -1]) / 6)
            self.assertAlmostEqual(float(current[0]), np.log1p(1))
            boundary = stored["features"][stored["match_id"] == "NA1_boundary"][0, 0]
            # Three completed games, but only first supplies lane and CS advantages.
            np.testing.assert_allclose(boundary[6:], [z / 8] * 5 + [-1 / 6, z / 8, -1 / 6])
            self.assertAlmostEqual(float(boundary[0]), np.log1p(3))
            # No challenge observations in JUNGLE still produce finite zeros.
            np.testing.assert_array_equal(stored["features"][:, 1:, 11:], np.zeros((4, 9, 3)))
            extended_base = stored["features"][..., :6].copy()
        default = self.directory / "default.npz"
        ph.build([self.directory / "archives"], default, workers=1)
        with np.load(default) as stored:
            np.testing.assert_array_equal(stored["features"], extended_base)

    def test_clips_each_completed_game_before_averaging(self):
        # One outlier among thirty observations has |z| = sqrt(29), above the clip.
        players = [(f"player-{slot}", slot + 1, "TOP", False) for slot in range(10)]
        matches = [ph.Match(f"EUW1_{index}", "EUW1", "16.23", index * 100, index * 100 + 50, players,
                            np.full((10, 8), 0.0)) for index in range(3)]
        matches[0].performance[0] = [30, -30, 30, -30, 30, -30, 30, -30]
        scales = ph.performance_scales(matches)
        features = ph.history_arrays(matches, scales)["features"]
        signs = np.array([1, -1] * 4)
        np.testing.assert_allclose(features[1, 0, 6:], signs * 4 / 6)
        np.testing.assert_allclose(features[2, 0, 6:], signs * (4 - 1 / np.sqrt(29)) / 7)
        # The existing causal assertion also guards histories with performance enabled.
        with self.assertRaises(AssertionError):
            ph.History(last_end=1300, performance=ph.Performance()).features(1, "TOP", 1200)

    def test_past_games_use_their_own_role_after_a_role_change(self):
        players = [(f"player-{slot}", slot + 1, "TOP", False) for slot in range(10)]
        stats = np.full((10, 8), 100.0)
        stats[0] = 0
        first = ph.Match("EUW1_first", "EUW1", "16.23", 0, 100, players, stats)
        current_players = [("player-0", 1, "MIDDLE", False), *players[1:]]
        current = ph.Match("EUW1_current", "EUW1", "16.23", 100, 200, current_players, stats)
        matches = [first, current]
        scales = ph.performance_scales(matches)
        # TOP has one zero and eighteen hundreds. MIDDLE has only a zero.
        # The past TOP game has z = -sqrt(18), clipped to -4, even while playing MIDDLE.
        features = ph.history_arrays(matches, scales)["features"]
        np.testing.assert_allclose(features[1, 0, 6:], np.full(8, -4 / 6))


if __name__ == "__main__":
    unittest.main()
