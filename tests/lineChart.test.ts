import assert from 'node:assert/strict'
import test from 'node:test'
import { monthTicks, formatChartTimestamp } from '../src/shared/chartTime.ts'

test('chart calendar dates stay on the same day west of UTC', () => {
  const prior = process.env.TZ
  try {
    process.env.TZ = 'America/Los_Angeles'
    const timestamp = Date.parse('2026-06-01')
    assert.deepEqual([formatChartTimestamp(timestamp), formatChartTimestamp(timestamp, 'month-day')], ['Jun 1, 2026', 'Jun 1'])
  } finally {
    if (prior === undefined) delete process.env.TZ
    else process.env.TZ = prior
  }
})


test('long chart axes use UTC month starts across years', () => {
  assert.deepEqual(monthTicks(Date.parse('2025-03-20'), Date.parse('2026-10-06')),
    ['2025-05-01', '2025-09-01', '2026-01-01', '2026-05-01', '2026-09-01'].map(Date.parse))
  assert.deepEqual(monthTicks(Date.parse('2026-01-01'), Date.parse('2026-04-01')),
    ['2026-01-01', '2026-02-01', '2026-03-01', '2026-04-01'].map(Date.parse))
  assert.equal(monthTicks(Date.parse('2026-06-01'), Date.parse('2026-06-30')), undefined)
})
