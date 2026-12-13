import itertools
import json
import pickle
import unittest
from types import SimpleNamespace

import numpy as np

from tools.serve import schemas
from tools.serve.draft_actions import action_stability
from tools.serve.draft_candidate import DraftCandidate, PickPolicy, hover_scenarios
from tools.serve.draft_train import evaluate_value, forward_splits
from tools.soloq.draft.board_value import (
    BoardValue,
    kit_prior,
    masked,
    reveal_order,
    role_log_fit,
    role_probabilities,
)


class DraftCandidateTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        rng = np.random.default_rng(42)
        cls.x = np.array([rng.permutation(np.arange(1, 26))[:10] for _ in range(384)])
        cls.y = (cls.x[:, :5] < 8).sum(1) > (cls.x[:, 5:] < 8).sum(1)
        table = rng.normal(size=(27, 12))
        table[0] = 0
        cls.model = BoardValue(
            cls.x[:256],
            cls.y[:256],
            table,
            {str(i): str(i) for i in range(1, len(table))},
        )
        cls.model.mastery_weights = np.array([0.03, 0.15])
        cls.model.calibrate(cls.x[256:320], cls.y[256:320])
        cls.policy = PickPolicy(
            cls.x[:256],
            np.repeat(["16.23", "16.24"], 128),
            np.tile(np.arange(10), (256, 1)),
        )
        cls.adapter = DraftCandidate(cls.model, cls.policy, cls.x[:256], cls.y[:256])

    def test_historical_lane_effects_keep_baseline_and_board_symmetry(self):
        model = pickle.loads(pickle.dumps(self.model))
        board = self.x[:12]
        baseline = model.score(board)
        gold = np.random.default_rng(42).uniform(2000, 6000, board.shape)
        model.fit_lanes(board, gold, board, gold)
        logits, additive, interactions = model.score(board)
        np.testing.assert_array_equal(additive, baseline[1])
        self.assertFalse(np.allclose(interactions, baseline[2]))
        np.testing.assert_allclose(model.lane_matchup, -model.lane_matchup.T)
        np.testing.assert_allclose(
            logits, -model.score(np.roll(board, 5, axis=1))[0], atol=1e-10
        )
        np.testing.assert_allclose(
            logits, model.score(board[:, [2, 0, 1, 3, 4, 9, 7, 5, 6, 8]])[0], atol=1e-10
        )
        model.fit_lanes(board[:0], gold[:0], board[:0], gold[:0])
        np.testing.assert_allclose(model.score(board)[0], baseline[0])

    def test_probe_intervals_preserve_pairing_and_flag_constant_scores(self):
        x = np.arange(64) / 100
        report = action_stability(np.stack([x, -2 * x]))
        self.assertAlmostEqual(report["splitCorrelation"], -1)
        np.testing.assert_allclose(report["probeCorrelationCI95"], [-1, -1])
        constant = action_stability(np.zeros((2, 64)))
        self.assertIsNone(constant["splitCorrelation"])
        self.assertIsNone(constant["probeCorrelationCI95"])

    def test_kit_prior_transfers_to_unseen_champions_with_matching_traits(self):
        catalog = SimpleNamespace(
            champions={
                i: SimpleNamespace(features={"tag_tank": float(i < 8 or i == 26)})
                for i in range(1, 27)
            }
        )
        prior = kit_prior(
            catalog, np.arange(1, 28), self.x, 4 * (self.y.astype(float) - 0.5)
        )
        self.assertGreater(prior[26], prior[10])
        self.assertEqual(prior[1], prior[26])
        self.assertEqual(prior[0], 0)
        self.assertEqual(prior[27], 0)

    def test_role_fit_marginalizes_hidden_slots_and_unknown_champions(self):
        table = role_probabilities(self.x[:256], 26)
        np.testing.assert_allclose(table.sum(1), 1)
        np.testing.assert_allclose(table[0], 0.2)
        boards = np.array(
            [
                [1, 0, 3, 0, 0, 8, 0, 3, 4, 0],
                [0, 0, 0, 0, 0, 4, 3, 5, 6, 8],
                [1, -1, 3, 99, 0, 8, 0, 3, 4, 0],
            ]
        )
        actual = np.exp(role_log_fit(boards, table))
        for team, probability in zip(
            boards.reshape(-1, 5), actual.ravel(), strict=True
        ):
            ids = team[(team > 0) & (team < len(table))]
            expected = sum(
                np.prod([table[c, role] for c, role in zip(ids, roles, strict=True)])
                for roles in itertools.permutations(range(5), len(ids))
            )
            self.assertAlmostEqual(probability, expected)

    def test_role_penalty_uses_training_only_and_preserves_additive_baseline(self):
        model = pickle.loads(pickle.dumps(self.model))
        for champion in range(1, 26):
            counts = (self.x[:256].reshape(-1, 5) == champion).sum(axis=0)
            np.testing.assert_allclose(
                model.role_table[model.indices[champion]],
                (counts + 0.5) / (counts.sum() + 2.5),
            )
        boards = self.x[-32:]
        logits, additive, pairs = model.score(boards)
        penalty = model.role_penalty(boards)
        del model.role_table
        legacy, before, previous_pairs = model.score(boards)
        np.testing.assert_allclose(logits, legacy + penalty[:, 0] - penalty[:, 1])
        np.testing.assert_array_equal(additive, before)
        np.testing.assert_array_equal(pairs, previous_pairs)
        targets = 4 * (self.y[:256].astype(float) - 0.5)

        def strength(champion):
            present = self.x[:256] == champion
            side = present[:, :5].sum(1) - present[:, 5:].sum(1)
            return (side @ targets) / (present.sum() + 2000)

        np.testing.assert_allclose(
            additive, model.side_difference(np.vectorize(strength)(boards))
        )

    def test_purge_crossing_games_and_keep_five_disjoint_test_windows(self):
        creation = np.arange(1000)
        end = creation + 3
        previous = set()
        splits = list(forward_splits(creation, end))
        self.assertEqual(len(splits), 6)
        for train, tune, test in splits:
            self.assertLess(end[train].max(), creation[tune].min())
            self.assertLess(end[tune].max(), creation[test].min())
            self.assertTrue(previous.isdisjoint(test))
            previous.update(test)

    def test_no_role_leakage_and_all_pair_contributions(self):
        x = self.x[-32:]
        reversed_roles = x.reshape(-1, 2, 5)[:, :, ::-1].reshape(-1, 10)
        np.testing.assert_array_equal(
            reveal_order(x, 9), reveal_order(reversed_roles, 9)
        )
        for stage in range(11):
            visible = masked(x, stage)
            np.testing.assert_array_equal((visible > 0).sum(axis=1), stage)
            pred = self.model.predict_proba(visible)
            np.testing.assert_allclose(
                pred, self.model.predict_proba(np.roll(visible, 5, axis=1))[:, ::-1]
            )
        np.testing.assert_allclose(
            self.model.predict_proba(x), self.model.predict_proba(reversed_roles)
        )
        scores = evaluate_value(self.model, x, self.y[-32:])
        self.assertEqual(len(scores["removalLossChanges"]), 45)
        self.assertGreater(np.std(self.model.pairs[:, 1]), 0)
        self.assertNotEqual(self.model.transfer[self.model.indices[26]], 0)
        self.assertEqual(self.model.predict_proba(np.zeros((1, 10), int))[0, 0], 0.5)

    def test_legal_conditioned_policy(self):
        policy = pickle.loads(pickle.dumps(self.policy))
        board = np.array([1, 0, 0, 0, 0, 18, 0, 0, 0, 0])
        ids, p = policy.distribution(board, 1, [2])
        self.assertAlmostEqual(float(p.sum()), 1)
        self.assertTrue({1, 2, 18}.isdisjoint(ids))
        policy.contextualize("16.23", 1)
        _, adjusted = policy.distribution(board, 1, [2])
        self.assertGreater(np.max(abs(p - adjusted)), 1e-8)

    def test_hover_probability_and_manual_role(self):
        model = pickle.loads(pickle.dumps(self.model))
        board = self.x[-1:]
        no_hover = board.copy()
        no_hover[:, 0] = 0
        marginal = 0.3 * model.predict_proba(board) + 0.7 * model.predict_proba(
            no_hover
        )
        model.hover_scenarios = hover_scenarios({board[0, 0]: 0.3})
        np.testing.assert_allclose(model.predict_proba(board), marginal)
        req = {
            "side": "red",
            "role": "TOP",
            "pickSlot": 1,
            "picks": {"red": [1, 2]},
            "pool": [
                {
                    "champion": 3,
                    "games": 14,
                    "wins": 8,
                    "recentGames": 3,
                    "recentWins": 2,
                }
            ],
            "overrides": {"1": "JUNGLE"},
            "bans": [4],
        }
        result = self.adapter.recommend(schemas.validate(schemas.DRAFT, req, None))
        self.assertEqual(result["roleUncertainty"]["redMapRoles"][0:2], [0, 1])
        self.assertEqual(result["bestPoolPick"]["champion"], 3)
        self.assertFalse(any(row["recommended"] for row in result["pickOrderSwaps"]))
        json.dumps(result, allow_nan=False)
        self.assertFalse(hasattr(self.model, "hover_scenarios"))

    def test_learned_mastery_and_recency(self):
        model = pickle.loads(pickle.dumps(self.model))
        history = np.zeros((len(self.x), 10, 4))
        history[:, 0, 2] = np.where(self.y, 1, 0)
        history[:, 5, 2] = np.where(self.y, 0, 1)
        model.fit_mastery(history, self.y)

        def effect(days):
            return model.mastery(
                1, 1, recent_games=1, recent_wins=1, days_since_played=days
            )

        self.assertGreater(effect(0), effect(240))
        self.assertEqual(
            model.mastery(0, 0, recent_games=0, recent_wins=0, days_since_played=0), 0
        )

    def test_swap_does_not_score_impossible_mirror_picks(self):
        from recommend import evaluate_pick_order_swap

        class UniqueBoards:
            def predict_proba(self, rows):
                for row in rows:
                    if np.count_nonzero(row) != len(set(row) - {0}):
                        raise AssertionError("Mirror pick reached scoring")
                return np.full((len(rows), 2), 0.5)

        swap = evaluate_pick_order_swap(
            UniqueBoards(),
            self.policy,
            np.zeros(10, int),
            [0, 5, 6, 1, 2, 7, 8, 3, 4, 9],
            0,
            3,
            list(self.policy.vocab),
        )
        self.assertAlmostEqual(swap["swap_ev"], 0)
