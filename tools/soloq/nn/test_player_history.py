"""Past in-game performance uses strictly causal completed games and leak-free per-role scaling."""

import io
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
        self.assertFalse(manifest["performanceDetail"])
        self.assertEqual(manifest["matches"], 4)
        self.assertEqual(manifest["skipped"], {"embargoed": 1, "platform": 1, "queue": 1, "remake": 1})
        self.assertEqual(manifest["names"], list(ph.FEATURE_NAMES + ph.PERFORMANCE_NAMES))
        scaling = manifest["performanceScaling"]
        self.assertEqual(scaling["mode"], "online_causal")
        self.assertIn("Strictly causal", scaling["scope"])
        self.assertNotIn("including future games", scaling["scope"])
        self.assertEqual(scaling["names"], list(ph.PERFORMANCE_NAMES))
        with np.load(out) as stored:
            self.assertEqual(stored["features"].shape, (4, 10, 14))
            self.assertTrue(np.isfinite(stored["features"]).all())
            np.testing.assert_array_equal(stored["features"][0, :, 6:], np.zeros((10, 8)))
            current = stored["features"][stored["match_id"] == "EUW1_current"][0, 0]
            # Only EUW1_first (1 TOP observation) has ended before EUW1_current: single-sample
            # variance is unidentifiable so online causal z-score is neutral 0.0 (no future leakage!).
            np.testing.assert_allclose(current[6:], np.zeros(8), atol=1e-7)
            self.assertAlmostEqual(float(current[0]), np.log1p(1))
            boundary = stored["features"][stored["match_id"] == "NA1_boundary"][0, 0]
            # Three completed games before NA1_boundary (first, current, overlap): strictly finite & non-zero.
            self.assertAlmostEqual(float(boundary[0]), np.log1p(3))
            self.assertTrue(np.any(boundary[6:11] != 0.0))
            # No challenge observations in JUNGLE still produce finite zeros.
            np.testing.assert_array_equal(stored["features"][:, 1:, 11:], np.zeros((4, 9, 3)))
            extended_base = stored["features"][..., :6].copy()
            performance_arrays = {name: stored[name].copy() for name in stored.files}
        default = self.directory / "default.npz"
        default_manifest = ph.build([self.directory / "archives"], default, workers=1)
        self.assertFalse(default_manifest["performanceDetail"])
        self.assertEqual(default_manifest["sha256"], "a8fabf8c531019b6bae524a78d18ce43317b04cfd6ff95d7f9975449cc335609")
        with np.load(default) as stored:
            np.testing.assert_array_equal(stored["features"], extended_base)
        detail = self.directory / "detail.npz"
        with mock.patch("builtins.print"):
            self.assertEqual(ph.main(["--archives", str(self.directory / "archives"), "--out", str(detail),
                                      "--workers", "1", "--performance", "--performance-detail"]), 0)
        detail_manifest = json.loads(detail.with_suffix(".json").read_text())
        self.assertTrue(detail_manifest["performanceDetail"])
        self.assertEqual(detail_manifest["performanceDetailScaling"],
                         {"decay": 0.8, "recentShrinkage": 2, "championShrinkage": 3})
        for key in ("matches", "skipped", "counts", "performanceScaling"):
            self.assertEqual(detail_manifest[key], manifest[key])
        names = [*ph.FEATURE_NAMES, *ph.PERFORMANCE_NAMES,
                 *[f"recent:{name}" for name in ph.PERFORMANCE_NAMES],
                 *[f"champion:{name}" for name in ph.PERFORMANCE_NAMES]]
        self.assertEqual(detail_manifest["names"], names)
        with np.load(detail) as stored:
            self.assertEqual(stored["features"].shape, (4, 10, 30))
            self.assertTrue(np.isfinite(stored["features"]).all())
            np.testing.assert_array_equal(stored["names"], names)
            np.testing.assert_array_equal(stored["features"][..., :14], performance_arrays["features"])
            for key in ("match_id", "champion"):
                np.testing.assert_array_equal(stored[key], performance_arrays[key])
            np.testing.assert_array_equal(stored["features"][0, :, 14:], np.zeros((10, 16)))
            np.testing.assert_array_equal(stored["features"][:, 1:, [19, 20, 21, 27, 28, 29]], np.zeros((4, 9, 6)))

    def test_online_causal_scaling_has_zero_future_leakage(self):
        players = [(f"player-{slot}", slot + 1, "TOP" if slot in (0, 5) else "MIDDLE", False) for slot in range(10)]
        def make(idx, start, end, val_blue, val_red):
            perf = np.full((10, 8), 5.0, dtype=np.float64)
            perf[0] = val_blue
            perf[5] = val_red
            return ph.Match(f"EUW1_{idx}", "EUW1", "16.23", start, end, players, perf)

        early = [
            make(0, 0, 100, 10.0, 2.0),
            make(1, 100, 200, 8.0, 4.0),
            make(2, 200, 300, 6.0, 6.0),
        ]
        # Extreme future match starting at t=300 and an overlapping match ending at t=500.
        with_future = [
            *early,
            make(3, 150, 500, 99999.0, -99999.0),
            make(4, 300, 400, 50000.0, -50000.0),
        ]
        res_early = ph.history_arrays(early, None, performance_detail=True, causal_scales=True)
        res_future = ph.history_arrays(with_future, None, performance_detail=True, causal_scales=True)
        for mid in ("EUW1_0", "EUW1_1", "EUW1_2"):
            row_a = res_early["features"][res_early["match_id"] == mid][0]
            row_b = res_future["features"][res_future["match_id"] == mid][0]
            np.testing.assert_array_equal(row_a, row_b)
        # Also verify cutoff_end in performance_scales ignores any match ending after cutoff_end.
        scales_early = ph.performance_scales(early)
        scales_cutoff = ph.performance_scales(with_future, cutoff_end=300)
        for role in scales_early:
            np.testing.assert_allclose(scales_early[role][0], scales_cutoff[role][0])
            np.testing.assert_allclose(scales_early[role][1], scales_cutoff[role][1])

    def test_detail_decays_missing_stats_and_uses_only_the_current_champion(self):
        def match(match_id, start, end, champion, role, z):
            players = [(f"player-{slot}", champion if slot == 0 else slot + 1, role, False) for slot in range(10)]
            return ph.Match(match_id, "EUW1", "16.23", start, end, players,
                            np.tile(np.asarray(z) * (2 if role == "MIDDLE" else 1), (10, 1)))

        matches = [match("EUW1_first", 0, 100, 1, "TOP", [8, -8, 2, -2, 1, np.nan, 3, np.nan]),
                   match("EUW1_overlap", 50, 400, 11, "TOP", [-4] * 8),
                   match("EUW1_second", 100, 200, 11, "MIDDLE", [-1, 1, np.nan, 2, 0, 3, np.nan, np.nan]),
                   match("EUW1_third", 200, 300, 1, "TOP", [0, 2, 1, np.nan, -2, np.nan, -1, np.nan]),
                   match("EUW1_current", 300, 350, 1, "TOP", [4] * 8),
                   match("EUW1_boundary", 400, 500, 11, "TOP", [0] * 8)]
        scales = {"TOP": (np.zeros(8), np.ones(8)), "MIDDLE": (np.zeros(8), np.full(8, 2.0))}
        arrays = ph.history_arrays(matches, scales, performance_detail=True)
        current = arrays["features"][arrays["match_id"] == "EUW1_current"][0, 0]
        # The three completed games have weights 0.64, 0.8, and 1, even for missing stats.
        np.testing.assert_allclose(current[14:22], np.array([1.76, .24, 2.28, .32, -1.36, 2.4, .92, 0]) /
                                   [4.44, 4.44, 3.64, 3.44, 4.44, 2.8, 3.64, 2], atol=1e-8)
        # Only first and third used champion 1. Each stat has its own observed-game count.
        np.testing.assert_allclose(current[22:], np.array([4, -2, 3, -2, -1, 0, 2, 0]) / [5, 5, 5, 4, 5, 3, 5, 3])
        second = arrays["features"][arrays["match_id"] == "EUW1_second"][0, 0]
        np.testing.assert_array_equal(second[22:], np.zeros(8))
        np.testing.assert_allclose(second[14:22], np.array([4, -4, 2, -2, 1, 0, 3, 0]) / 3)
        boundary = arrays["features"][arrays["match_id"] == "EUW1_boundary"][0, 0]
        # Overlap ends exactly at boundary; champion 11 also has second, which ended earlier.
        np.testing.assert_allclose(boundary[22:], np.array([-5, -3, -4, -2, -4, -1, -4, -4]) / [5, 5, 4, 5, 5, 5, 4, 4])
        # Neither the current game nor a still-running game can affect current's inputs.
        matches[1].performance[:] = 99
        matches[4].performance[:] = -99
        changed = ph.history_arrays(matches, scales, performance_detail=True)
        np.testing.assert_array_equal(changed["features"][changed["match_id"] == "EUW1_current"][0, 0], current)

    def test_detail_requires_performance(self):
        out = self.directory / "detail.npz"
        with mock.patch("sys.stderr", new_callable=io.StringIO) as stderr, self.assertRaises(SystemExit) as error:
            ph.main(["--out", str(out), "--performance-detail"])
        self.assertEqual(error.exception.code, 2)
        self.assertIn("--performance-detail requires --performance", stderr.getvalue())
        with self.assertRaisesRegex(ValueError, "--performance-detail requires --performance"):
            ph.build([], out, performance_detail=True)
        with self.assertRaisesRegex(ValueError, "requires performance scales"):
            ph.history_arrays([], performance_detail=True)
        self.assertFalse(out.exists())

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
