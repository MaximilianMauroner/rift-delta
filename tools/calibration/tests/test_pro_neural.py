import hashlib
import json
import sys
import unittest
from pathlib import Path

import numpy as np

try:
    import torch
except ModuleNotFoundError as error:
    if error.name != "torch":
        raise
    raise unittest.SkipTest("Requires PyTorch") from error

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from pro_neural import LINEUP, OBJECTIVES, PREFIX, experiment, predict
from pro_residuals import fit, metrics, sigmoid


def fixture():
    columns = ['current', 'eloGap', 'glickoGap', 'teamGap', 'curvature', 'uncertainty',
               'surprise30', 'gold30', 'kills30', 'early30', 'surprise120', 'gold120',
               'kills120', 'early120', 'extra30', 'unseen']
    rng = np.random.default_rng(77)
    x = rng.normal(size=(192, len(columns)))
    x[:, -1] = 0
    y = (rng.random(len(x)) < sigmoid(.8 * x[:, 0] + .5 * x[:, 8])).astype(int)
    # Three upsets give the small fold a different preference from the pooled sample.
    x[75:78] = 0
    x[75:78, 0] = 6
    y[75:78] = 0
    return dict(columns=columns, x=x.tolist(), y=y.tolist(), folds=[
        dict(fit=list(range(70)), validation=[77, 75, 76]),
        dict(fit=list(range(96)), validation=list(range(100, 185))),
    ])


class ProNeuralTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.data = fixture()
        cls.payload = json.dumps(cls.data).encode()
        cls.report = json.loads(json.dumps(experiment(cls.payload), allow_nan=False))

    def test_paired_rows_reproduce_original_linear_reference_and_scores(self):
        rows = self.report['validation']
        self.assertEqual(self.report['inputSha256'], hashlib.sha256(self.payload).hexdigest())
        self.assertEqual(rows['index'], [77, 75, 76, *range(100, 185)])
        self.assertEqual(rows['fold'], [0] * 3 + [1] * 85)
        x, y = np.array(self.data['x'])[:, :14], np.array(self.data['y'])
        np.testing.assert_array_equal(rows['y'], y[rows['index']])
        np.testing.assert_allclose(rows['current'], sigmoid(x[rows['index'], 0]))
        for i, fold in enumerate(self.data['folds']):
            train, v = fold['fit'], fold['validation']
            weights = fit(x[train], y[train], [0, *range(6, 14)], 10)
            p = sigmoid(x[v, 0] + x[v] @ weights)
            np.testing.assert_allclose(np.array(rows['linear'])[np.array(rows['fold']) == i], p)
        for name, result in self.report['baselines'].items():
            self.assertEqual(result['pooled'], metrics(np.array(rows['y']), np.array(rows[name])))

    def test_winner_uses_pooled_ensemble_log_loss(self):
        trials = self.report['trials']
        self.assertLessEqual(len(trials), 12)
        self.assertTrue({'zero', 'current', 'dual'}.issubset({t['anchor'] for t in trials}))
        for trial in trials:
            self.assertEqual(len({s['seed'] for s in trial['seeds']}), 3)
            for record in [trial, *trial['seeds']]:
                a, b = record['folds']
                self.assertEqual([a['count'], b['count']], [3, 85])
                self.assertAlmostEqual(record['pooled']['logLoss'], (3 * a['logLoss'] + 85 * b['logLoss']) / 88)
        winner = min(trials, key=lambda t: t['pooled']['logLoss'])
        self.assertEqual(self.report['lock']['config']['name'], winner['name'])
        rows = self.report['validation']
        self.assertEqual(winner['pooled'], metrics(np.array(rows['y']), np.array(rows['neural'])))

    def test_saved_ensemble_is_antisymmetric_and_checks_feature_order(self):
        lock, columns = self.report['lock'], self.data['columns']
        self.assertEqual(len(lock['members']), 3)
        self.assertEqual(lock['count'], len(self.data['x']))
        x = np.array(self.data['x'])
        p = predict(lock, x, columns)
        np.testing.assert_allclose(p + predict(lock, -x, columns), 1., atol=1e-12, rtol=0)
        self.assertGreater(np.std(p), .01)
        with self.assertRaisesRegex(ValueError, 'columns'):
            predict(lock, x, columns[::-1])
        with self.assertRaisesRegex(ValueError, 'matrix'):
            predict(lock, x[:, :-1], columns)

    def test_focused_search_preserves_the_anchor_and_rejects_reordered_features(self):
        data = fixture()
        with self.assertRaisesRegex(ValueError, 'enriched'):
            experiment(self.payload, focused=True)
        data['columns'] = PREFIX + OBJECTIVES + LINEUP
        rng = np.random.default_rng(42)
        data['x'] = rng.normal(size=(len(data['y']), len(data['columns']))).tolist()
        result = experiment(json.dumps(data).encode(), focused=True)
        self.assertEqual(len(result['trials']), 10)
        lock = result['lock']
        self.assertEqual(lock['config']['anchor'], 'dual')
        self.assertTrue(all(v == 0 for v in lock['anchor'][len(PREFIX):]))
        shrink = lock['config']['shrink']
        lock['config']['shrink'] = 1.
        with self.assertRaisesRegex(ValueError, 'configuration'):
            predict(lock, data['x'], data['columns'])
        lock['config']['shrink'] = shrink
        lock['members'].pop()
        with self.assertRaisesRegex(ValueError, 'seeds'):
            predict(lock, data['x'], data['columns'])
        data['columns'][-2:] = reversed(data['columns'][-2:])
        with self.assertRaisesRegex(ValueError, 'enriched'):
            experiment(json.dumps(data).encode(), focused=True)

    def test_every_seed_complements_reversed_rows_on_the_original_export(self):
        data = fixture()
        data['columns'] = data['columns'][:14]
        data['x'] = [row[:14] for row in data['x']]
        data['x'][71] = [-v for v in data['x'][70]]
        data['y'][70:72] = [1, 1]
        data['folds'] = [dict(fit=list(range(70)), validation=[70, 71])]
        result = experiment(json.dumps(data).encode())
        # With two positive outcomes, ECE is one minus their mean probability.
        for trial in result['trials']:
            for record in [trial, *trial['seeds']]:
                self.assertAlmostEqual(record['pooled']['ece'], .5)

    def test_rows_outside_folds_only_change_the_final_refit(self):
        changed = fixture()
        changed['x'][-1][-1] = 100
        changed['y'][-1] = 1 - changed['y'][-1]
        result = experiment(json.dumps(changed).encode())
        for field in ('trials', 'baselines', 'validation'):
            self.assertEqual(result[field], self.report[field])
        self.assertNotEqual(result['lock']['scale'], self.report['lock']['scale'])
        self.assertNotEqual(result['lock']['members'], self.report['lock']['members'])

    def test_rejects_malformed_development_rows_and_folds(self):
        for field, value in [('fit', []), ('fit', [True]), ('fit', [-1]), ('fit', [0, 0]),
                             ('fit', [75]), ('validation', [192]), ('validation', [100])]:
            data = fixture()
            data['folds'][0][field] = value
            with self.subTest(field=field, value=value), self.assertRaises(ValueError):
                experiment(json.dumps(data).encode())
        for key, value in [('columns', ['current'] * 16), ('y', [1]), ('y', [2] * 192),
                           ('x', [[float('nan')] * 16] * 192), ('folds', []), ('holdout', [])]:
            with self.subTest(key=key), self.assertRaises(ValueError):
                experiment(json.dumps({**self.data, key: value}).encode())
