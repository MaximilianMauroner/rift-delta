import json
import sys
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from pro_residuals import experiment, fit, metrics, sigmoid


def fixture():
    return dict(columns=['current', 'eloGap', 'glickoGap', 'teamGap', 'curvature', 'uncertainty',
                         'gold30', 'gold120'], x=np.eye(8).tolist(), y=[1, 0, 1, 1, 0, 1, 0, 0],
                folds=[dict(fit=[0, 1], validation=[2, 3]), dict(fit=[0, 1, 2, 3], validation=[4, 5])])


class ProResidualsTest(unittest.TestCase):
    def test_ridge_uses_offset_and_preserves_symmetry(self):
        x = np.array([[1., 1., 0.], [-1., -1., 0.]])
        weights = fit(x, np.array([0, 1]), [1, 2], 10)
        self.assertEqual(weights[0], 0)
        self.assertEqual(weights[2], 0)
        p = sigmoid(x[:, 0] + x @ weights)
        self.assertAlmostEqual(sum(p), 1.)
        self.assertAlmostEqual(2 * p[0] + 10 * weights[1], 0.)

    def test_clipping_is_only_for_loss(self):
        score = metrics(np.array([1, 0]), np.array([0., 1.]))
        self.assertEqual(score['brier'], 1.)
        self.assertEqual(score['ece'], 1.)
        self.assertAlmostEqual(score['logLoss'], -np.log(.001))

    def test_forward_search_locks_only_the_pooled_winner(self):
        data = fixture()
        screen = experiment(json.dumps(data).encode(), False)
        self.assertNotIn('lock', screen)
        run = experiment(json.dumps(data).encode(), True)
        self.assertEqual(screen['trials'], run['trials'][:15])
        self.assertEqual(len(run['trials']), 24)
        best = min(run['trials'], key=lambda t: t['pooled']['logLoss'])
        for key in ('family', 'penalty'):
            self.assertEqual(best[key], run['lock'][key])
        data['x'][-1][0] = 100
        changed = experiment(json.dumps(data).encode(), True)
        self.assertEqual(run['trials'], changed['trials'])
        self.assertNotEqual(run['lock']['weights'], changed['lock']['weights'])

    def test_rejects_non_forward_and_negative_indices(self):
        for index in [2, -1]:
            data = fixture()
            data['folds'][0]['fit'][0] = index
            with self.assertRaisesRegex(ValueError, 'forward'):
                experiment(json.dumps(data).encode(), False)
