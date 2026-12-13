"""Regression coverage for forecast alignment, support, and pinned choices."""

import json
import unittest
from types import SimpleNamespace

import numpy as np
from scipy.special import expit

from tools.serve.choice_extract import (
    DECISIONS,
    VISITS,
    extract,
    packed_shop,
    unpack_shop,
)
from tools.serve.choice_model import ROW, ChoiceModel, composition, pack_rows
from tools.serve.schemas import ROLES
from tools.soloq.choices.evidence import contrast
from tools.soloq.choices.shop import remaining_cost, supported_pairs


class ChoiceTests(unittest.TestCase):
    def test_exact_timestamp_uses_earlier_frame_and_undo_removes_purchase(self):
        participants = [
            {
                "participantId": i + 1,
                "puuid": str(i),
                "teamId": 100 if i < 5 else 200,
                "teamPosition": ROLES[i % 5],
                "championId": i + 1,
            }
            for i in range(10)
        ]
        frames = [
            {
                "timestamp": t,
                "events": [],
                "participantFrames": {
                    str(j + 1): {
                        "currentGold": 500,
                        "totalGold": 500 + j + t / 10,
                        "championStats": {"health": 100},
                        "position": {"x": 400 if not j else 6000, "y": 400},
                    }
                    for j in range(10)
                },
            }
            for t in (0, 60000, 120000, 180000)
        ]
        frames[1]["events"] = [
            {
                "participantId": 1,
                "type": "ITEM_PURCHASED",
                "itemId": 20,
                "timestamp": 1,
            },
            {
                "participantId": 1,
                "type": "ITEM_UNDO",
                "beforeId": 20,
                "afterId": 0,
                "timestamp": 2,
            },
            {
                "participantId": 1,
                "type": "ITEM_PURCHASED",
                "itemId": 30,
                "timestamp": 60000,
            },
        ]
        data = {
            "match": {"info": {"participants": participants}},
            "timeline": {"info": {"frames": frames}},
        }
        item = SimpleNamespace(tier="legendary", purchasable=True)
        decisions = np.zeros(10, DECISIONS)
        visits = list(extract(data, SimpleNamespace(items={20: item, 30: item}), 12, 0, decisions))
        self.assertEqual(list(decisions["items"][0]), [30, 0, 0, 0, 0, 0])
        self.assertEqual(decisions["frame"][0, 0], 12)
        self.assertEqual(len(visits), 1)
        self.assertEqual(visits[0][-2], 0)
        self.assertEqual(visits[0][-1][0], 30)

        packed = packed_shop(data, SimpleNamespace(items={20: item, 30: item}))
        replay, seen = unpack_shop(packed, 12, 0)
        np.testing.assert_array_equal(replay, decisions)
        np.testing.assert_array_equal(seen, np.array(visits, dtype=VISITS))
        shifted, shifted_visits = unpack_shop(packed, 42, 30)
        self.assertEqual(shifted["frame"][0, 0], 42)
        self.assertEqual(shifted_visits["row"][0], 30)
        self.assertEqual(shifted_visits["frame"][0], 44)

    def test_frame_alignment_cannot_cross_match_or_use_postdecision_state(self):
        games = {
            "loadouts": np.zeros((2, 10, 12)),
            "history": np.zeros((2, 10, 18)),
            "region": ["KR", "KR"],
            "patch": ["16.23", "16.23"],
            "counts": np.array([2, 2]),
            "wins": np.array([True, False]),
        }
        snapshots = np.array([0, 1, 0, 1])
        choices = np.zeros((2, 10), DECISIONS)
        choices["items"][1, 5, 0] = 100
        choices["minute"][1, 5, 0] = 1
        args = (
            games,
            choices,
            np.array([0.6, 0.6]),
            np.array([0.8, 0.7, 0.75, 0.9]),
            snapshots,
        )
        with self.assertRaisesRegex(ValueError, "another game"):
            pack_rows(*args)
        choices["frame"][1, 5, 0] = 3
        with self.assertRaisesRegex(ValueError, "precede"):
            pack_rows(*args)
        choices["frame"][1, 5, 0] = 2
        rows, _, _ = pack_rows(*args)
        self.assertAlmostEqual(rows["prob"][1, 5, 0], 0.25)
        self.assertAlmostEqual(rows["pregame"][1, 5], 0.4)

    def test_clustered_augmentation_adjusts_lead_and_rejects_random_item(self):
        rng = np.random.default_rng(42)
        lead = rng.normal(size=16000)
        base = expit(lead)
        action = rng.random(len(base)) < expit(0.9 * lead)
        y = rng.random(len(base)) < base
        args = (y, base, lead[:, None], np.arange(len(y)) // 8, np.ones(len(y)))
        estimate = contrast(action, *args)
        self.assertGreater(estimate["rawPp"], 10)
        self.assertLess(abs(estimate["adjustedPp"]), 2)
        self.assertLess(abs(estimate["leadGap"]), 0.05)
        self.assertLessEqual(estimate["effectiveN"], 2000)
        self.assertEqual(contrast(rng.permutation(action), *args)["confidenceTier"], "Descriptive")
        positive = contrast(action, np.where(action, True, y), *args[1:])
        self.assertGreater(positive["ci90"][0], 0)
        self.assertIn(positive["confidenceTier"], ("Strong", "Lean"))

    def test_joint_funding_credits_components_only_once(self):
        items = {
            "1": ["a", 300, [], "component"],
            "2": ["b", 650, [1, 1], "component"],
            "3": ["c", 1000, [2, 1], "legendary"],
        }
        self.assertEqual(remaining_cost(3, [1], items), 700)
        visits = np.zeros(4, VISITS)
        visits["item"] = [0, 2, 3, 3]
        visits["cash"] = [700, 700, 600, 700]
        visits["bag"][:, 0] = 1
        pairs = list(supported_pairs(visits, items))
        self.assertEqual(len(pairs), 3)
        self.assertEqual(pairs[1][-1], [[0], [3]])

    def test_single_player_cannot_multiply_path_support(self):
        from tools.soloq.choices.build_paths import (
            BuildPathObservation,
            compare_build_paths,
        )

        records = [
            BuildPathObservation(str(k), str(k % 2), 1, "TOP", (5, k % 2 + 1), k % 2) for k in range(500)
        ]
        result = compare_build_paths(records, [5, 1], [5, 2])
        self.assertEqual(result["effectiveN"], 1.0)
        self.assertEqual(result["confidenceTier"], "Descriptive")

    def test_player_folds_do_not_train_on_the_opponents_in_the_same_game(self):
        from tools.soloq.choices.choice_engine import (
            ChoiceDecisionRecord,
            _fit_choice_blind_baseline,
        )

        records = [ChoiceDecisionRecord("g", str(i), 1, "TOP", 1, 1, int(i < 5)) for i in range(10)]
        values, _ = _fit_choice_blind_baseline(records)
        np.testing.assert_array_equal(values, np.zeros(10))

    def test_composition_and_personal_mastery_weight_prior_states(self):
        rows = np.zeros(4, ROW)
        rows["opponent"] = [10, 10, 10, 11]
        rows["allies"][0, 0] = 14
        rows["enemies"][1, 0] = 25
        rows["experience"][1] = np.log1p(20)
        data = {
            "champion": 7,
            "laneOpponent": 10,
            "allyTeam": [14],
            "enemyTeam": [25],
            "personalMatches": [{"championId": 7}] * 20,
        }
        weights, _ = composition(rows, data, lambda x: x)
        self.assertGreater(weights[1], weights[0])
        self.assertGreater(weights[0], weights[2])
        self.assertGreater(weights[2], weights[3])

    def test_complete_pages_pins_patch_and_sparse_analogs(self):
        m = ChoiceModel.__new__(ChoiceModel)
        m.rows = np.zeros(80, ROW)
        m.rows["player"] = np.arange(80)
        m.rows["pregame"] = 0.5
        m.rows["page"] = [1, 2, 3, 4, 5, 6, 5005, 5008, 5011]
        m.rows["spells"] = [4, 12]
        m.rows["items"][:, :3] = [101, 102, 103]
        m.rows["prob"] = 0.5
        m.rows["start"] = 20
        m.rows["patch"][-10:] = 1
        m.visits = np.zeros(0, VISITS)
        m.validation = {"eligible": {}}
        catalog = {"names": {"shen": 98}, "analogs": {}, "boots": [], "items": {}}
        m.manifest = {
            "groups": {"490": [0, 80]},
            "patches": ["16.23", "16.24"],
            "regions": ["KR"],
            "catalog": {"16.23": catalog},
            "styles": {"1": 8000, "5": 8100},
        }
        state = {
            "role": "TOP",
            "champion": "Shen",
            "patch": "16.23",
            "pinnedChoices": {"summonerSpells": [4, 14]},
        }
        result = m.apply(state, {"modelBest": {"summonerSpells": [4, 14]}, "transfer": {}})
        self.assertEqual(result["games"], 70)
        self.assertEqual(result["modelBest"]["summonerSpells"], [4, 14])
        self.assertEqual(result["modelBest"]["runes"], [1, 2, 3, 4, 5, 6])
        self.assertEqual(result["modelBest"]["statShards"], [5005, 5008, 5011])
        self.assertEqual(result["modelBest"]["startingItems"], [20])
        self.assertEqual(result["modelBest"]["items"], [101, 102, 103])
        self.assertEqual(result["mostPlayed"]["summonerSpells"], [4, 12])
        self.assertFalse(result["recommendationSupported"])
        json.dumps(result, allow_nan=False)
        m.rows["start"][:65] = 0
        rare = m.apply(state, {"modelBest": {}, "transfer": {}})
        self.assertNotIn("startingItems", rare["modelBest"])
        state.update(champion=9, loadoutAnalogs=[{"championId": 98, "similarity": 0.7}])
        sparse = m.apply(state, {"transfer": {}})
        self.assertEqual(sparse["transfer"]["predictedFirstItem"], 101)
        self.assertFalse(sparse["transfer"]["validated"])
