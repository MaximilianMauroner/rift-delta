import pickle
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np

from compare_review import compare, masks, score
from draft_model import features
from review_table import DAY, NAMES, Match, build_table, read_review
from build import ROLES


class ReviewTests(unittest.TestCase):
    def setUp(self):
        self.frozen = SimpleNamespace(platform='EUW1', patch='16.23', match_ids={'EUW1_1'},
                                      last_game_creation=(DAY + 10, DAY + 20, DAY + 30, DAY + 40))

    def read(self, created, end, platform='EUW1'):
        match_id = platform + '_1'
        players = [{'teamId': team, 'teamPosition': role, 'championId': team + i, 'win': team == 100,
                    'puuid': str(team + i), 'neutralMinionsKilled': 0, 'totalMinionsKilled': 0}
                   for team in (100, 200) for i, role in enumerate(ROLES)]
        teams = [{'teamId': team, 'bans': [], 'win': team == 100} for team in (100, 200)]
        info = {'gameVersion': '16.23.1', 'gameCreation': created, 'gameStartTimestamp': created,
                'gameEndTimestamp': end, 'gameDuration': 600, 'queueId': 420,
                'participants': players[::-1], 'teams': teams}
        with patch('review_table.match_part', return_value={'info': info, 'metadata': {'matchId': match_id}}):
            return read_review(Path(match_id + '.json.gz'), self.frozen, DAY)

    def test_purge_by_end_time_including_other_platforms(self):
        for region in ('EUW1', 'NA1'):
            self.assertEqual(self.read(1, DAY, region), (None, 'purged_training'))
            self.assertEqual(self.read(DAY, DAY + 1, region), (None, 'purged_training'))
        self.assertEqual(self.read(DAY + 31, DAY + 35), (None, 'later_or_embargo'))
        row, reason = self.read(DAY + 11, DAY + 16)
        self.assertIsNone(reason)
        self.assertEqual(row[2], 1)
        self.assertEqual([p[1] for p in row[0].players], [100, 101, 102, 103, 104, 200, 201, 202, 203, 204])

    def test_only_earlier_completed_games_can_change_features(self):
        def game(index, start, end, level, split):
            players = [(str(i), i + 1, ROLES[i % 5], i < 5) for i in range(10)]
            match = Match(f'EUW1_{index}', 'EUW1', '16.23', start, end, players, np.full((10, 8), level))
            return match, start, split, 1

        rows = [game(1, 1, 2, 1, 0), game(2, 3, 5, 2, 0), game(3, DAY, DAY + 5, 3, 1)]
        first = build_table([game(4, DAY + 3, DAY + 6, 4, 2), *rows], DAY)
        rows[-1] = game(3, DAY, DAY + 5, 1000, 1)
        second = build_table([*rows, game(4, DAY + 3, DAY + 6, 2000, 2)], DAY)
        np.testing.assert_array_equal(first['features'], second['features'])
        self.assertAlmostEqual(first['features'][-1, 0, 0], np.log(3))
        self.assertAlmostEqual(first['features'][1, 0, 6], -1 / 6)
        self.assertEqual(first['match_id'].tolist(), ['EUW1_1', 'EUW1_2', 'EUW1_3', 'EUW1_4'])
        masks(first)
        first['end'][0] = DAY
        with self.assertRaisesRegex(ValueError, 'chronological'):
            masks(first)
        first['split'][-1] = 3
        with self.assertRaisesRegex(ValueError, 'Unexpected split'):
            masks(first)

    def test_loss_averages_seeds_before_match_resampling_not_probabilities(self):
        per_match, metrics = score(np.array([1, 0]), np.array([[.9, .25], [.1, .25]]))
        np.testing.assert_allclose(per_match, [-np.log(.3), -np.log(.75)])
        self.assertAlmostEqual(metrics['logLoss'], per_match.mean())

    def test_missing_first_tuning_day_does_not_move_the_training_cutoff(self):
        table = {'match_id': np.arange(3), 'split': np.array([4, 1, 2]), 'cutoff': DAY,
                 'created': np.array([DAY, 2 * DAY, 3 * DAY]), 'end': np.array([DAY + 1, 2 * DAY + 1, 3 * DAY + 1])}
        with self.assertRaisesRegex(ValueError, 'chronological'):
            masks(table)

    def test_check_can_veto_but_not_select_or_refit_the_export(self):
        n = 120
        ids = np.arange(n)
        split = np.repeat([0, 1, 2], [80, 20, 20])
        created = ids + DAY * split
        y = ids % 2
        history = np.zeros((n, 10, len(NAMES)))
        history[:, 0, -1] = 2 * y - 1
        champs = np.tile(np.arange(1, 11), (n, 1))
        table = {'match_id': ids, 'split': split, 'cutoff': DAY, 'created': created, 'end': created + 1,
                 'champion': champs, 'features': history, 'names': NAMES, 'y': y}
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        model = root / 'model.pkl'
        result = compare(table, model_path=model)
        self.assertTrue(result['accepted'])
        self.assertEqual(result['winner'], 'champion')
        bundle = pickle.loads(model.read_bytes())
        check = split == 2
        matrix = bundle['history_vectorizer'].transform(features(c, h) for c, h in zip(champs[check], history[check]))
        _, metrics = score(y[check], np.array([m.predict_proba(matrix)[:, 1] for m in bundle['history_value'].models]))
        self.assertAlmostEqual(metrics['logLoss'], result['check']['champion']['logLoss'])
        y[check] = 1 - y[check]
        rejected = compare(table, model_path=root / 'rejected.pkl')
        self.assertEqual(result['tuning'], rejected['tuning'])
        self.assertEqual(result['winner'], rejected['winner'])
        self.assertFalse(rejected['accepted'])
        self.assertFalse((root / 'rejected.pkl').exists())
        history.fill(0)
        self.assertNotIn('check', compare(table))
