import test from 'node:test'
import assert from 'node:assert/strict'
import type { PersonalHistory, PersonalMatch } from '../src/domains/champions/personal.ts'
import { historyWindow } from '../src/views/pool/historyWindow.ts'

const now = Date.parse('2026-12-12T10:12:09Z')
const game = (days: number, patch: string, queueId?: number) => ({
  startedAt: new Date(now - days * 86_400_000).toISOString(), patch, queueId,
}) as PersonalMatch
const history = {
  matches: [game(29, '16.22', 440), game(7, '16.23'), game(31, '16.21'), game(4, '16.24', 440)],
  requestedGames: 20, listedGames: 20, queue: 'Both',
} as PersonalHistory

test('rolling windows use exact inclusive boundaries, old solo rows and newest first', () => {
  const view = historyWindow(history, '7d', 'Both', now)
  assert.deepEqual(view.matches.map(match => match.patch), ['16.24', '16.23'])
  assert.equal(view.partial, false)
  assert.equal(historyWindow(history, '7d', 'Solo', now).matches.length, 1)
  assert.equal(historyWindow(history, '30d', 'Flex', now).matches.length, 2)
  assert.equal(historyWindow(history, '16.22', 'Flex', now).matches.length, 1)
  assert.equal(history.matches[0].patch, '16.22')
})

test('empty periods offer the closest loaded period, short histories keep their cap', () => {
  const older = { ...history, matches: [game(18, '16.22')] }
  assert.equal(historyWindow(older, '7d', 'Both', now).nearest, '30d')
  assert.equal(historyWindow(older, '30d', 'Both', now).partial, true)
  assert.equal(historyWindow(older, '30d', 'Flex', now).nearest, undefined)
  assert.equal(historyWindow({ ...older, queue: undefined }, '7d', 'Flex', now).queue, 'Solo')
  assert.equal(historyWindow(history, '16.20', 'Solo', now).matches.length, 0)
})
