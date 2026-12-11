import assert from 'node:assert/strict'
import test from 'node:test'
import { initialModeFromLocation, showsManifestErrorInAppShell } from '../src/browser/bootstrap.ts'
import { hashForModeAndScope } from '../src/browser/navigation.ts'
import { playersForScope, resolvePlayerScope } from '../src/domains/rankings/read.ts'
import type { CompactPlayer, PlayerStatsPower, PublicPlayerDirectory, SnapshotFilter } from '../src/domains/rankings/types.ts'

const all: SnapshotFilter = { season: 'All', event: 'All', region: 'All' }
const season: SnapshotFilter = { ...all, season: '2026' }

function player(id: string, rating: number, rank: number, team = 'Fixture Team'): CompactPlayer {
  return { id, name: id, team, role: 'Mid', rating, rank, games: 30, delta: 0, impactMultiplier: 1 }
}

function statsPower(score: number): PlayerStatsPower {
  const evidence = { observed: 24, missing: 6, effectiveGames: 22.5 }
  return {
    version: 'stats-power-v3', score, role: 'Mid', sampleGames: 24, eligibleGames: 30, priorOnly: false, leagueAnchor: 100,
    evidenceThrough: '2026-10-01', metrics: { goldDiffAt15: evidence, xpDiffAt15: evidence, csDiffAt15: evidence },
  }
}

function directory(): PublicPlayerDirectory {
  return {
    artifactKind: 'player-directory', generatedAt: '2026-10-27T00:00:00Z', modelVersion: 'synthetic-fixture',
    modelConfigHash: 'synthetic-fixture', sourceProvider: 'synthetic-fixture',
    metric: { id: 'role-power', label: 'Fixture score', shortLabel: 'Score', description: 'Synthetic test score', interpretation: 'Higher first', teamResultSignal: 'included', independentSkillClaim: false },
    ratedPlayerCount: 1, ratedTeamCount: 1, roles: ['Mid'], currentLineups: {},
    players: [player('Previous season only', 900, 1, 'Legacy Team')],
    scopedPlayers: {
      '2026__All__All': [player('Third', 100, 3), player('First', 300, 1), player('Second', 200, 2)],
      '2025__All__All': [player('Previous season only', 900, 1, 'Legacy Team')],
    },
  }
}

test('the directory ignores both legacy scores and leaves the published order intact', () => {
  const data = directory()
  const rows = data.scopedPlayers!['2026__All__All']
  rows[0].statsPower = statsPower(150)
  rows[0].name = 'A'
  const original = structuredClone(rows)
  assert.deepEqual(playersForScope(data, season).map(row => row.id), ['Third', 'First', 'Second'])
  assert.deepEqual(rows, original)
  assert.deepEqual(playersForScope(data, all).map(row => row.name), ['Previous season only'])
})

test('missing and explicitly empty exact scopes never borrow season or all-season rows', () => {
  const data = directory()
  const empty: CompactPlayer[] = []
  assert.deepEqual(playersForScope(undefined, season), empty)
  assert.deepEqual(playersForScope(data, { ...season, season: '2024' }), empty)
  assert.deepEqual(playersForScope(data, { ...season, checkpoint: 'split-2' }), empty)
  assert.deepEqual(playersForScope(data, { ...season, event: 'Synthetic event' }), empty)
  assert.deepEqual(playersForScope(data, { ...all, region: 'LCK' }), empty)
  data.scopedPlayers!['2026__All__All'] = []
  assert.deepEqual(playersForScope(data, season), empty)
})

test('team drawers keep their real fallback while the leaderboard stays exact', () => {
  const data = directory()
  assert.deepEqual(resolvePlayerScope(data, season).players.map((row) => row.id), [
    'Third', 'First', 'Second', 'Previous season only',
  ])
  assert.match(resolvePlayerScope(data, season).label, /all-season sources/)
})

test('Players addresses select the Players shell and preserve its query when the scope changes', () => {
  assert.equal(initialModeFromLocation('#players?scope=season%3A2026&player=Cedar&role=Mid', '/'), 'players')
  assert.equal(initialModeFromLocation('', '/players'), 'players')
  assert.equal(initialModeFromLocation('#teams', '/'), 'rankings')
  assert.equal(showsManifestErrorInAppShell('players'), true)
  assert.equal(hashForModeAndScope('players', 'season:2025', 'players?scope=season%3A2026&player=Cedar&role=Mid'),
    '#players?scope=season%3A2025&player=Cedar&role=Mid')
})
