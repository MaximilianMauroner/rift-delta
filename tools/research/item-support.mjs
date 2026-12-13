import { readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

export const SUPPORT_TIERS = ['Strong', 'Lean', 'Transferred', 'Descriptive']

export const DEFAULT_SUPPORT_THRESHOLDS = {
  strong: {
    minEffectiveBuyers: 150,
    minFundedShare: 0.08,
    minOverlapRatio: 0.35,
    maxImbalance: 0.1,
    maxHalfWidthPp: 4.0,
  },
  lean: {
    minEffectiveBuyers: 40,
    minFundedShare: 0.05,
    minOverlapRatio: 0.25,
    maxImbalance: 0.15,
    maxHalfWidthPp: 7.5,
  },
  transferred: {
    minAnalogSupport: 40,
    maxImbalance: 0.2,
  },
}

function normalQuantile(p) {
  if (!(p > 0 && p < 1)) throw new RangeError('Quantile probability must be in (0, 1)')
  // Peter John Acklam's rational approximation for inverse standard normal CDF.
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2,
    1.383577518672690e2, -3.066479806614716e1, 2.506628277459239]
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2,
    6.680131188771972e1, -1.328068155288572e1]
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838,
    -2.549732539343734, 4.374664141464968, 2.938163982698783]
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416]
  const plow = 0.02425
  const phigh = 1 - plow
  if (p < plow) {
    const q = Math.sqrt(-2 * Math.log(p))
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
  }
  if (p > phigh) {
    const q = Math.sqrt(-2 * Math.log(1 - p))
    return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
  }
  const q = p - 0.5
  const r = q * q
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q /
    (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1)
}

/** Two-proportion per-arm effective sample size for a target win-rate delta in percentage points. */
export function powerRequiredPerArm({ targetEffectPp = 5.0, alpha = 0.1, power = 0.8, baselineP = 0.5 } = {}) {
  if (!Number.isFinite(targetEffectPp) || targetEffectPp <= 0) {
    throw new RangeError('targetEffectPp must be positive')
  }
  if (!(alpha > 0 && alpha < 1) || !(power > 0 && power < 1) || !(baselineP > 0 && baselineP < 1)) {
    throw new RangeError('alpha, power, and baselineP must be in (0, 1)')
  }
  const delta = targetEffectPp / 100
  const zAlpha = normalQuantile(1 - alpha / 2)
  const zBeta = normalQuantile(power)
  return Math.ceil((2 * ((zAlpha + zBeta) ** 2) * baselineP * (1 - baselineP)) / (delta ** 2))
}

export function computeEffectiveBuyers(arm) {
  if (!arm || typeof arm !== 'object') return null
  const { funded, supported, buyerWeight, buyerWeightSquared } = arm
  if (!Number.isSafeInteger(funded) || funded < 0) return null
  if (!Number.isSafeInteger(supported) || supported < 0 || supported > funded) return null
  if (!Number.isFinite(buyerWeight) || !Number.isFinite(buyerWeightSquared)) return null
  if (supported === 0) return 0
  if (buyerWeight < supported || buyerWeightSquared < buyerWeight) return null
  const effectiveBuyers = (buyerWeight ** 2) / buyerWeightSquared
  if (!Number.isFinite(effectiveBuyers) || effectiveBuyers > supported + 1e-6) return null
  return effectiveBuyers
}

function credibleHalfWidthPp(record) {
  if (Array.isArray(record.ci90) && record.ci90.length === 2 &&
      Number.isFinite(record.ci90[0]) && Number.isFinite(record.ci90[1])) {
    return Math.abs(record.ci90[1] - record.ci90[0]) / 2
  }
  if (Number.isFinite(record.sePp) && record.sePp >= 0) return 1.6448536269514722 * record.sePp
  return null
}

function summarizeArms(arms) {
  const totalFunded = arms.reduce((sum, arm) => sum + (Number.isSafeInteger(arm?.funded) ? arm.funded : 0), 0)
  const summaries = arms.map(arm => {
    const effectiveBuyers = computeEffectiveBuyers(arm)
    const funded = Number.isSafeInteger(arm?.funded) ? arm.funded : null
    const supported = Number.isSafeInteger(arm?.supported) ? arm.supported : null
    const fundedShare = funded !== null && totalFunded > 0 ? funded / totalFunded : null
    const overlapRatio = funded !== null && supported !== null && funded > 0 ? supported / funded : null
    return { funded, supported, effectiveBuyers, fundedShare, overlapRatio }
  })
  return { totalFunded, summaries }
}

export function classifySupport(record, options = {}) {
  const { champion, role, items, arms, maxImbalance, transferred = false, analogSupport = 0 } = record ?? {}
  if (!champion || !role || !Array.isArray(items) || items.length < 2 || !items.every(Boolean) ||
      new Set(items).size !== items.length || !Array.isArray(arms) || arms.length !== items.length) {
    throw new Error('Expected one champion, role and at least two distinct items with matching arms')
  }
  const thresholds = {
    strong: { ...DEFAULT_SUPPORT_THRESHOLDS.strong, ...options.strong },
    lean: { ...DEFAULT_SUPPORT_THRESHOLDS.lean, ...options.lean },
    transferred: { ...DEFAULT_SUPPORT_THRESHOLDS.transferred, ...options.transferred },
  }
  const { summaries } = summarizeArms(arms)
  const completeArms = summaries.every(arm => arm.effectiveBuyers !== null && arm.fundedShare !== null && arm.overlapRatio !== null)
  const validImbalance = Number.isFinite(maxImbalance) && maxImbalance >= 0
  const halfWidthPp = credibleHalfWidthPp(record)
  const minEffectiveBuyers = completeArms ? Math.min(...summaries.map(arm => arm.effectiveBuyers)) : 0
  const minOverlapRatio = completeArms ? Math.min(...summaries.map(arm => arm.overlapRatio)) : 0
  const minFundedShare = completeArms ? Math.min(...summaries.map(arm => arm.fundedShare)) : 0

  const meetsTier = (cfg) => (
    completeArms &&
    validImbalance &&
    maxImbalance <= cfg.maxImbalance &&
    minEffectiveBuyers >= cfg.minEffectiveBuyers &&
    minFundedShare >= cfg.minFundedShare &&
    minOverlapRatio >= cfg.minOverlapRatio &&
    (halfWidthPp === null || halfWidthPp <= cfg.maxHalfWidthPp)
  )

  const reasons = []
  if (!completeArms) reasons.push('incomplete_arm_support')
  if (!validImbalance) reasons.push('missing_or_invalid_imbalance')
  else if (maxImbalance > thresholds.lean.maxImbalance) reasons.push('imbalance_exceeds_lean_limit')
  if (completeArms && minEffectiveBuyers < thresholds.lean.minEffectiveBuyers) reasons.push('low_effective_buyers')
  if (completeArms && minOverlapRatio < thresholds.lean.minOverlapRatio) reasons.push('low_common_support')
  if (completeArms && minFundedShare < thresholds.lean.minFundedShare) reasons.push('low_funded_share')
  if (halfWidthPp !== null && halfWidthPp > thresholds.lean.maxHalfWidthPp) reasons.push('wide_credible_interval')

  let tier = 'Descriptive'
  if (meetsTier(thresholds.strong)) {
    tier = 'Strong'
  } else if (meetsTier(thresholds.lean)) {
    tier = 'Lean'
  } else if ((transferred || (Number.isFinite(analogSupport) && analogSupport >= thresholds.transferred.minAnalogSupport)) &&
      (!validImbalance || maxImbalance <= thresholds.transferred.maxImbalance)) {
    tier = 'Transferred'
  }

  return {
    tier,
    qualifies: tier === 'Strong' || tier === 'Lean',
    minEffectiveBuyers,
    minOverlapRatio,
    minFundedShare,
    maxImbalance: validImbalance ? maxImbalance : null,
    halfWidthPp,
    reasons,
    arms: summaries,
  }
}

export function qualifies(record, options = {}) {
  return classifySupport(record, options).qualifies
}

export function reopen(markdown, records, options = {}) {
  if (!records.some(record => qualifies(record, options))) return markdown
  return markdown.replace(/^(\| items \|[^\n]*?\| )blocked( \|)/m, '$1active$2')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const ledger = 'docs/model-program.md'
  const before = readFileSync(ledger, 'utf8')
  const records = JSON.parse(readFileSync(process.argv[2], 'utf8'))
  const classified = records.map(record => ({ record, support: classifySupport(record) }))
  const passing = classified.filter(({ support }) => support.qualifies)
  console.log(`${passing.length} of ${records.length} item comparisons qualify for review`)
  for (const { record, support } of classified) {
    console.log(record.champion, record.role, ...record.items, `[${support.tier}] effN=${support.minEffectiveBuyers.toFixed(1)}`)
  }
  const after = reopen(before, passing.map(({ record }) => record))
  if (before !== after) writeFileSync(ledger, after)
}
