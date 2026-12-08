import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { PersonalHistory, PersonalMatch } from '../src/domains/champions/personal.ts'
import { buildPoolReport } from '../src/domains/champions/pool.ts'
import type {
  PublishedChampionDetail,
  PublishedChampionsIndex,
  PublishedSupportedCell,
  PublishedTierRow,
} from '../src/domains/champions/published.ts'

const AATROX = 266, DARIUS = 122, GAREN = 86, JAX = 24, MALPHITE = 54, SETT = 875, ORNN = 516
const ENEMY_FILLER = [64, 103, 222, 412]
const ALLY_FILLER = [121, 4, 51, 89]

function personalMatch(index: number, championId: number, won: boolean, patch: string): PersonalMatch {
  const self = { teamId: 100 as const, championId, role: 'TOP' as const, won }
  return {
    matchId: `EUW1_${index}`,
    patch,
    startedAt: new Date(Date.parse('2026-12-01T12:00:00Z') + index * 3_600_000).toISOString(),
    durationSeconds: 1_700,
    winnerTeamId: won ? 100 : 200,
    selfIndex: 0,
    participants: [
      self,
      ...ALLY_FILLER.map((id, i) => ({ teamId: 100 as const, championId: id, role: (['JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY'] as const)[i]!, won })),
      { teamId: 200 as const, championId: JAX, role: 'TOP' as const, won: !won },
      ...ENEMY_FILLER.map((id, i) => ({ teamId: 200 as const, championId: id, role: (['JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY'] as const)[i]!, won: !won })),
    ],
  }
}

const history: PersonalHistory = {
  version: 1,
  account: { gameName: 'Synthetic Tester', tagLine: 'TST1', platform: 'EUW1' },
  fetchedAt: '2026-12-08T12:00:00.000Z',
  requestedGames: 20,
  listedGames: 5,
  excluded: { otherPlatform: 0, otherQueue: 0, remakeOrShort: 0, earlySurrender: 0, malformed: 0 },
  matches: [
    personalMatch(1, AATROX, true, '16.22'),
    personalMatch(2, AATROX, true, '16.23'),
    personalMatch(3, AATROX, false, '16.23'),
    personalMatch(4, AATROX, true, '16.23'),
    personalMatch(5, DARIUS, false, '16.23'),
  ],
}

function row(championId: number, pickShare: number, supported = true): PublishedTierRow {
  return {
    role: 'TOP', championId, distinctGames: Math.round(pickShare * 1000), wins: Math.round(pickShare * 500), winRate: 0.5,
    wilson95: [0.45, 0.55], naiveWilson95: [0.46, 0.54], designEffect: 1.2, effectiveGames: Math.round(pickShare * 1000 / 1.2),
    pickShare, presence: pickShare, supported,
    blindPick: {
      estimand: 'lane-matchup-spread', status: 'estimated', spread: 0.02, spread95: [0, 0.05],
      opponents: 4, includedGames: 80, coverage: 0.8, unresolvedReason: null,
    },
    damage: { observedDamageGames: 0, missingDamageGames: 0, physicalShare: null, magicShare: null, trueShare: null, perGameMean: null },
  }
}

const index = {
  version: 2,
  meta: {
    scope: { patch: '16.23', queueId: 420, platform: 'NA1', population: 'solo-queue', rankSnapshotLabel: 'Master+' },
    coverage: { distinctGames: 1000 },
    thresholds: { minRoleGames: 50, minCellGames: 20, minSimilarityDimensions: 5, concentrationThreshold: 0.8 },
  },
  champions: {},
  roles: [],
  tierRows: [row(AATROX, 0.1), row(JAX, 0.09), row(DARIUS, 0.08), row(GAREN, 0.07), row(MALPHITE, 0.06), row(SETT, 0.05), row(ORNN, 0.01, false)],
  detailBaseUrl: '/data/champions/champions',
} as unknown as PublishedChampionsIndex

function cell(otherChampionId: number, distinctGames: number, wins: number): PublishedSupportedCell {
  const association = wins / distinctGames - 0.5
  return {
    otherRole: 'TOP', otherChampionId, distinctGames, wins, winRate: wins / distinctGames, wilson95: [0.3, 0.7], expectedProbability: 0.5,
    association, designEffect: 1, shrunkAssociation: association / 2, shrunk95: [association / 2 - 0.05, association / 2 + 0.05], evidence: 'unclear',
  }
}

function detail(championId: number, enemySupported: PublishedSupportedCell[], enemyInsufficient: Array<[number, number, number]> = []): PublishedChampionDetail {
  return {
    version: 2,
    championId,
    scope: index.meta.scope,
    minCellGames: 20,
    roles: [{
      role: 'TOP',
      summary: row(championId, 0.1),
      enemySupported,
      enemyInsufficient: enemyInsufficient.map(([otherChampionId, distinctGames, wins]) => ({ otherRole: 'TOP', otherChampionId, distinctGames, wins, winRate: wins / distinctGames, wilson95: [0, 1] })),
      allySupported: [],
      allyInsufficient: [],
      matchupSpread: [],
      similarChampions: [],
      durationResults: [],
      damage: null,
    }],
  }
}

test('pool report separates personal results from population evidence and asks for the shards it needs', () => {
  const first = buildPoolReport(history, index, new Map())
  assert.deepEqual(first.missingDetails, [AATROX], 'pool shards load first')
  const [top] = first.roles
  assert.equal(top!.role, 'TOP')
  assert.equal(top!.personal.distinctGames, 5)
  assert.equal(top!.personal.wins, 3)
  assert.ok(top!.personal.wilson95, 'personal win rate carries an interval')
  assert.deepEqual(top!.personal.poolChampionIds, [AATROX], '4 of 5 games reach the 80% concentration threshold')
  assert.equal(top!.personal.champions[0]!.lastPlayedAt, history.matches[3]!.startedAt)
  assert.equal(top!.evidence, null)

  assert.equal(first.population.platform, 'NA1')
  assert.match(first.population.notes.join('\n'), /plays on EUW1, but the population is NA1/)
  assert.match(first.population.notes.join('\n'), /patch 16.22, 16.23/)

  const details = new Map([[AATROX, detail(AATROX, [cell(JAX, 40, 22)], [[DARIUS, 5, 2]])]])
  const second = buildPoolReport(history, index, details)
  assert.deepEqual(second.missingDetails, [MALPHITE, GAREN, DARIUS, SETT], 'gap opponents load next')
  const opponents = new Map(second.roles[0]!.commonOpponents.map((opponent) => [opponent.championId, opponent]))
  assert.equal(opponents.has(AATROX), false, 'a pool champion is never its own lane opponent')
  assert.equal(opponents.get(JAX)!.status, 'covered')
  assert.equal(opponents.get(DARIUS)!.status, 'thin')
  assert.equal(opponents.get(DARIUS)!.cells[0]!.distinctGames, 5)
  assert.equal(opponents.get(GAREN)!.status, 'unknown')
  assert.deepEqual(opponents.get(GAREN)!.cells, [], 'an unknown matchup has no cell, not a zero rate')
  assert.equal(opponents.has(ORNN), false, 'low-sample champions are not common opponents')

  details.set(DARIUS, detail(DARIUS, [cell(SETT, 30, 12), cell(AATROX, 25, 10), cell(ORNN, 22, 5)]))
  details.set(GAREN, { ...detail(GAREN, []), roles: [] })
  details.set(MALPHITE, detail(MALPHITE, []))
  details.set(SETT, detail(SETT, []))
  const done = buildPoolReport(history, index, details)
  assert.deepEqual(done.missingDetails, [])
  const gaps = new Map(done.roles[0]!.gaps.map((gap) => [gap.opponentChampionId, gap]))
  const darius = gaps.get(DARIUS)!
  assert.deepEqual(darius.candidates.map((candidate) => candidate.championId), [SETT], 'pool members and low-sample champions are not candidates')
  assert.equal(darius.candidates[0]!.wins, 18, 'candidate results are from the candidate side')
  assert.equal(darius.candidates[0]!.population.status, 'supported')
  assert.deepEqual(gaps.get(GAREN)!.candidates, [])
  assert.equal(gaps.get(GAREN)!.candidatesLoaded, true)
  assert.equal(gaps.has(JAX), false, 'a covered opponent is not a gap by default')

  const stated = buildPoolReport(history, index, details, { statedGaps: [{ role: 'TOP', championId: JAX }] })
  assert.deepEqual(stated.missingDetails, [JAX], 'a stated opponent needs its shard')
  details.set(JAX, detail(JAX, [cell(SETT, 40, 15)]))
  const jax = buildPoolReport(history, index, details, { statedGaps: [{ role: 'TOP', championId: JAX }] }).roles[0]!.gaps.find((gap) => gap.opponentChampionId === JAX)!
  assert.equal(jax.stated, true)
  assert.equal(jax.status, 'covered')
  assert.deepEqual(jax.candidates.map((candidate) => [candidate.championId, candidate.wins]), [[SETT, 25]])
})

test('an account with no games gives an empty report without population calls', () => {
  const report = buildPoolReport({ ...history, matches: [] }, index, new Map())
  assert.deepEqual(report.roles, [])
  assert.deepEqual(report.missingDetails, [])
  assert.equal(report.personal.distinctGames, 0)
  assert.equal(report.personal.winRate, null)
})
