"""Small signed probes for postgame sensitivity estimates."""

import copy
import random
import unittest

from tools.serve.review_values import compare, summarize


class SignedProbe:
    def predict(self, record):
        players = record["match"]["info"]["participants"]
        frames = record["timeline"]["info"]["frames"]
        self.assert_no_end_frame(frames)
        curve = []
        for frame in frames:
            value = 0.5
            for player in players:
                state = frame["participantFrames"][str(player["participantId"])]
                sign = 1 if player["teamId"] == 100 else -1
                value += sign * (
                    0.01 * player["championId"]
                    + (state["totalGold"] + state["currentGold"]) / 100000
                )
            for event in frame["events"]:
                value += 0.03 if event["type"] == "BUILDING_KILL" else -0.04
            curve.append({"winProbability": value})
        return {"timeline": curve}

    @staticmethod
    def assert_no_end_frame(frames):
        if any(f.get("end") for f in frames):
            raise AssertionError("Terminal frame used")


def fixture():
    players = [
        {"teamId": i * 100, "participantId": i, "championId": i, "teamPosition": "TOP"}
        for i in (1, 2)
    ]
    frames = [
        {
            "timestamp": t,
            "participantFrames": {
                "1": {"totalGold": 5000 + lead, "currentGold": 500},
                "2": {"totalGold": 5000, "currentGold": 500},
            },
            "events": [],
        }
        for t, lead in [(0, 0), (300000, 2000)]
    ]
    frames[1]["events"] = [
        {"type": "BUILDING_KILL", "teamId": 200, "buildingType": "TOWER_BUILDING"},
        {"type": "ELITE_MONSTER_KILL", "killerId": 2, "monsterType": "BARON_NASHOR"},
    ]
    return {
        "match": {
            "info": {"participants": players, "teams": [{"bans": [{"championId": 3}]}]}
        },
        "timeline": {"info": {"frames": [*frames, {"end": True}]}},
    }


class ReviewValueTests(unittest.TestCase):
    def test_scoring_perspective_and_event_timing(self):
        record = fixture()
        original = copy.deepcopy(record)
        result = compare(
            SignedProbe(), record, {"TOP": [1, 2, 3, 4]}, random.Random(42)
        )
        self.assertEqual(original, record)
        self.assertAlmostEqual(result["scaling", "TOP", 5, "ahead", 1, 4][0], 3.0)
        self.assertAlmostEqual(result["scaling", "TOP", 5, "behind", 2, 4][0], 2.0)
        for band in ("ahead", "behind"):
            self.assertAlmostEqual(result["gold", "TOP", 5, band][0], 1.0)
        self.assertAlmostEqual(result["objective", "BARON_NASHOR", 5, "even"][0], 4.0)
        self.assertAlmostEqual(result["objective", "TOWER_BUILDING", 5, "even"][0], 3.0)

    def test_no_legal_alternative_and_even_boundary(self):
        record = fixture()
        record["timeline"]["info"]["frames"][1]["participantFrames"]["1"][
            "totalGold"
        ] = 6500
        result = summarize(
            [compare(SignedProbe(), record, {"TOP": [1, 2, 3]}, random.Random(42))]
        )
        self.assertEqual(result["scaling"], [])
        (row,) = result["gold"]
        self.assertEqual(
            (row["band"], row["games"], row["comparisons"]), ("even", 1, 2)
        )
        self.assertIsNone(row["matchSE"])

    def test_average_within_games_before_computing_uncertainty(self):
        key = ("objective", "DRAGON", 10, "even")
        (row,) = summarize([{key: [2.0, 4.0]}, {key: [7.0]}])["objective"]
        self.assertEqual(row["games"], 2)
        self.assertEqual(row["comparisons"], 3)
        self.assertAlmostEqual(row["meanDeltaPp"], 5)
        self.assertAlmostEqual(row["matchSE"], 2)
