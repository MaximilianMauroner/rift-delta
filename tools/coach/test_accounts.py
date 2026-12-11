import datetime as dt
import pathlib
import tempfile
import unittest

import accounts


class FakeClient:
    def __init__(self):
        self.urls = []

    def get(self, url):
        self.urls.append(url)
        if '/by-riot-id/' in url:
            return {'puuid': 'player'}, 'now'
        if '/by-puuid/' in url:
            return ['EUW1_123'], 'now'
        return {'info': {'queueId': 420, 'gameCreation': 1767225600000, 'gameVersion': '16.1.1.2',
                         'participants': [{'puuid': 'player', 'championName': 'Ahri', 'teamPosition': 'MIDDLE', 'win': True}]}}, 'now'


class AccountTests(unittest.TestCase):
    def test_reads_and_reuses_cached_matches(self):
        client = FakeClient()
        with tempfile.TemporaryDirectory() as directory:
            cache = pathlib.Path(directory)
            first = accounts.read_account(client, 'A B#EUW', 'EUW1', 200, cache)
            second = accounts.read_account(client, 'A B#EUW', 'EUW1', 200, cache)
        self.assertEqual(first, second)
        self.assertEqual(sum('/matches/EUW1_123' in url for url in client.urls), 1)
        self.assertIn('A%20B/EUW', client.urls[0])
        self.assertIn('queue=420', client.urls[1])
        self.assertIn('count=100', client.urls[1])

    def test_paginates_at_100_games_and_honors_cap(self):
        class Pages(FakeClient):
            def get(self, url):
                if '/by-puuid/' in url:
                    self.urls.append(url)
                    start = int(url.split('start=')[1].split('&')[0])
                    count = int(url.split('count=')[1])
                    return [f'EUW1_{n}' for n in range(start, start + count)], 'now'
                return super().get(url)

        client = Pages()
        with tempfile.TemporaryDirectory() as directory:
            matches = accounts.read_account(client, 'Name#TAG', 'EUW1', 105, pathlib.Path(directory))
        self.assertEqual(len(matches), 105)
        self.assertTrue(any('start=100&count=5' in url for url in client.urls))

    def test_pool_deduplicates_and_counts_roles_patches_and_recency(self):
        def match(champion, role, win, date, patch):
            timestamp = int(dt.datetime.fromisoformat(date).replace(tzinfo=dt.timezone.utc).timestamp() * 1000)
            return {'info': {'queueId': 420, 'gameCreation': timestamp, 'gameVersion': patch,
                             'participants': [{'puuid': 'p', 'championName': champion, 'teamPosition': role, 'win': win}]}}
        old = match('Ahri', 'MIDDLE', False, '2025-11-01', '15.21.1')
        recent = match('Ahri', 'MIDDLE', True, '2025-12-29', '15.24.1')
        other_role = match('Ahri', 'TOP', True, '2025-12-30', '15.24.1')
        games = [('EUW1_1', 'p', old), ('EUW1_2', 'p', recent), ('EUW1_2', 'p', recent), ('EUW1_3', 'p', other_role)]
        result = accounts.build_pool(games, dt.datetime(2026, 1, 1, tzinfo=dt.timezone.utc))
        self.assertEqual(result['games'], 3)
        middle = result['pool'][0]
        self.assertEqual((middle['games'], middle['wins'], middle['gamesLast30Days']), (2, 1, 1))
        self.assertEqual(middle['patchesSeen'], ['15.21', '15.24'])
        self.assertEqual(middle['lastPatch'], '15.24')
        self.assertEqual(result['pool'][1]['role'], 'TOP')

    def test_rejects_non_solo_match(self):
        with self.assertRaises(ValueError):
            accounts.build_pool([('EUW1_1', 'p', {'info': {'queueId': 440}})])


if __name__ == '__main__':
    unittest.main()
