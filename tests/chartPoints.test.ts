import assert from 'node:assert/strict'
import test from 'node:test'
import { formatChartInfluence, formatProbability, powerChangeFor, isValidChartPoint } from '../src/shared/chartPoints.ts'

test('chart influence formatter describes the match behind a rating point', () => {
  assert.equal(formatChartInfluence({ event: 'DCup 2025' }), 'Demacia Cup 2025')
  assert.equal(
    formatChartInfluence({
      result: 'W',
      wins: 3,
      losses: 2,
      opponent: 'Gen.G',
      event: 'LCK 2026 Rounds 1-2',
      delta: 11,
    }),
    'W 3-2 vs Gen.G · LCK 2026 Rounds 1-2 · match impact +11 Power',
  )
})

test('chart point validation rejects malformed chart coordinates', () => {
  assert.equal(isValidChartPoint({ t: Date.UTC(2026, 5, 7), y: 1580 }), true)
  assert.equal(isValidChartPoint({ t: Number.NaN, y: 1580 }), false)
  assert.equal(isValidChartPoint({ t: Date.UTC(2026, 5, 7), y: Number.POSITIVE_INFINITY }), false)
})

test('chart influence formatter describes aggregated day-close points', () => {
  assert.equal(
    formatChartInfluence({
      dayMatchCount: 3,
      delta: -8,
    }),
    'Day close · 3 matches · match impact -8 Power',
  )
})

test('match impacts and other changes of a day add up to the visible Power change', () => {
  assert.equal(formatProbability(0.764), '76%')
  assert.deepEqual(
    powerChangeFor({
      visibleDelta: -8,
      dayMatchCount: 2,
      dayMatches: [
        { opponent: 'Alpha', result: 'W', delta: 5 },
        { kind: 'tournament-end' },
        { opponent: 'Beta', result: 'L', delta: -11 },
      ],
    }),
    { total: -8, match: -6, other: -2 },
  )
})

test('rank movement is never reconciled against Power match impact', () => {
  assert.equal(powerChangeFor({ visibleDelta: 0, visibleDeltaUnit: 'rank', delta: -26 }), undefined)
  assert.deepEqual(powerChangeFor({ visibleDelta: 0, visibleDeltaUnit: 'power', delta: -26 }), { total: 0, match: -26, other: 26 })
})
