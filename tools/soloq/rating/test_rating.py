"""Unit tests for the Greenfield C5 Dual Per-Game Player Rating Engine."""

from __future__ import annotations

import copy
import sys
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))

from engine import (  # noqa: E402
    PILLARS,
    DualRatingEngine,
    PerformanceBaseline,
    compute_conversion_metrics,
    extract_decisive_moments,
)

ROLES = ("TOP", "JUNGLE", "MIDDLE", "BOTTOM", "UTILITY")


def _build_match_archive(win_blue: bool = True) -> dict:
    participants = []
    for i in range(1, 11):
        blue = i <= 5
        role = ROLES[(i - 1) % 5]
        # Give Blue ADC (slot 4) strong stats, Blue Top (slot 1) weak stats, and Support (slot 5) great vision!
        kills = 9 if i == 4 else (1 if i == 1 else 3)
        deaths = 1 if i == 4 else (7 if i == 1 else 3)
        assists = 14 if i == 5 else (6 if i == 4 else 4)
        gold = 14500 if i == 4 else (8200 if i == 1 else 10800)
        cs = 230 if i == 4 else (130 if i == 1 else (35 if role == "UTILITY" else 175))
        dmg = 28000 if i == 4 else (9500 if i == 1 else (7500 if role == "UTILITY" else 16000))
        vis = 68 if i == 5 else 22
        participants.append({
            "participantId": i,
            "puuid": f"puuid-{i}",
            "teamId": 100 if blue else 200,
            "championId": 100 + i,
            "championName": f"Hero{i}",
            "teamPosition": role,
            "win": win_blue if blue else not win_blue,
            "kills": kills,
            "deaths": deaths,
            "assists": assists,
            "goldEarned": gold,
            "totalMinionsKilled": cs,
            "neutralMinionsKilled": 90 if role == "JUNGLE" else 0,
            "totalDamageDealtToChampions": dmg,
            "visionScore": vis,
            "visionWardsBoughtInGame": 9 if i == 5 else 2,
            "wardsKilled": 14 if i == 5 else 3,
            "damageDealtToObjectives": 14000 if role in ("JUNGLE", "BOTTOM") else 4000,
            "damageDealtToTurrets": 6000 if i == 4 else 1800,
        })

    def make_pframes(minute: int) -> dict:
        out = {}
        for i in range(1, 11):
            blue = i <= 5
            base_gold = 500 + minute * (440 if i == 4 else (290 if i == 1 else 360))
            if blue and minute >= 16:
                base_gold += 450  # Blue builds a gold lead after minute 16
            out[str(i)] = {
                "participantId": i,
                "level": min(18, 1 + minute // 2),
                "xp": minute * (480 if i != 1 else 360),
                "totalGold": base_gold,
                "currentGold": 300,
                "minionsKilled": minute * (8 if i == 4 else (4 if i == 1 else 6)),
                "jungleMinionsKilled": minute * 4 if (i - 1) % 5 == 1 else 0,
                "position": {"x": 4000 if blue else 10000, "y": 4000 if blue else 10000},
                "championStats": {"health": 1200, "healthMax": 1200},
            }
        return out

    events = [
        # Minute 15: Duo kill by Blue ADC (4) + Support (5) on Red ADC (9), followed by Dragon at 16:15!
        {
            "type": "CHAMPION_KILL",
            "timestamp": 905_000,
            "killerId": 4,
            "victimId": 9,
            "assistingParticipantIds": [5],
            "position": {"x": 11500, "y": 3200},
        },
        {
            "type": "ELITE_MONSTER_KILL",
            "timestamp": 975_000,
            "killerId": 2,
            "killerTeamId": 100,
            "monsterType": "DRAGON",
            "monsterSubType": "FIRE_DRAGON",
            "assistingParticipantIds": [4, 5],
            "position": {"x": 9866, "y": 4414},
        },
        # Minute 20: Cross-map trade! Blue takes Baron (TOP_BARON) with 5 teammates,
        # while Red takes Bot Inner Turret (BOT_DRAGON) and kills Blue Top (1)!
        {
            "type": "WARD_PLACED",
            "timestamp": 1_160_000,
            "creatorId": 5,
            "wardType": "SIGHT_WARD",
            "position": {"x": 5200, "y": 10200},
        },
        {
            "type": "ELITE_MONSTER_KILL",
            "timestamp": 1_175_000,
            "killerId": 2,
            "killerTeamId": 100,
            "monsterType": "BARON_NASHOR",
            "assistingParticipantIds": [1, 3, 4, 5],
            "position": {"x": 5007, "y": 10471},
        },
        {
            "type": "CHAMPION_KILL",
            "timestamp": 1_180_000,
            "killerId": 6,
            "victimId": 1,
            "assistingParticipantIds": [],
            "position": {"x": 12000, "y": 2800},
        },
        {
            "type": "BUILDING_KILL",
            "timestamp": 1_185_000,
            "teamId": 100,
            "killerId": 9,
            "buildingType": "TOWER_BUILDING",
            "towerType": "INNER_TURRET",
            "laneType": "BOT_LANE",
            "position": {"x": 12200, "y": 2400},
        },
    ]

    frame_minutes = [0, 1, 2, 10, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23]
    frames = []
    prev_ts = -1
    for m in frame_minutes:
        ts = m * 60_000
        frames.append({
            "timestamp": ts,
            "participantFrames": make_pframes(m),
            "events": [ev for ev in events if prev_ts < ev["timestamp"] <= ts],
        })
        prev_ts = ts
    # Terminal snapshot
    frames.append({"timestamp": 23 * 60_000 + 25_000, "participantFrames": make_pframes(23), "events": []})

    return {
        "match": {
            "metadata": {"matchId": "EUW1_DUAL_1"},
            "info": {
                "queueId": 420,
                "gameVersion": "16.23.1",
                "gameDuration": 23 * 60 + 25,
                "gameCreation": 1_700_000_000_000,
                "participants": participants,
            },
        },
        "timeline": {"info": {"frames": frames}},
    }


class DualRatingEngineTests(unittest.TestCase):
    def test_performance_score_is_strictly_outcome_blind_and_zero_fallback(self):
        engine = DualRatingEngine()
        arch_blue_win = _build_match_archive(win_blue=True)
        arch_red_win = copy.deepcopy(arch_blue_win)
        for p in arch_red_win["match"]["info"]["participants"]:
            p["win"] = not p["win"]

        minutes = [10, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23]
        probs = [0.50, 0.51, 0.54, 0.58, 0.60, 0.61, 0.62, 0.78, 0.80, 0.82, 0.85]
        r1 = engine.rate_match(arch_blue_win, minutes=minutes, probabilities=probs)
        r2 = engine.rate_match(arch_red_win, minutes=minutes, probabilities=probs)

        self.assertEqual(r1["fallback_rate"], 0.0)
        self.assertEqual(len(r1["players"]), 10)
        for p1, p2 in zip(r1["players"], r2["players"]):
            # Strictly 0% win-copying: flipping `win` produces bit-for-bit identical performance scores!
            self.assertEqual(p1["performance_score"], p2["performance_score"])
            self.assertFalse(p1["performance"]["used_fallback"])
            self.assertTrue(0.0 < p1["performance_score"] < 100.0)
            self.assertEqual(set(p1["performance"]["pillars"].keys()), set(PILLARS))
            self.assertIn("top_positive", p1["performance"]["evidence"])
            self.assertIn("top_negative", p1["performance"]["evidence"])

        # Blue ADC (slot 4, 9/1/6, 28k dmg) must score much higher than struggling Blue Top (slot 1, 1/7/4).
        self.assertGreater(r1["players"][3]["performance_score"], r1["players"][0]["performance_score"] + 20.0)

    def test_death_negativity_signed_economy_baron_vs_ward_and_shared_conservation(self):
        engine = DualRatingEngine()
        archive = _build_match_archive(win_blue=True)
        minutes = [10, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23]
        probs = [0.50, 0.51, 0.54, 0.58, 0.60, 0.61, 0.62, 0.78, 0.80, 0.82, 0.85]
        result = engine.rate_match(archive, minutes=minutes, probabilities=probs)

        # 1. Exact Shared Team Impact conservation (5-man Baron never gets double-credited!).
        cons = result["shared_impact_conservation"]
        self.assertGreater(cons["shared_budget_total"], 0.05)
        self.assertAlmostEqual(cons["conservation_error"], 0.0, places=12)
        total_shared_across_players = sum(p["impact"]["shared_team_impact"] for p in result["players"])
        self.assertAlmostEqual(total_shared_across_players, cons["shared_budget_total"], places=12)

        # 2. Death-sign negativity: Blue Top (slot 1) died at minute 20 while Blue won Baron (+16pp) ->
        #    deaths impact MUST still be strictly negative!
        p1_imp = result["players"][0]["impact"]
        self.assertLess(p1_imp["components"]["deaths"], 0.0)

        # 3. Signed economy: Blue Top lagged behind Red Top -> negative economy impact;
        #    Blue ADC outperformed Red ADC -> positive economy impact!
        self.assertLess(p1_imp["components"]["economy"], 0.0)
        self.assertGreater(result["players"][3]["impact"]["components"]["economy"], 0.0)

        # 4. Baron >> Stealth Ward in minute 20!
        p5_imp = result["players"][4]["impact"]
        self.assertGreater(p5_imp["components"]["objectives"], 5.0 * p5_imp["components"]["vision"])

    def test_top_3_decisive_moments_cross_map_trade_and_conversions(self):
        engine = DualRatingEngine()
        archive = _build_match_archive(win_blue=True)
        minutes = [10, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23]
        probs = [0.50, 0.51, 0.54, 0.58, 0.60, 0.61, 0.62, 0.78, 0.80, 0.82, 0.85]
        result = engine.rate_match(archive, minutes=minutes, probabilities=probs)

        moments = result["decisive_moments"]
        self.assertEqual(len(moments), 3)
        # Largest swing is minute 20 (+0.16): Baron vs Bot inner turret + kill on Blue Top -> cross-map trade!
        top_moment = moments[0]
        self.assertEqual(top_moment["minute"], 20)
        self.assertTrue(top_moment["cross_map_trade"]["is_cross_map_trade"])
        self.assertTrue(len(top_moment["death_costs"]) >= 1)
        self.assertLess(top_moment["death_costs"][0]["death_cost_delta_v"], 0.0)

        # Gold-lead conversion & duo-kill conversion (Blue ADC 4 + Sup 5 kill -> Dragon within 120s!).
        conv = result["conversions"]
        self.assertGreater(conv["gold_lead_conversion"]["blue"]["opportunities"], 0)
        self.assertGreater(conv["gold_lead_conversion"]["blue"]["conversion_rate"], 0.5)
        duo_45 = [d for d in conv["duo_kill_conversion"] if d["duo_participants"] == [4, 5]]
        self.assertEqual(len(duo_45), 1)
        self.assertGreaterEqual(duo_45[0]["objectives_secured_after"], 1)

    def test_smooth_baseline_fit_and_world_model_default_scoring(self):
        # Train smooth conditional baseline on synthetic records and verify unseen champion still has 0% fallback.
        baseline = PerformanceBaseline(prior_strength=10.0)
        rows = []
        for idx in range(30):
            rows.append({
                "champion_id": 104,
                "role": "BOTTOM",
                "patch": "16.23",
                "rank_mmr": 2000.0 + (idx % 5) * 100.0,
                "matchup_champion_id": 109,
                "duration_min": 26.0 + (idx % 6),
                "team_gold_context": (idx % 3 - 1) * 1500.0,
                "metrics": {
                    "early_gold_diff": 200.0,
                    "early_xp_diff": 100.0,
                    "early_cs_diff": 5.0,
                    "early_deaths": 1.0,
                    "gold_per_min": 440.0,
                    "cs_per_min": 7.8,
                    "dpm": 720.0,
                    "kp": 0.58,
                    "deaths_per_min": 0.16,
                    "damage_per_death": 4200.0,
                    "vision_per_min": 0.75,
                    "control_wards_per_min": 0.08,
                    "wards_killed_per_min": 0.20,
                    "obj_participation": 0.50,
                    "obj_damage_per_min": 460.0,
                },
            })
        fit_info = baseline.fit(rows)
        self.assertEqual(fit_info["total_records"], 30)
        exp_seen, _, meta_seen = baseline.predict(champion_id=104, role="BOTTOM", patch="16.23", matchup_champion_id=109)
        exp_unseen, _, meta_unseen = baseline.predict(champion_id=9999, role="BOTTOM", patch="16.99", matchup_champion_id=8888)
        self.assertFalse(meta_seen["used_fallback"])
        self.assertFalse(meta_unseen["used_fallback"])
        self.assertTrue(np.isfinite(exp_seen).all() and np.isfinite(exp_unseen).all())

        # Engine can also score an arbitrary match directly using CoachWorldModel (no precomputed predictions needed!).
        engine = DualRatingEngine(performance_baseline=baseline)
        auto_scored = engine.rate_match(_build_match_archive(win_blue=True))
        self.assertEqual(len(auto_scored["players"]), 10)
        self.assertEqual(auto_scored["fallback_rate"], 0.0)


if __name__ == "__main__":
    unittest.main()
