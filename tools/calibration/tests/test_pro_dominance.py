import sys
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from pro_dominance import (
    antisymmetric_ensemble,
    dominance_features,
    dominance_target,
    mackay_attenuate,
    roster_overlap_weight,
    solve_damped_linear_ridge,
)


def make_game(day, a="T1", b="GEN", win=1, **info):
    date = f"2025-02-{day:02d}"
    details = dict(
        completed=date,
        gspd=0.06 if win else -0.06,
        gd15=1800.0 if win else -1800.0,
        gpr=0.5 if win else -0.5,
        towers=4.0 if win else -4.0,
        conversion=0.2 if win else -0.2,
        rosterA=[f"{a}_p{i}" for i in range(5)],
        rosterB=[f"{b}_p{i}" for i in range(5)],
    )
    details.update(info)
    return dict(date=date, teamA=a, teamB=b, leagueA=a[:2], leagueB=b[:2], actual=win, info=details)


class ProDominanceTest(unittest.TestCase):
    def test_empty_and_cold_start_return_zeros(self):
        for rows in ([], [make_game(1), make_game(2, "C9", "TL")]):
            feats = dominance_features(rows)
            self.assertEqual(
                list(feats),
                ["xwin_bt", "gspd_ridge", "gd15_ridge", "towers_ridge", "joint_player_bt", "roster_bt"],
            )
            for values in feats.values():
                np.testing.assert_array_equal(values, np.zeros(len(rows)))

    def test_team_swap_strict_antisymmetry(self):
        rows = [
            make_game(1, "A1", "A2", win=1, gspd=0.10, gd15=2500, towers=6),
            make_game(2, "A1", "A3", win=1, gspd=0.05, gd15=1200, towers=3),
            make_game(3, "A2", "A3", win=0, gspd=-0.04, gd15=-800, towers=-2),
            make_game(4, "A1", "A2"),
            make_game(4, "A2", "A1"),
        ]
        feats = dominance_features(rows)
        for key, values in feats.items():
            self.assertGreater(values[3], 0.0, f"{key} should favor A1")
            self.assertAlmostEqual(values[3], -values[4], places=10, msg=f"{key} broke antisymmetry")

        p_ab = antisymmetric_ensemble([np.array([0.62, 0.35]), np.array([0.70, 0.40])], weights=[0.6, 0.4])
        p_ba = antisymmetric_ensemble([np.array([0.38, 0.65]), np.array([0.30, 0.60])], weights=[0.6, 0.4])
        np.testing.assert_allclose(p_ab + p_ba, np.ones_like(p_ab), atol=1e-12)

    def test_strict_causality_and_incomplete_series_excluded(self):
        delayed = make_game(1, "A1", "A2", completed="2025-02-05")
        incomplete = make_game(2, "A1", "A2", completed=None)
        del incomplete["actual"]
        unplayed = make_game(4, "A1", "A2")
        del unplayed["actual"]
        same_day = make_game(4, "A1", "A2", win=0, gspd=-0.25, gd15=-6000, towers=-8)
        rows = [delayed, incomplete, unplayed, same_day]
        feats = dominance_features(rows)
        for values in feats.values():
            np.testing.assert_array_equal(values[2], 0.0)
            np.testing.assert_array_equal(values[3], 0.0)

        # Mutating future games must never alter earlier forecasts.
        base = [make_game(1, "A1", "A2"), make_game(2, "A1", "A2")]
        with_future = base + [make_game(5, "A1", "A2", win=0, gspd=-0.5, gd15=-9000, towers=-10)]
        f_base = dominance_features(base)
        f_fut = dominance_features(with_future)
        for key in f_base:
            np.testing.assert_allclose(f_base[key], f_fut[key][:2], atol=1e-12)

    def test_dominance_separates_stomp_from_close_win(self):
        stomp = make_game(1, "A1", "A3", win=1, gspd=0.18, gd15=4500, gpr=1.2, towers=8, conversion=0.45)
        scrappy = make_game(1, "A2", "A3", win=1, gspd=-0.03, gd15=-1500, gpr=-0.2, towers=-1, conversion=-0.1)
        self.assertGreater(dominance_target(stomp), dominance_target(scrappy))
        feats = dominance_features([stomp, scrappy, make_game(2, "A1", "A2")])
        for key in ("xwin_bt", "gspd_ridge", "gd15_ridge", "towers_ridge", "roster_bt"):
            self.assertGreater(feats[key][2], 0.0, f"{key} should rank stomp winner A1 over scrappy winner A2")

    def test_roster_turnover_downweights_stale_history(self):
        old_roster = frozenset(["p1", "p2", "p3", "p4", "p5"])
        new_roster = frozenset(["q1", "q2", "q3", "q4", "q5"])
        self.assertAlmostEqual(roster_overlap_weight(old_roster, old_roster), 1.0)
        self.assertAlmostEqual(roster_overlap_weight(old_roster, new_roster), 0.35)

        same_rows = [
            make_game(1, "A1", "A2", win=1, gspd=0.15, rosterA=list(old_roster)),
            make_game(2, "A1", "A2", rosterA=list(old_roster)),
        ]
        rebuilt_rows = [
            make_game(1, "A1", "A2", win=1, gspd=0.15, rosterA=list(old_roster)),
            make_game(2, "A1", "A2", rosterA=list(new_roster)),
        ]
        f_same = dominance_features(same_rows)["roster_bt"][1]
        f_rebuilt = dominance_features(rebuilt_rows)["roster_bt"][1]
        self.assertGreater(f_same, f_rebuilt)
        self.assertGreater(f_rebuilt, 0.0)

    def test_damped_linear_ridge_converges_without_divergence_on_dense_graph(self):
        rng = np.random.default_rng(7)
        n_games = 800
        a = rng.integers(0, 6, size=n_games)
        b = (a + rng.integers(1, 6, size=n_games)) % 6
        la = np.full(n_games, 6)
        lb = np.full(n_games, 6)
        pairs = np.vstack((a, b, la, lb))
        true_r = np.array([0.8, 0.4, 0.1, -0.1, -0.4, -0.8])
        vals = (true_r[a] - true_r[b]) + rng.normal(0.0, 0.1, size=n_games)
        r = solve_damped_linear_ridge(
            pairs, np.arange(n_games), np.ones(n_games), vals, size=7, reg=3.0, damp=0.45, steps=60
        )
        self.assertTrue(np.isfinite(r).all())
        self.assertGreater(np.corrcoef(r[:6], true_r)[0, 1], 0.995)

    def test_mackay_attenuate_preserves_antisymmetry_and_shrinks_high_uncertainty(self):
        z = np.array([1.2, -0.7, 0.0])
        v_low = np.array([0.2, 0.2, 0.2])
        v_high = np.array([2.5, 2.5, 2.5])
        p_ab = mackay_attenuate(z, v_high, k_var=0.4, temperature=1.1)
        p_ba = mackay_attenuate(-z, v_high, k_var=0.4, temperature=1.1)
        np.testing.assert_allclose(p_ab + p_ba, np.ones_like(p_ab), atol=1e-12)
        p_low = mackay_attenuate(z, v_low, k_var=0.4, temperature=1.0)
        p_hi = mackay_attenuate(z, v_high, k_var=0.4, temperature=1.0)
        self.assertGreater(abs(p_low[0] - 0.5), abs(p_hi[0] - 0.5))
        self.assertGreater(abs(p_low[1] - 0.5), abs(p_hi[1] - 0.5))


if __name__ == "__main__":
    unittest.main()
