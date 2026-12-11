import unittest

import numpy as np

from coach_rating import CATEGORIES, events_by_interval, make_references, percentile, player_reference, rate_match


class CoachRatingTest(unittest.TestCase):
    def test_minute_change_is_shared_and_moment_names_players(self):
        players = [{'participantId': i, 'teamId': 100 if i <= 5 else 200,
                    'teamPosition': str((i - 1) % 5)} for i in range(1, 11)]
        def frame(timestamp, event):
            return {'timestamp': timestamp, 'events': event, 'participantFrames': {
                str(i): {'totalGold': timestamp // 60000 * (100 + i), 'xp': 0,
                         'minionsKilled': 0, 'jungleMinionsKilled': 0} for i in range(1, 11)}}
        kill = {'type': 'CHAMPION_KILL', 'timestamp': 150000, 'killerId': 1,
                'victimId': 6, 'assistingParticipantIds': [2]}
        archive = {'match': {'info': {'participants': players}},
                   'timeline': {'info': {'frames': [frame(120000, []), frame(180000, [kill]), frame(190000, [])]}}}
        _, contributions, moments = rate_match(archive, np.array([2, 3]), np.array([0.5, 0.6]))
        self.assertAlmostEqual(contributions[:5].sum(), 0.1 * (0.5 + 0.5 * 2 / 3))
        self.assertAlmostEqual(contributions[5:].sum(), -0.1 * (0.5 + 0.5 / 3))
        self.assertLess(contributions[5, CATEGORIES.index('deaths')], 0)
        self.assertEqual(moments[0]['events'][0]['players'], [1, 2, 6])

    def test_event_uses_frame_timestamp_not_rounded_minute(self):
        players = [{'participantId': i, 'teamId': 100 if i <= 5 else 200,
                    'teamPosition': str((i - 1) % 5)} for i in range(1, 11)]
        def frame(timestamp, events):
            return {'timestamp': timestamp, 'events': events, 'participantFrames': {
                str(i): {'totalGold': 0, 'xp': 0, 'minionsKilled': 0, 'jungleMinionsKilled': 0}
                for i in range(1, 11)}}
        ward = {'type': 'WARD_PLACED', 'timestamp': 180100, 'creatorId': 1}
        archive = {'match': {'info': {'participants': players}}, 'timeline': {'info': {
            'frames': [frame(120100, []), frame(180200, [ward]), frame(190000, [])]}}}
        _, contributions, moments = rate_match(archive, np.array([2, 3]), np.array([0.5, 0.6]))
        self.assertGreater(contributions[0, CATEGORIES.index('vision')], 0)
        self.assertEqual(moments[0]['events'][0]['type'], 'WARD_PLACED')

    def test_boundaries_and_out_of_order_events(self):
        wards = [{'type': 'WARD_PLACED', 'timestamp': t, 'creatorId': 2}
                 for t in (101, 200, 150, 100, 301, 300, 201)]
        groups = events_by_interval([{'events': wards}], [100, 200, 300])
        self.assertEqual([[event['timestamp'] for event, _ in group] for group in groups],
                         [[], [101, 200, 150], [300, 201]])

    def test_champion_reference_requires_100_games(self):
        rows = [{'split': 'earlyStop', 'role': 'TOP', 'champion': 'A', 'total': i} for i in range(100)]
        rows += [{'split': 'earlyStop', 'role': 'TOP', 'champion': 'B', 'total': 200}]
        refs = make_references(rows)
        self.assertEqual(len(player_reference(refs, 'TOP', 'A')), 100)
        self.assertEqual(len(player_reference(refs, 'TOP', 'B')), 101)
        self.assertEqual(percentile(player_reference(refs, 'TOP', 'A'), 49.5), 50)


if __name__ == '__main__':
    unittest.main()
