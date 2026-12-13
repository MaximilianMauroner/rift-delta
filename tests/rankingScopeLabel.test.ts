import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import test from 'node:test'
import { rankingScopePeriod } from '../src/domains/rankings/internal/queries/rankingScopeLabel.ts'
import { gameWinChanceForGap, estimatePublicMatchup } from '../src/domains/rankings/internal/queries/publicMatchup.ts'
import { publishedRatingScale } from '../src/domains/rankings/internal/policy/modelConfig.ts'
import type { RankingSummaryStanding } from '../src/domains/rankings/internal/projections/snapshot.ts'

test('full-season selection does not end at the last split checkpoint', () => {
  assert.match(rankingScopePeriod('2026'), /Dec 31, 2026/)
  assert.match(rankingScopePeriod('2025'), /Dec 31, 2025/)
  assert.match(rankingScopePeriod('2026', { id: 'split-3', season: '2026', label: 'Split 3', startDate: '2026-07-13', endDate: '2026-09-19', boundaryEvent: 'Latest', description: '' }), /Checkpoint window:.*Sep 19, 2026/)
})

test('probability copy reconciles with comparisons for the same scale and assumptions', () => {
  for (const spreadMultiplier of [1, 3.25]) {
    const model = { version: 'fixture-model', configHash: 'fixture-hash', ratingScale: { ...publishedRatingScale, spreadMultiplier } }
    const home = { team: 'Higher', rating: 1900, uncertainty: 0 } as RankingSummaryStanding
    const away = { team: 'Lower', rating: 1800, uncertainty: 0 } as RankingSummaryStanding
    const expected = Math.round(100 * estimatePublicMatchup(home, away, model).homeGameWinProbability)
    assert.equal(gameWinChanceForGap(model), expected)
  }
})

test('calendar scope boundaries do not roll into the previous date west of UTC', () => {
  // Set TZ before importing module-level Intl formatters, as a browser would.
  const output = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import { rankingScopePeriod } from './src/domains/rankings/internal/queries/rankingScopeLabel.ts'
    import { formatDate } from './src/shared/display.ts'
    console.log(JSON.stringify([rankingScopePeriod('2026'), formatDate('2026-07-26'), formatDate('2026-07-12')]))
  `], { cwd: new URL('..', import.meta.url), env: { ...process.env, TZ: 'America/Los_Angeles' }, encoding: 'utf8' })
  assert.deepEqual(JSON.parse(output), ['Season window: Jan 1, 2026 to Dec 31, 2026', 'Jul 26, 2026', 'Jul 12, 2026'])
})

test('published model calibration controls examples and game/series estimates', () => {
  const model = {
    version: 'calibrated-fixture', configHash: 'calibration-100',
    ratingScale: { ...publishedRatingScale, spreadMultiplier: 1 },
    parameters: { winProbabilityEloScale: 100, winProbabilityUncertaintyScale: 200, winProbabilityUncertaintyFloor: 0.2 },
  }
  const home = { team: 'Higher', rating: 1900, uncertainty: 0 } as RankingSummaryStanding
  const away = { team: 'Lower', rating: 1800, uncertainty: 0 } as RankingSummaryStanding
  const estimate = estimatePublicMatchup(home, away, model, { bestOf: 3, uncertaintyBands: true })
  assert.equal(estimate.homeGameWinProbability, 0.9091)
  assert.equal(estimate.homeSeriesWinProbability, 0.9767)
  assert.equal(gameWinChanceForGap(model), 91)
  const uncertain = estimatePublicMatchup({ ...home, uncertainty: 200 }, away, model, { uncertaintyBands: true })
  assert.equal(uncertain.uncertaintyPenalty, 0.5696)
  assert.equal(uncertain.homeGameWinProbability, 0.7878)
  assert.equal(uncertain.uncertaintyBand?.homeGameWinProbability.estimate, 0.7878)
  assert.ok(uncertain.uncertaintyBand!.homeGameWinProbability.lower < uncertain.homeGameWinProbability)
  const extremeUncertain = estimatePublicMatchup({ ...home, uncertainty: 1000 }, away, model)
  assert.equal(extremeUncertain.uncertaintyPenalty, 0.2)
})
