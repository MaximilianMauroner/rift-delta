import assert from 'node:assert/strict'
import test from 'node:test'
import { createRatingReplayContext, replayRatingDates } from '../src/domains/rankings/internal/replay/model.ts'
import { createRatingRunState } from '../src/domains/rankings/internal/replay/ratingRunState.ts'
import { createMatchHistoryArtifacts, createStaticRankingData, createTeamHistoryArtifacts, teamStandingKey } from '../src/domains/rankings/internal/projections/snapshot.ts'
import { parsePublicMatchHistoryCatalog, parsePublicMatchHistoryIndex, parsePublicMatchHistoryPage, snapshotKey } from '../src/domains/rankings/internal/published/schema.ts'
import type { MatchRecord, TeamProfile } from '../src/domains/rankings/types.ts'

const teams: Record<string, TeamProfile> = {
  'Gen.G': { name: 'Gen.G', code: 'GEN', region: 'LCK', league: 'LCK' },
  T1: { name: 'T1', code: 'T1', region: 'LCK', league: 'LCK' },
}

test('Demacia Cup leads into next season histories without changing season records or replaying its impact', () => {
  const cupTeams: Record<string, TeamProfile> = {
    'Bilibili Gaming': { name: 'Bilibili Gaming', code: 'BLG', league: 'LPL', region: 'LPL' },
    'JD Gaming': { name: 'JD Gaming', code: 'JDG', league: 'LPL', region: 'LPL' },
  }
  const match = (id: string, date: string, event: string): MatchRecord => ({
    ...game(1, 'Gen.G'), id, sourceGameId: id, sourceMatchId: id,
    date, datetimeUtc: `${date}T12:00:00.000Z`, season: Number(date.slice(0, 4)),
    event, league: event.startsWith('DCup') ? 'DCup' : 'LPL', region: 'LPL',
    teamA: 'Bilibili Gaming', teamB: 'JD Gaming', winner: 'Bilibili Gaming',
    bestOf: 1,
  })
  const data = createStaticRankingData({
    matches: [
      match('prior-regular', '2025-12-01', 'LPL 2025'),
      match('cup-a', '2025-12-16', 'DCup 2025'),
      match('cup-b', '2025-12-20', 'Demacia Cup 2025'),
      match('current-a', '2026-01-16', 'LPL 2026'),
      { ...match('current-b', '2026-01-20', 'MSI 2026'), league: 'MSI', tier: 'msi-bracket' },
    ],
    teams: cupTeams, rosters: {}, generatedAt: '2026-01-21T00:00:00.000Z',
  })
  const key = snapshotKey({ season: '2026', event: 'All', region: 'All' })
  const snapshot = data.snapshots[key]
  const standing = snapshot.standings.find((row) => row.team === 'Bilibili Gaming')!
  assert.equal(snapshot.matchCount, 2)
  assert.equal(standing.wins, 2)
  assert.equal(standing.losses, 0)
  const histories = createTeamHistoryArtifacts(data)
  const points = histories.shards[key].series[teamStandingKey(standing)].points
  assert.deepEqual(points.map((point) => point[0]), ['2025-12-16', '2025-12-20', '2026-01-16', '2026-01-20'])
  const globalPoints = histories.shards[data.defaultSnapshotKey].series[teamStandingKey(standing)].points
  assert.deepEqual(points.slice(0, 2), globalPoints.slice(1, 3))
  const ledger = createMatchHistoryArtifacts(data)
  const pages = Object.values(ledger.pages[key]).map(parsePublicMatchHistoryPage)
  assert.deepEqual(ledger.index.scopeIndex[key].years, ['2026', '2025'])
  assert.equal(ledger.catalogs[key].gameCount, 4)
  const leadIn = pages.flatMap((page) => page.matches).find((row) => row.id === 'cup-a')!
  const original = Object.values(ledger.pages[data.defaultSnapshotKey]).flatMap((page) => page.matches).find((row) => row.id === 'cup-a')!
  assert.equal(leadIn.impact.unit, 'series-applied')
  assert.deepEqual(leadIn.impact, original.impact)
  const priorKey = snapshotKey({ season: '2025', event: 'All', region: 'All' })
  assert.equal(ledger.catalogs[priorKey].gameCount, 3)
  const checkpoint = Object.values(ledger.catalogs).find((catalog) => catalog.filter.season === '2026' && catalog.filter.checkpoint)
  assert.ok(checkpoint)
  assert.equal(checkpoint.series.some((row) => row.date.startsWith('2025-')), false)
})

test('match history publishes scoped game rows and series-atomic impact', () => {
  const data = createStaticRankingData({
    matches: [game(1, 'Gen.G'), game(2, 'Gen.G')],
    teams,
    rosters: {},
    generatedAt: '2026-07-16T00:00:00.000Z',
    dataMode: 'scheduled-public-data',
  })
  const artifacts = createMatchHistoryArtifacts(data)
  const key = snapshotKey({ season: '2026', event: 'All', region: 'All' })
  const index = parsePublicMatchHistoryIndex(artifacts.index)
  const catalog = parsePublicMatchHistoryCatalog(artifacts.catalogs[key])
  const shard = parsePublicMatchHistoryPage(Object.values(artifacts.pages[key])[0])

  assert.equal(index.scopeIndex[key].gameCount, 2)
  assert.equal(index.scopeIndex[key].seriesCount, 1)
  assert.equal(catalog.series.length, 1)
  assert.equal(catalog.series[0].page, shard.page)
  assert.equal(shard.storageYear, '2026')
  assert.deepEqual(index.scopeIndex[key].years, ['2026'])
  assert.equal(catalog.pages[0].seriesIds, undefined)
  assert.equal(catalog.pages[0].startUtcDate, '2026-07-16')
  assert.equal(catalog.pages[0].endUtcDate, '2026-07-16')
  assert.deepEqual(index.scopeIndex[key].pages?.[0].seriesIds, [shard.matches[0].seriesId])
  assert.equal(index.scopeIndex[key].pages?.[0].startUtcDate, '2026-07-16')
  assert.equal(index.scopeIndex[key].pages?.[0].endUtcDate, '2026-07-16')
  assert.equal(shard.matches.length, 2)
  assert.equal(shard.matches[0].gameNumber, 1)
  assert.equal(shard.matches[0].impact.unit, 'held')
  assert.equal(shard.matches[1].impact.unit, 'series-applied')
  assert.equal(typeof shard.matches[1].impact.teamA, 'number')
  assert.equal(typeof shard.matches[1].impact.teamB, 'number')
  assert.equal(shard.matches[1].winnerId, shard.matches[1].teamA.id)
  assert.deepEqual([shard.matches[1].seriesWinsA, shard.matches[1].seriesWinsB], [2, 0])
  assert.equal(shard.matches.every((match) => match.teamA.name === 'Gen.G' && match.teamB.name === 'T1'), true)
})

test('match history parser rejects a winner outside the two teams', () => {
  const data = createStaticRankingData({ matches: [game(1, 'Gen.G')], teams, rosters: {} })
  const artifacts = createMatchHistoryArtifacts(data)
  const shard = Object.values(artifacts.pages[data.defaultSnapshotKey])[0]
  assert.throws(() => parsePublicMatchHistoryPage({
    ...shard,
    matches: shard.matches.map((match) => ({ ...match, winnerId: 'team:unknown' })),
  }), /winnerId must identify a team/)
})

test('match history preserves an unknown patch as an empty string', () => {
  const match = game(1, 'Gen.G')
  match.patch = ''
  const data = createStaticRankingData({ matches: [match], teams, rosters: {} })
  const artifacts = createMatchHistoryArtifacts(data)
  const shard = parsePublicMatchHistoryPage(Object.values(artifacts.pages[data.defaultSnapshotKey])[0])

  assert.equal(shard.matches[0].patch, '')
})

test('match history orients picks to the series teams when game sides swap', () => {
  const genPicks: MatchRecord['teamAPicks'] = ['Rumble', 'Wukong', 'Azir', 'Varus', 'Rakan']
  const t1Picks: MatchRecord['teamAPicks'] = ["K'Sante", 'Vi', 'Taliyah', "Kai'Sa", null]
  const opening = { ...game(1, 'Gen.G'), teamAPicks: genPicks, teamBPicks: t1Picks }
  const swapped = { ...game(2, 'Gen.G'), teamAPicks: t1Picks }
  const unpicked = game(3, 'Gen.G')
  const data = createStaticRankingData({ matches: [opening, swapped], teams, rosters: {} })
  const shard = parsePublicMatchHistoryPage(Object.values(createMatchHistoryArtifacts(data).pages[data.defaultSnapshotKey])[0])
  const [first, second] = shard.matches.toSorted((left, right) => left.gameNumber - right.gameNumber)

  assert.equal(second.teamA.name, 'Gen.G')
  assert.deepEqual(first.picks, { teamA: genPicks, teamB: t1Picks })
  assert.deepEqual(second.picks, { teamA: [null, null, null, null, null], teamB: t1Picks })

  const plain = createStaticRankingData({ matches: [unpicked], teams, rosters: {} })
  const plainShard = parsePublicMatchHistoryPage(Object.values(createMatchHistoryArtifacts(plain).pages[plain.defaultSnapshotKey])[0])
  assert.equal('picks' in plainShard.matches[0], false)
  assert.throws(() => parsePublicMatchHistoryPage({
    ...shard,
    matches: shard.matches.map((match) => ({ ...match, picks: { teamA: ['Ahri'], teamB: t1Picks } })),
  }), /must list five roles/)
})

test('match history impact stays tied to the series when published ratings also move for other reasons', () => {
  const opening = game(1, 'Gen.G')
  opening.id = 'opening-game'
  opening.sourceGameId = 'opening-game'
  opening.sourceMatchId = 'opening-game'
  opening.date = '2026-07-15'
  opening.datetimeUtc = '2026-07-15T12:00:00.000Z'
  opening.bestOf = 1
  opening.bestOfBasis = 'provider'
  const data = createStaticRankingData({
    matches: [opening, game(1, 'Gen.G'), game(2, 'Gen.G')],
    teams,
    rosters: {},
    generatedAt: '2026-07-16T00:00:00.000Z',
    dataMode: 'scheduled-public-data',
  })
  const key = snapshotKey({ season: '2026', event: 'All', region: 'All' })
  const baselineEntry = Object.values(createMatchHistoryArtifacts(data).pages[key])[0].matches
    .find((entry) => entry.id === 'lck-series_2')
  assert.ok(baselineEntry)
  assert.equal(baselineEntry.impact.unit, 'series-applied')
  assert.ok((baselineEntry.impact.teamA ?? 0) > 0)
  assert.ok((baselineEntry.impact.teamB ?? 0) < 0)

  for (const standing of data.snapshots[key]?.standings ?? []) {
    const finalPoint = standing.history.at(-1)
    assert.ok(finalPoint?.source.seriesId)
    const firstSeriesPoint = standing.history.findIndex(
      (point) => point.source.seriesId === finalPoint.source.seriesId,
    )
    const previousPoint = standing.history[firstSeriesPoint - 1]
    assert.ok(previousPoint)
    previousPoint.rating = finalPoint.rating + (standing.team === 'Gen.G' ? 100 : -100)
  }

  const contaminatedEntry = Object.values(createMatchHistoryArtifacts(data).pages[key])[0].matches
    .find((entry) => entry.id === 'lck-series_2')
  assert.ok(contaminatedEntry)
  assert.deepEqual(contaminatedEntry.impact, baselineEntry.impact)
})

function game(gameNumber: number, winner: 'Gen.G' | 'T1'): MatchRecord {
  const swapped = gameNumber % 2 === 0
  return {
    id: `lck-series-game-${gameNumber}`,
    sourceProvider: 'oracles-elixir',
    sourceGameId: `lck-series_${gameNumber}`,
    sourceMatchId: 'lck-series',
    dataCompleteness: 'complete',
    date: '2026-07-16',
    datetimeUtc: `2026-07-16T1${gameNumber}:00:00.000Z`,
    gameNumber,
    season: 2026,
    event: 'LCK 2026 Split 2',
    phase: 'Regular season',
    region: 'LCK',
    league: 'LCK',
    patch: '26.14',
    bestOf: 3,
    bestOfBasis: 'provider',
    tier: 'regional-regular',
    teamA: swapped ? 'T1' : 'Gen.G',
    teamB: swapped ? 'Gen.G' : 'T1',
    winner,
    teamAKills: winner === (swapped ? 'T1' : 'Gen.G') ? 18 : 10,
    teamBKills: winner === (swapped ? 'Gen.G' : 'T1') ? 18 : 10,
    teamAGold: winner === (swapped ? 'T1' : 'Gen.G') ? 65_000 : 58_000,
    teamBGold: winner === (swapped ? 'Gen.G' : 'T1') ? 65_000 : 58_000,
  }
}

// A strong team's public stable offset is compressed. Compare public power
// against public power, rather than subtracting the uncompressed latent score.
test('a strong team win does not acquire a negative impact from the public soft cap', () => {
  const match = { ...game(1, 'Gen.G'), bestOf: 1 as const, bestOfBasis: 'provider' as const }
  const context = createRatingReplayContext([match], teams)
  const state = createRatingRunState([match], teams, context.eventWeightContext)
  state.ratings.set('Gen.G', 1720)
  state.ratings.set('T1', 1620)
  replayRatingDates({ context, state, replayMatches: [match] })
  const winner = state.histories.get('Gen.G')?.at(-1)
  const loser = state.histories.get('T1')?.at(-1)
  assert.ok(winner && loser)
  assert.ok(winner.delta > 0, `winner impact ${winner.delta} must not contain a soft-cap subtraction`)
  assert.ok(loser.delta < 0)
  assert.equal(winner.rating - winner.delta, state.previousDisplayRatings.get('Gen.G'))
})
