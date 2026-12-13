"""Unit tests for the unified Coach World Model (pure Python + NumPy)."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parent / "draft"))

from causal_roles import ROLES, RolePrior  # noqa: E402
from world_model import (  # noqa: E402
    CoachWorldModel,
    PlayerState,
    TeamObjectives,
    TimelineState,
    extract_causal_lobby_ranks,
    swap_timeline_state,
)


def _make_state(
    minute: float = 20.0,
    gold_lead_blue: float = 0.0,
    blue_dragons: int = 1,
    red_dragons: int = 1,
    blue_baron: float = 0.0,
    blue_dead_slot: int | None = None,
) -> TimelineState:
    blue_players = []
    red_players = []
    for i, role in enumerate(ROLES):
        is_dead = blue_dead_slot == i
        blue_players.append(
            PlayerState(
                champion_id=100 + i,
                role=role,
                level=11 + (1 if role in ("TOP", "MIDDLE") else 0),
                xp=8500.0 + (200.0 if gold_lead_blue > 0 else 0.0),
                total_gold=7000.0 + gold_lead_blue / 5.0 + (1000.0 if role == "BOTTOM" else 0.0),
                current_gold=400.0,
                cs=140.0 if role != "UTILITY" else 25.0,
                kills=2 if gold_lead_blue > 0 else 1,
                deaths=1,
                assists=3,
                x=6000.0 + i * 300.0,
                y=6000.0 + i * 250.0,
                hp=0.0 if is_dead else 1400.0,
                max_hp=1600.0,
                last_death_age_ms=5_000.0 if is_dead else 1e9,
                attack_damage=120.0,
                ability_power=80.0 if role == "MIDDLE" else 0.0,
                armor=75.0,
                magic_resist=50.0,
                armor_pen=18.0 if role == "BOTTOM" else 0.0,
                lifesteal=10.0 if role == "BOTTOM" else 0.0,
                movement_speed=390.0,
                physical_dmg_to_champs=6000.0 if role in ("TOP", "BOTTOM") else 1500.0,
                magic_dmg_to_champs=7000.0 if role == "MIDDLE" else 1200.0,
                true_dmg_to_champs=600.0,
                wards_placed=1,
                control_wards_placed=1 if role == "UTILITY" else 0,
                wards_killed=1,
                items=[3031, 3006] if role == "BOTTOM" else [3078],
                item_combat_score=2.5,
            )
        )
        red_players.append(
            PlayerState(
                champion_id=200 + i,
                role=role,
                level=11 + (1 if role in ("TOP", "MIDDLE") else 0),
                xp=8500.0,
                total_gold=7000.0 + (1000.0 if role == "BOTTOM" else 0.0),
                current_gold=400.0,
                cs=140.0 if role != "UTILITY" else 25.0,
                kills=1,
                deaths=1,
                assists=2,
                x=8800.0 - i * 250.0,
                y=8800.0 - i * 300.0,
                hp=1400.0,
                max_hp=1600.0,
                last_death_age_ms=1e9,
                attack_damage=115.0,
                ability_power=75.0 if role == "MIDDLE" else 0.0,
                armor=70.0,
                magic_resist=48.0,
                movement_speed=385.0,
                physical_dmg_to_champs=5500.0 if role in ("TOP", "BOTTOM") else 1400.0,
                magic_dmg_to_champs=6500.0 if role == "MIDDLE" else 1100.0,
                true_dmg_to_champs=500.0,
                wards_placed=1,
                control_wards_placed=0,
                wards_killed=0,
                items=[3031] if role == "BOTTOM" else [3078],
                item_combat_score=2.0,
            )
        )
    return TimelineState(
        minute=minute,
        timestamp_ms=int(minute * 60_000),
        blue_players=blue_players,
        red_players=red_players,
        blue_objectives=TeamObjectives(dragons=blue_dragons, baron_buff_frac=blue_baron, outer_turrets=2),
        red_objectives=TeamObjectives(dragons=red_dragons, outer_turrets=1),
    )


class WorldModelTests(unittest.TestCase):
    def _model(self) -> CoachWorldModel:
        counts = {
            100 + i: np.eye(5)[i] * 100 for i in range(5)
        } | {
            200 + i: np.eye(5)[i] * 100 for i in range(5)
        }
        return CoachWorldModel(
            role_prior=RolePrior(counts),
            champion_strength={(100, "TOP"): 0.18, (200, "TOP"): -0.05, (103, "BOTTOM"): 0.12},
            champion_scaling_slope={103: 0.25, 203: -0.15},
            champion_gold_multiplier={103: 1.35, 203: 1.25},
            synergy_weights={(100, 101): 0.14},
            matchup_weights={(102, 203): 0.20},  # cross-role mid vs enemy adc!
            history_mean=np.array([2.0, 0.5, 0.0]),
            history_std=np.array([1.0, 0.1, 1.0]),
            history_weights=np.array([0.08, 0.25, 0.12]),
        )

    def test_exact_team_swap_antisymmetry_across_all_three_modes(self):
        model = self._model()
        champs = [100, 101, 102, 103, 104, 200, 201, 202, 203, 204]
        swapped_champs = [*champs[5:], *champs[:5]]

        # Mode 1: Champions only
        e1 = model.predict_champions_only(champs)
        e1_swap = model.predict_champions_only(swapped_champs)
        self.assertEqual(e1.mode, "champions_only")
        self.assertAlmostEqual(e1.blue_win_prob + e1_swap.blue_win_prob, 1.0, places=12)
        self.assertGreater(e1.blue_win_prob, 0.5)

        # Mode 2: Champions + history + causal lobby ranks
        hist = np.tile(np.array([2.5, 0.55, 0.4]), (10, 1))
        hist[5:] = np.array([1.8, 0.48, -0.2])
        obs = np.ones(10, dtype=bool)
        mmr = np.array([2400.0] * 5 + [2100.0] * 5)
        e2 = model.predict_with_history(champs, hist, obs, lobby_mmr=mmr, lobby_observed=obs)
        e2_swap = model.predict_with_history(
            swapped_champs,
            np.concatenate([hist[5:], hist[:5]]),
            obs,
            lobby_mmr=np.concatenate([mmr[5:], mmr[:5]]),
            lobby_observed=obs,
        )
        self.assertEqual(e2.mode, "champions_and_history")
        self.assertAlmostEqual(e2.blue_win_prob + e2_swap.blue_win_prob, 1.0, places=12)
        self.assertGreater(e2.blue_win_prob, e1.blue_win_prob)

        # Mode 3: Timeline (including swap involution!)
        state = _make_state(minute=22.0, gold_lead_blue=3200.0, blue_dragons=2, red_dragons=1, blue_baron=0.7)
        state.player_history = hist
        state.history_observed = obs
        state.lobby_mmr = mmr
        state.lobby_observed = obs
        swapped_state = swap_timeline_state(state)
        e3 = model.predict_timeline(state)
        e3_swap = model.predict_timeline(swapped_state)
        self.assertEqual(e3.mode, "timeline")
        self.assertAlmostEqual(e3.blue_win_prob + e3_swap.blue_win_prob, 1.0, places=12)
        self.assertGreater(e3.blue_win_prob, 0.65)
        # Double swap returns original blue win prob identically.
        e3_double = model.predict_timeline(swap_timeline_state(swapped_state))
        self.assertAlmostEqual(e3.blue_win_prob, e3_double.blue_win_prob, places=12)

    def test_causal_lobby_ranks_rejects_future_and_same_timestamp_records(self):
        puuids = [f"p{i}" for i in range(10)]
        game_creation = 1_700_000_000_000
        records = [
            # Valid pre-game record (2 hours before)
            {"puuid": "p0", "asOf": game_creation - 7_200_000, "entry": {"tier": "DIAMOND", "rank": "II", "leaguePoints": 50}},
            # Newer valid pre-game record (10 minutes before) -> must win!
            {"puuid": "p0", "asOf": game_creation - 600_000, "entry": {"tier": "DIAMOND", "rank": "I", "leaguePoints": 80}},
            # Exact creation time -> NOT strictly prior -> must be ignored!
            {"puuid": "p1", "asOf": game_creation, "entry": {"tier": "CHALLENGER", "rank": "I", "leaguePoints": 1200}},
            # Post-game record -> MUST be ignored (zero future leakage)!
            {"puuid": "p0", "asOf": game_creation + 1_800_000, "entry": {"tier": "CHALLENGER", "rank": "I", "leaguePoints": 1500}},
            {"puuid": "p5", "asOf": game_creation - 1000, "entry": {"tier": "PLATINUM", "rank": "IV", "leaguePoints": 20}},
        ]
        mmr, obs = extract_causal_lobby_ranks(records, puuids, game_creation)
        self.assertTrue(obs[0])
        self.assertFalse(obs[1])
        self.assertTrue(obs[5])
        # Diamond I 80 LP = 2400 + 300 + 80 = 2780
        self.assertAlmostEqual(mmr[0], 2780.0)
        self.assertAlmostEqual(mmr[1], 0.0)
        self.assertAlmostEqual(mmr[5], 1620.0)

    def test_partial_history_identifies_missing_and_has_zero_one_sided_bias(self):
        model = self._model()
        # Symmetric champions -> champions_only logit is 0.
        sym_champs = [100, 101, 102, 103, 104, 100, 101, 102, 103, 104]
        # Only Blue players observed, all exactly at the training mean -> MUST give 0.50 (zero bias!).
        hist = np.zeros((10, 3))
        hist[:5] = model.history_mean
        obs = np.array([True] * 5 + [False] * 5)
        est = model.predict_with_history(sym_champs, hist, obs)
        self.assertEqual(est.missing_histories, [5, 6, 7, 8, 9])
        self.assertAlmostEqual(est.history_coverage, 0.5)
        self.assertAlmostEqual(est.blue_win_prob, 0.5, places=12)

    def test_role_inference_is_permutation_invariant(self):
        model = self._model()
        ordered = [100, 101, 102, 103, 104, 200, 201, 202, 203, 204]
        shuffled = [104, 102, 100, 103, 101, 203, 204, 201, 200, 202]
        e_ord = model.predict_champions_only(ordered, infer_roles=True)
        e_shuf = model.predict_champions_only(shuffled, infer_roles=True)
        self.assertEqual(e_ord.inferred_roles, e_shuf.inferred_roles)
        self.assertAlmostEqual(e_ord.blue_win_prob, e_shuf.blue_win_prob, places=12)

    def test_empirical_bayes_scaling_curves_across_strata(self):
        rng = np.random.default_rng(7)
        obs = []
        # Champion 1 (late scaler, e.g. Kayle): weak early (42%), strong late (62%) when even.
        # Champion 2 (early game, e.g. Renekton): strong early (58%), weak late (42%) when even.
        for _ in range(400):
            for minute in (10, 15, 20, 25, 30, 35):
                for gold_diff, stratum_shift in ((-3000.0, -0.25), (0.0, 0.0), (3000.0, 0.25)):
                    p1 = np.clip(0.40 + 0.008 * (minute - 10) + stratum_shift, 0.05, 0.95)
                    p2 = np.clip(0.60 - 0.008 * (minute - 10) + stratum_shift, 0.05, 0.95)
                    obs.append({"champion_id": 1, "role": "TOP", "minute": minute, "team_gold_diff": gold_diff, "won": int(rng.random() < p1)})
                    obs.append({"champion_id": 2, "role": "TOP", "minute": minute, "team_gold_diff": gold_diff, "won": int(rng.random() < p2)})
        # Rare champion 3 with only 2 observations should shrink smoothly toward the stratum prior.
        obs.append({"champion_id": 3, "role": "TOP", "minute": 20, "team_gold_diff": 0.0, "won": 1})
        obs.append({"champion_id": 3, "role": "TOP", "minute": 20, "team_gold_diff": 0.0, "won": 1})

        curves = CoachWorldModel.estimate_scaling_curves(obs, prior_strength=25.0)
        c1 = curves[(1, "TOP")]
        c2 = curves[(2, "TOP")]
        c3 = curves[(3, "TOP")]
        self.assertGreater(c1.scaling_slope, 0.10)
        self.assertLess(c2.scaling_slope, -0.10)
        # Across strata at minute 20: ahead > even > behind.
        m20 = lambda curve, st: next(pt.win_rate for pt in curve.strata[st] if pt.minute_bucket == 20)
        self.assertGreater(m20(c1, "ahead"), m20(c1, "even"))
        self.assertGreater(m20(c1, "even"), m20(c1, "behind"))
        # Rare champion with 2/2 wins is shrunk well below 100% (toward ~50% prior).
        self.assertLess(m20(c3, "even"), 0.65)
        self.assertGreater(m20(c3, "even"), 0.50)

    def test_gold_holder_and_state_conditioned_objective_values(self):
        model = self._model()
        state = _make_state(minute=24.0, gold_lead_blue=500.0, blue_dragons=3, red_dragons=1)
        gh = model.gold_holder_values(state)
        by_role = {row["role"]: row["dv_per_1000_gold"] for row in gh["blue"]}
        # Carry (BOTTOM) benefits strictly more per +1k gold than Support (UTILITY).
        self.assertGreater(by_role["BOTTOM"], by_role["UTILITY"])
        self.assertGreater(by_role["BOTTOM"], 0.0)

        # Gold on a dead player contributes strictly less marginal log-odds than on the same alive player.
        dead_state = _make_state(minute=24.0, gold_lead_blue=500.0, blue_dragons=3, red_dragons=1, blue_dead_slot=3)
        gh_dead = model.gold_holder_values(dead_state)
        adc_alive_logit = next(r["d_logit_per_1000_gold"] for r in gh["blue"] if r["role"] == "BOTTOM")
        adc_dead_logit = next(r["d_logit_per_1000_gold"] for r in gh_dead["blue"] if r["role"] == "BOTTOM")
        self.assertLess(adc_dead_logit, adc_alive_logit)

        # State-conditioned objective values:
        # Blue has 3 dragons -> next dragon gives Soul, so Blue's dragon value >> Red's dragon value!
        ov = model.objective_values(state)
        self.assertGreater(ov["blue"]["baron"], ov["blue"]["voidgrub"])
        self.assertGreater(ov["blue"]["dragon"], ov["red"]["dragon"])
        self.assertGreater(ov["blue"]["elder"], ov["blue"]["outer_turret"])
        self.assertGreater(ov["blue"]["atakhan"], 0.0)

    def test_counterfactual_simulation_and_fit_timeline(self):
        model = self._model()
        series = [_make_state(minute=float(m), gold_lead_blue=200.0 * (m - 10)) for m in (10, 15, 20, 25)]
        sim = model.simulate_counterfactual(
            series,
            slot=3,  # Blue ADC
            at_minute=20.0,
            old_item_id=3031,
            new_item_id=3036,
            item_combat_delta=1.8,
            stat_deltas={"armor_pen_pct": 35.0},
        )
        self.assertTrue(sim["isSimulation"])
        # Minutes before 20 must be strictly unchanged; minutes >= 20 must increase Blue win prob.
        self.assertAlmostEqual(sim["delta_curve"][0], 0.0, places=12)
        self.assertAlmostEqual(sim["delta_curve"][1], 0.0, places=12)
        self.assertGreater(sim["delta_curve"][2], 0.0)
        self.assertGreater(sim["delta_curve"][3], 0.0)

        # Fit timeline on synthetic games and verify exact antisymmetry is preserved after fitting.
        rng = np.random.default_rng(19)
        train_states = []
        train_y = []
        for _ in range(40):
            lead = float(rng.normal(0.0, 4000.0))
            st = _make_state(minute=20.0, gold_lead_blue=lead)
            train_states.append(st)
            train_y.append(int(rng.random() < (1.0 / (1.0 + np.exp(-lead / 2500.0)))))
        metrics = model.fit_timeline(train_states, train_y, l2=5.0)
        self.assertLess(metrics["log_loss"], 0.70)
        probe = _make_state(minute=20.0, gold_lead_blue=2500.0)
        self.assertAlmostEqual(
            model.predict_timeline(probe).blue_win_prob + model.predict_timeline(swap_timeline_state(probe)).blue_win_prob,
            1.0,
            places=12,
        )


if __name__ == "__main__":
    unittest.main()
