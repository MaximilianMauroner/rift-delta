import assert from 'node:assert/strict'
import test from 'node:test'
import { buildRankingModel } from '../src/domains/rankings/build.ts'
import type { MatchRecord } from '../src/domains/rankings/types.ts'
import { developmentPayload, residualFeatures } from '../tools/calibration/lib/proResidualFeatures.ts'
import { buildEvaluationData } from '../tools/calibration/lib/rankingEvaluationData.ts'
import { game, profiles, roster } from './seriesPassFixtures.ts'

function replay(matches: MatchRecord[]) {
  const { predictions } = buildRankingModel(matches, profiles)
  const data = buildEvaluationData({ matches, teams: profiles, tournamentLifecycles: null }, predictions, { sourceIdentity: 'fixture' })
  return { data, predictions, features: residualFeatures(matches, predictions, data).x }
}

const prior = game('prior', { date: '2025-03-01', datetimeUtc: '2025-03-01T10:00:00Z' })
const target = game('target', { date: '2025-04-01', datetimeUtc: '2025-04-01T18:00:00Z', event: 'Spring' })
const later = game('later')

test('same-day and future results cannot enter residual history; later days see the change', () => {
  const earlier = { ...game('earlier'), date: target.date, datetimeUtc: '2025-04-01T11:00:00Z' }
  const changed = { ...earlier, winner: 'Beta', teamAGold: 1, teamAKills: 0 }
  const base = replay([prior, earlier, target, later]).features
  const variant = replay([prior, changed, { ...target, teamARoster: roster('secret'), teamAGold: 1, winner: 'Beta' },
    { ...later, teamAKills: 90 }]).features
  assert.deepEqual(base.get('target'), variant.get('target'))
  assert.notDeepEqual(base.get('later'), variant.get('later'))
  assert.deepEqual(base.get('target'), replay([prior, target]).features.get('target'))
})

test('a previous date is insufficient if play continued past the next forecast', () => {
  const late = { ...prior, gameCompletedAtUtc: '2025-04-01T18:05:00Z' }
  assert.throws(() => replay([late, target]), /completion/)
})

test('team reversal negates every feature and an incomplete series contributes no form', () => {
  const forward = replay([prior, target]).features.get('target')!
  const reversed = replay([prior, { ...target, teamA: 'Beta', teamB: 'Alpha',
    teamASide: target.teamBSide, teamBSide: target.teamASide,
    teamARoster: target.teamBRoster, teamBRoster: target.teamARoster }]).features.get('target')!
  assert.ok(forward.some(v => v !== 0))
  forward.forEach((v, i) => assert.ok(Math.abs(v + reversed[i]) < 1e-10))
  const incomplete = replay([{ ...prior, bestOf: 5 }, target]).features.get('target')!
  assert.ok(incomplete.slice(6).every(v => v === 0))
})

test('development export contains numeric rows and fold indexes only, excludes later years and crossing events', () => {
  const { data, features, predictions } = replay([prior, target, later])
  const boundaries = [{ fitThrough: '2025-03-31', validateThrough: '2025-06-30' }]
  const payload = developmentPayload(data.rows, features, boundaries)
  assert.deepEqual(payload.folds, [{ fit: [0], validation: [1] }])
  assert.deepEqual(payload.y, [1, 1])
  assert.equal(payload.x.length, 2)
  assert.deepEqual(Object.keys(payload).sort(), ['columns', 'folds', 'x', 'y'])
  assert.ok(payload.x.flat().every(Number.isFinite))
  assert.doesNotMatch(JSON.stringify(payload), /Alpha|Beta|2025-03|2026-01|prior|target|later|Spring/)
  const crossing = data.rows.map(row => ({ ...row, eventId: 'shared' }))
  assert.deepEqual(developmentPayload(crossing, features, boundaries).folds, [{ fit: [], validation: [] }])
  features.get('prior')![0] = NaN
  assert.throws(() => developmentPayload(data.rows, features, boundaries), /finite numeric/)
  predictions[0].dataCutoff = predictions[0].date
  assert.throws(() => residualFeatures([prior, target, later], predictions, data), /cutoff/)
})
