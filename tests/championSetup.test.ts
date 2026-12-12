import assert from 'node:assert/strict'
import { test } from 'node:test'
import { adjustment, popular, type Entry } from '../src/views/champions/setup'

const row: Entry = { games: 46, wins: 29, display: true, adjustedPp: 13, interval95Pp: [2, 24], confidence: 'supported' }

test('a descriptive choice never borrows a raw win rate for an adjusted result', () => {
  for (const confidence of ['pending', 'reference-failed', 'insufficient-games', 'descriptive'] as const) {
    assert.equal(adjustment({ ...row, confidence }), null)
  }
  assert.equal(adjustment({ ...row, display: false }), null)
  assert.equal(adjustment({ ...row, games: 19 }), null)
  assert.equal(adjustment({ ...row, forecastGames: 19 }), null)
  assert.equal(adjustment({ ...row, interval95Pp: null }), null)
  assert.equal(adjustment({ ...row, interval95Pp: [NaN, 30] }), null)
  assert.equal(adjustment({ ...row, adjustedPp: null }), null)
})

test('only clear and stable adjustments get direction, most played always uses games', () => {
  assert.equal(adjustment(row)?.tone, 'up')
  assert.equal(adjustment({ ...row, confidence: 'unstable' })?.tone, 'uncertain')
  assert.equal(adjustment({ ...row, confidence: 'unclear' })?.tone, 'uncertain')
  assert.equal(adjustment({ ...row, interval95Pp: [0, 24] })?.tone, 'uncertain')
  const common = { ...row, games: 90, adjustedPp: -2, interval95Pp: [-4, -1] as [number, number] }
  assert.equal(adjustment(common)?.tone, 'down')
  assert.equal(popular([row, common])[0], common)
})
