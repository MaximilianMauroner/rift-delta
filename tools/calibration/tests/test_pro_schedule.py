import sys
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from pro_schedule import schedule


def game(day, a='A', b='B', win=1, **info):
    date = f'2025-01-{day:02d}'
    details = dict(completed=date, gold=.04, kills=5)
    details.update(info)
    return dict(date=date, teamA=a, teamB=b, leagueA=a[0], leagueB=b[0], actual=win, info=details)


class ProScheduleTest(unittest.TestCase):
    def test_empty_and_cold_starts(self):
        for rows in ([], [game(1), game(2, 'C', 'D')]):
            result = schedule(rows)
            self.assertEqual(list(result), ['form', 'margin', 'upset', 'connected'])
            for values in result.values():
                np.testing.assert_array_equal(values, np.zeros(len(rows)))

    def test_reversing_teams_negates_every_contrast(self):
        result = schedule([game(1), game(2, 'A', 'C'), game(3), game(3, 'B', 'A')])
        for values in result.values():
            self.assertGreater(values[2], 0)
            self.assertAlmostEqual(values[2], -values[3])

    def test_delayed_and_missing_completion_in_unsorted_rows(self):
        delayed = game(1, completed='2025-01-03')
        missing = game(2, win=0, completed=None)
        del missing['actual']
        rows = [game(4), missing, game(3, completed=None), delayed]
        for values in schedule(rows).values():
            np.testing.assert_array_equal(values[1:], 0)
            self.assertGreater(values[0], 0)

    def test_current_and_future_information_cannot_change_predictions(self):
        prefix = [game(1), game(2)]
        changed = game(2, win=0, gold=-.9, kills=-50, lineups=['unknown'])
        changed.update(format=5, side='red', probability=.99)
        result = schedule([game(4, 'C', 'A'), game(2, win=0), prefix[0], changed])
        for key, values in schedule(prefix).items():
            np.testing.assert_allclose(result[key][[1, 3]], values[1])

    def test_schedule_strength_and_graph_support(self):
        # Both teams won, but A1 beat the stronger opponent.
        rows = [game(1, 'A2', 'A3'), game(2, 'A1', 'A2'), game(2, 'A4', 'A3'),
                game(3, 'A1', 'A4'), game(3, 'A1', 'B1')]
        result = schedule(rows)
        self.assertGreater(result['form'][3], 0)
        self.assertGreater(result['connected'][3], 0)
        self.assertLess(result['connected'][3], result['form'][3])
        self.assertGreater(result['form'][4], 0)
        self.assertEqual(result['connected'][4], 0)

    def test_league_transfer_and_soft_margin(self):
        rows = [game(1, 'A1', 'B1', gold=-.1, kills=-8), game(2, 'A2', 'B2')]
        result = schedule(rows)
        self.assertGreater(result['form'][1], 0)
        self.assertLess(result['margin'][1], 0)
        self.assertEqual(result['connected'][1], 0)
        self.assertEqual(result['upset'][1], 0)

    def test_recent_upset_outweighs_earlier_win(self):
        result = schedule([game(1), game(2, win=0), game(3)])
        self.assertLess(result['upset'][2], 0)
