import gzip
import json
import tempfile
import unittest
from pathlib import Path

import numpy as np

from coach_rating import (
    CATEGORIES,
    event_importance,
    events_by_interval,
    load_predictions,
    make_references,
    percentile,
    player_reference,
    rate_match,
    read_archive,
    score_match_output,
)


def _base_players():
    roles = ("TOP", "JUNGLE", "MIDDLE", "BOTTOM", "UTILITY")
    return [
        {
            "participantId": i,
            "teamId": 100 if i <= 5 else 200,
            "teamPosition": roles[(i - 1) % 5],
            "championName": f"Champ{i}",
            "puuid": f"p{i}",
            "win": i <= 5,
        }
        for i in range(1, 11)
    ]


class CoachRatingTest(unittest.TestCase):
    def test_death_sign_is_always_negative_even_when_victims_team_wins_fight(self):
        players = _base_players()

        def frame(timestamp, events):
            return {
                "timestamp": timestamp,
                "events": events,
                "participantFrames": {
                    str(i): {"totalGold": 1000, "xp": 1000, "minionsKilled": 10, "jungleMinionsKilled": 0}
                    for i in range(1, 11)
                },
            }

        # Blue wins a 2-for-1 fight (delta = +0.15): Blue player 1 dies, while Blue 2 & 3 kill Red 6 & 7.
        events = [
            {"type": "CHAMPION_KILL", "timestamp": 140000, "killerId": 6, "victimId": 1, "assistingParticipantIds": []},
            {"type": "CHAMPION_KILL", "timestamp": 145000, "killerId": 2, "victimId": 6, "assistingParticipantIds": [3]},
            {"type": "CHAMPION_KILL", "timestamp": 148000, "killerId": 3, "victimId": 7, "assistingParticipantIds": [2]},
        ]
        archive = {
            "match": {"info": {"participants": players}},
            "timeline": {"info": {"frames": [frame(120000, []), frame(180000, events), frame(190000, [])]}},
        }
        _, contributions, moments = rate_match(archive, np.array([2, 3]), np.array([0.50, 0.65]))
        # Blue player 1 died -> MUST have strictly negative deaths impact despite Blue gaining +15%!
        self.assertLess(contributions[0, CATEGORIES.index("deaths")], 0.0)
        # Red victims 6 & 7 also have strictly negative deaths impact.
        self.assertLess(contributions[5, CATEGORIES.index("deaths")], 0.0)
        self.assertLess(contributions[6, CATEGORIES.index("deaths")], 0.0)
        # Blue killers 2 & 3 have positive fights impact.
        self.assertGreater(contributions[1, CATEGORIES.index("fights")], 0.0)
        self.assertGreater(contributions[2, CATEGORIES.index("fights")], 0.0)
        self.assertEqual(len(moments[0]["events"]), 3)

    def test_signed_economy_penalizes_player_getting_crushed_in_lane(self):
        players = _base_players()

        def frame(timestamp, golds):
            return {
                "timestamp": timestamp,
                "events": [],
                "participantFrames": {
                    str(i): {"totalGold": golds[i - 1], "xp": 0, "minionsKilled": 0, "jungleMinionsKilled": 0}
                    for i in range(1, 11)
                },
            }

        # Minute 2 -> 3: Blue wins the minute (+0.12), driven by Blue Bot (+1500g vs Red Bot +200g),
        # while Blue Top gets crushed (+100g vs Red Top +1000g)!
        g_start = [500] * 10
        g_end = [600, 1000, 1000, 2000, 1000, 1500, 1000, 1000, 700, 1000]
        archive = {
            "match": {"info": {"participants": players}},
            "timeline": {"info": {"frames": [frame(120000, g_start), frame(180000, g_end), frame(190000, g_end)]}},
        }
        _, contributions, _ = rate_match(archive, np.array([2, 3]), np.array([0.50, 0.62]))
        laning_idx = CATEGORIES.index("laning")
        # Blue Bot outperformed lane opponent -> positive laning credit.
        self.assertGreater(contributions[3, laning_idx], 0.0)
        # Blue Top got crushed by Red Top -> STRICTLY NEGATIVE laning impact (never positive!).
        self.assertLess(contributions[0, laning_idx], 0.0)
        # Red Top crushed Blue Top -> positive laning credit, zero-sum with Blue Top!
        self.assertAlmostEqual(contributions[0, laning_idx], -contributions[5, laning_idx], places=12)

    def test_baron_dominates_stealth_ward_in_same_minute(self):
        players = _base_players()

        def frame(timestamp, events):
            return {
                "timestamp": timestamp,
                "events": events,
                "participantFrames": {
                    str(i): {"totalGold": 5000, "xp": 5000, "minionsKilled": 50, "jungleMinionsKilled": 0}
                    for i in range(1, 11)
                },
            }

        baron = {
            "type": "ELITE_MONSTER_KILL",
            "timestamp": 1250000,
            "killerId": 2,
            "killerTeamId": 100,
            "monsterType": "BARON_NASHOR",
            "assistingParticipantIds": [],
        }
        ward = {"type": "WARD_PLACED", "timestamp": 1240000, "creatorId": 5, "wardType": "SIGHT_WARD"}
        archive = {
            "match": {"info": {"participants": players}},
            "timeline": {"info": {"frames": [frame(1200000, []), frame(1260000, [ward, baron]), frame(1270000, [])]}},
        }
        _, contributions, _ = rate_match(archive, np.array([20, 21]), np.array([0.50, 0.72]))
        baron_credit = contributions[1, CATEGORIES.index("objectives")]
        ward_credit = contributions[4, CATEGORIES.index("vision")]
        self.assertGreater(event_importance(baron), 50.0 * event_importance(ward))
        self.assertGreater(baron_credit, 50.0 * ward_credit)

    def test_arbitrary_match_scoring_outside_early_stop_and_calibrate(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            run_dir = root / "run1"
            run_dir.mkdir()
            np.savez(
                run_dir / "predictions.npz",
                match_id=np.array(["EUW1_LIVE99", "EUW1_LIVE99"]),
                minute=np.array([2, 3]),
                split=np.array(["live", "live"]),
                raw=np.array([0.5, 0.6]),
            )
            preds = load_predictions([run_dir])
            self.assertIn("EUW1_LIVE99", preds)
            archive = {
                "match": {
                    "metadata": {"matchId": "EUW1_LIVE99"},
                    "info": {
                        "queueId": 420,
                        "gameVersion": "16.25.1",
                        "gameCreation": 9_999_999,
                        "gameDuration": 600,
                        "participants": _base_players(),
                    },
                },
                "timeline": {
                    "info": {
                        "frames": [
                            {"timestamp": 120000, "events": [], "participantFrames": {str(i): {"totalGold": 500, "xp": 500, "minionsKilled": 10, "jungleMinionsKilled": 0} for i in range(1, 11)}},
                            {"timestamp": 180000, "events": [], "participantFrames": {str(i): {"totalGold": 800, "xp": 800, "minionsKilled": 18, "jungleMinionsKilled": 0} for i in range(1, 11)}},
                            {"timestamp": 190000, "events": [], "participantFrames": {str(i): {"totalGold": 800, "xp": 800, "minionsKilled": 18, "jungleMinionsKilled": 0} for i in range(1, 11)}},
                        ]
                    }
                },
            }
            arch_dir = root / "archives"
            arch_dir.mkdir()
            with gzip.open(arch_dir / "EUW1_LIVE99.json.gz", "wt", encoding="utf8") as handle:
                json.dump(archive, handle)
            loaded = read_archive(arch_dir, "EUW1_LIVE99")
            scored = score_match_output(loaded, np.array([2, 3]), np.array([0.5, 0.6]))
            self.assertEqual(len(scored["players"]), 10)
            self.assertTrue(all(0.0 <= p["score"] <= 100.0 for p in scored["players"]))

    def test_event_uses_frame_timestamp_not_rounded_minute(self):
        players = _base_players()

        def frame(timestamp, events):
            return {
                "timestamp": timestamp,
                "events": events,
                "participantFrames": {
                    str(i): {"totalGold": 0, "xp": 0, "minionsKilled": 0, "jungleMinionsKilled": 0}
                    for i in range(1, 11)
                },
            }

        ward = {"type": "WARD_PLACED", "timestamp": 180100, "creatorId": 1, "wardType": "CONTROL_WARD"}
        archive = {
            "match": {"info": {"participants": players}},
            "timeline": {"info": {"frames": [frame(120100, []), frame(180200, [ward]), frame(190000, [])]}},
        }
        _, contributions, moments = rate_match(archive, np.array([2, 3]), np.array([0.5, 0.6]))
        self.assertGreater(contributions[0, CATEGORIES.index("vision")], 0)
        self.assertEqual(moments[0]["events"][0]["type"], "WARD_PLACED")

    def test_boundaries_and_out_of_order_events(self):
        wards = [{"type": "WARD_PLACED", "timestamp": t, "creatorId": 2}
                 for t in (101, 200, 150, 100, 301, 300, 201)]
        groups = events_by_interval([{"events": wards}], [100, 200, 300])
        self.assertEqual(
            [[event["timestamp"] for event, _ in group] for group in groups],
            [[], [101, 200, 150], [300, 201]],
        )

    def test_champion_reference_requires_100_games(self):
        rows = [{"split": "earlyStop", "role": "TOP", "champion": "A", "total": i} for i in range(100)]
        rows += [{"split": "earlyStop", "role": "TOP", "champion": "B", "total": 200}]
        refs = make_references(rows)
        self.assertEqual(len(player_reference(refs, "TOP", "A")), 100)
        self.assertEqual(len(player_reference(refs, "TOP", "B")), 101)
        self.assertEqual(percentile(player_reference(refs, "TOP", "A"), 49.5), 50)


if __name__ == "__main__":
    unittest.main()
