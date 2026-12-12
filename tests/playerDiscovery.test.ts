import assert from 'node:assert/strict'
import test from 'node:test'
import { losingStandout, playerDiscovery } from '../src/domains/rankings/read.ts'
import type { CompactPlayer, Role } from '../src/domains/rankings/types.ts'

function player(id: string, value: number, role: Role = 'Bot', games = 60): CompactPlayer {
  const stat = { value, games, missing: 0 }
  const vision = { ...stat, value: 1 - value }
  return {
    id, name: id, teamId: id, team: id, teamShare: 1, role, games, rating: 100, rank: 1, delta: 0, impactMultiplier: 1,
    diagnostics: {
      sourceProvider: 'oracles-elixir', scope: 'rated-complete-role-matchups', sampleGames: games,
      performance: {
        version: 'observed-player-performance-v1', aggregation: 'unweighted-per-game-mean', ratingEffect: 'none',
        metrics: {
          damagePerMinute: stat, csPerMinute: stat, goldDiffAt15: stat, xpDiffAt15: stat, csDiffAt15: stat,
          wardsClearedPerMinute: vision, wardsPlacedPerMinute: vision, killParticipation: vision, damageGoldShareGap: vision,
        },
      },
    },
  }
}

test('standouts compare role peers and handle ties without rewarding a high-volume style', () => {
  const players = [0.1, 0.4, 0.4, 0.8].flatMap((value, i) => [player('bot' + i, value), player('sup' + i, value, 'Support')])
  const field = playerDiscovery(players, [])
  assert.equal(field.get('bot3')?.score, 87.5)
  assert.equal(field.get('sup0')?.score, 87.5)
  assert.equal(field.get('bot1')?.score, 50)
  assert.equal(field.get('bot2')?.score, 50)
  assert.equal(field.get('sup3')?.score, 12.5)
  assert.equal(field.get('sup3')?.team, undefined)
  assert.equal(field.get('bot3')?.measures.length, 4)
  assert.equal(field.get('sup0')?.measures.length, 3)
})

test('the role model shrinks small samples and withholds scores for sparse measures or cohorts', () => {
  const stable = player('stable', 0.8)
  const tiny = player('tiny', 0.99, 'Bot', 9)
  const partial = player('partial', 1)
  const metrics = partial.diagnostics!.performance!.metrics
  metrics.goldDiffAt15 = metrics.csDiffAt15 = metrics.damagePerMinute = { value: null, games: 0, missing: 60 }
  const rows = [stable, player('equal', 0.8, 'Bot', 10), player('base', 0.2), tiny, partial]
  const field = playerDiscovery(rows, [])
  assert.ok(field.get('stable')!.score > field.get('equal')!.score)
  assert.ok(!field.has('tiny') && !field.has('partial'))
  assert.equal(playerDiscovery(rows.slice(0, 2), []).size, 0)
})

test('losing-team discovery fits other clubs only and requires a relevant team record', () => {
  const players = Array.from({ length: 9 }, (_, i) => player(String(i), i / 10))
  const teams = players.map(({ id }, i) => ({ teamId: id, team: id, region: 'LCK' as const, wins: i === 8 ? 2 : i + 1, losses: i === 8 ? 8 : 9 - i }))
  const field = playerDiscovery(players, teams)
  const standout = field.get('8')!
  // Other clubs have a perfectly linear relationship. Two wins correspond to player 1's score.
  assert.ok(Math.abs(standout.expected! - field.get('1')!.score) < 1e-8)
  assert.ok(losingStandout(standout))
  assert.ok(!losingStandout(field.get('0')) && !losingStandout(field.get('7')))
  assert.equal(playerDiscovery(players, teams.slice(1)).get('8')?.expected, undefined)
  assert.equal(playerDiscovery(players, teams.map(team => ({ ...team, wins: 1, losses: 2 }))).get('8')?.team, undefined)
  players[8].teamShare = 0.4
  assert.ok(!losingStandout(playerDiscovery(players, teams).get('8')))
})
