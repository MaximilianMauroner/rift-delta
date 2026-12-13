import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np

import backtest
import build
from causal_roles import RolePrior
from draft_model import (
    ConditionalPickPolicy,
    FactorizedDraftModel,
    Policy,
    features,
    infer_team_roles_soft,
)
from recommend import (
    eb_personal_mastery_logit,
    evaluate_blind_pick_risk,
    evaluate_pick_order_swap,
    recommend_draft,
    score_bans,
)
from train import train_draft_bundle


class DraftTests(unittest.TestCase):
    def test_excludes_final_exam_before_reading_players(self):
        build.init_worker(SimpleNamespace(last_game_creation=(10, 20, 30, 40), platform="EUW1", patch="16.23", match_ids={"EUW1_1"}))
        info = {"gameVersion": "16.23.1", "gameCreation": 31}
        with patch.object(build, "match_part", return_value={"info": info}):
            self.assertEqual(build.read_one(Path("EUW1_1.json.gz")), (None, "later_or_embargo"))

    def test_excludes_unlisted_late_euw_game(self):
        build.init_worker(SimpleNamespace(last_game_creation=(10, 20, 30, 40), platform="EUW1", patch="16.23", match_ids=set()))
        info = {"gameVersion": "16.23.1", "gameCreation": 15}
        with patch.object(build, "match_part", return_value={"info": info}):
            self.assertEqual(build.read_one(Path("EUW1_1.json.gz")), (None, "late_extra"))

    def test_later_other_region_game_is_training_data(self):
        build.init_worker(SimpleNamespace(last_game_creation=(10, 20, 30, 40), platform="EUW1", patch="16.23", match_ids=set()))
        roles = ("TOP", "JUNGLE", "MIDDLE", "BOTTOM", "UTILITY")
        players = [{"teamId": team, "teamPosition": role, "championId": team + i}
                   for team in (100, 200) for i, role in enumerate(roles)]
        teams = [{"teamId": team, "bans": [], "win": team == 100} for team in (100, 200)]
        info = {"gameVersion": "16.24.1", "gameCreation": 35, "queueId": 420, "participants": players, "teams": teams}
        with patch.object(build, "match_part", return_value={"info": info}):
            row, reason = build.read_one(Path("NA1_1.json.gz"))
        self.assertIsNone(reason)
        self.assertEqual(row[4], 4)

    def test_policy_never_picks_used_or_banned_champion(self):
        policy = Policy(np.array([[1, 2, 3, 4, 5, 6, 7, 8, 9, 10], [11, 12, 13, 14, 15, 16, 17, 18, 19, 20]]))
        champions, probabilities = policy.distribution(np.array([1, 0, 0, 0, 0, 0, 0, 0, 0, 0]), 5, [6])
        self.assertEqual(champions.tolist(), [11, 16])
        self.assertAlmostEqual(probabilities.sum(), 1)

    def test_policy_preserves_side_specific_weights_across_repeated_calls(self):
        policy = Policy([range(1, 11), range(11, 21), [1, 2, 13, 4, 5, 16, 17, 18, 19, 20]])
        partial = [0, 2, 0, 0, 0, 0, 17, 0, 0, 0]
        for slot, expected in [
            (0, [0.3858190908294839, 0.24567236366820647, 0.3685085455023096]),
            (5, [0.36640291283677445, 0.24998254027323238, 0.38361454688999325]),
        ]:
            champions, weights = policy.distribution(partial, slot, [11])
            self.assertEqual(champions.tolist(), [1, 6, 16])
            np.testing.assert_allclose(weights, expected, rtol=1e-14)
        with self.assertRaisesRegex(ValueError, "No eligible champions for TOP"):
            policy.distribution(partial, 0, [1, 6, 11, 16])

    def test_blue_and_red_champion_features_have_opposite_signs(self):
        row = np.array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
        result = features(row)
        self.assertEqual(result["c:0:1"], 1)
        self.assertEqual(result["c:0:6"], -1)
        self.assertEqual(result["m:0:1:6"], 1)


class FactorizedDraftEngineTests(unittest.TestCase):
    def _synthetic_dataset(self, n: int = 800, seed: int = 7):
        """Generate drafts with planted cross-role matchup (Assassin Mid 31 >> Immobile ADC 41)
        and planted lane counter (Top 11 >> Top 12, Top 12 >> Top 13, Top 13 >> Top 11)."""
        rng = np.random.default_rng(seed)
        role_pools = [
            [11, 12, 13, 14],  # TOP
            [21, 22, 23, 24],  # JUNGLE
            [31, 32, 33, 34],  # MIDDLE (31 = Assassin)
            [41, 42, 43, 44],  # BOTTOM (41 = Immobile ADC)
            [51, 52, 53, 54],  # UTILITY
        ]
        drafts = np.zeros((n, 10), dtype=np.int64)
        y = np.zeros(n, dtype=np.int64)
        for i in range(n):
            used = set()
            for r in range(5):
                c_b, c_r = rng.choice(role_pools[r], size=2, replace=False)
                drafts[i, r] = int(c_b)
                drafts[i, 5 + r] = int(c_r)
                used.update((c_b, c_r))
            logit = 0.0
            # Planted cross-role matchup: Assassin Mid (31) destroys Immobile ADC (41)!
            if drafts[i, 2] == 31 and drafts[i, 8] == 41:
                logit += 1.6
            if drafts[i, 7] == 31 and drafts[i, 3] == 41:
                logit -= 1.6
            # Planted rock-paper-scissors TOP lane counters (high blind-pick variance!).
            rps = {(11, 12): 1.3, (12, 13): 1.3, (13, 11): 1.3}
            logit += rps.get((int(drafts[i, 0]), int(drafts[i, 5])), 0.0)
            logit -= rps.get((int(drafts[i, 5]), int(drafts[i, 0])), 0.0)
            # Planted ally synergy: 21 (JG) + 32 (MID)
            if drafts[i, 1] == 21 and drafts[i, 2] == 32:
                logit += 0.9
            if drafts[i, 6] == 21 and drafts[i, 7] == 32:
                logit -= 0.9
            p = 1.0 / (1.0 + np.exp(-logit))
            y[i] = int(rng.random() < p)
        vocab = [c for pool in role_pools for c in pool]
        return drafts, y, vocab

    def test_factorized_model_exact_antisymmetry_full_and_masked_drafts(self):
        drafts, y, vocab = self._synthetic_dataset(n=400, seed=11)
        model = FactorizedDraftModel(vocab, rank=6, seed=11)
        model.fit(drafts, y, epochs=25, l2=0.005, mask_prob=0.4, seed=11)

        # Full draft exact antisymmetry
        for row in drafts[:10]:
            swapped = np.concatenate([row[5:], row[:5]])
            p1 = model.predict_proba(row)
            p2 = model.predict_proba(swapped)
            self.assertAlmostEqual(p1 + p2, 1.0, places=12)

        # Partial drafts with 1..9 masked picks exact antisymmetry
        for k_hidden in range(1, 10):
            partial = drafts[0].copy()
            partial[:k_hidden] = 0
            swapped = np.concatenate([partial[5:], partial[:5]])
            self.assertAlmostEqual(
                model.predict_proba(partial) + model.predict_proba(swapped), 1.0, places=12
            )

    def test_captures_cross_role_enemy_matchup_and_explains_it(self):
        drafts, y, vocab = self._synthetic_dataset(n=1200, seed=21)
        model = FactorizedDraftModel(vocab, rank=8, seed=21)
        model.fit(drafts, y, epochs=45, lr=0.05, l2=0.002, mask_prob=0.3, seed=21)

        # Compare Blue Assassin Mid (31) vs Red Immobile ADC (41) against neutral ADC (42)
        with_target = np.array([14, 24, 31, 43, 54, 13, 23, 34, 41, 53])
        without_target = np.array([14, 24, 31, 43, 54, 13, 23, 34, 42, 53])
        p_with = model.predict_proba(with_target)
        p_without = model.predict_proba(without_target)
        self.assertGreater(p_with, p_without + 0.08)

        # Explanation specifically names the cross-role matchup (MID 31 vs BOTTOM 41)!
        terms = model.explain_draft(with_target, side="blue", focus_slot=2)
        cross_terms = [t for t in terms if t["kind"] == "cross_role_matchup" and 41 in t["champions"]]
        self.assertTrue(len(cross_terms) > 0)
        self.assertGreater(cross_terms[0]["log_odds"], 0.2)

    def test_soft_flex_hover_role_inference_and_manual_overrides(self):
        counts = {
            10: np.array([100, 0, 0, 0, 0]),  # TOP
            20: np.array([0, 100, 0, 0, 0]),  # JG
            30: np.array([0, 0, 100, 0, 0]),  # MID
            40: np.array([0, 0, 0, 100, 0]),  # BOT
            50: np.array([0, 0, 0, 0, 100]),  # SUP
            60: np.array([50, 0, 50, 0, 0]),  # FLEX TOP/MID
        }
        prior = RolePrior(counts)
        # Single flex pick 60 -> high entropy split between TOP and MID.
        res_flex = infer_team_roles_soft(prior, [60, 20])
        self.assertGreater(res_flex.entropy, 0.5)
        self.assertAlmostEqual(sum(p for _, p in res_flex.posteriors), 1.0, places=10)
        # Manual override locks 60 into MIDDLE (role 2) -> zero ambiguity for 60!
        res_locked = infer_team_roles_soft(prior, [60, 20], manual_overrides={2: 60})
        self.assertEqual(int(res_locked.map_assignment[2]), 60)
        self.assertEqual(int(res_locked.map_assignment[1]), 20)
        # Uncertain hover has softer weight (higher entropy) than locked-in specialist.
        res_locked_in = infer_team_roles_soft(prior, [10])
        res_hover = infer_team_roles_soft(prior, [], hovers={10: 0.25})
        self.assertGreater(res_hover.entropy, res_locked_in.entropy)

    def test_calibrated_policy_ev_bans_blind_risk_and_swap_ev(self):
        drafts, y, vocab = self._synthetic_dataset(n=1000, seed=31)
        model = FactorizedDraftModel(vocab, rank=8, seed=31)
        model.fit(drafts, y, epochs=40, lr=0.05, l2=0.002, mask_prob=0.35, seed=31)
        policy = ConditionalPickPolicy.fit(drafts[:800], val_drafts=drafts[800:])

        # 1. EV Ban Scoring: Blue has locked Immobile ADC 41 -> enemy Assassin Mid 31 must be a top overall ban!
        board_for_ban = np.array([0, 0, 0, 41, 0, 0, 0, 0, 0, 0])
        bans = score_bans(model, policy, board_for_ban, side="blue", own_slot=0, banned=[14])
        self.assertTrue(len(bans["best_overall_bans"]) > 0)
        self.assertTrue(len(bans["best_lane_bans"]) > 0)
        top_overall_champs = [b["champion"] for b in bans["best_overall_bans"][:3]]
        self.assertIn(31, top_overall_champs)
        # Banned champion 14 must NEVER be recommended as a ban again.
        self.assertNotIn(14, [b["champion"] for b in bans["best_overall_bans"]])

        # 2. Blind-Pick Risk: TOP 11 has strong counter TOP 13 -> CVaR_20% < E[V]!
        blind_board = np.array([0, 24, 34, 44, 54, 0, 23, 33, 43, 53])
        risk = evaluate_blind_pick_risk(model, policy, blind_board, own_slot=0, candidate=11)
        self.assertTrue(risk["is_blind_pick"])
        self.assertLess(risk["cvar_20"], risk["expected_win_prob"])
        self.assertGreater(risk["downside_risk"], 0.02)
        self.assertEqual(risk["worst_counters"][0]["enemy_champion"], 13)

        # 3. Pick-Order Swap EV: Blue TOP (slot 0) picking before Red TOP (slot 5) gains positive EV
        # by trading to a later slot after Red TOP reveals its RPS pick!
        # Order: Blue TOP (0), Red TOP (5), Red SUP (9), Blue SUP (4) ...
        pick_order = [0, 5, 9, 4, 1, 6, 7, 2, 3, 8]
        empty_top_sup = np.array([0, 24, 34, 44, 0, 0, 23, 33, 43, 53])
        swap = evaluate_pick_order_swap(
            model, policy, empty_top_sup, pick_order, own_pos=0, target_pos=3, candidate_pool=[11, 12, 13]
        )
        self.assertGreater(swap["user_info_delta"], 0.02)
        self.assertGreater(swap["swap_ev"], 0.0)

    def test_personal_pool_outside_highlight_and_end_to_end_train_and_backtest(self):
        drafts, y, vocab = self._synthetic_dataset(n=300, seed=41)
        split = np.array([0] * 200 + [1] * 50 + [2] * 50)
        bundle, report = train_draft_bundle(drafts, None, y, split, rank=4, epochs=12, strengths=(0.01, 0.05))
        self.assertIn("earlyStop", report)
        self.assertIn("calibrate", report)
        self.assertIsInstance(bundle["policy"], ConditionalPickPolicy)
        self.assertIsInstance(bundle["role_prior"], RolePrior)

        # Recommend with rich personal pool -> outside-pool only highlighted if #1 overall!
        pick_order = [0, 5, 6, 1, 2, 7, 8, 3, 4, 9]
        rec_sparse = recommend_draft(
            bundle["value"],
            bundle["policy"],
            side="blue",
            own_role="TOP",
            pick_order=pick_order,
            own_pos=0,
            picks=[],
            pool={11: {"games": 3, "wins": 2}},  # sparse (<10 games)!
            role_prior=bundle["role_prior"],
            samples=8,
        )
        self.assertTrue(rec_sparse["sparse_history"])
        self.assertIsNotNone(rec_sparse["outside_pool_highlight"])
        self.assertTrue(len(rec_sparse["best_overall_bans"]) > 0)
        self.assertTrue(len(rec_sparse["best_lane_bans"]) > 0)

        # EB personal mastery: high winrate with many games > neutral, rust decays magnitude.
        m_fresh = eb_personal_mastery_logit(50, 35, days_since_played=2.0)
        m_rusty = eb_personal_mastery_logit(50, 35, days_since_played=200.0)
        self.assertGreater(m_fresh, m_rusty)
        self.assertGreater(m_fresh, 0.05)

        # Backtest evaluate works natively on pure-NumPy FactorizedDraftModel bundle.
        rng = np.random.default_rng(7)
        scores, pre = backtest.evaluate(
            bundle, drafts[250], own=0, order=np.arange(10), pool=[11, 12, 13], banned=set(), samples=4, rng=rng
        )
        self.assertEqual(len(scores), 3)
        self.assertTrue(0.0 < pre < 1.0)


if __name__ == "__main__":
    unittest.main()
