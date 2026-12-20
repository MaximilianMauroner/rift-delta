import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { PersonalHistory, PersonalMatch } from '../src/domains/champions/personal.ts'
import { analyzeChampions } from '../src/domains/champions/analyze.ts'
import { buildPoolReport, personalRoleResults } from '../src/domains/champions/pool.ts'
import {
  PUBLISHED_CHAMPIONS_VERSION,
  parsePublishedChampionDetail,
  parsePublishedChampionsIndex,
  type PublishedChampionDetail,
  type PublishedChampionsIndex,
  type PublishedSupportedCell,
  type PublishedTierRow,
} from '../src/domains/champions/published.ts'
import { demoDataset } from '../tools/champions/demo.ts'
import { buildPublishedArtifacts } from '../tools/champions/publish.ts'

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
    pickShare, pickRate: pickShare / 5, banRate: 0.01, presence: pickShare / 5 + 0.01, supported,
    versusHalf: supported ? { pValue: 1, qValue: 1, verdict: null } : null,
    blindPick: {
      estimand: 'lane-matchup-spread', weighting: 'faced', status: 'estimated', spread: 0.02, spread95: [0.005, 0.04],
      metaSpread: 0.021, metaSpread95: [0.005, 0.041], dataWeight: 0.3, opponents: 4, includedGames: 80, coverage: 0.8, unresolvedReason: null,
    },
    damage: { observedDamageGames: 0, missingDamageGames: 0, physicalShare: null, magicShare: null, trueShare: null, perGameMean: null },
  }
}

const index = {
  version: PUBLISHED_CHAMPIONS_VERSION,
  meta: {
    source: { caveat: 'Synthetic ladder-seeded sample.', samplingFrame: { label: 'Ladder-seeded from NA1 Master+ players' } },
    scope: { patch: '16.23', queueId: 420, platform: 'NA1', population: 'solo-queue', rankSnapshotLabel: 'Master+' },
    coverage: { distinctGames: 1000 },
    thresholds: { minRoleGames: 50, minCellGames: 20, concentrationThreshold: 0.8 },
    poolCoverage: { margin: 0.02, counter: 0.05, maxFalseCoverRate: 0.05, weightStep: 0.01, minDataWeight: 0.3, byRole: [] },
  },
  champions: {},
  roles: [],
  tierRows: [row(AATROX, 0.1), row(JAX, 0.09), row(DARIUS, 0.08), row(GAREN, 0.07), row(MALPHITE, 0.06), row(SETT, 0.05), row(ORNN, 0.01, false)],
  detailBaseUrl: '/data/champions/champions',
} as unknown as PublishedChampionsIndex

/**
 * A supported cell from the shard owner's side. `shrunk` is [estimate, lower, upper]; it defaults to
 * half the raw association ± 5 pp. `dataWeight` is the share of the estimate from the cell's own games.
 */
function cell(otherChampionId: number, distinctGames: number, wins: number, shrunk?: [number, number, number], dataWeight = 0.5): PublishedSupportedCell {
  const association = wins / distinctGames - 0.5
  const [shrunkAssociation, lower, upper] = shrunk ?? [association / 2, association / 2 - 0.05, association / 2 + 0.05]
  return {
    otherRole: 'TOP', otherChampionId, distinctGames, wins, winRate: wins / distinctGames, wilson95: [0.3, 0.7], expectedProbability: 0.5,
    association, designEffect: 1, shrunkAssociation, dataWeight, shrunk95: [lower, upper],
    evidence: lower > 0 ? 'above' : upper < 0 ? 'below' : 'unclear',
  }
}

function detail(championId: number, enemySupported: PublishedSupportedCell[], enemyInsufficient: Array<[number, number, number]> = []): PublishedChampionDetail {
  return {
    version: PUBLISHED_CHAMPIONS_VERSION,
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
      durationResults: [],
      damage: null,
    }],
  }
}

test('the personal pool follows the published concentration threshold unless overridden', () => {
  const full = structuredClone(index)
  full.meta.thresholds.concentrationThreshold = 1
  const pool = (concentrationThreshold?: number) => buildPoolReport(history, full, new Map(), {
    minPoolGames: 1, concentrationThreshold,
  }).roles[0]!.personal.poolChampionIds
  assert.deepEqual(pool(), [AATROX, DARIUS])
  assert.deepEqual(pool(0.8), [AATROX])
})

test('pool coverage counts all roles while lane suggestions use only the selected role', () => {
  const againstJax = detail(AATROX, [
    { ...cell(JAX, 60, 35), otherRole: 'JUNGLE' },
    cell(ORNN, 20, 12),
  ], [[JAX, 4, 1]])
  const [top] = buildPoolReport(history, index, new Map([[AATROX, againstJax]])).roles
  assert.deepEqual(top!.evidence!.opponentCoverage.map(row =>
    [row.opponentRole, row.opponentChampionId, row.supportedPoolChampions]),
  [['JUNGLE', JAX, 1], ['TOP', JAX, 0], ['TOP', ORNN, 1]])
  const lane = top!.commonOpponents.find(row => row.championId === JAX)!
  assert.equal(lane.status, 'thin')
  assert.deepEqual(lane.cells, [{ poolChampionId: AATROX, supported: false, distinctGames: 4 }])
})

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
  assert.equal(first.population.label, 'Ladder-seeded from NA1 Master+ players · solo queue · patch 16.23', 'the headline comes from the sampling frame')
  assert.match(first.population.notes.join('\n'), /Synthetic ladder-seeded sample/)
  assert.match(first.population.notes.join('\n'), /plays on EUW1, but the population is NA1/)
  assert.match(first.population.notes.join('\n'), /patch 16.22, 16.23/)

  const details = new Map([[AATROX, detail(AATROX, [cell(JAX, 40, 22, [0.025, -0.01, 0.06])], [[DARIUS, 5, 2]])]])
  const second = buildPoolReport(history, index, details)
  assert.deepEqual(second.missingDetails, [MALPHITE, GAREN, DARIUS, SETT], 'gap opponents load next')
  const opponents = new Map(second.roles[0]!.commonOpponents.map((opponent) => [opponent.championId, opponent]))
  assert.equal(opponents.has(AATROX), false, 'a pool champion is never its own lane opponent')
  assert.equal(opponents.get(JAX)!.status, 'covered', 'the shrunken interval sits wholly above −2 pp')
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
  assert.equal(darius.candidates[0]!.winRate, 0.6, 'candidate results are from the candidate side')
  assert.ok(Math.abs(darius.candidates[0]!.shrunkAssociation - 0.05) < 1e-12, 'the shrunken association flips sign for the candidate side')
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
  assert.deepEqual(jax.candidates.map((candidate) => [candidate.championId, candidate.winRate]), [[SETT, 25 / 40]])
})

test('coverage needs positive evidence within the margin, and candidates need a positive shrunken result', () => {
  const details = new Map<number, PublishedChampionDetail>([
    [AATROX, detail(AATROX, [
      // Clearly below the expected rate.
      cell(JAX, 200, 80, [-0.04, -0.07, -0.01]),
      // Interval reaches −2.5 pp: the data cannot rule out a pool more than 2 pp behind.
      cell(DARIUS, 60, 33, [0.025, -0.025, 0.075]),
      // Interval stays above −1.5 pp: covered.
      cell(GAREN, 300, 160, [0.02, -0.015, 0.055]),
      // Interval above −2 pp only because the role prior is narrow: the cell's games carry 10% of the estimate.
      cell(MALPHITE, 60, 25, [-0.002, -0.012, 0.008], 0.1),
      // −0.03 pp shows as −0.0 pp: no lean.
      cell(SETT, 60, 30, [-0.0003, -0.05, 0.05]),
    ])],
    // From Jax's side, so candidate values are mirrored.
    [JAX, detail(JAX, [
      // Darius against Jax: +3.5 pp with a wide interval.
      cell(DARIUS, 24, 6, [-0.035, -0.10, 0.03]),
      // Garen against Jax: +3 pp with a tight interval above zero.
      cell(GAREN, 400, 160, [-0.03, -0.05, -0.01]),
      // Sett against Jax: interval spans zero and the estimate is below it.
      cell(SETT, 50, 26, [0.005, -0.03, 0.04]),
      // Malphite is clearly behind Jax.
      cell(MALPHITE, 300, 180, [0.04, 0.02, 0.06]),
    ])],
  ])
  const report = buildPoolReport(history, index, details)
  const role = report.roles[0]!
  const status = (id: number) => role.commonOpponents.find((opponent) => opponent.championId === id)!.status
  assert.equal(status(JAX), 'behind', 'a pool that is clearly behind is not covered')
  assert.equal(status(DARIUS), 'unclear', 'an interval reaching below −2 pp is unclear, not covered')
  assert.equal(status(GAREN), 'covered')
  assert.equal(status(MALPHITE), 'unclear', 'an interval the role prior holds above −2 pp is not evidence from this pair')
  assert.equal(status(SETT), 'unclear', 'a ±5 pp interval around zero shows nothing either way')
  const lean = (id: number) => role.commonOpponents.find((opponent) => opponent.championId === id)!.lean
  assert.equal(lean(DARIUS), 'good', 'an unclear card leans by the sign of its best answer: +2.5 pp')
  assert.equal(lean(MALPHITE), 'bad', 'an estimate below zero leans bad, however small')
  assert.equal(lean(SETT), null, 'an estimate that shows as 0.0 pp has no lean')
  assert.equal(lean(GAREN), null, 'covered and behind cards carry their verdict, not a lean')
  assert.equal(lean(JAX), null)
  assert.deepEqual(role.gaps.map((gap) => gap.opponentChampionId), [JAX], 'only behind, thin and unknown opponents become gaps on their own')
  const gap = role.gaps[0]!
  assert.equal(gap.stated, false)
  assert.deepEqual(gap.candidates.map((candidate) => candidate.championId), [DARIUS, GAREN], 'ranked by the shrunken estimate; zero or below is left out')
  assert.deepEqual(gap.candidates[1]!.shrunk95, [0.01, 0.05])
  assert.equal(gap.candidates[1]!.evidence, 'above')

  const withRule = (rule: Partial<PublishedChampionsIndex['meta']['poolCoverage']>) =>
    ({ ...index, meta: { ...index.meta, poolCoverage: { ...index.meta.poolCoverage, ...rule } } }) as PublishedChampionsIndex
  const wider = buildPoolReport(history, withRule({ margin: 0.03 }), details)
  assert.equal(wider.roles[0]!.commonOpponents.find((opponent) => opponent.championId === DARIUS)!.status, 'covered', 'the margin comes from the aggregate')
  assert.equal(wider.population.coverage.margin, 0.03)
  const looser = buildPoolReport(history, withRule({ minDataWeight: 0.05 }), details)
  assert.equal(looser.roles[0]!.commonOpponents.find((opponent) => opponent.championId === MALPHITE)!.status, 'covered', 'the data-weight floor comes from the aggregate')
})

test('the pool report reads a published aggregate end to end and the parsers reject the previous version', () => {
  const { index: builtIndex, details: builtDetails } = buildPublishedArtifacts({
    analysis: analyzeChampions(demoDataset),
    champions: {},
    caveat: 'Synthetic example.',
    samplingFrame: null,
    minRoleGames: 2,
    validation: null,
    generatedAt: '2026-12-08T00:00:00.000Z',
  })
  const indexJson = JSON.parse(JSON.stringify(builtIndex)) as Record<string, unknown>
  const detailJson = new Map([...builtDetails].map(([id, raw]) => [id, JSON.parse(JSON.stringify(raw)) as Record<string, unknown>]))
  const published = parsePublishedChampionsIndex(indexJson)
  const details = new Map<number, PublishedChampionDetail>()
  // Demo champion 1 plays top against champion 6; champion 11 never meets it.
  const POOL = 1, MET = 6, UNMET = 11
  const account = { ...history, matches: [1, 2, 3].map((n) => personalMatch(n, POOL, n !== 2, 'synthetic-1')) }
  let report = buildPoolReport(account, published, details)
  for (let round = 0; report.missingDetails.length > 0 && round < 3; round += 1) {
    for (const id of report.missingDetails) details.set(id, parsePublishedChampionDetail(detailJson.get(id), id))
    report = buildPoolReport(account, published, details)
  }
  assert.deepEqual(report.missingDetails, [])
  const top = report.roles.find((role) => role.role === 'TOP')!
  assert.deepEqual(top.personal.poolChampionIds, [POOL])
  const met = top.commonOpponents.find((opponent) => opponent.championId === MET)!
  const metCell = met.cells[0]!
  assert.ok(metCell.supported, 'a published supported cell reaches the opponent card')
  assert.ok(metCell.shrunk95[0] <= metCell.shrunkAssociation && metCell.shrunkAssociation <= metCell.shrunk95[1])
  assert.ok(metCell.dataWeight > 0 && metCell.dataWeight < 1, 'the published cell carries its own-data weight')
  const rule = published.meta.poolCoverage
  assert.equal(rule.byRole.length, 5, 'the floor is derived from every role')
  assert.equal(rule.minDataWeight, Math.max(...rule.byRole.map((role) => role.minDataWeight)), 'the strictest role sets the floor')
  assert.match(published.meta.methods.poolCoverage, new RegExp(`at least ${Math.round(rule.minDataWeight * 100)}% of the estimate`))
  assert.deepEqual(report.population.coverage, rule)
  assert.equal(met.status, metCell.shrunk95[0] > -rule.margin && metCell.dataWeight >= rule.minDataWeight ? 'covered' : metCell.evidence === 'below' ? 'behind' : 'unclear')
  assert.equal(top.commonOpponents.find((opponent) => opponent.championId === UNMET)!.status, 'unknown')
  const gap = top.gaps.find((entry) => entry.opponentChampionId === UNMET)!
  assert.equal(gap.candidatesLoaded, true)
  assert.ok(gap.candidates.every((candidate) => candidate.shrunkAssociation > 0 && candidate.championId !== POOL))
  assert.equal(top.pool[0]!.population.status, 'supported')

  assert.throws(() => parsePublishedChampionsIndex({ ...indexJson, version: 5 }), /must have version 6/)
  assert.throws(() => parsePublishedChampionDetail({ ...detailJson.get(POOL), version: 5 }, POOL), /must have version 6/)
})

test('an account with no games gives an empty report without population calls', () => {
  const report = buildPoolReport({ ...history, matches: [] }, index, new Map())
  assert.deepEqual(report.roles, [])
  assert.deepEqual(report.missingDetails, [])
  assert.equal(report.personal.distinctGames, 0)
  assert.equal(report.personal.winRate, null)
})

/** 100 games across two roles, five pool champions in the self slot, seeded. */
function mixedRoleHistory(): PersonalHistory {
  const roles = ['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY'] as const
  let seed = 7
  const random = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32)
  const matches = Array.from({ length: 100 }, (_, i): PersonalMatch => {
    const won = random() < 0.5
    const selfRole = roles[Math.floor(random() * 2)]!
    const slotRoles = [selfRole, ...roles.filter(role => role !== selfRole)]
    const ids = Array.from({ length: 10 }, (_, k) => 1 + k * 16 + Math.floor(random() * 16))
    ids[0] = [201, 202, 203, 204, 205][Math.floor(random() * 5)]!
    return {
      matchId: `EUW1_${i}`,
      patch: '16.23',
      startedAt: new Date(Date.parse('2026-11-01T00:00:00Z') + i * 3_600_000).toISOString(),
      durationSeconds: 1_700,
      winnerTeamId: won ? 100 : 200,
      selfIndex: 0,
      participants: ids.map((championId, k) => ({
        teamId: (k < 5 ? 100 : 200) as 100 | 200, championId, role: slotRoles[k % 5]!, won: k < 5 ? won : !won,
      })),
    }
  })
  return { ...history, requestedGames: 100, listedGames: 100, matches }
}

test('personal role results equal the analysis player history of each role', () => {
  const mixed = mixedRoleHistory()
  const results = personalRoleResults(mixed, 0.8, 2)
  assert.deepEqual(results.map(result => result.role), ['TOP', 'JUNGLE'], 'roles by games')
  const scope = { patch: 'personal-recent', queueId: 420, platform: 'EUW1', population: 'solo-queue' as const }
  const dataset = {
    version: 1,
    source: { kind: 'riot', id: 'personal-lookup', collectedAt: '2026-12-08T12:00:00.000Z', selectionDescription: 'Synthetic.' },
    scope,
    window: { start: mixed.matches[0]!.startedAt, end: '2026-11-06T00:00:00.000Z' },
    matches: mixed.matches.map(match => ({
      matchId: match.matchId, scope, startedAt: match.startedAt, durationSeconds: match.durationSeconds, winnerTeamId: match.winnerTeamId,
      participants: match.participants.map((p, i) => ({ participantId: String(i + 1), ...p, ...(i === match.selfIndex ? { playerKey: 'self' } : {}) })),
    })),
  }
  for (const result of results) {
    const player = analyzeChampions({
      ...dataset,
      analysis: { minCellGames: 2, concentrationThreshold: 0.8, durationWindows: [], player: { playerKey: 'self', role: result.role } },
    }).privatePlayerHistory!
    const { role, distinctGames, wins, winRate, wilson95 } = player
    assert.deepEqual({ role, distinctGames, wins, winRate, wilson95 }, {
      role: result.role, distinctGames: result.distinctGames, wins: result.wins, winRate: result.winRate, wilson95: result.wilson95,
    })
    assert.deepEqual(
      [...result.champions].sort((a, b) => a.championId - b.championId).map(c => [c.championId, c.distinctGames, c.wins, c.winRate, c.wilson95]),
      player.championResults.map(c => [c.championId, c.distinctGames, c.wins, c.winRate, c.wilson95]),
    )
    for (const champion of result.champions) {
      assert.equal(champion.lastPlayedAt, player.matches.findLast(m => m.championId === champion.championId)!.startedAt)
    }
    assert.equal(result.lastPlayedAt, player.matches.at(-1)!.startedAt)
    const covering = result.champions.slice(0, Math.max(1, player.concentration.poolSize ?? 0))
    const repeated = covering.filter(c => c.distinctGames >= 2)
    assert.deepEqual(result.poolChampionIds, (repeated.length ? repeated : covering.slice(0, 1)).map(c => c.championId))
  }
})
