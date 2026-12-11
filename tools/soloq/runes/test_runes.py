import json
import tempfile
import unittest
from pathlib import Path

import numpy as np
import pandas as pd

from estimate import CATEGORIES, contrast, shrink
from extract import eligible_ids, page


class RuneTests(unittest.TestCase):
    def test_eligible_ids_exclude_frozen_day_and_euw_embargo(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            frozen, packed = root / 'frozen', root / 'packed'
            frozen.mkdir()
            packed.mkdir()
            (frozen / 'dataset-match-ids.txt').write_text('EUW1_1\n', encoding='utf8')
            splits = {name: {'firstGameCreation': 1, 'lastGameCreation': day * 86_400_000 + 100,
                             'matches': 1, 'frames': 1}
                      for name, day in [('train', 10), ('earlyStop', 11), ('calibrate', 12), ('test', 13)]}
            (frozen / 'model-card.json').write_text(json.dumps({'splits': splits, 'patch': '16.23'}), encoding='utf8')
            np.savez(packed / 'shard-test.npz', match_id=['EUW1_1', 'EUW1_2', 'EUW1_3', 'NA1_1'],
                     platform=['EUW1', 'EUW1', 'EUW1', 'NA1'], patch=['16.23', '16.23', '16.24', '16.24'],
                     game_creation=[9 * 86_400_000, 10 * 86_400_000, 9 * 86_400_000, 13 * 86_400_000])
            self.assertEqual(eligible_ids(packed, frozen), {'EUW1_1', 'NA1_1'})

    def test_page_excludes_stat_shards_and_orders_secondary(self):
        p = {'perks': {'styles': [
            {'description': 'primaryStyle', 'style': 8000, 'selections': [{'perk': x} for x in (1, 2, 3, 4)]},
            {'description': 'subStyle', 'style': 8400, 'selections': [{'perk': x} for x in (9, 8)]},
        ], 'statPerks': {'offense': 5005}}}
        self.assertEqual(page(p), ('1', '8000-1-2-3-4-8400-8-9'))

    def test_shrink_uses_parent_and_widens_for_uncertain_parent(self):
        local = {'effect': .10, 'se': .10}
        result = shrink(local, {'effect': 0., 'se': .02})
        self.assertGreater(result['effect'], 0.)
        self.assertLess(result['effect'], .10)
        self.assertLess(result['low'], result['effect'])
        self.assertGreater(result['high'], result['effect'])

    def test_adjustment_recovers_planted_effect(self):
        rng = np.random.default_rng(3)
        n = 3000
        x = rng.normal(size=n)
        t = rng.binomial(1, 1 / (1 + np.exp(-x)))
        y = rng.binomial(1, np.clip(.40 + .12 * t + .12 * x, .01, .99))
        d = pd.DataFrame({'player': [str(i) for i in range(n)], 'keystone': np.where(t, 'a', 'b'),
                          'win': y, 'h_x': x})
        for column in CATEGORIES:
            d[column] = 'constant'
        result = contrast(d, 'keystone', 'a', 'b')
        self.assertIsNotNone(result)
        self.assertLess(abs(result['effect'] - .12), .05)
        self.assertGreater(result['raw'] - result['effect'], .03)


if __name__ == '__main__':
    unittest.main()
