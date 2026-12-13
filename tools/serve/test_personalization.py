"""Unit and integration tests for Coach personalization (profile and personalize)."""

from __future__ import annotations

import copy
import json
import tempfile
import unittest
from pathlib import Path

from tools.serve import inference_server as api
from tools.serve import live_adapters
from tools.serve import personalization as pers
from tools.serve import schemas as schema

DAY_MS = 86_400_000
HOUR_MS = 3_600_000
BASE_TS = 1_700_000_000_000


def _timeline_fixture(
    *,
    self_pid: int = 1,
    early_deaths: int = 0,
    pre_dragon_death: bool = False,
    warded: bool = True,
    unspent_gold: int = 400,
    mid_gold_lead: int = 0,
) -> dict:
    """Build a compact Riot-shaped timeline fixture for mistake detector tests."""
    frames = []
    for minute in range(15):
        ts = minute * 60_000
        events = []
        if warded and minute in (2, 5, 8, 11):
            events.append(
                {
                    "type": "WARD_PLACED",
                    "creatorId": self_pid,
                    "timestamp": ts - 5_000 if ts else 0,
                }
            )
        if minute == 4 and early_deaths >= 1:
            events.append(
                {
                    "type": "CHAMPION_KILL",
                    "victimId": self_pid,
                    "killerId": 6,
                    "timestamp": ts - 10_000,
                }
            )
        if minute == 8 and early_deaths >= 2:
            events.append(
                {
                    "type": "CHAMPION_KILL",
                    "victimId": self_pid,
                    "killerId": 6,
                    "timestamp": ts - 10_000,
                }
            )
        if minute == 12:
            if pre_dragon_death:
                events.append(
                    {
                        "type": "CHAMPION_KILL",
                        "victimId": self_pid,
                        "killerId": 7,
                        "timestamp": ts - 20_000,
                    }
                )
            events.append(
                {
                    "type": "ELITE_MONSTER_KILL",
                    "killerId": 7,
                    "killerTeamId": 200,
                    "monsterType": "DRAGON",
                    "timestamp": ts - 5_000,
                }
            )
        p_frames = {}
        for pid in range(1, 11):
            bonus = mid_gold_lead if (minute >= 11 and pid == 1) else 0
            p_frames[str(pid)] = {
                "totalGold": 500 + minute * 450 + bonus,
                "currentGold": unspent_gold if pid == self_pid else 300,
            }
        frames.append(
            {"timestamp": ts, "participantFrames": p_frames, "events": events}
        )
    return {"info": {"frames": frames}}


class ProfileCompatibilityTests(unittest.TestCase):
    def test_backward_compatible_with_inference_server_and_zod_contract(self):
        # Exact fixture from tools/serve/test_serve.py
        matches = [
            {
                "champion": "Shen",
                "laneOpponent": "Darius",
                "win": False,
                "patch": "16.22",
                "duo": "friend",
                "deaths": 9,
                "opponentWinRate": 0.6,
            }
        ] * 2
        result = pers.profile({"matches": matches})
        self.assertEqual(result["suggestedPool"][0]["champion"], "Shen")
        self.assertEqual(result["recommendedPoolBans"], ["Darius"])
        for field in (
            "recurringMistakes",
            "sessionCurve",
            "duoSynergy",
            "patchImpact",
            "hardestMatchups",
        ):
            self.assertTrue(result[field], f"Expected non-empty {field}")
        self.assertEqual(
            result["recurringMistakes"][0]["pattern"], "Eight or more deaths"
        )
        self.assertEqual(result["recurringMistakes"][0]["games"], 2)

        # Exact fixture from tests/liveCoachContract.test.ts (int champion, str laneOpponent)
        contract_matches = [
            {
                "champion": 98,
                "win": False,
                "patch": "16.23",
                "gameCreation": BASE_TS,
                "deaths": 9,
                "laneOpponent": "122",
                "opponentWinRate": 0.55,
            },
            {
                "champion": 98,
                "win": False,
                "patch": "16.24",
                "gameCreation": BASE_TS + HOUR_MS,
                "deaths": 8,
                "laneOpponent": "122",
            },
        ]
        contract = pers.profile({"matches": contract_matches})
        self.assertEqual(contract["championStrength"][0]["champion"], 98)
        self.assertIsInstance(contract["championStrength"][0]["champion"], int)
        self.assertEqual(contract["hardestMatchups"][0]["laneOpponent"], "122")
        self.assertIsInstance(contract["hardestMatchups"][0]["laneOpponent"], str)
        self.assertEqual(contract["recommendedPoolBans"], ["122"])
        self.assertIsNone(contract["patchImpact"][0]["deltaPp"])
        self.assertIsNotNone(contract["patchImpact"][1]["deltaPp"])
        for row in (
            contract["championStrength"]
            + contract["hardestMatchups"]
            + contract["patchImpact"]
        ):
            self.assertTrue(0.0 <= row["adjustedStrength"] <= 1.0)
        # Ensure pure JSON serialization without NaN/Inf.
        json.dumps(contract, allow_nan=False)

    def test_empty_and_single_match_are_safe_and_non_mutating(self):
        empty = pers.profile({"matches": []})
        self.assertEqual(empty["suggestedPool"], [])
        self.assertEqual(empty["recommendedPoolBans"], [])
        self.assertEqual(empty["evidence"]["eligibleMatches"], 0)
        self.assertIsNone(empty["consistency"]["score"])
        json.dumps(empty, allow_nan=False)

        single_input = [
            {"champion": "Ahri", "win": True, "gameCreation": BASE_TS, "deaths": 2}
        ]
        snapshot = copy.deepcopy(single_input)
        single = pers.profile(single_input)
        self.assertEqual(single_input, snapshot)
        self.assertEqual(len(single["sessionCurve"]), 1)
        self.assertIsNone(single["sessionCurve"][0]["tilt"])
        self.assertEqual(single["recurringMistakes"], [])


class OpponentShrinkageAndPoolTests(unittest.TestCase):
    def test_opponent_adjustment_separates_equal_raw_win_rates(self):
        matches = []
        for i in range(10):
            # Shen goes 5W-5L vs tough opponents (opp WR 0.62 -> expected 0.38 -> +12pp raw residual)
            matches.append(
                {
                    "champion": "Shen",
                    "win": i < 5,
                    "opponentWinRate": 0.62,
                    "gameCreation": BASE_TS + i * HOUR_MS,
                }
            )
            # Garen goes 5W-5L vs weak opponents (opp WR 0.38 -> expected 0.62 -> -12pp raw residual)
            matches.append(
                {
                    "champion": "Garen",
                    "win": i < 5,
                    "opponentWinRate": 0.38,
                    "gameCreation": BASE_TS + (i + 10) * HOUR_MS,
                }
            )
        res = pers.profile({"matches": matches})
        by_champ = {r["champion"]: r for r in res["championStrength"]}
        self.assertGreater(by_champ["Shen"]["adjustedStrength"], 0.55)
        self.assertLess(by_champ["Garen"]["adjustedStrength"], 0.45)
        self.assertGreater(by_champ["Shen"]["adjustedDeltaPp"], 0.0)
        self.assertLess(by_champ["Garen"]["adjustedDeltaPp"], 0.0)
        self.assertEqual(res["championStrength"][0]["champion"], "Shen")

    def test_shrinkage_dampens_tiny_samples_and_groups_overlapping_tiers(self):
        matches = [
            {
                "champion": "Fiora",
                "win": True,
                "opponentWinRate": 0.5,
                "gameCreation": BASE_TS,
            }
        ]
        for i in range(24):
            matches.append(
                {
                    "champion": "Shen",
                    "win": i < 20,  # 20W-4L (83.3%)
                    "opponentWinRate": 0.52,
                    "gameCreation": BASE_TS + (i + 1) * HOUR_MS,
                }
            )
        for i in range(24):
            matches.append(
                {
                    "champion": "Darius",
                    "win": i < 4,  # 4W-20L (16.7%)
                    "opponentWinRate": 0.48,
                    "gameCreation": BASE_TS + (i + 30) * HOUR_MS,
                }
            )
        res = pers.profile({"matches": matches})
        by_champ = {r["champion"]: r for r in res["championStrength"]}
        # 20W-4L Shen must outrank 1W-0L Fiora due to EB shrinkage.
        self.assertEqual(res["championStrength"][0]["champion"], "Shen")
        self.assertGreater(
            by_champ["Shen"]["adjustedStrength"], by_champ["Fiora"]["adjustedStrength"]
        )
        self.assertEqual(by_champ["Shen"]["confidenceTier"], "strong")
        self.assertEqual(by_champ["Fiora"]["confidenceTier"], "descriptive")
        self.assertFalse(by_champ["Fiora"]["separableFromNeutral"])
        # Shen and Darius are far apart -> different tierGroup.
        self.assertLess(by_champ["Shen"]["tierGroup"], by_champ["Darius"]["tierGroup"])

    def test_placebo_neutral_history_emits_no_false_signals(self):
        matches = []
        for i in range(20):
            matches.append(
                {
                    "champion": "Shen",
                    "laneOpponent": "Garen",
                    "win": (i % 2 == 0),
                    "opponentWinRate": 0.5,
                    "deaths": 3,
                    "gameCreation": BASE_TS + (i // 4) * DAY_MS + (i % 4) * 35 * 60_000,
                    "durationSeconds": 1800,
                }
            )
        res = pers.profile({"matches": matches})
        shen = res["championStrength"][0]
        self.assertAlmostEqual(shen["adjustedStrength"], 0.5, places=4)
        self.assertAlmostEqual(shen["adjustedDeltaPp"], 0.0, places=2)
        self.assertFalse(shen["separableFromNeutral"])
        self.assertEqual(res["recommendedPoolBans"], [])
        self.assertFalse(res["sessionEffects"]["fatigue"]["detected"])
        self.assertFalse(res["sessionEffects"]["tilt"]["detected"])

    def test_pool_suggestion_weights_recency_and_tracks_practice_effect(self):
        matches = []
        # Stale champion played 120 days ago (8 games, 5W-3L)
        for i in range(8):
            matches.append(
                {
                    "champion": "Garen",
                    "role": "TOP",
                    "win": i < 5,
                    "gameCreation": BASE_TS + i * HOUR_MS,
                }
            )
        # Active champion played recently (8 games, 2W-2L early -> 4W-0L late: improving!)
        recent_start = BASE_TS + 120 * DAY_MS
        for i in range(8):
            matches.append(
                {
                    "champion": "Shen",
                    "role": "TOP",
                    "win": i in (0, 2, 4, 5, 6, 7),
                    "gameCreation": recent_start + i * HOUR_MS,
                }
            )
        res = pers.profile({"matches": matches})
        self.assertEqual(res["suggestedPool"][0]["champion"], "Shen")
        self.assertEqual(res["suggestedPool"][0]["daysSincePlayed"], 0.0)
        self.assertGreater(res["suggestedPool"][1]["daysSincePlayed"], 100.0)
        self.assertGreater(res["suggestedPool"][0]["practiceDeltaPp"], 0.0)


class MatchupCompBanDuoPatchTests(unittest.TestCase):
    def test_enemy_composition_weaknesses_and_cross_role_pool_bans(self):
        matches = []
        # 6 losses against heavy AP + Darius lane + Syndra mid
        for i in range(6):
            matches.append(
                {
                    "champion": "Shen",
                    "role": "TOP",
                    "laneOpponent": "Darius",
                    "enemyTeam": ["Darius", "Amumu", "Syndra", "Kai'Sa", "Lulu"],
                    "win": False,
                    "opponentWinRate": 0.5,
                    "gameCreation": BASE_TS + i * DAY_MS,
                }
            )
        # 4 wins against heavy AD comps
        for i in range(4):
            matches.append(
                {
                    "champion": "Shen",
                    "role": "TOP",
                    "laneOpponent": "Garen",
                    "enemyTeam": ["Garen", "Vi", "Zed", "Jinx", "Pyke"],
                    "win": True,
                    "opponentWinRate": 0.5,
                    "gameCreation": BASE_TS + (i + 10) * DAY_MS,
                }
            )
        res = pers.profile({"matches": matches})
        # Darius (lane threat) ranks #1 ban; Syndra/Amumu/Lulu appear in cross-role bans; Shen never banned.
        self.assertEqual(res["recommendedPoolBans"][0], "Darius")
        self.assertNotIn("Shen", res["recommendedPoolBans"])
        self.assertTrue(
            any(b["scope"] == "enemy_team" for b in res["banRecommendations"])
        )
        weak = {w["archetype"]: w for w in res["enemyCompositionWeaknesses"]}
        self.assertIn("heavy_ap", weak)
        self.assertIn("heavy_ad", weak)
        self.assertLess(
            weak["heavy_ap"]["adjustedStrength"], weak["heavy_ad"]["adjustedStrength"]
        )

    def test_duo_synergy_vs_solo_and_ally_combinations(self):
        matches = []
        # 10 solo games: 4W-6L
        for i in range(10):
            matches.append(
                {
                    "champion": "Shen",
                    "win": i < 4,
                    "opponentWinRate": 0.5,
                    "gameCreation": BASE_TS + i * DAY_MS,
                }
            )
        # 10 duo games with "kai" on Kai'Sa: 9W-1L
        for i in range(10):
            matches.append(
                {
                    "champion": "Shen",
                    "duo": "kai",
                    "duoChampion": "Kai'Sa",
                    "allyTeam": ["Vi", "Ahri", "Kai'Sa", "Leona"],
                    "win": i < 9,
                    "opponentWinRate": 0.52,
                    "gameCreation": BASE_TS + (i + 15) * DAY_MS,
                }
            )
        res = pers.profile({"matches": matches})
        duo = res["duoSynergy"][0]
        self.assertEqual(duo["duo"], "kai")
        self.assertGreater(duo["vsSoloDeltaPp"], 15.0)
        self.assertTrue(duo["separableFromSolo"])
        self.assertTrue(any("Kai'Sa" in c for c in duo["topCombos"]))
        combos = {(c["champion"], c["ally"]): c for c in res["duoCombinations"]}
        self.assertIn(("Shen", "Kai'Sa"), combos)
        self.assertEqual(combos[("Shen", "Kai'Sa")]["confirmedDuoGames"], 10)

    def test_semantic_patch_order_and_patch_alerts(self):
        matches = []
        # Patch 16.9: 8W-0L with item 3068, plus 2 uncommon wins with item 3075
        for i in range(8):
            matches.append(
                {
                    "champion": "Shen",
                    "patch": "16.9",
                    "win": True,
                    "opponentWinRate": 0.5,
                    "items": [3075 if i < 2 else 3068, 3047],
                    "runes": [8437, 8446, 8473, 8451, 9104, 8299],
                    "gameCreation": BASE_TS + i * DAY_MS,
                }
            )
        # Patch 16.10: 1W-7L with item 3068 (sharp drop!)
        for i in range(8):
            matches.append(
                {
                    "champion": "Shen",
                    "patch": "16.10",
                    "win": i == 0,
                    "opponentWinRate": 0.5,
                    "items": [3068, 3047],
                    "runes": [8437, 8446, 8473, 8451, 9104, 8299],
                    "gameCreation": BASE_TS + (i + 10) * DAY_MS,
                }
            )
        res = pers.profile(
            {
                "matches": matches,
                "patchMeta": {
                    "patch": "16.10",
                    "previousPatch": "16.9",
                    "champions": {"Shen": -2.6},
                    "items": {"3068": -2.0},
                    "indirectBeneficiaries": [
                        {
                            "champion": "Shen",
                            "deltaPp": 1.5,
                            "reason": "Top counter nerfed.",
                        }
                    ],
                },
            }
        )
        # Semantic sort: 16.9 comes BEFORE 16.10 (not lexicographic!).
        self.assertEqual([p["patch"] for p in res["patchImpact"]], ["16.9", "16.10"])
        self.assertLess(res["patchImpact"][1]["deltaPp"], -15.0)
        alert_kinds = {a["kind"] for a in res["patchAlerts"]}
        self.assertIn("champion_shift", alert_kinds)
        self.assertIn("item_shift", alert_kinds)
        self.assertIn("indirect_benefit", alert_kinds)
        self.assertIn("uncommon_build", alert_kinds)


class TimelineMistakesAndSessionsTests(unittest.TestCase):
    def test_timeline_mistake_detection_and_causal_improvement_tracking(self):
        matches = []
        # Games 0-1: recurring early deaths, pre-dragon deaths, unwarded deaths, unspent gold, thrown lead
        for i in range(2):
            matches.append(
                {
                    "champion": "Shen",
                    "role": "TOP",
                    "win": False,
                    "deaths": 8,
                    "durationSeconds": 1500,
                    "participantId": 1,
                    "gameCreation": BASE_TS + i * DAY_MS,
                    "timeline": _timeline_fixture(
                        early_deaths=2,
                        pre_dragon_death=True,
                        warded=False,
                        unspent_gold=1800,
                        mid_gold_lead=2000,
                    ),
                }
            )
        # Games 2-6: player fixes early deaths & pre-dragon deaths, but STILL dies with 1800 unspent gold? No, fixes all except unwarded!
        for i in range(2, 7):
            matches.append(
                {
                    "champion": "Shen",
                    "role": "TOP",
                    "win": True,
                    "deaths": 2,
                    "durationSeconds": 1800,
                    "participantId": 1,
                    "gameCreation": BASE_TS + i * DAY_MS,
                    "timeline": _timeline_fixture(
                        early_deaths=0,
                        pre_dragon_death=False,
                        warded=True,
                        unspent_gold=400,
                        mid_gold_lead=2000,
                    ),
                }
            )
        res = pers.profile({"matches": matches})
        by_pat = {m["pattern"]: m for m in res["recurringMistakes"]}
        self.assertIn("Early lane deaths (2+ before 10m)", by_pat)
        self.assertIn("Pre-objective death before enemy objective", by_pat)
        self.assertIn("Dying with 1500+ unspent gold", by_pat)
        self.assertIn("Unconverted mid-game gold lead", by_pat)
        early = by_pat["Early lane deaths (2+ before 10m)"]
        self.assertEqual(early["source"], "timeline")
        self.assertEqual(early["followUpOpportunities"], 5)
        self.assertEqual(early["improvedGames"], 5)
        self.assertEqual(early["improvementRate"], 1.0)
        self.assertEqual(early["status"], "improving")
        self.assertGreater(res["mistakeImprovement"]["improvingCount"], 0)
        self.assertEqual(res["evidence"]["timelineMatches"], 7)

    def test_consistency_fatigue_tilt_and_prefix_invariance(self):
        matches = []
        # 5 separate sessions (each separated by 1 day > 90m).
        # In each session: games 1-2 are wins (perf 82), game 3 is loss (perf 40), games 4-5 are post-loss fatigue losses (perf 22).
        for s in range(5):
            session_start = BASE_TS + s * DAY_MS
            pattern = [
                (True, 85.0, 2),
                (True, 80.0, 2),
                (False, 40.0, 5),
                (False, 22.0, 8),
                (False, 18.0, 9),
            ]
            for g, (won, perf, deaths) in enumerate(pattern):
                matches.append(
                    {
                        "champion": "Ahri",
                        "win": won,
                        "performance": perf,
                        "deaths": deaths,
                        "opponentWinRate": 0.5,
                        "durationSeconds": 1800,
                        "gameCreation": session_start + g * 40 * 60_000,
                    }
                )

        prefix = pers.profile({"matches": matches[:10]})
        full = pers.profile({"matches": matches})

        # Strict prefix invariance of rolling sessionCurve (no future leakage!).
        self.assertEqual(full["sessionCurve"][:10], prefix["sessionCurve"])
        self.assertEqual(full["sessionEffects"]["sessionCount"], 5)
        self.assertEqual(full["sessionEffects"]["longestSession"], 5)
        self.assertTrue(full["sessionEffects"]["fatigue"]["detected"])
        self.assertLess(full["sessionEffects"]["fatigue"]["deltaPp"], -15.0)
        self.assertEqual(full["sessionEffects"]["recommendedSessionCap"], 3)
        self.assertTrue(full["sessionEffects"]["tilt"]["detected"])
        self.assertGreater(full["sessionEffects"]["tilt"]["postLossDeathDelta"], 2.0)
        self.assertIsNotNone(full["consistency"]["streakiness"])
        self.assertGreater(full["consistency"]["streakiness"], 0.0)

    def test_mistake_persisting_awaiting_and_summary_detectors(self):
        # 5 games: earlyDeaths persists in all 5, visionScore is low only in last 2 (awaiting followup).
        matches = []
        for i in range(5):
            matches.append(
                {
                    "champion": "Lux",
                    "role": "MIDDLE",
                    "win": False,
                    "earlyDeaths": 2,
                    "visionScore": 6 if i >= 3 else 25,
                    "durationSeconds": 1800,
                    "gameCreation": BASE_TS + i * DAY_MS,
                }
            )
        res = pers.profile({"matches": matches})
        by_pat = {m["pattern"]: m for m in res["recurringMistakes"]}
        self.assertEqual(
            by_pat["Early lane deaths (2+ before 10m)"]["status"], "persisting"
        )
        self.assertEqual(
            by_pat["Early lane deaths (2+ before 10m)"]["followUpOpportunities"], 3
        )
        self.assertEqual(by_pat["Low vision pace"]["status"], "awaiting_followup")
        self.assertEqual(by_pat["Low vision pace"]["followUpOpportunities"], 0)
        self.assertEqual(res["mistakeImprovement"]["persistingCount"], 1)
        self.assertEqual(res["mistakeImprovement"]["awaitingFollowUpCount"], 1)


class ChronologicalLeakageAndPersonalizeTests(unittest.TestCase):
    def test_as_of_cutoff_blocks_all_future_matches(self):
        cutoff = BASE_TS + 10 * DAY_MS
        past_matches = [
            {
                "champion": "Shen",
                "role": "TOP",
                "laneOpponent": "Darius",
                "win": True,
                "opponentWinRate": 0.5,
                "gameCreation": BASE_TS + i * DAY_MS,
            }
            for i in range(6)
        ]
        future_matches = [
            {
                "champion": "Garen",
                "role": "TOP",
                "laneOpponent": "Jax",
                "win": False,
                "opponentWinRate": 0.5,
                "gameCreation": cutoff + i * DAY_MS,
            }
            for i in range(10)
        ]

        prof_past = pers.profile({"matches": past_matches, "asOfMs": cutoff})
        prof_with_future = pers.profile(
            {"matches": past_matches + future_matches, "asOfMs": cutoff}
        )
        self.assertEqual(prof_with_future["evidence"]["excludedFutureMatches"], 10)
        self.assertEqual(
            prof_past["championStrength"], prof_with_future["championStrength"]
        )
        self.assertEqual(prof_past["suggestedPool"], prof_with_future["suggestedPool"])
        self.assertEqual(
            prof_past["hardestMatchups"], prof_with_future["hardestMatchups"]
        )

        req_past = {
            "role": "TOP",
            "side": "blue",
            "pool": [],
            "picks": [],
            "bans": [],
            "asOfMs": cutoff,
            "personalMatches": past_matches,
        }
        req_future = {**req_past, "personalMatches": past_matches + future_matches}
        e_past = pers.personalize(req_past)
        e_future = pers.personalize(req_future)
        self.assertEqual(e_past["pool"], e_future["pool"])
        self.assertEqual(e_future["personalization"]["excludedFutureMatches"], 10)
        self.assertEqual(e_future["personalization"]["matchCount"], 6)

    def test_personalize_passthrough_without_personal_matches(self):
        req = {"role": "TOP", "side": "blue", "pool": ["Shen"], "picks": [], "bans": []}
        original = copy.deepcopy(req)
        out = pers.personalize(req)
        self.assertEqual(req, original)
        self.assertEqual(out["pool"], ["Shen"])
        self.assertFalse(out["personalization"]["applied"])
        self.assertTrue(out["personalization"]["sparseHistory"])

    def test_personalize_draft_enriches_pool_and_integrates_with_live_draft_adapter(
        self,
    ):
        # Build personal history: strong on Shen (16W-4L), weak on Garen (2W-10L), struggles vs Darius.
        history = []
        for i in range(20):
            history.append(
                {
                    "champion": "Shen",
                    "role": "TOP",
                    "laneOpponent": "Jax" if i < 16 else "Darius",
                    "win": i < 16,
                    "opponentWinRate": 0.52,
                    "gameCreation": BASE_TS + i * DAY_MS,
                }
            )
        for i in range(12):
            history.append(
                {
                    "champion": "Garen",
                    "role": "TOP",
                    "laneOpponent": "Darius",
                    "win": i < 2,
                    "opponentWinRate": 0.5,
                    "gameCreation": BASE_TS + i * DAY_MS,
                }
            )

        # 1. Board request with empty games/wins (matches test_serve.board())
        counts = {"blue": 0, "red": 0}
        order = []
        for team in schema.ORDER:
            counts[team] += 1
            order.append({"side": team, "slot": counts[team]})
        empty_slot = {
            "championId": None,
            "hover": False,
            "roleOverride": None,
            "riotId": None,
        }
        board_req = {
            "version": 1,
            "userRole": "TOP",
            "userSide": "red",
            "userPickSlot": 3,
            "patch": "16.23",
            "pickOrder": order,
            "bans": [86] + [None] * 9,
            "blue": [{**empty_slot, "championId": 122, "roleOverride": "TOP"}]
            + [empty_slot] * 4,
            "red": [empty_slot] * 5,
            "pool": [{"championId": 98, "role": "TOP", "games": None, "wins": None}],
            "personalMatches": history,
        }
        with tempfile.TemporaryDirectory() as tmp:
            validated = schema.validate(
                schema.DRAFT, copy.deepcopy(board_req), Path(tmp)
            )
            baseline_adapter = live_adapters.LiveDraftAdapter()
            base_res = baseline_adapter.recommend(validated)

            enriched = pers.personalize(validated)
            self.assertTrue(enriched["personalization"]["applied"])
            self.assertTrue(enriched["personalization"]["poolEnriched"])
            self.assertEqual(enriched["pool"][0]["championId"], 98)
            self.assertEqual(enriched["pool"][0]["games"], 20)
            self.assertEqual(enriched["pool"][0]["wins"], 16)
            self.assertGreater(enriched["pool"][0]["personalMasteryLogit"], 0.0)
            # Enemy Darius (122) is revealed on blue side -> personal matchup evidence surfaced!
            self.assertTrue(enriched["personalization"]["matchupEvidence"])
            self.assertEqual(
                enriched["personalization"]["matchupEvidence"][0]["enemy"], 122
            )

            pers_res = baseline_adapter.recommend(enriched)
            self.assertGreater(
                pers_res["bestPoolPick"]["score"], base_res["bestPoolPick"]["score"]
            )
            # Compatible with schemas.board_response
            board_out = schema.board_response(
                enriched,
                pers_res,
                {"version": "test", "generatedAt": "2026-12-13T00:00:00Z"},
                api.champion_id,
            )
            self.assertEqual(board_out["history"]["poolGames"], 20)
            self.assertFalse(board_out["history"]["sparse"])

        # 2. Compact draft request with empty pool auto-populates from role-filtered suggestedPool
        compact = {
            "role": "TOP",
            "side": "blue",
            "pool": [],
            "picks": [],
            "bans": [],
            "hovers": [],
            "overrides": {},
            "pickOrder": [
                {"side": s, "slot": None, "role": None} for s in schema.ORDER
            ],
            "simulatedOrder": True,
            "personalMatches": history,
        }
        compact_enriched = pers.personalize(compact)
        self.assertEqual(compact_enriched["pool"][0]["champion"], "Shen")
        self.assertGreater(compact_enriched["pool"][0]["games"], 0)
        # Compatible with inference_server.recommend
        rec_out = api.recommend(compact_enriched, [], api.evaluate)
        self.assertEqual(rec_out["bestPoolPick"]["champion"], "Shen")

    def test_personalize_build_preserves_pins_and_surfaces_loadout_evidence(self):
        history = []
        for i in range(10):
            use_alt = i < 3
            history.append(
                {
                    "champion": "Shen",
                    "role": "TOP",
                    "laneOpponent": "Ahri",
                    "enemyTeam": ["Ahri", "Amumu", "Lux", "Jinx", "Lulu"],
                    "patch": "16.23",
                    "win": True if use_alt else (i % 2 == 0),
                    "opponentWinRate": 0.5,
                    "deaths": 9 if i in (0, 1, 2, 4, 6) else 2,
                    "durationSeconds": 1600,
                    "items": [3111 if use_alt else 3047, 3068],
                    "runes": [8437, 8446, 8473, 8451, 9104, 8299],
                    "summonerSpells": [4, 12],
                    "gameCreation": BASE_TS + i * DAY_MS,
                }
            )
        build_req = {
            "champion": "Shen",
            "role": "TOP",
            "patch": "16.23",
            "laneOpponent": "Ahri",
            "enemyTeam": ["Ahri", "Amumu", "Lux"],
            "aheadEnemy": "Lux",
            "pinnedChoices": {"summonerSpells": [4, 14]},
            "personalMatches": history,
        }
        snapshot = copy.deepcopy(build_req)
        enriched = pers.personalize(build_req)
        # Input is never mutated and pinnedChoices are preserved verbatim.
        self.assertEqual(build_req, snapshot)
        self.assertEqual(enriched["pinnedChoices"], {"summonerSpells": [4, 14]})

        p = enriched["personalization"]
        self.assertTrue(p["applied"])
        self.assertEqual(p["kind"], "build")
        self.assertEqual(p["buildHistory"]["games"], 10)
        self.assertEqual(p["buildHistory"]["respectedPins"], ["summonerSpells"])
        self.assertTrue(p["buildHistory"]["items"])
        self.assertTrue(p["buildHistory"]["uncommonBuilds"])
        self.assertEqual(p["buildHistory"]["uncommonBuilds"][0]["item"], "3111")
        self.assertTrue(p["matchupEvidence"])
        self.assertEqual(p["matchupEvidence"][0]["scope"], "champion_vs_enemy")
        self.assertTrue(
            any(g["kind"] == "survivability_caution" for g in p["buildGuidance"])
        )

        # Compatible with LiveChoicesAdapter.evaluate and inference_server.evaluate
        with tempfile.TemporaryDirectory() as tmp:
            adapter = live_adapters.LiveChoicesAdapter(Path(tmp))
            eval_out = adapter.evaluate(enriched)
            self.assertEqual(eval_out["modelBest"]["summonerSpells"], [4, 14])
            fallback_out = api.evaluate(enriched)
            self.assertEqual(fallback_out["modelBest"]["summonerSpells"], [4, 14])

    def test_personalize_raw_board_and_role_specific_history(self):
        # Lux has 8W-0L in MIDDLE, 0W-6L in UTILITY. Requesting MIDDLE should use role_history (8W-0L).
        history = [
            {
                "champion": "Lux",
                "role": "MIDDLE",
                "laneOpponent": "Ahri",
                "win": True,
                "opponentWinRate": 0.5,
                "gameCreation": BASE_TS + i * DAY_MS,
            }
            for i in range(8)
        ] + [
            {
                "champion": "Lux",
                "role": "UTILITY",
                "laneOpponent": "Leona",
                "win": False,
                "opponentWinRate": 0.5,
                "gameCreation": BASE_TS + (i + 10) * DAY_MS,
            }
            for i in range(6)
        ]
        empty_slot = {
            "championId": None,
            "hover": False,
            "roleOverride": None,
            "riotId": None,
        }
        raw_board = {
            "version": 1,
            "userRole": "MIDDLE",
            "userSide": "blue",
            "userPickSlot": 2,
            "patch": "16.23",
            "blue": [empty_slot] * 5,
            "red": [{**empty_slot, "championId": 103, "roleOverride": "MIDDLE"}]
            + [empty_slot] * 4,
            "bans": [238] + [None] * 9,
            "pool": [{"championId": 99, "role": "MIDDLE", "games": None, "wins": None}],
            "personalMatches": history,
        }
        enriched = pers.personalize(raw_board)
        self.assertEqual(enriched["pool"][0]["championId"], 99)
        self.assertEqual(enriched["pool"][0]["games"], 8)
        self.assertEqual(enriched["pool"][0]["wins"], 8)
        self.assertEqual(
            enriched["personalization"]["poolChanges"][0]["source"], "role_history"
        )
        self.assertEqual(
            enriched["personalization"]["matchupEvidence"][0]["enemy"], 103
        )


if __name__ == "__main__":
    unittest.main()
