import assert from 'node:assert/strict'
import test from 'node:test'
import { buildRankingModel } from '../src/domains/rankings/build.ts'
import type { MatchRecord } from '../src/domains/rankings/types.ts'
import { neuralHistory } from '../tools/calibration/lib/proNeuralHistory.ts'
import { buildEvaluationData } from '../tools/calibration/lib/rankingEvaluationData.ts'
import { game, profiles, roster } from './seriesPassFixtures.ts'

function played(id: string, date: string, overrides: Partial<MatchRecord> = {}) {
  const match = game(id, { date, datetimeUtc: `${date}T12:00:00Z`, gameLengthSeconds: 1800, teamATowers: 9, teamBTowers: 3,
    teamADragons: 3, teamBDragons: 1, teamABarons: 1, teamBBarons: 0, ...overrides })
  for (const [players, sign] of [[match.teamARoster, 1], [match.teamBRoster, -1]] as const) {
    if (!players) continue
    players.observedAt = date
    for (const player of players.players) {
      player.stats = { side: sign === 1 ? 'blue' : 'red', won: sign === 1,
        xpDiffAt15: sign * (player.role === 'Mid' ? 500 : 100), csDiffAt15: sign * 3,
        damagePerMinute: 600 + sign * 100, vspm: 2 + sign * 0.5 }
    }
  }
  return match
}

const prior = played('prior', '2026-01-01')
const target = played('target', '2026-01-04')
const later = played('later', '2026-01-06')

function replay(matches: MatchRecord[]) {
  const { predictions } = buildRankingModel(matches, profiles)
  const { rows } = buildEvaluationData({ matches, teams: profiles, tournamentLifecycles: null }, predictions,
    { sourceIdentity: 'fixture' })
  return { predictions, rows, ...neuralHistory(matches, predictions, rows) }
}

test('the target ignores same-day games, its own lineup, side and result, and all later games', () => {
  const earlier = played('earlier', target.date, { datetimeUtc: `${target.date}T08:00:00Z` })
  const changed = { ...target, teamARoster: roster('substitutes'), teamBRoster: undefined,
    teamASide: target.teamBSide, teamBSide: target.teamASide, winner: 'Beta', teamATowers: 0 }
  const base = replay([prior, target])
  const variant = replay([later, changed, earlier, prior])
  assert.deepEqual(variant.x.get(target.id), base.x.get(target.id))
  assert.notDeepEqual(variant.x.get(later.id), replay([prior, target, later]).x.get(later.id))
  assert.ok(base.x.get(prior.id)!.every(value => value === 0))
  const scored = variant.rows.filter(row => row.id !== prior.id).reverse()
  const warm = neuralHistory([prior, earlier, changed, later], variant.predictions.toReversed(), scored)
  for (const row of scored) assert.deepEqual(warm.x.get(row.id), variant.x.get(row.id))
})

test('an unfinished series or one completed on the forecast day contributes no games', () => {
  const first = { ...prior, bestOf: 3, sourceMatchId: 'series', gameNumber: 1 }
  const last = played('last', '2026-01-03', { bestOf: 3, sourceMatchId: 'series', gameNumber: 2,
    gameCompletedAtUtc: '2026-01-04T00:01:00Z' })
  const { predictions, rows } = replay([prior, target, later])
  const pending = { ...target, bestOf: 3 }
  const incomplete = neuralHistory([first, pending, later], predictions, rows)
  const full = neuralHistory([last, first, pending, later], predictions, rows)
  assert.ok(incomplete.x.get(later.id)!.every(value => value === 0))
  assert.ok(full.x.get(target.id)!.every(value => value === 0))
  assert.ok(full.x.get(later.id)!.some(value => value !== 0))
})

test('swapping teams negates every column, including role performance and lineup experience', () => {
  const versusNewTeam = { ...target, teamB: 'Gamma', teamBRoster: roster('Gamma') }
  const { rows, predictions, columns, x } = replay([prior, versusNewTeam])
  const reversed = rows.map(row => ({ ...row, teamA: row.teamB, teamB: row.teamA }))
  const other = neuralHistory([prior, versusNewTeam], predictions, reversed)
  const forward = x.get(target.id)!
  assert.equal(new Set(columns).size, forward.length)
  assert.ok(forward.every(value => Number.isFinite(value) && value > 0))
  assert.deepEqual(other.x.get(target.id), forward.map(value => -value))
})

test('role history follows a transfer while shared experience belongs to the prior lineup', () => {
  const transfer = played('transfer', '2026-01-02', { teamA: 'Gamma', winner: 'Gamma', teamARoster: roster('Gamma'),
    teamB: 'Zulu', teamBRoster: roster('Zulu') })
  const next = { ...target, teamA: 'Gamma', teamB: 'Zulu', winner: 'Gamma' }
  const { predictions, rows } = replay([prior, transfer, next])
  const withPlayer = (role: 'Mid' | 'Bot') => {
    const changed = structuredClone(transfer)
    changed.teamARoster!.players.find(player => player.role === role)!.id = 'Alpha-Mid'
    const { columns, x } = neuralHistory([prior, changed, next], predictions, rows)
    return Object.fromEntries(columns.map((name, i) => [name, x.get(next.id)![i]]))
  }
  const retainedRole = withPlayer('Mid')
  const newRole = withPlayer('Bot')
  assert.ok(retainedRole.lineupXp15 > newRole.lineupXp15)
  assert.equal(retainedRole.pairGames, 0)
  assert.equal(newRole.pairGames, 0)
})

test('missing or late lineup evidence leaves objective shares available and player features neutral', () => {
  const { rows, predictions, columns } = replay([prior, target])
  const sparse = { ...prior, teamARoster: { ...prior.teamARoster!, knownAt: target.date },
    teamBRoster: roster('Beta', 'partial'), teamADragons: undefined, teamABarons: 0 }
  const score = (p: number) => neuralHistory([sparse, target],
    predictions.map(f => ({ ...f, teamAGameWinProbability: p })), rows).x.get(target.id)!
  assert.ok(score(0.75).every(value => value === 0))
  assert.ok(score(0.5)[columns.indexOf('towerVsForecast')] > 0)
})

test('only historical forecasts with prior-day evidence can adjust objective shares', () => {
  const { rows, predictions } = replay([prior, target])
  const contaminated = predictions.map(p => ({ ...p, dataCutoff: p.date }))
  assert.throws(() => neuralHistory([prior, target], contaminated, rows), /cutoff/)
  assert.doesNotThrow(() => neuralHistory([prior], contaminated, rows.filter(row => row.id === prior.id)))
})

test('a series without a known end never contributes to neural history', () => {
  for (const missing of [{ datetimeUtc: undefined }, { gameLengthSeconds: undefined }]) {
    const { x } = replay([{ ...prior, ...missing }, target])
    assert.ok(x.get(target.id)!.every(value => value === 0))
  }
})
