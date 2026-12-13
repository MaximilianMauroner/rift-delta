import json
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))

from checks import evaluate_pair
from estimate import CATEGORIES, contrast, explain_matchup_changes, hierarchical_recommend, recommend, shrink
from extract import decode_page, eligible_ids, is_legal_page, page, parse_page


class RuneTests(unittest.TestCase):
    def test_eligible_ids_exclude_frozen_day_and_euw_embargo(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            frozen, packed = root / 'frozen', root / 'packed'
            frozen.mkdir()
            packed.mkdir()
            (frozen / 'dataset-match-ids.txt').write_text('EUW1_1\n', encoding='utf8')
            splits = {
                name: {
                    'firstGameCreation': 1,
                    'lastGameCreation': day * 86_400_000 + 100,
                    'matches': 1,
                    'frames': 1,
                }
                for name, day in [('train', 10), ('earlyStop', 11), ('calibrate', 12), ('test', 13)]
            }
            (frozen / 'model-card.json').write_text(
                json.dumps({'splits': splits, 'patch': '16.23'}),
                encoding='utf8',
            )
            np.savez(
                packed / 'shard-test.npz',
                match_id=['EUW1_1', 'EUW1_2', 'EUW1_3', 'NA1_1'],
                platform=['EUW1', 'EUW1', 'EUW1', 'NA1'],
                patch=['16.23', '16.23', '16.24', '16.24'],
                game_creation=[9 * 86_400_000, 10 * 86_400_000, 9 * 86_400_000, 13 * 86_400_000],
            )
            self.assertEqual(eligible_ids(packed, frozen), {'EUW1_1', 'NA1_1'})

    def test_page_extracts_stat_shards_and_orders_secondary(self):
        p = {
            'perks': {
                'styles': [
                    {'description': 'primaryStyle', 'style': 8000, 'selections': [{'perk': x} for x in (8010, 9111, 9104, 8299)]},
                    {'description': 'subStyle', 'style': 8400, 'selections': [{'perk': x} for x in (8473, 8451)]},
                ],
                'statPerks': {'offense': 5005, 'flex': 5008, 'defense': 5001},
            }
        }
        parsed = parse_page(p)
        self.assertIsNotNone(parsed)
        self.assertEqual(parsed['stat_shards'], {'offense': 5005, 'flex': 5008, 'defense': 5001})
        self.assertEqual(page(p), ('8010', '8000-8010-9111-9104-8299-8400-8451-8473|5005-5008-5001'))
        self.assertTrue(is_legal_page('8000-8010-9111-9104-8299-8400-8451-8473|5005-5008-5001'))
        decoded = decode_page('8000-8010-9111-9104-8299-8400-8451-8473|5005-5008-5001')
        self.assertEqual(decoded['shard_offense'], 5005)
        self.assertEqual(decoded['shard_flex'], 5008)
        self.assertEqual(decoded['shard_defense'], 5001)

    def test_page_rejects_missing_stat_shards_or_duplicate_styles(self):
        missing_shards = {
            'perks': {
                'styles': [
                    {'description': 'primaryStyle', 'style': 8000, 'selections': [{'perk': x} for x in (1, 2, 3, 4)]},
                    {'description': 'subStyle', 'style': 8400, 'selections': [{'perk': x} for x in (9, 8)]},
                ],
                'statPerks': {'offense': 5005},
            }
        }
        self.assertIsNone(page(missing_shards))

        same_tree = {
            'perks': {
                'styles': [
                    {'description': 'primaryStyle', 'style': 8000, 'selections': [{'perk': x} for x in (1, 2, 3, 4)]},
                    {'description': 'subStyle', 'style': 8000, 'selections': [{'perk': x} for x in (9, 8)]},
                ],
                'statPerks': {'offense': 5005, 'flex': 5008, 'defense': 5001},
            }
        }
        self.assertIsNone(page(same_tree))
        self.assertFalse(is_legal_page('8000-1-2-3-4-8000-8-9|5005-5008-5001'))

    def test_shrink_uses_parent_and_handles_empty_local(self):
        local = {'effect': 0.10, 'se': 0.10, 'ci90': [-0.06, 0.26]}
        result = shrink(local, {'effect': 0.0, 'se': 0.02})
        self.assertGreater(result['effect'], 0.0)
        self.assertLess(result['effect'], 0.10)
        self.assertLess(result['low'], result['effect'])
        self.assertGreater(result['high'], result['effect'])

        transferred = shrink(None, {'effect': 0.03, 'se': 0.015})
        self.assertAlmostEqual(transferred['effect'], 0.03, places=6)
        self.assertEqual(transferred['shrink_weight'], 0.0)
        self.assertTrue(transferred['transferred'])
        self.assertGreater(transferred['se'], 0.015)

    def test_adjustment_recovers_planted_effect(self):
        rng = np.random.default_rng(3)
        n = 3000
        x = rng.normal(size=n)
        t = rng.binomial(1, 1.0 / (1.0 + np.exp(-x)))
        y = rng.binomial(1, np.clip(0.40 + 0.12 * t + 0.12 * x, 0.01, 0.99))
        rows = []
        for i in range(n):
            row = {
                'player': f'p{i}',
                'keystone': 'a' if t[i] else 'b',
                'win': int(y[i]),
                'h_x': float(x[i]),
            }
            for column in CATEGORIES:
                row[column] = 'constant'
            rows.append(row)
        result = contrast(rows, 'keystone', 'a', 'b')
        self.assertIsNotNone(result)
        self.assertLess(abs(result['effect'] - 0.12), 0.05)
        self.assertGreater(result['raw'] - result['effect'], 0.03)

    def test_hierarchical_recommend_outputs_sparse_matchups_and_explains_changes(self):
        rng = np.random.default_rng(11)
        page_conq_hp = '8000-8010-9111-9104-8299-8400-8451-8473|5005-5008-5001'
        page_fleet_flat = '8000-8021-9111-9104-8299-8400-8444-8451|5005-5008-5011'
        rows = []
        # Champion 1 (overall): Conqueror is slightly preferred (+2pp) over Fleet against general opponents.
        for i in range(400):
            opp = 10 + (i % 4)
            is_fleet = int(rng.random() < 0.35)
            p_win = 0.52 if not is_fleet else 0.50
            rows.append({
                'player': f'c1_p{i}',
                'champion': 1,
                'role': 'TOP',
                'opponent': opp,
                'patch': '16.23',
                'region': 'EUW1',
                'side': i % 2,
                'win': int(rng.random() < p_win),
                'page': page_fleet_flat if is_fleet else page_conq_hp,
                'keystone': '8021' if is_fleet else '8010',
                'h_games': 2.0,
            })
        # Sparse matchup vs opponent 99 (only 18 games on champion 1, plus cross-champion signal vs 99).
        for i in range(18):
            is_fleet = int(i % 2 == 0)
            p_win = 0.78 if is_fleet else 0.25
            rows.append({
                'player': f'c1_vs99_{i}',
                'champion': 1,
                'role': 'TOP',
                'opponent': 99,
                'patch': '16.23',
                'region': 'EUW1',
                'side': i % 2,
                'win': int(rng.random() < p_win),
                'page': page_fleet_flat if is_fleet else page_conq_hp,
                'keystone': '8021' if is_fleet else '8010',
                'h_games': 2.0,
            })
        # Other champions in TOP also benefit strongly from Fleet+SecondWind+FlatHP vs opponent 99.
        for champ in (2, 3, 4):
            for i in range(80):
                is_fleet = int(i % 2 == 0)
                p_win = 0.62 if is_fleet else 0.42
                rows.append({
                    'player': f'c{champ}_vs99_{i}',
                    'champion': champ,
                    'role': 'TOP',
                    'opponent': 99,
                    'patch': '16.23',
                    'region': 'EUW1',
                    'side': i % 2,
                    'win': int(rng.random() < p_win),
                    'page': page_fleet_flat if is_fleet else page_conq_hp,
                    'keystone': '8021' if is_fleet else '8010',
                    'h_games': 2.0,
                })

        # Unseen matchup (0 games vs opponent 777) still produces a transferred full rune page!
        unseen = hierarchical_recommend(rows, champion=1, role='TOP', treatment='page', opponent=777)
        self.assertIsNotNone(unseen['model_best'])
        self.assertTrue(is_legal_page(unseen['model_best']['option']))

        # Sparse matchup vs opponent 99 (only 18 games!) is NEVER dropped and explains rune+shard swaps!
        vs99 = hierarchical_recommend(rows, champion=1, role='TOP', treatment='page', opponent=99)
        self.assertEqual(vs99['most_played']['option'], page_conq_hp)
        self.assertEqual(vs99['model_best']['option'], page_fleet_flat)
        self.assertGreater(vs99['model_best']['adjusted_pp'], 0.0)
        self.assertIn(vs99['model_best']['confidence_tier'], ('Strong', 'Lean', 'Transferred'))
        slots_changed = {c['slot'] for c in vs99['matchup_changes']}
        self.assertIn('keystone', slots_changed)
        self.assertIn('shard_defense', slots_changed)

        # Backward-compatible recommend() & checks.evaluate_pair() also run purely on NumPy.
        compat = recommend([r for r in rows if r['champion'] == 1], 'page', opponent=99)
        self.assertGreaterEqual(len(compat), 2)
        pair_check = evaluate_pair(rows, champion=1, role='TOP', treatment='page', a=page_fleet_flat, b=page_conq_hp)
        self.assertIsNotNone(pair_check['overall'])

    def test_explain_matchup_changes_names_shards(self):
        p1 = '8000-8010-9111-9104-8299-8400-8451-8473|5005-5008-5001'
        p2 = '8000-8010-9111-9104-8299-8400-8451-8473|5005-5008-5011'
        diffs = explain_matchup_changes(p1, p2, delta_pp=1.8, confidence_tier='Lean', opponent_label='Darius')
        self.assertEqual(len(diffs), 1)
        self.assertEqual(diffs[0]['slot'], 'shard_defense')
        self.assertEqual(diffs[0]['overall_name'], 'Health Scaling')
        self.assertEqual(diffs[0]['matchup_name'], 'Health')


if __name__ == '__main__':
    unittest.main()
