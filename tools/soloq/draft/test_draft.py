import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np

import build
from draft_model import Policy, features


class DraftTests(unittest.TestCase):
    def test_excludes_final_exam_before_reading_players(self):
        build.init_worker(SimpleNamespace(last_game_creation=(10, 20, 30, 40), platform='EUW1', patch='16.23', match_ids={'EUW1_1'}))
        info = {'gameVersion': '16.23.1', 'gameCreation': 31}
        with patch.object(build, 'match_part', return_value={'info': info}):
            self.assertEqual(build.read_one(Path('EUW1_1.json.gz')), (None, 'later_or_embargo'))

    def test_excludes_unlisted_late_euw_game(self):
        build.init_worker(SimpleNamespace(last_game_creation=(10, 20, 30, 40), platform='EUW1', patch='16.23', match_ids=set()))
        info = {'gameVersion': '16.23.1', 'gameCreation': 15}
        with patch.object(build, 'match_part', return_value={'info': info}):
            self.assertEqual(build.read_one(Path('EUW1_1.json.gz')), (None, 'late_extra'))

    def test_later_other_region_game_is_training_data(self):
        build.init_worker(SimpleNamespace(last_game_creation=(10, 20, 30, 40), platform='EUW1', patch='16.23', match_ids=set()))
        roles = ('TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY')
        players = [{'teamId': team, 'teamPosition': role, 'championId': team + i}
                   for team in (100, 200) for i, role in enumerate(roles)]
        teams = [{'teamId': team, 'bans': [], 'win': team == 100} for team in (100, 200)]
        info = {'gameVersion': '16.24.1', 'gameCreation': 35, 'queueId': 420, 'participants': players, 'teams': teams}
        with patch.object(build, 'match_part', return_value={'info': info}):
            row, reason = build.read_one(Path('NA1_1.json.gz'))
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
        with self.assertRaisesRegex(ValueError, 'No eligible champions for TOP'):
            policy.distribution(partial, 0, [1, 6, 11, 16])

    def test_blue_and_red_champion_features_have_opposite_signs(self):
        row = np.array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
        result = features(row)
        self.assertEqual(result['c:0:1'], 1)
        self.assertEqual(result['c:0:6'], -1)
        self.assertEqual(result['m:0:1:6'], 1)


if __name__ == '__main__':
    unittest.main()
