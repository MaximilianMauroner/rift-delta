"""Unit tests for tools/calibration/pro_state_space.py."""

from __future__ import annotations

import copy
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from pro_lake import load_pro_lake
from pro_state_space import (
    ProStateSpaceEngine,
    StateSpaceConfig,
    series_win_probability_correlated,
)
from tests.test_pro_lake import HEADER, _make_game_rows


def _build_lake(game_specs: list[dict]) -> object:
    lines = [",".join(HEADER)]
    for spec in game_specs:
        lines.extend(_make_game_rows(**spec))
    with tempfile.TemporaryDirectory() as tmp:
        p = Path(tmp) / "sim.csv"
        p.write_text("\n".join(lines), encoding="utf-8")
        return load_pro_lake(p)


class ProStateSpaceTest(unittest.TestCase):
    def test_exact_team_swap_antisymmetry_game_and_series(self):
        lake = _build_lake([
            dict(gid="g1", league="LCK", date_str="2025-02-01 10:00:00", game_num=1, blue="T1", red="GEN", blue_won=True, gspd=0.12, gd15=2400),
            dict(gid="g2", league="LCK", date_str="2025-02-02 10:00:00", game_num=1, blue="T1", red="HLE", blue_won=True, gspd=0.09, gd15=1800),
            dict(gid="g3", league="LCK", date_str="2025-02-03 10:00:00", game_num=1, blue="GEN", red="HLE", blue_won=False, gspd=-0.06, gd15=-1200),
        ])
        engine = ProStateSpaceEngine()
        for g in lake.games:
            engine.update_game(g)

        p_ab = engine.predict_matchup(
            "T1", "GEN", blue_home_league="LCK", red_home_league="LCK",
            t_days=lake.games[-1].timestamp_days + 2.0, patch="15.05", split="Spring", include_side=False,
        )
        p_ba = engine.predict_matchup(
            "GEN", "T1", blue_home_league="LCK", red_home_league="LCK",
            t_days=lake.games[-1].timestamp_days + 2.0, patch="15.05", split="Spring", include_side=False,
        )
        self.assertGreater(p_ab["prob_neutral"], 0.55)
        self.assertAlmostEqual(p_ab["neutral_logit"], -p_ba["neutral_logit"], places=12)
        self.assertAlmostEqual(p_ab["prob_neutral"] + p_ba["prob_neutral"], 1.0, places=12)

        # Series symmetry across Bo1, Bo2, Bo3, Bo5 under swap + flipped game-1 side.
        for bo in (1, 2, 3, 5):
            w_ab, d_ab, l_ab = series_win_probability_correlated(
                p_ab["neutral_logit"], p_ab["total_variance"], bo,
                side_logit_blue=0.14, game1_a_side="blue",
            )
            w_ba, d_ba, l_ba = series_win_probability_correlated(
                -p_ab["neutral_logit"], p_ab["total_variance"], bo,
                side_logit_blue=0.14, game1_a_side="red",
            )
            self.assertAlmostEqual(w_ab + d_ab + l_ab, 1.0, places=12)
            self.assertAlmostEqual(w_ab, l_ba, places=11)
            self.assertAlmostEqual(d_ab, d_ba, places=11)
            self.assertAlmostEqual(l_ab, w_ba, places=11)

            # Neutral game-1 side symmetry
            nw_ab, nd_ab, nl_ab = series_win_probability_correlated(
                p_ab["neutral_logit"], p_ab["total_variance"], bo,
                side_logit_blue=0.14, game1_a_side=None,
            )
            nw_ba, nd_ba, nl_ba = series_win_probability_correlated(
                -p_ab["neutral_logit"], p_ab["total_variance"], bo,
                side_logit_blue=0.14, game1_a_side=None,
            )
            self.assertAlmostEqual(nw_ab, nl_ba, places=11)
            self.assertAlmostEqual(nd_ab, nd_ba, places=11)

    def test_strict_causality_and_no_future_or_intraseries_leakage(self):
        base_specs = [
            dict(gid="g1", league="LCK", date_str="2025-02-01 10:00:00", game_num=1, blue="T1", red="GEN", blue_won=True),
            dict(gid="g2", league="LCK", date_str="2025-02-05 10:00:00", game_num=1, blue="T1", red="GEN", blue_won=True),
            dict(gid="g3", league="LCK", date_str="2025-02-05 11:00:00", game_num=2, blue="GEN", red="T1", blue_won=False),
        ]
        lake_a = _build_lake(base_specs)
        lake_b = _build_lake(base_specs + [
            dict(gid="g4", league="LCK", date_str="2025-02-10 10:00:00", game_num=1, blue="GEN", red="T1", blue_won=True, gspd=0.22, gd15=5000),
        ])
        fc_a, sf_a = ProStateSpaceEngine().walk_forward(lake_a, update_granularity="series")
        fc_b, sf_b = ProStateSpaceEngine().walk_forward(lake_b, update_granularity="series")

        for i in range(3):
            self.assertAlmostEqual(fc_a[i].prob_blue, fc_b[i].prob_blue, places=12)
        for i in range(len(sf_a)):
            self.assertAlmostEqual(sf_a[i].prob_a_win, sf_b[i].prob_a_win, places=12)

        # In series granularity, game 2 of series 2 must NOT see game 1 of series 2.
        mutated_specs = copy.deepcopy(base_specs)
        mutated_specs[1]["blue_won"] = False
        lake_mut = _build_lake(mutated_specs)
        fc_mut, _ = ProStateSpaceEngine().walk_forward(lake_mut, update_granularity="series")
        self.assertAlmostEqual(fc_a[2].prob_blue, fc_mut[2].prob_blue, places=12)

    def test_tier2_player_promotion_carries_signal_to_tier1(self):
        # Player "p:T1A:mid" dominates Tier-2 LCKC, then gets promoted to Tier-1 T1.
        specs = []
        for d in range(1, 9):
            specs.append(dict(
                gid=f"c-{d}", league="LCKC", date_str=f"2025-02-{d:02d} 10:00:00",
                game_num=1, blue="T1A", red="GENA", blue_won=True, gspd=0.14, gd15=3000,
            ))
        lake = _build_lake(specs)
        engine = ProStateSpaceEngine()
        for g in lake.games:
            engine.update_game(g)

        promoted_pred = engine.predict_matchup(
            "T1", "GEN", blue_home_league="LCK", red_home_league="LCK",
            blue_players=(("p:T1A:mid", "Mid"),), red_players=(("p:unknown:mid", "Mid"),),
            t_days=lake.games[-1].timestamp_days + 2.0, patch="15.05", include_side=False,
        )
        self.assertGreater(promoted_pred["prob_neutral"], 0.5)
        self.assertGreater(promoted_pred["blue_player_sum"], 0.0)

    def test_roster_turnover_increases_variance_and_shrinks_team_residual(self):
        lake = _build_lake([
            dict(gid=f"g{i}", league="LCK", date_str=f"2025-02-{i:02d} 10:00:00", game_num=1, blue="T1", red="GEN", blue_won=True)
            for i in range(1, 6)
        ])
        engine = ProStateSpaceEngine()
        for g in lake.games:
            engine.update_game(g)

        same_roster = tuple((p.player_id, p.role) for p in lake.games[-1].blue_players)
        new_roster = tuple((f"p:new:{r}", r) for r in ("Top", "Jungle", "Mid", "Bot", "Support"))
        p_same = engine.predict_matchup(
            "T1", "GEN", blue_home_league="LCK", red_home_league="LCK",
            blue_players=same_roster, t_days=lake.games[-1].timestamp_days + 1.0, include_side=False,
        )
        p_new = engine.predict_matchup(
            "T1", "GEN", blue_home_league="LCK", red_home_league="LCK",
            blue_players=new_roster, t_days=lake.games[-1].timestamp_days + 1.0, include_side=False,
        )
        self.assertGreater(p_new["total_variance"], p_same["total_variance"])
        self.assertLess(p_new["blue_team_residual"], p_same["blue_team_residual"])

    def test_matchday_shock_tempers_extreme_bo5_probabilities(self):
        p_iid, _, _ = series_win_probability_correlated(
            1.2, 0.2, 5, side_logit_blue=0.0, game1_a_side=None, shock_std=0.0
        )
        p_corr, _, _ = series_win_probability_correlated(
            1.2, 0.2, 5, side_logit_blue=0.0, game1_a_side=None, shock_std=0.55
        )
        self.assertGreater(p_iid, p_corr)
        self.assertGreater(p_corr, 0.5)

    def test_flipping_game2_winner_produces_zero_change_in_series_format_and_pre_series_prob(self):
        # Prior series establishes a skill gap so Bo2 vs Bo3 would produce wildly different pre-series win probs.
        prior = [
            dict(gid="p1", league="LCK", date_str="2025-02-01 10:00:00", game_num=1, blue="T1", red="GEN", blue_won=True, gspd=0.14, gd15=2500),
            dict(gid="p2", league="LCK", date_str="2025-02-01 11:00:00", game_num=2, blue="GEN", red="T1", blue_won=False, gspd=0.14, gd15=2500),
        ]
        # Target 2-game series: in A, T1 wins 2-0; in B, game 2 flips so score is 1-1.
        series_2_0 = prior + [
            dict(gid="s1", league="LCK", date_str="2025-02-05 10:00:00", game_num=1, blue="T1", red="GEN", blue_won=True),
            dict(gid="s2", league="LCK", date_str="2025-02-05 11:00:00", game_num=2, blue="GEN", red="T1", blue_won=False),
        ]
        series_1_1 = copy.deepcopy(series_2_0)
        series_1_1[-1]["blue_won"] = True

        lake_a = _build_lake(series_2_0)
        lake_b = _build_lake(series_1_1)
        _, sf_a = ProStateSpaceEngine().walk_forward(lake_a, update_granularity="series")
        _, sf_b = ProStateSpaceEngine().walk_forward(lake_b, update_granularity="series")

        self.assertEqual(sf_a[1].best_of, 3)
        self.assertEqual(sf_b[1].best_of, 3)
        self.assertEqual(sf_a[1].series_format, "bo3")
        self.assertEqual(sf_b[1].series_format, "bo3")
        self.assertEqual(sf_a[1].prob_a_win - sf_b[1].prob_a_win, 0.0)
        self.assertEqual(sf_a[1].prob_draw - sf_b[1].prob_draw, 0.0)

        # Truly unknown league format must be marked "unknown" and excluded from format-dependent scoring.
        unknown_lake = _build_lake([
            dict(gid="u1", league="MYSTERY", date_str="2025-02-05 10:00:00", game_num=1, blue="A", red="B", blue_won=True),
            dict(gid="u2", league="MYSTERY", date_str="2025-02-05 11:00:00", game_num=2, blue="B", red="A", blue_won=True),
        ])
        _, sf_u = ProStateSpaceEngine().walk_forward(unknown_lake, update_granularity="series")
        self.assertEqual(sf_u[0].series_format, "unknown")
        self.assertEqual(sf_u[0].best_of, 0)

    def test_overlapping_series_game_granularity_has_zero_future_leakage(self):
        # Series A: game 1 at 10:00 (30m -> ends 10:30), game 2 at 11:00 (30m -> ends 11:30).
        # Series B: overlapping game at 10:15 (30m -> ends 10:45), sharing patch/teams/side-stats.
        base_specs = [
            dict(gid="a1", league="LCK", date_str="2025-02-05 10:00:00", game_num=1, blue="T1", red="GEN", blue_won=True, gamelength=1800),
            dict(gid="a2", league="LCK", date_str="2025-02-05 11:00:00", game_num=2, blue="GEN", red="T1", blue_won=False, gamelength=1800),
            dict(gid="b1", league="LCK", date_str="2025-02-05 10:15:00", game_num=1, blue="T1", red="HLE", blue_won=True, gamelength=1800),
        ]
        flipped_specs = copy.deepcopy(base_specs)
        # Flip the 11:00 game outcome (and massive dominance shift) AND verify 10:15 forecast has exact 0.0 change!
        flipped_specs[1]["blue_won"] = True
        flipped_specs[1]["gspd"] = 0.25
        flipped_specs[1]["gd15"] = 6000.0

        lake_a = _build_lake(base_specs)
        lake_b = _build_lake(flipped_specs)
        fc_a, _ = ProStateSpaceEngine().walk_forward(lake_a, update_granularity="game")
        fc_b, _ = ProStateSpaceEngine().walk_forward(lake_b, update_granularity="game")

        by_id_a = {f.game_id: f for f in fc_a}
        by_id_b = {f.game_id: f for f in fc_b}
        self.assertEqual(by_id_a["b1"].prob_blue - by_id_b["b1"].prob_blue, 0.0)
        self.assertEqual(by_id_a["b1"].raw_logit - by_id_b["b1"].raw_logit, 0.0)
        # Also flipping the 10:00 game (which ends at 10:30, AFTER 10:15) must produce exact 0.0 change on 10:15!
        flipped_g1 = copy.deepcopy(base_specs)
        flipped_g1[0]["blue_won"] = False
        fc_g1, _ = ProStateSpaceEngine().walk_forward(_build_lake(flipped_g1), update_granularity="game")
        by_id_g1 = {f.game_id: f for f in fc_g1}
        self.assertEqual(by_id_a["b1"].prob_blue - by_id_g1["b1"].prob_blue, 0.0)

        # Even if the 10:00 game has missing duration (0 or NaN), it must not finish instantaneously and leak into 10:15.
        missing_dur = copy.deepcopy(base_specs)
        missing_dur[0]["gamelength"] = 0
        missing_dur_flip = copy.deepcopy(missing_dur)
        missing_dur_flip[0]["blue_won"] = False
        fc_m1, _ = ProStateSpaceEngine().walk_forward(_build_lake(missing_dur), update_granularity="game")
        fc_m2, _ = ProStateSpaceEngine().walk_forward(_build_lake(missing_dur_flip), update_granularity="game")
        m1 = {f.game_id: f for f in fc_m1}
        m2 = {f.game_id: f for f in fc_m2}
        self.assertEqual(m1["b1"].prob_blue - m2["b1"].prob_blue, 0.0)

    def test_pre_series_format_handles_lpl_2025_split1_bo5_and_mixed_splits_unknown(self):
        from pro_lake import infer_pre_series_format

        # LPL 2025 Split 1 (including Jan 13 LNG vs TT 1-3) was Bo5 Fearless Draft.
        self.assertEqual(infer_pre_series_format("LPL", 2025, "Split 1", False), (5, "bo5"))
        self.assertEqual(infer_pre_series_format("LPL", 2026, "Split 1", False), (3, "bo3"))
        # Mixed splits without round-level metadata must be unknown rather than misclassified as Bo3.
        self.assertEqual(infer_pre_series_format("LCK", 2025, "Cup", False), (0, "unknown"))
        self.assertEqual(infer_pre_series_format("LCS", 2026, "Lock-In", False), (0, "unknown"))
        self.assertEqual(infer_pre_series_format("LTA N", 2025, "Split 3", False), (0, "unknown"))
        self.assertEqual(infer_pre_series_format("LPL", 2025, "Split 2 Placements", False), (0, "unknown"))


if __name__ == "__main__":
    unittest.main()
