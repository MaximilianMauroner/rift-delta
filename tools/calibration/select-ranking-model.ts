import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { compareEvaluationExports, readEvaluationExport } from './lib/rankingEvaluation'
import type { scoreTrial } from './lib/ranking-experiments'

type PromotionCriteria = {
  properScoringRules?: {
    maxLogLossDelta?: number
    maxBrierDelta?: number
    maxEce10?: number
    requireZeroImpossibleOutcomes?: boolean
  }
  invariants?: {
    requireExactTeamSwapAntisymmetry?: boolean
    requireZeroFutureLeakage?: boolean
  }
}

type TrialReceipt = {
  index: number
  modelConfigHash: string
  scores: ReturnType<typeof scoreTrial>
  invariants?: {
    antisymmetryPassed?: boolean
    leakageCheckPassed?: boolean
  }
}

const [baselinePath, directory, outputPath] = process.argv.slice(2)
if (!baselinePath || !directory || !outputPath) throw new Error('Usage: select-ranking-model <baseline-export> <search-directory> <output>')
const baseline = readEvaluationExport(JSON.parse(await readFile(baselinePath, 'utf8')))
const protocol: { promotionCriteria?: PromotionCriteria } = JSON.parse(
  await readFile(new URL('./ranking-accuracy-protocol.json', import.meta.url), 'utf8'),
)
const rules = protocol.promotionCriteria?.properScoringRules ?? {}
const maxLogLossDelta = rules.maxLogLossDelta ?? 0.0
const maxBrierDelta = rules.maxBrierDelta ?? 0.0005
const maxEce10 = rules.maxEce10 ?? 0.03
const requireZeroImpossible = rules.requireZeroImpossibleOutcomes ?? true

const report: { identity: string; trials: TrialReceipt[] } = JSON.parse(await readFile(join(directory, 'report.json'), 'utf8'))
if (!report.trials.length || report.trials.length > 24 || new Set(report.trials.map((trial) => trial.index)).size !== report.trials.length) {
  throw new Error('Invalid completed search inventory')
}

const results = []
for (const trial of report.trials) {
  const next = readEvaluationExport(JSON.parse(await readFile(join(directory, `predictions-${trial.index}.json`), 'utf8')))
  if (next.modelConfigHash !== trial.modelConfigHash) throw new Error('Search prediction identity differs from receipt')
  const comparison = compareEvaluationExports(baseline, next)
  const validationLogLosses = trial.scores
    .map((fold) => fold.validation.logLoss)
    .filter((value): value is number => value !== null && Number.isFinite(value))
  const rollingValidationLogLoss = validationLogLosses.length
    ? validationLogLosses.reduce((sum, value) => sum + value, 0) / validationLogLosses.length
    : trial.scores.at(-1)?.fit.logLoss
  if (rollingValidationLogLoss === null || rollingValidationLogLoss === undefined || !Number.isFinite(rollingValidationLogLoss)) {
    throw new Error('Missing chronological validation/fit log-loss score')
  }

  const gateFailures = [...comparison.failures]
  if (comparison.global.logLossDelta === null || comparison.global.logLossDelta > maxLogLossDelta) {
    gateFailures.push(`global log-loss delta (${comparison.global.logLossDelta}) exceeds ${maxLogLossDelta}`)
  }
  if (comparison.global.brierDelta === null || comparison.global.brierDelta > maxBrierDelta) {
    gateFailures.push(`global Brier delta (${comparison.global.brierDelta}) exceeds ${maxBrierDelta}`)
  }
  if (comparison.global.next.ece10 !== null && comparison.global.next.ece10 > maxEce10) {
    gateFailures.push(`global ECE10 (${comparison.global.next.ece10}) exceeds ${maxEce10}`)
  }
  if (requireZeroImpossible && comparison.global.next.impossibleOutcomes > 0) {
    gateFailures.push('predictions include impossible 0/1 outcomes')
  }
  if (trial.invariants?.antisymmetryPassed === false) {
    gateFailures.push('team-swap antisymmetry invariant failed')
  }
  if (trial.invariants?.leakageCheckPassed === false) {
    gateFailures.push('chronological leakage invariant failed')
  }

  const promotionPassed = gateFailures.length === 0
  results.push({
    index: trial.index,
    rollingValidationLogLoss,
    globalLogLossDelta: comparison.global.logLossDelta,
    globalBrierDelta: comparison.global.brierDelta,
    globalEce10: comparison.global.next.ece10,
    promotionPassed,
    gateFailures,
    comparison,
  })
  console.log(`Trial ${trial.index}: ${promotionPassed ? 'passed rolling-chronological promotion gate' : gateFailures.join('; ')}`)
}

const eligible = results
  .filter((result) => result.promotionPassed)
  .sort((a, b) => (a.globalLogLossDelta ?? Infinity) - (b.globalLogLossDelta ?? Infinity)
    || a.rollingValidationLogLoss - b.rollingValidationLogLoss
    || a.index - b.index)
const selected = eligible[0]?.index ?? null
const promotionDecision = selected !== null ? 'promote' : 'hold'

await writeFile(outputPath, `${JSON.stringify({
  searchIdentity: report.identity,
  criterion: 'rolling-chronological-proper-scoring-rules',
  selected,
  promotionDecision,
  status: selected !== null ? 'eligible-for-promotion' : 'no-passing-candidate',
  thresholds: { maxLogLossDelta, maxBrierDelta, maxEce10, requireZeroImpossible },
  results,
}, null, 2)}\n`)
