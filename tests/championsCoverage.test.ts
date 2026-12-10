import assert from 'node:assert/strict'
import { test } from 'node:test'
import { COVERAGE_RULE, coverageFloor, falseCoverRate } from '../src/domains/champions/coverage.ts'
import { normalCdf } from '../src/domains/champions/internal/inference.ts'

/**
 * With one prior SD τ the cell posterior is N(B·y, B·v) with v = τ²(1 − B)/B, so a cell is covered
 * when y > (−margin + 1.96·√(B·v)) / B, and y ~ N(−counter, v).
 */
function closedForm(tau: number, dataWeight: number, counter = COVERAGE_RULE.counter): number {
  const v = tau * tau * (1 - dataWeight) / dataWeight
  const threshold = (-COVERAGE_RULE.margin + 1.959964 * Math.sqrt(dataWeight * v)) / dataWeight
  return 1 - normalCdf((threshold + counter) / Math.sqrt(v))
}

const single = (tau: number) => ({ tau: [tau], weight: [1] })

test('the false-cover rate of one prior SD matches the normal closed form', () => {
  for (const tau of [0.006, 0.012, 0.022]) {
    for (const weight of [0.05, 0.15, 0.25, 0.3, 0.5]) {
      assert.ok(Math.abs(falseCoverRate(single(tau), weight)! - closedForm(tau, weight)) < 1e-4, `τ ${tau}, weight ${weight}`)
    }
  }
})

test('the coverage floor follows the fitted priors and the rule, not a constant', () => {
  const step = COVERAGE_RULE.weightStep
  const expected = (tau: number, counter = COVERAGE_RULE.counter) => {
    let floor = 1
    for (let k = Math.round(1 / step) - 1; k >= 1 && closedForm(tau, k * step, counter) < COVERAGE_RULE.maxFalseCoverRate; k--) floor = k * step
    return floor
  }

  // A narrow prior lets the prior alone hold the interval above −margin, so the floor is high.
  const narrow = coverageFloor([{ role: 'UTILITY', prior: single(0.006) }])
  assert.ok(Math.abs(narrow.minDataWeight - expected(0.006)) < 1e-9, `narrow floor ${narrow.minDataWeight}`)
  assert.ok(narrow.minDataWeight > 0.2)
  assert.ok(closedForm(0.006, narrow.minDataWeight) < COVERAGE_RULE.maxFalseCoverRate)
  assert.ok(closedForm(0.006, narrow.minDataWeight - step) >= COVERAGE_RULE.maxFalseCoverRate, 'one step lower breaks the rule')

  // A wide prior never covers a true counter on its own, so any weight passes.
  const wide = coverageFloor([{ role: 'MIDDLE', prior: single(0.022) }])
  assert.equal(wide.minDataWeight, step)

  // Every role must pass: the strictest role sets the floor for all.
  const both = coverageFloor([{ role: 'MIDDLE', prior: single(0.022) }, { role: 'UTILITY', prior: single(0.006) }])
  assert.equal(both.minDataWeight, narrow.minDataWeight)
  assert.deepEqual(both.byRole.map(r => r.role), ['MIDDLE', 'UTILITY'])
  assert.ok(both.byRole.every(r => r.worstFalseCoverRate < COVERAGE_RULE.maxFalseCoverRate))

  // A smaller counter is harder to rule out, so the same prior needs more of the cell's own data.
  const stricter = coverageFloor([{ role: 'UTILITY', prior: single(0.006) }], { ...COVERAGE_RULE, counter: 0.04 })
  assert.ok(Math.abs(stricter.minDataWeight - expected(0.006, 0.04)) < 1e-9)
  assert.ok(stricter.minDataWeight > narrow.minDataWeight)
})

test('a prior SD posterior that keeps mass at zero cannot reach every weight', () => {
  const prior = { tau: [0, 0.006], weight: [0.5, 0.5] }
  assert.equal(falseCoverRate(prior, 0.6), null, 'weights above the mass at τ > 0 are unreachable')
  assert.notEqual(falseCoverRate(prior, 0.3), null)
})
