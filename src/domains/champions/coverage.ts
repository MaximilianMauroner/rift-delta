import { normalCdf, shrink, type PriorSdGrid } from './internal/inference.ts'
import type { PublishedPoolCoverage } from './published.ts'
import type { Role } from './types.ts'

/**
 * The data-weight floor of the pool "Covered" status, derived from a build's fitted lane priors.
 *
 * A cell covers a lane opponent when its shrunken 95% interval is above −margin and its own games
 * carry at least the floor of its estimate. Without the floor, a narrow role prior alone can put
 * the interval above −margin. The floor is the lowest data weight on a grid of `weightStep` at and
 * above which a cell whose true association is −counter is called covered less than
 * maxFalseCoverRate of the time, in every role. The raw association is modelled as
 * N(true value, v), and v is the sampling variance that gives the cell that data weight.
 */
export type CoverageRuleSettings = Pick<PublishedPoolCoverage, 'margin' | 'counter' | 'maxFalseCoverRate' | 'weightStep'>

export const COVERAGE_RULE: CoverageRuleSettings = { margin: 0.02, counter: 0.05, maxFalseCoverRate: 0.05, weightStep: 0.01 }

/** Data weight Σ w_j τ_j²/(τ_j² + v) of a cell with sampling variance v. */
function dataWeightAt(prior: PriorSdGrid, variance: number): number {
  let weight = 0
  for (let j = 0; j < prior.tau.length; j++) {
    const tau2 = prior.tau[j]! ** 2
    weight += prior.weight[j]! * tau2 / (tau2 + variance)
  }
  return weight
}

/**
 * The sampling variance that gives a cell this data weight, or null when no variance does: the
 * weight falls from the prior mass above τ = 0 (as v → 0) toward 0.
 */
function varianceFor(prior: PriorSdGrid, dataWeight: number): number | null {
  let reachable = 0
  for (let j = 0; j < prior.tau.length; j++) if (prior.tau[j]! > 0) reachable += prior.weight[j]!
  if (!(dataWeight > 0) || dataWeight >= reachable) return null
  let lo = Math.log(1e-14)
  let hi = Math.log(1e4)
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2
    if (mid === lo || mid === hi) break
    if (dataWeightAt(prior, Math.exp(mid)) > dataWeight) lo = mid
    else hi = mid
  }
  return Math.exp((lo + hi) / 2)
}

/**
 * Probability that a cell with this data weight and a true association of −counter is called
 * covered, or null when no cell can have this weight. The lower end of the shrunken interval rises
 * with the raw association y, so the cell is covered exactly when y is above one threshold.
 */
export function falseCoverRate(prior: PriorSdGrid, dataWeight: number, rule: CoverageRuleSettings = COVERAGE_RULE): number | null {
  const variance = varianceFor(prior, dataWeight)
  if (variance === null) return null
  const covered = (y: number) => shrink({ estimate: y, variance }, prior).interval![0] > -rule.margin
  let lo = -1
  let hi = 1
  if (!covered(hi)) return 0
  if (covered(lo)) return 1
  for (let i = 0; i < 50; i++) {
    const mid = (lo + hi) / 2
    if (covered(mid)) hi = mid
    else lo = mid
  }
  return 1 - normalCdf((hi + rule.counter) / Math.sqrt(variance))
}

/**
 * Applies the floor rule (see CoverageRuleSettings) to each role's lane prior. A role's floor is 1
 * when no weight passes. The build floor is the largest role floor, and each role reports its
 * largest false-cover rate at or above the build floor.
 */
export function coverageFloor(priors: ReadonlyArray<{ role: Role; prior: PriorSdGrid }>, rule: CoverageRuleSettings = COVERAGE_RULE): PublishedPoolCoverage {
  const steps = Math.round(1 / rule.weightStep)
  const scanned = priors.map(({ role, prior }) => {
    const rates = new Map<number, number>()
    let floor = 1
    // From the top down: the floor is the last weight before the first failing one.
    for (let k = steps - 1; k >= 1; k--) {
      const rate = falseCoverRate(prior, k / steps, rule)
      if (rate === null) continue
      if (rate >= rule.maxFalseCoverRate) break
      rates.set(k, rate)
      floor = k / steps
    }
    return { role, floor, rates }
  })
  const minDataWeight = Math.max(0, ...scanned.map(s => s.floor))
  return {
    ...rule,
    minDataWeight,
    byRole: scanned.map(({ role, floor, rates }) => ({
      role,
      minDataWeight: floor,
      worstFalseCoverRate: Math.max(0, ...[...rates].filter(([k]) => k / steps >= minDataWeight).map(([, rate]) => rate)),
    })),
  }
}
