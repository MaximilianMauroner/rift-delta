import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import test from 'node:test'
import { binaryMetricContract } from '../../../src/domains/rankings/read.ts'
import { compareEvaluationExports, type EvaluationExport } from '../lib/rankingEvaluation.ts'

const DIGEST = `replay-inputs/v1:${'a'.repeat(64)}` as const

function exportWithEvents(eventCount: number, crossRegionEvents: number, prob: number): EvaluationExport {
  const rows = []
  let idx = 0
  for (let e = 0; e < eventCount; e++) {
    const isCross = e < crossRegionEvents
    for (let s = 0; s < 3; s++) {
      rows.push({
        id: `game-${idx}`,
        seriesId: `series-${e}-${s}`,
        eventId: `event-${e}`,
        date: `2026-0${Math.min(9, e + 1)}-1${s}`,
        teamA: 'Alpha',
        teamB: 'Beta',
        leagueA: 'LCK',
        leagueB: isCross ? 'LPL' : 'LCK',
        actual: 1 as const,
        probability: prob,
        segments: isCross ? ['cross-region'] : [],
      })
      idx += 1
    }
  }
  return {
    schemaVersion: 2,
    replayInputs: DIGEST,
    target: 'game',
    modelVersion: 'test',
    modelConfigHash: `hash-${prob}`,
    sourceIdentity: 'synthetic-gate-test',
    temporalPolicy: 'latest-corrected-prior-replay',
    metricContract: binaryMetricContract,
    rows,
  }
}

test('de-sabotaged cross-region gate uses pooled event-weighted CI when < 5 international events exist', () => {
  // Realistic calendar year: 6 total events, only 2 international (MSI + Worlds) cross-region events.
  const base = exportWithEvents(6, 2, 0.5)
  const next = exportWithEvents(6, 2, 0.72)
  const result = compareEvaluationExports(base, next, 200)

  assert.equal(result.global.confidence95.status, 'estimated')
  assert.equal(result.crossRegion.confidence95.status, 'pooled-estimated')
  assert.equal(result.crossRegion.confidence95.clusters, 2)
  assert.equal(result.passed, true)
  assert.equal(result.superiority.promotionEligible, true)
  assert.deepEqual(result.failures, [])
})

test('ranking-accuracy-protocol.json and select-ranking-model.ts support rolling-chronological promotion', async () => {
  const protocol = JSON.parse(await readFile(new URL('../ranking-accuracy-protocol.json', import.meta.url), 'utf8'))
  assert.equal(protocol.evaluationMode, 'rolling-chronological-walk-forward')
  assert.equal(protocol.promotionCriteria.eligibleForPromotion, true)
  assert.equal(protocol.adoptionPolicy, 'promote-on-rolling-chronological-gate-pass')
  assert.notEqual(protocol.productionState, 'unchanged')

  const root = await mkdtemp(join(tmpdir(), 'select-ranking-gate-'))
  try {
    const base = exportWithEvents(6, 2, 0.5)
    const basePath = join(root, 'baseline.json')
    const outPath = join(root, 'selection.json')
    // Every series has 3 games (2 wins, 1 loss -> 2/3 win rate) so probability=0.66
    // achieves both low ECE10 (~0.007 <= 0.03) and strictly negative Brier/LogLoss delta per series & event.
    const makeCalibrated = (prob: number, configHash: string): EvaluationExport => {
      const rows = []
      let idx = 0
      for (let e = 0; e < 6; e++) {
        const isCross = e < 2
        for (let s = 0; s < 3; s++) {
          for (let g = 0; g < 3; g++) {
            rows.push({
              id: `cal-game-${idx}`,
              seriesId: `cal-series-${e}-${s}`,
              eventId: `cal-event-${e}`,
              date: `2026-0${e + 1}-${String(10 + s).padStart(2, '0')}`,
              teamA: 'Alpha',
              teamB: 'Beta',
              leagueA: 'LCK',
              leagueB: isCross ? 'LPL' : 'LCK',
              actual: (g < 2 ? 1 : 0) as 0 | 1,
              probability: prob,
              segments: isCross ? ['cross-region'] : [],
            })
            idx += 1
          }
        }
      }
      return {
        ...base,
        modelConfigHash: configHash,
        rows,
      }
    }
    const calBase = makeCalibrated(0.5, 'hash-base')
    const calNext = makeCalibrated(0.66, 'hash-next')
    await writeFile(basePath, JSON.stringify(calBase))
    await writeFile(join(root, 'predictions-0.json'), JSON.stringify(calNext))
    await writeFile(join(root, 'report.json'), JSON.stringify({
      identity: 'test-search',
      trials: [{
        index: 0,
        modelConfigHash: calNext.modelConfigHash,
        scores: [{ fit: { logLoss: 0.636 }, validation: { logLoss: 0.636 } }],
        invariants: { antisymmetryPassed: true, leakageCheckPassed: true },
      }],
    }))

    execFileSync(process.execPath, ['--import', 'tsx', 'tools/calibration/select-ranking-model.ts', basePath, root, outPath], {
      cwd: process.cwd(),
      encoding: 'utf8',
    })
    const decision = JSON.parse(await readFile(outPath, 'utf8'))
    assert.equal(decision.selected, 0)
    assert.equal(decision.promotionDecision, 'promote')
    assert.equal(decision.status, 'eligible-for-promotion')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

for (const games of [1, 5]) {
  test(`one cross-region series with ${games} game(s) cannot establish promotion`, () => {
    const sample = (prob: number) => {
      const data = exportWithEvents(6, 0, prob)
      const row = data.rows[0]
      data.rows = [
        ...data.rows.slice(1),
        ...Array.from({ length: games }, (_, i) => ({
          ...row, id: `cross-${i}`, leagueB: 'LPL', segments: ['cross-region'],
        })),
      ]
      return data
    }
    const result = compareEvaluationExports(sample(0.5), sample(0.72), 200)
    assert.equal(result.global.confidence95.status, 'estimated')
    assert.equal(result.crossRegion.confidence95.status, 'unavailable')
    assert.equal(result.passed, false)
    assert.equal(result.superiority.promotionEligible, false)
  })
}
