import assert from 'node:assert/strict'
import test from 'node:test'
import { wilsonRate } from '../src/domains/rankings/field-statistics.ts'
import { wilson95 } from '../src/domains/scouting/report.ts'
import { sortedQuantile, wilsonInterval } from '../src/shared/statistics.ts'

test('Wilson retains each domain’s z and clamps floating-point overshoot', () => {
  // Champions and Worlds already used this arithmetic. Across all win counts
  // for n=1…1000, the maximum change was 1.11e-16 for rankings and 2.22e-16
  // for scouting (previously 1.0000000000000002 for the upper limit at 5/5).
  assert.deepEqual(wilsonRate(1, 3).interval, { low: 0.06149194402093078, high: 0.7923404011921757 })
  assert.deepEqual(wilson95(5, 5), [0.5655085052479191, 1])
  assert.deepEqual(wilsonInterval(0.5, 1, 1), [0.5 - Math.sqrt(0.5) / 2, 0.5 + Math.sqrt(0.5) / 2])
  assert.ok(wilsonInterval(0.5, 2.5, 1)[0] > wilsonInterval(0.5, 2, 1)[0])
})

test('type-7 quantiles interpolate between order statistics and include both endpoints', () => {
  const values = [1, 3, 5, 9]
  assert.deepEqual([0, 0.25, 0.5, 0.75, 1].map(q => sortedQuantile(values, q)), [1, 2.5, 4, 6, 9])
  assert.equal(sortedQuantile([4], 0.9), 4)
})
