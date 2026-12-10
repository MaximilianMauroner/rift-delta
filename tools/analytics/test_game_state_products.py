"""Properties of the game-state product estimators that the published numbers depend on.

Run with: python3 -m unittest discover -s tools/analytics -p "test_*.py"
"""

import math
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

    def test_exact_refit_bootstrap_widens_one_trick_intervals(self):
        """One player with 80% of games: dropping that player in a replicate removes most of the
        curvature. A one-step score bootstrap keeps the full-sample curvature and comes out too narrow."""
        rng = np.random.default_rng(4)
        games = 150
        player = np.where(np.arange(games) < 120, 0, np.arange(games))
        skill = np.where(player == 0, 1.0, 0.0)
        length = rng.integers(22, 40, games)
        minute = np.concatenate([np.arange(2, n) for n in length]).astype(np.float64)
        game = np.concatenate([np.full(n - 2, g) for g, n in enumerate(length)])
        y = (rng.random(games) < sf.sigmoid(skill + rng.normal(0, 0.5, games))).astype(np.float64)[game]
        v = np.full(len(minute), 0.5)
        beta_score, score = gsp.fit_champion_curve(minute, v, y, player[game], np.random.default_rng(1), 400)
        beta_exact, exact = gsp.fit_champion_curve(minute, v, y, player[game], np.random.default_rng(1), 400, exact=True)
        np.testing.assert_allclose(beta_score, beta_exact)
        self.assertGreater(np.std(sf.sigmoid(exact[:, 0])), 1.3 * np.std(sf.sigmoid(score[:, 0])))

    def test_exact_refit_matches_a_direct_weighted_fit(self):
        rng = np.random.default_rng(6)
        minute = rng.integers(2, 35, 3000).astype(np.float64)
        y = (rng.random(3000) < 0.55).astype(np.float64)
        offset = np.zeros(3000)
        design = gsp.champion_design(minute)
        penalty = gsp.champion_penalty()
        start = gsp.penalized_offset_fit(design, y, np.ones(3000), offset, penalty)
        weights = rng.poisson(1.0, size=(3, 3000)).astype(np.float64)
        refit = gsp.refit_replicates(design, y, offset, penalty, start, weights)
        for row, w in zip(refit, weights):
            np.testing.assert_allclose(row, gsp.penalized_offset_fit(design, y, w, offset, penalty), atol=1e-6)

    def test_effective_players_and_unknowns(self):
        distinct, effective, top = gsp.effective_players(["a"] * 8 + ["b", "c"])
        self.assertEqual(distinct, 3)
        self.assertAlmostEqual(effective, 100 / 66)
        self.assertAlmostEqual(top, 0.8)
        self.assertEqual(gsp.effective_players(["", ""])[0], 2)

    def test_benjamini_hochberg_matches_the_step_up_rule(self):
        q = gsp.benjamini_hochberg(np.array([0.01, 0.04, 0.03, 0.2]))
        np.testing.assert_allclose(q, [0.04, 0.16 / 3, 0.16 / 3, 0.2], rtol=1e-12)


class PublishShapesTest(unittest.TestCase):
    @staticmethod
    def entry(shape, se, win_rate, low_sample=False, few_players=False):
        return {"winRate": win_rate, "lowSample": low_sample, "fewPlayers": few_players,
                "_shape": None if few_players else shape, "_se": se, "_low": shape - 2 * se, "_high": shape + 2 * se}

    def test_tests_against_the_reference_over_ranked_entries_only(self):
        slope = -0.3
        # Wins 60%: reference -3 pp. A raw -4 pp shape is far from 0 but close to its reference.
        near_reference = self.entry(-0.04, 0.01, 0.60)
        rising = self.entry(0.05, 0.01, 0.50)
        low_sample = self.entry(0.20, 0.01, 0.50, low_sample=True)
        few_players = self.entry(0.20, 0.01, 0.50, few_players=True)
        noise = [self.entry(0.0, 0.01, 0.50) for _ in range(6)]
        entries = [near_reference, rising, low_sample, few_players, *noise]
        gsp.publish_shapes(entries, slope)
        self.assertAlmostEqual(near_reference["shapeReference"], -0.03)
        self.assertFalse(near_reference["fdrSignificant"])
        self.assertTrue(rising["fdrSignificant"])
        self.assertIsNone(low_sample["qValue"])
        self.assertFalse(low_sample["fdrSignificant"])
        self.assertIsNotNone(low_sample["shapeShrunk"])
        for key in ("shape", "shapeLow", "shapeHigh", "shapeShrunk", "qValue"):
            self.assertIsNone(few_players[key])
        self.assertFalse(few_players["fdrSignificant"] or few_players["ranked"])
        # Shrinkage pulls toward the reference, and the posterior interval sits inside the raw one.
        self.assertTrue(-0.04 <= near_reference["shapeShrunk"] <= -0.03)
        self.assertLess(rising["shapeShrunkHigh"] - rising["shapeShrunkLow"], rising["shapeHigh"] - rising["shapeLow"])
        self.assertFalse(any(key.startswith("_") for entry in entries for key in entry))

    def test_prior_variance_recovers_the_spread(self):
        rng = np.random.default_rng(8)
        se = rng.uniform(0.01, 0.03, 4000)
        excess = rng.normal(0, 0.02, 4000) + rng.normal(0, se)
        self.assertAlmostEqual(math.sqrt(gsp.prior_variance(excess, se)), 0.02, delta=0.001)
        self.assertEqual(gsp.prior_variance(rng.normal(0, se), se) < 0.005 ** 2, True)


class ObjectiveTakesTest(unittest.TestCase):
    def frames(self, objectives, blue_win=1, dead_diff=(0, 0, 0)):
        frame_ms = np.array([120_000, 180_000, 240_000], dtype=np.int64)
        return SimpleNamespace(
            match_list=np.array([0]), span={0: (0, 3)}, frame_ms=frame_ms, value=np.array([0.5, 0.6, 0.7]),
            dead_diff=np.array(dead_diff), context=lambda match: {"objectives": objectives, "blueWin": blue_win},
        )

    def test_a_take_is_even_only_when_both_sides_have_as_many_dead_at_the_frame_before(self):
        baron = [{"kind": "baron", "team": 100, "timestampMs": 200_000}]
        self.assertTrue(gsp.objective_takes(self.frames(baron, dead_diff=(3, 0, 0)))[0]["even"])
        self.assertFalse(gsp.objective_takes(self.frames(baron, dead_diff=(0, -2, 0)))[0]["even"])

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
        self.assertAlmostEqual(takes[0]["excess"], 0.7)

    def test_realized_excess_uses_the_result_not_the_next_frame(self):
        takes = gsp.objective_takes(self.frames([{"kind": "baron", "team": 100, "timestampMs": 130_000}], blue_win=1))
        self.assertAlmostEqual(takes[0]["delta"], 0.1)
        self.assertAlmostEqual(takes[0]["excess"], 0.5)

    def test_same_kind_trade_is_flagged_and_not_solo(self):
        takes = gsp.objective_takes(self.frames([
            {"kind": "voidgrub", "team": 100, "timestampMs": 130_000},
            {"kind": "voidgrub", "team": 200, "timestampMs": 150_000},
        ]))
        self.assertEqual([take["traded"] for take in takes], [True, True])
        self.assertEqual([take["solo"] for take in takes], [False, False])
        self.assertEqual([take["contested"] for take in takes], [False, False])


class BenchmarkSummaryTest(unittest.TestCase):
    def test_differences_read_selected_minus_other_whatever_the_stored_order(self):
        """benchmark.json stores each pair once, in either order; the card always shows selected minus other,
        picks each method's stronger variant, and counts clearly better and worse buckets."""
        def cell(ll, pairs):
            return {"frames": 10, "matches": 2, "candidates": {name: {"logLoss": value} for name, value in ll.items()},
                    "differences": [{"first": a, "second": b, "logLoss": {"difference": d, "low": lo, "high": hi}}
                                    for a, b, d, lo, hi in pairs]}
        losses = {"lightgbm": 0.50, "gold-table": 0.56, "gold-table-calibrated": 0.53}
        overall = cell(losses, [("gold-table-calibrated", "lightgbm", 0.03, 0.02, 0.04),
                                ("lightgbm", "gold-table", -0.06, -0.07, -0.05)])
        better = cell(losses, [("gold-table-calibrated", "lightgbm", 0.01, 0.005, 0.02)])
        worse = cell(losses, [("lightgbm", "gold-table-calibrated", 0.01, 0.002, 0.02)])
        unclear = cell(losses, [("lightgbm", "gold-table-calibrated", 0.01, -0.01, 0.03)])
        summary = gsp.benchmark_summary({"selected": "lightgbm", "overall": overall,
                                         "fourMinute": {"0-4": better, "4-8": worse, "8-12": unclear}})
        [row] = summary["versus"]
        self.assertEqual(row["model"], "gold-table-calibrated")
        self.assertEqual((row["difference"], row["low"], row["high"]), (-0.03, -0.04, -0.02))
        self.assertEqual((row["bucketsBetter"], row["bucketsWorse"], row["buckets"]), (1, 1, 3))
        self.assertEqual(summary["selectedLogLoss"], 0.5)


class CalibratorSideTest(unittest.TestCase):
    def test_side_term_survives_and_sides_sum_to_one(self):
        calibrator = {"degree": 0, "intercept": [-0.1], "slope": [1.0], "minuteShift": 15.0, "minuteScale": 10.0,
                      "minuteMin": 2.0, "minuteMax": 35.0, "sideMinuteMax": 35.0}
        minute = np.array([10.0, 20.0])
        blue = sf.apply_calibrator(calibrator, np.array([0.5, 0.8]), minute, True)
        red = sf.apply_calibrator(calibrator, np.array([0.5, 0.2]), minute, False)
        self.assertLess(blue[0], 0.49)
        np.testing.assert_allclose(blue + red, 1.0, atol=1e-12)

    def test_side_term_is_linear_and_held_where_support_ends(self):
        """A side term fit to a thin tail must not extrapolate: blue at 50 min equals blue at the edge."""
        rng = np.random.default_rng(3)
        minute = np.concatenate([rng.integers(2, 31, 4000), rng.integers(31, 45, 60)]).astype(np.float64)
        y = (rng.random(len(minute)) < np.where(minute > 38, 0.9, 0.48)).astype(np.float64)
        calibrator = sf.fit_calibrator(np.full(len(minute), 0.5), minute, y, degree=3)
        self.assertEqual(calibrator["sideMinuteMax"], 30.0)
        self.assertEqual(calibrator["intercept"][2:], [0.0, 0.0])
        edge, late = sf.apply_calibrator(calibrator, np.array([0.5, 0.5]), np.array([calibrator["sideMinuteMax"], 50.0]))
        self.assertAlmostEqual(edge, late, places=12)
        self.assertLess(abs(late - 0.48), 0.05)

    def test_slope_keeps_falling_where_late_games_are_overconfident(self):
        """Raw p that is too confident after minute 30 must get a smaller slope there, not the minute-30 slope."""
        rng = np.random.default_rng(5)
        minute = rng.integers(2, 45, 60_000).astype(np.float64)
        truth = rng.normal(0, 1.2, len(minute))
        overconfidence = np.where(minute > 30, 1 + (minute - 30) / 10, 1.0)
        raw = sf.sigmoid(truth * overconfidence)
        y = (rng.random(len(minute)) < sf.sigmoid(truth)).astype(np.float64)
        calibrator = sf.fit_calibrator(raw, minute, y, degree=3)
        self.assertGreater(calibrator["minuteMax"], 40)
        at_30, at_40 = sf.apply_calibrator(calibrator, np.array([0.9, 0.9]), np.array([30.0, 40.0]))
        self.assertLess(at_40, at_30 - 0.05)

    def test_slope_bend_tracks_overconfidence_that_starts_late(self):
        """A slope that is flat to minute 35 and then falls is fit better with the minute-35 bend than by the cubic alone."""
        def sample(seed, n=60_000):
            rng = np.random.default_rng(seed)
            minute = rng.integers(2, 50, n).astype(np.float64)
            truth = rng.normal(0, 1.2, n)
            needed_slope = 1 - 0.05 * np.maximum(0, minute - 35)
            raw = sf.sigmoid(truth / needed_slope)
            return raw, minute, (rng.random(n) < sf.sigmoid(truth)).astype(np.float64)

        raw, minute, y = sample(7)
        bent, cubic = sf.fit_calibrator(raw, minute, y, knots=(35.0,)), sf.fit_calibrator(raw, minute, y)
        self.assertEqual((bent["slopeKnots"], cubic["slopeKnots"]), ([35.0], []))
        self.assertEqual(len(bent["slope"]), 5)
        at = np.array([30.0, 35.0, 40.0, 45.0, 48.0])
        slope_error = lambda calibrator: np.max(np.abs(
            sf.logit(sf.apply_calibrator(calibrator, np.full(len(at), 0.8), at)) / sf.logit(np.array([0.8]))
            - (1 - 0.05 * np.maximum(0, at - 35))))
        self.assertLess(slope_error(bent), 0.06)
        self.assertLess(slope_error(bent), slope_error(cubic) / 2)
        raw, minute, y = sample(8)
        late = minute >= 30
        loss = lambda calibrator: sf.summarize(y[late], sf.apply_calibrator(calibrator, raw[late], minute[late]))["logLoss"]
        self.assertLess(loss(bent), loss(cubic))


class ElderTermTest(unittest.TestCase):
    def holders_frame(self, holders: np.ndarray) -> np.ndarray:
        x = np.zeros((len(holders), len(sf.FEATURE_NAMES)), dtype=np.float32)
        x[:, sf.FEATURE_INDEX["elderBuffPlayersBlue"]] = np.maximum(holders, 0)
        x[:, sf.FEATURE_INDEX["elderBuffPlayersRed"]] = np.maximum(-holders, 0)
        return x

    def test_recovers_a_buff_the_base_model_ignores_and_keeps_sides_summing_to_one(self):
        rng = np.random.default_rng(12)
        n = 40_000
        state = rng.normal(0, 1, n)
        count = np.where(rng.random(n) < 0.2, rng.integers(-5, 6, n), 0)
        x = self.holders_frame(count)
        y = (rng.random(n) < sf.sigmoid(state + 0.6 * count / 5)).astype(np.float64)
        coefficient = sf.fit_elder_term(sf.sigmoid(state), sf.elder_holders(x), y)
        self.assertAlmostEqual(coefficient, 0.6, delta=0.12)
        blue = sf.apply_elder_term(coefficient, sf.sigmoid(state), sf.elder_holders(x))
        red = sf.apply_elder_term(coefficient, 1 - sf.sigmoid(state), sf.elder_holders(sf.swap_features(x)))
        np.testing.assert_allclose(blue + red, 1.0, atol=1e-12)
        np.testing.assert_allclose(blue[count == 0], sf.sigmoid(state)[count == 0], rtol=1e-12)


class SlopeChoiceTest(unittest.TestCase):
    def sample(self, bend: float, seed: int, n: int = 60_000):
        """Independent frames whose raw log-odds need a slope of 1 - bend x (minute - 35) after minute 35."""
        rng = np.random.default_rng(seed)
        minute = rng.integers(2, 55, n).astype(np.float64)
        truth = rng.normal(0, 1.2, n)
        raw = sf.sigmoid(truth / (1 - bend * np.maximum(0, minute - 35)))
        y = (rng.random(n) < sf.sigmoid(truth)).astype(np.float64)
        return raw, minute, y, np.arange(n) // 20, (np.arange(n) // 20) % 5

    def test_keeps_the_bend_only_when_held_out_late_loss_clearly_falls(self):
        import train_state_models as tsm
        bent = tsm.choose_slope_knots(*self.sample(0.05, 1))
        self.assertEqual(bent["chosen"], [35.0])
        self.assertLess(bent["bendMinusCubic"]["40+"]["high"], 0)
        straight = tsm.choose_slope_knots(*self.sample(0.0, 2))
        self.assertEqual(straight["chosen"], [])


class ThesisSwapTest(unittest.TestCase):
    def test_swap_trades_teams_mirrors_positions_and_undoes_itself(self):
        import state_baselines as sb
        rng = np.random.default_rng(3)
        rows = rng.integers(1, 14000, size=(6, sf.PLAYER_BLOCK_WIDTH + 1)).astype(np.float32)
        swapped = sb.swap_thesis_features(rows)
        width, half = len(sf.PER_PLAYER_FIELDS), len(sf.PER_PLAYER_FIELDS) * len(sf.ROLE_ORDER)
        level = sf.PER_PLAYER_FIELDS.index("level")
        x, y = sf.PER_PLAYER_FIELDS.index("x"), sf.PER_PLAYER_FIELDS.index("y")
        np.testing.assert_array_equal(swapped[:, level], rows[:, half + level])
        np.testing.assert_array_equal(swapped[:, x], sf.SUMMONERS_RIFT_MAP_MAX - rows[:, half + y])
        np.testing.assert_array_equal(swapped[:, 2 * half:2 * half + 2], rows[:, [2 * half + 1, 2 * half]])
        np.testing.assert_array_equal(swapped[:, -1], rows[:, -1])
        np.testing.assert_array_equal(sb.swap_thesis_features(swapped), rows)
        self.assertEqual(width * 2 * len(sf.ROLE_ORDER) + 2 * len(sf.PER_TEAM_FIELDS), sf.PLAYER_BLOCK_WIDTH)


if __name__ == "__main__":
    unittest.main()
