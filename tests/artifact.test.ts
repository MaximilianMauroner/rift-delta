import { referencePublicDataDir, referencePublicDir } from '../scripts/reference-public-data.mjs'
import assert from 'node:assert/strict'
import { existsSync, statSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import test from 'node:test'
import {
  parsePublicPlayerDirectory,
  parsePublicRegionHistory,
  parsePublicRankingManifest,
  parsePublicRankingShard,
  parsePublicTeamDirectory,
  parsePublicTeamHistoryIndex,
  parsePublicTeamHistoryShard,
  parsePublicTournamentMovementIndex,
  parsePublicTournamentMovementShard,
  parsePublicMatchHistoryIndex,
  parsePublicMatchHistoryCatalog,
  parsePublicMatchHistoryPage,
  PUBLIC_ARTIFACT_SCHEMA_VERSION,
  snapshotKey,
  snapshotShardUrlPathForKey,
  type SnapshotFilter,
  type SnapshotSourceBreakdown,
} from '../src/domains/rankings/internal/published/schema.ts'
import { seriesRatingChange } from '../src/views/matches/seriesOutcome.ts'
import { dailyChartPointsFromHistory } from '../src/views/rankings/teamHistoryChart.ts'
import { ratedTeamLeagues } from '../src/domains/rankings/internal/evidence/regionTaxonomy.ts'
import { PUBLIC_ARTIFACT_BUDGETS } from '../src/domains/rankings/internal/published/writePlan.ts'

const ratedTeamLeagueSet = new Set<string>(ratedTeamLeagues)

test('browser data artifact stays compact and does not ship the full snapshot', async () => {
  assert.equal(existsSync(join(referencePublicDataDir, 'ranking-snapshot.json')), false)
  assert.equal(existsSync(join(referencePublicDataDir, 'team-history.json')), false)
  assert.equal(existsSync(join(referencePublicDataDir, 'history/team-series.json')), false)
  assert.equal(existsSync(join(referencePublicDataDir, 'ranking-summary.json')), true)
  assert.ok(statSync(join(referencePublicDataDir, 'ranking-summary.json')).size <= PUBLIC_ARTIFACT_BUDGETS.manifestBytes)
  assert.ok(statSync(join(referencePublicDataDir, 'entities/players.json')).size < PUBLIC_ARTIFACT_BUDGETS.playersBytes)
  assert.equal(existsSync(join(referencePublicDataDir, 'matches/index.json')), true)

  const summary = parsePublicRankingManifest(await readJson(join(referencePublicDataDir, 'ranking-summary.json')))
  const playerDirectory = parsePublicPlayerDirectory(await readJson(join(referencePublicDataDir, 'entities/players.json')))
  const matchHistoryIndex = parsePublicMatchHistoryIndex(await readJson(join(referencePublicDataDir, 'matches/index.json')))
  const defaultShardEntry = summary.snapshotIndex[summary.defaultSnapshotKey]
  const defaultShard = defaultShardEntry ? parsePublicRankingShard(await readJson(publicPathForDataUrl(defaultShardEntry.url))) : undefined
  const defaultSnapshot = defaultShard
  const proofPlayers = summary.playerData?.ratingProof?.topPlayers ?? []

  assert.equal(summary.artifactKind, 'public-ranking-manifest')
  assert.equal(summary.schemaVersion, PUBLIC_ARTIFACT_SCHEMA_VERSION)
  assert.equal(summary.summaryMode, 'browser-summary')
  assert.equal(summary.matchHistoryIndexUrl?.startsWith('/data/matches/index.json?v='), true)
  assert.equal(matchHistoryIndex.artifactMeta.runId, summary.artifactMeta?.runId)
  const matchHistory2026 = parsePublicMatchHistoryCatalog(await readJson(publicPathForDataUrl(matchHistoryIndex.scopeIndex['2026__All__All'].url)))
  const matchHistory2026Page = parsePublicMatchHistoryPage(await readJson(publicPathForDataUrl(matchHistory2026.pages[0].url)))
  assert.equal(matchHistory2026.series.filter((series) => series.date.startsWith('2026-')).reduce((total, series) => total + series.gameCount, 0), summary.snapshotIndex['2026__All__All'].matchCount)
  assert.equal(matchHistory2026.pages.length > 1, true)
  assert.equal(matchHistory2026Page.seriesCount <= 25, true)
  assert.equal(matchHistory2026Page.gameCount < matchHistory2026.gameCount, true)
  assert.equal(matchHistory2026Page.matches.some((match) => match.impact.unit === 'series-applied' && typeof match.impact.teamA === 'number'), true)
  assert.equal(matchHistory2026Page.matches.some((match) => match.impact.unit === 'held'), true)
  assert.equal(summary.snapshots, undefined)
  assert.ok(defaultSnapshot)
  assert.equal(defaultSnapshot.artifactKind, 'public-snapshot-shard')
  assert.equal(defaultSnapshot.regions?.every((region) => typeof region.score === 'number'), true)
  assert.equal(defaultSnapshot.regions?.every((region) => typeof region.teamCount === 'number'), true)
  assert.equal(defaultSnapshot.regions?.every((region) => typeof region.ecosystemTeamCount === 'number'), true)
  assert.equal(Object.prototype.hasOwnProperty.call(defaultSnapshot, 'players'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(defaultSnapshot, 'events'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(defaultSnapshot, 'seasons'), false)
  assert.equal(defaultSnapshot.standings?.some((standing) => 'history' in standing), false)
  assert.equal(defaultSnapshot.standings?.every((standing) => Array.isArray(standing.recentMatches)), true)
  assert.equal(defaultSnapshot.standings?.some((standing) => standing.recentMatches?.length > 0), true)
  assert.equal(defaultShard?.standings?.some((standing) => standing.recentMatches?.some((match) => Boolean(match.opponent))), true)
  assert.equal(defaultSnapshot.standings?.some((standing) => 'explanation' in standing || 'explanations' in standing), false)
  assert.equal(defaultSnapshot.standings?.every((standing) => typeof standingComponent(standing, 'leagueAnchor') === 'number'), true)
  assert.equal(defaultSnapshot.standings?.every((standing) => typeof standingComponent(standing, 'teamStableOffset') === 'number'), true)
  assert.equal(defaultSnapshot.standings?.some((standing) => 'ratingUpdate' in standing), false)
  assert.equal(summary.playerData?.metric?.id, 'role-power')
  assert.equal(summary.playerData?.metric?.teamResultSignal, 'included')
  assert.equal(summary.playerData?.metric?.independentSkillClaim, false)
  assert.equal(playerDirectory.metric.id, summary.playerData?.metric?.id)
  assert.equal(playerDirectory.comparisonMetrics?.[0]?.id, 'individual-residual')
  assert.equal(playerDirectory.comparisonMetrics?.[0]?.teamResultSignal, 'reduced')
  assert.equal(playerDirectory.comparisonMetrics?.[0]?.independentSkillClaim, false)
  assert.equal(playerDirectory.diagnostics?.sameTeamTopFiveClustering.status, 'diagnostic-not-failure')
  assert.equal(Array.isArray(playerDirectory.diagnostics?.sameTeamTopFiveClustering.teams), true)
  assert.equal(proofPlayers.some((player) => 'history' in player || 'form' in player || 'impactDrivers' in player), false)
  assert.equal(summary.playerData?.awardSignals?.status, 'source-missing')
  assert.equal(summary.playerData?.awardSignals?.awardResidualsApplied, false)
  assert.equal(summary.dataQuality?.matchCount, summary.coverage?.matchCount)
  assert.equal(typeof summary.dataQuality?.missing?.patchCount, 'number')
  assert.equal(typeof summary.dataQuality?.rosterCoverage?.completeRosterSides, 'number')
  assert.equal(Array.isArray(summary.dataQuality?.identityCoverage?.unresolvedLeagueSummaries), true)
  assert.equal(playerDirectory.players?.every((player) => String(player.id).startsWith('oe:player:')), true)
  assert.equal(playerDirectory.players?.every((player) => player.playerId === player.id), true)
  assert.equal(playerDirectory.players?.every((player) => typeof player.teamId === 'string'), true)
  assert.equal(playerDirectory.players?.every((player) => player.sourceProvider === 'oracles-elixir'), true)
  assert.equal(playerDirectory.players?.every((player) => Boolean(player.latestObservedAt)), true)
  assert.equal(playerDirectory.players?.every((player) => typeof player.appearance?.latestTeamGames === 'number'), true)
  assert.equal(playerDirectory.players?.every((player) => typeof player.appearance?.primaryTeamGames === 'number'), true)
  assert.equal(playerDirectory.players?.every((player) => typeof player.teamGames === 'number'), true)
  assert.equal(playerDirectory.players?.every((player) => typeof player.appearance?.roleGames === 'number'), true)
  assert.equal(playerDirectory.players?.every((player) => Array.isArray(player.appearance?.teamHistory)), true)
  assert.equal(playerDirectory.players?.every((player) => Array.isArray(player.appearance?.flags)), true)
  assert.equal(playerDirectory.players?.every((player) => player.individualResidual?.sourceProvider === 'oracles-elixir'), true)
  assert.equal(playerDirectory.players?.every((player) => player.individualResidual?.metricVersion === 'individual-residual-v0'), true)
  assert.equal(playerDirectory.players?.every((player) => player.individualResidual?.scope === 'shadow-rated-complete-role-matchups'), true)
  assert.equal(playerDirectory.players?.every((player) => typeof player.individualResidual?.score === 'number'), true)
  assert.equal(playerDirectory.players?.every((player) => typeof player.individualResidual?.confidence === 'number'), true)
  assert.equal(playerDirectory.players?.every((player) => (player.individualResidual?.rank ?? 0) <= (playerDirectory.players?.length ?? 0)), true)
  assert.equal(playerDirectory.players?.some((player) => 'stats' in player || 'gameStats' in player), false)
  assert.equal(proofPlayers.every((player) => player.sourceProvider === 'oracles-elixir'), true)
  assert.equal(proofPlayers.every((player) => Boolean(player.sourceGameId)), true)
  assert.equal(proofPlayers.every((player) => Boolean(player.sourceFileName)), true)
  assert.equal(proofPlayers.every((player) => Boolean(player.latestObservedAt)), true)
  assert.equal(proofPlayers.every((player) => typeof player.appearance?.latestTeamGames === 'number'), true)
  assert.equal(playerDirectory.players?.some((player) => Number(player.impactDrivers?.awardResidualZ ?? 0) !== 0), false)
})

test('generated region scores follow eligible flagship teams in each scope', async () => {
  const summary = parsePublicRankingManifest(await readJson(join(referencePublicDataDir, 'ranking-summary.json')))
  const defaultShardEntry = summary.snapshotIndex[summary.defaultSnapshotKey]
  assert.ok(defaultShardEntry)
  const defaultShard = parsePublicRankingShard(await readJson(publicPathForDataUrl(defaultShardEntry.url)))
  const season2026Entry = summary.snapshotIndex['2026__All__All']
  assert.ok(season2026Entry)
  const season2026Shard = parsePublicRankingShard(await readJson(publicPathForDataUrl(season2026Entry.url)))

  assert.deepEqual(new Set(defaultShard.regions.map((region) => region.region)), new Set(['LCK', 'LPL', 'LEC', 'LCS', 'LCP', 'CBLOL']))
  assert.equal(defaultShard.regions.every((region) => typeof region.topThreeTeamRating === 'number'), true)
  assert.equal(defaultShard.regions.every((region) => typeof region.totalTeamRating === 'number'), true)
  for (const shard of [defaultShard, season2026Shard]) {
    for (const region of shard.regions) {
      assert.ok(region.topTeams.length >= 3, `${shard.filter.season}: ${region.region} needs at least three eligible flagship teams`)
      assert.equal(region.score, region.topThreeTeamRating)
      assert.ok(region.topThreeTeamRating >= region.totalTeamRating)
      for (const team of region.topTeams) {
        const standing = standingFor(shard, team.team)
        assert.equal(standing.eligibility.eligible, true)
        assert.equal(standing.region, region.region)
        assert.equal(standing.rating, team.rating)
      }
    }
  }
})

test('generated 2026 records agree with completed archived series across LCS, LCK and LEC', async () => {
  const summary = parsePublicRankingManifest(await readJson(join(referencePublicDataDir, 'ranking-summary.json')))
  const entry = summary.snapshotIndex['2026__All__All']
  assert.ok(entry)
  const shard = parsePublicRankingShard(await readJson(publicPathForDataUrl(entry.url)))
  const completedSeries = await completed2026ArchiveSeries()
  for (const team of ['LYON', 'Kiwoom DRX', 'GiantX', 'T1', 'Gen.G']) {
    const standing = standingFor(shard, team)
    const outcomes = completedSeries
      .filter((series) => series.teamA.name === team || series.teamB.name === team)
      .map((series) => series.teamA.name === team
        ? series.seriesWinsA - series.seriesWinsB
        : series.seriesWinsB - series.seriesWinsA)
    assert.ok(outcomes.length > 0, `${team} has no completed archive evidence`)
    assert.deepEqual([standing.wins, standing.losses], [
      outcomes.filter((outcome) => outcome > 0).length,
      outcomes.filter((outcome) => outcome < 0).length,
    ], `${team} record differs from its completed 2026 archive`)
  }
  const qualifier = completedSeries.filter((series) => series.date === '2026-04-29'
    && [series.teamA.name, series.teamB.name].includes('GiantX')
    && [series.teamA.name, series.teamB.name].includes('Natus Vincere'))
  assert.equal(qualifier.length, 1)
  const sweep = qualifier[0]
  assert.equal(sweep.event, 'Esports World Cup 2026/Online Qualifiers/EMEA')
  assert.equal(sweep.teamA.name === 'GiantX' ? sweep.seriesWinsA : sweep.seriesWinsB, 0)
  assert.equal(sweep.teamA.name === 'Natus Vincere' ? sweep.seriesWinsA : sweep.seriesWinsB, 2)
  assert.equal(sweep.bestOf, 3)
})

test('2026 Power agrees across the ledger, both teams’ histories and chart endpoints', async () => {
  const summary = parsePublicRankingManifest(await readJson(join(referencePublicDataDir, 'ranking-summary.json')))
  const scope = '2026__All__All'
  const board = parsePublicRankingShard(await readJson(publicPathForDataUrl(summary.snapshotIndex[scope].url)))
  const index = parsePublicTeamHistoryIndex(await readJson(join(referencePublicDataDir, 'history/team-series/index.json')))
  const history = parsePublicTeamHistoryShard(await readJson(publicPathForDataUrl(index.scopeIndex[scope].url)))
  assert.ok(summary.artifactMeta)
  assert.deepEqual(board.artifactMeta, summary.artifactMeta)
  assert.deepEqual(history.artifactMeta, summary.artifactMeta)
  const completed = await completed2026ArchiveSeries(summary.artifactMeta)
  for (const [date, winner, loser, losses, gameId] of [
    ['2026-07-06', 'BLG', 'LYON', 0, 'LOLTMNT01_418707'],
    ['2026-07-09', 'BLG', 'HLE', 1, 'LOLTMNT01_422152'],
    ['2026-09-05', 'G2', 'VIT', 0],
    ['2026-09-13', 'GEN', 'HLE', 1],
  ] as const) {
    const matches = completed.filter(match => match.date === date &&
      [winner, loser].every(code => match.teamA.code === code || match.teamB.code === code))
    assert.equal(matches.length, 1, date)
    const match = matches[0]
    if (gameId) assert.equal(match.id, gameId)
    const change = seriesRatingChange(match)
    assert.equal(change.kind, 'applied', match.id)
    for (const side of ['teamA', 'teamB'] as const) {
      const team = match[side]
      const series = history.series[team.id]
      assert.ok(series, team.name)
      const points = series.points.filter(point => point[3]?.seriesId === match.seriesId)
      assert.equal(points.length, 1, team.name)
      const context = points[0][3]!
      assert.equal(context.sourceGameId, match.source.gameId ?? match.id)
      assert.equal(context.delta, change[side])
      const won = team.code === winner
      assert.equal(Math.sign(change[side]), won ? 1 : -1)
      const score = won ? [3, losses] : [losses, 3]
      assert.deepEqual([context.wins, context.losses], score)
      assert.deepEqual(side === 'teamA' ? [match.seriesWinsA, match.seriesWinsB] : [match.seriesWinsB, match.seriesWinsA], score)
      const last = dailyChartPointsFromHistory(series).at(-1)!
      const standing = board.standings.find(row => row.teamId === team.id)
      assert.ok(standing, team.name)
      assert.equal(last.y, standing.rating, team.name)
      assert.equal(new Date(last.t).toISOString().slice(0, 10), series.currentStanding.asOf.slice(0, 10))
    }
  }
})

test('generated archive preserves historical T1 MSI results and the domestic Gen.G series label', async () => {
  const completedSeries = await completed2026ArchiveSeries()
  for (const expected of [
    { date: '2026-07-01', opponent: 'Team Liquid', event: 'MSI 2026', wins: 3, losses: 0 },
    { date: '2026-07-04', opponent: 'Bilibili Gaming', event: 'MSI 2026', wins: 2, losses: 3 },
    { date: '2026-07-08', opponent: 'G2 Esports', event: 'MSI 2026', wins: 1, losses: 3 },
    { date: '2026-06-14', opponent: 'Gen.G', event: 'LCK 2026 Rounds 1-2', wins: 3, losses: 2 },
  ]) {
    const matches = completedSeries.filter((series) => series.date === expected.date
      && [series.teamA.name, series.teamB.name].includes('T1')
      && [series.teamA.name, series.teamB.name].includes(expected.opponent))
    assert.equal(matches.length, 1, `${expected.date}: missing or duplicated T1 versus ${expected.opponent}`)
    const series = matches[0]
    assert.equal(series.event, expected.event)
    const t1IsTeamA = series.teamA.name === 'T1'
    assert.deepEqual([
      t1IsTeamA ? series.seriesWinsA : series.seriesWinsB,
      t1IsTeamA ? series.seriesWinsB : series.seriesWinsA,
    ], [expected.wins, expected.losses])
  }
})

test('generated 2026 Demacia Cup games are indexed with reconciled source coverage', async () => {
  const summary = parsePublicRankingManifest(await readJson(join(referencePublicDataDir, 'ranking-summary.json')))
  const event = '2026 Demacia Cup Global Invitational'
  assert.ok(summary.filterOptions.events.includes(event))
  const index = parsePublicMatchHistoryIndex(await readJson(join(referencePublicDataDir, 'matches/index.json')))
  const catalog = parsePublicMatchHistoryCatalog(await readJson(publicPathForDataUrl(index.scopeIndex['2026__All__All'].url)))
  const series = catalog.series.filter((entry) => entry.event === event)
  assert.equal(series.length, 15)
  assert.equal(series.reduce((total, entry) => total + entry.gameCount, 0), 27)
  const source = summary.sources.find((entry) => entry.name.includes('demacia-cup-global-invitational-2026'))
  assert.ok(source)
  assert.equal(source.rowCount, 27)
  assert.equal(source.coverageStart, '2026-10-03')
  assert.equal(source.coverageEnd, '2026-10-06')
  assert.ok(source.url?.includes('Special:CargoExport'))
})

test('generated public fixture data does not serialize HTML entities', async () => {
  const publicDataFiles = await listJsonFiles(referencePublicDataDir)
  const entityViolations: string[] = []

  for (const file of publicDataFiles) {
    const contents = await readFile(file, 'utf8')
    if (containsHtmlEntityEscape(file) || containsHtmlEntityEscape(contents)) {
      entityViolations.push(relative(process.cwd(), file))
    }
  }

  assert.equal(
    entityViolations.length,
    0,
    `HTML entity escapes found in generated public data:\n${formatViolationList(entityViolations)}`,
  )
})

test('public summary snapshot index is consistent with generated shards', async () => {
  const summary = parsePublicRankingManifest(await readJson(join(referencePublicDataDir, 'ranking-summary.json')))
  const snapshotIndex = summary.snapshotIndex ?? {}
  const defaultSnapshotKey = summary.defaultSnapshotKey
  const indexedShardPaths = new Set<string>()
  const urls = new Set<string>()

  assert.ok(defaultSnapshotKey)
  assert.ok(snapshotIndex[defaultSnapshotKey])
  assert.equal(summary.snapshots, undefined)

  for (const [key, entry] of Object.entries(snapshotIndex)) {
    assert.equal(key, snapshotKeyFromFilter(entry.filter), `snapshot index key does not match its filter: ${key}`)
    assert.equal(dataUrlPath(entry.url), snapshotShardUrlPathForKey(key), `snapshot index URL does not match its key: ${key}`)
    assert.equal(urls.has(entry.url), false, `duplicate snapshot index URL: ${entry.url}`)
    urls.add(entry.url)

    const shardPath = publicPathForDataUrl(entry.url)
    assert.equal(existsSync(shardPath), true, `missing public snapshot shard: ${entry.url}`)
    indexedShardPaths.add(shardPath)

    const shard = parsePublicRankingShard(await readJson(shardPath))
    assert.equal(shard.artifactKind, 'public-snapshot-shard', `invalid shard artifact kind: ${entry.url}`)
    assert.deepEqual(shard.filter, entry.filter, `shard filter differs from snapshot index: ${entry.url}`)
    assert.equal(shard.matchCount, entry.matchCount, `shard match count differs from snapshot index: ${entry.url}`)
    assert.deepEqual(
      shard.sourceBreakdown,
      entry.sourceBreakdown,
      `shard source breakdown differs from snapshot index: ${entry.url}`,
    )
  }

  const unindexedShardFiles = (await listJsonFiles(join(referencePublicDataDir, 'scopes')))
    .filter((file) => !indexedShardPaths.has(file))
    .map((file) => relative(process.cwd(), file))

  assert.deepEqual(unindexedShardFiles, [], 'generated snapshot shard files without snapshot index entries')
})

test('generated public artifacts include season checkpoint scopes', async () => {
  const summary = parsePublicRankingManifest(await readJson(join(referencePublicDataDir, 'ranking-summary.json')))
  for (const seasonCheckpoints of Object.values(summary.filterOptions.checkpoints ?? {})) {
    assert.equal(seasonCheckpoints.length <= 3, true)
    assert.equal(seasonCheckpoints.some((entry) => entry.id === 'split-4'), false)
  }
  const checkpoints = summary.filterOptions.checkpoints?.['2026'] ?? []
  assert.equal(checkpoints.some((entry) => /\bEWC\b|ESPORTS WORLD CUP/i.test(entry.boundaryEvent)), false)
  const checkpoint = checkpoints.find((entry) => entry.id === 'split-2')
  assert.ok(checkpoint)
  const filter = { season: '2026', event: 'All', region: 'All', checkpoint: checkpoint.id } as const
  const key = snapshotKey(filter)
  const entry = summary.snapshotIndex[key]
  assert.ok(entry)
  assert.deepEqual(entry.filter, filter)
  assert.equal(dataUrlPath(entry.url), snapshotShardUrlPathForKey(key))

  const shard = parsePublicRankingShard(await readJson(publicPathForDataUrl(entry.url)))
  const teamHistoryIndex = parsePublicTeamHistoryIndex(await readJson(join(referencePublicDataDir, 'history/team-series/index.json')))
  const regionHistory = parsePublicRegionHistory(await readJson(join(referencePublicDataDir, 'history/region-series.json')))

  assert.match(checkpoint.boundaryEvent, /^(MSI 2026|2026 Mid-Season Invitational)$/)
  assert.equal(shard.filter.checkpoint, checkpoint.id)
  assert.equal(shard.matchCount > 0, true)
  assert.equal(shard.standings.some((standing) => standing.movement !== 0 || standing.delta !== 0), true)
  assert.ok(teamHistoryIndex.scopeIndex[key])
  assert.ok(regionHistory.scopes[key])
})

test('public manifest data URLs resolve to downloaded reference files', async () => {
  const summary = parsePublicRankingManifest(await readJson(join(referencePublicDataDir, 'ranking-summary.json')))
  const urls = new Set<string>()

  addLocalDataUrl(summary.fullSnapshotUrl, urls)
  addLocalDataUrl(summary.playerDirectoryUrl, urls)
  addLocalDataUrl(summary.teamDirectoryUrl, urls)
  addLocalDataUrl(summary.teamHistoryIndexUrl, urls)
  addLocalDataUrl(summary.regionHistoryUrl, urls)
  addLocalDataUrl(summary.tournamentMovementIndexUrl, urls)

  for (const entry of Object.values(summary.snapshotIndex ?? {})) {
    addLocalDataUrl(entry.url, urls)
  }

  const publicPaths = Array.from(urls).sort().map(publicPathForDataUrl)
  const missingPaths = publicPaths
    .filter((path) => !existsSync(path))
    .map((path) => relative(process.cwd(), path))

  assert.deepEqual(missingPaths, [], `manifest /data URLs resolve to missing public files:\n${formatViolationList(missingPaths)}`)


})

test('public team history series store is consistent with scope indexes', async () => {
  const summary = parsePublicRankingManifest(await readJson(join(referencePublicDataDir, 'ranking-summary.json')))
  const teamHistory = parsePublicTeamHistoryIndex(await readJson(join(referencePublicDataDir, 'history/team-series/index.json')))

  assert.equal(dataUrlPath(summary.teamHistoryIndexUrl), '/data/history/team-series/index.json')
  assert.equal(Object.prototype.hasOwnProperty.call(summary, 'teamHistoryUrl'), false)
  assert.equal(teamHistory.artifactKind, 'team-history-index')
  assert.ok(Object.keys(teamHistory.scopeIndex).length > 0)

  for (const [key, entry] of Object.entries(teamHistory.scopeIndex)) {
    assert.ok(summary.snapshotIndex[key], `team history scope index has no ranking scope: ${key}`)
    assert.equal(entry.teamCount > 0, true, `team history scope has no teams: ${key}`)
    const shard = parsePublicTeamHistoryShard(await readJson(publicPathForDataUrl(entry.url)))
    assert.equal(shard.artifactKind, 'team-history-scope')
    assert.deepEqual(shard.filter, entry.filter)
    assert.equal(shard.teamCount, entry.teamCount)
    assert.equal(shard.pointCount, entry.pointCount)
  }
})

test('generated histories separate observed matches, current state, and region metric families', async () => {
  const teamHistory = parsePublicTeamHistoryShard(await readJson(join(referencePublicDataDir, 'history/team-series/All__All__All.json')))
  const regionHistory = parsePublicRegionHistory(await readJson(join(referencePublicDataDir, 'history/region-series.json')))
  const defaultRegionScope = regionHistory.scopes[regionHistory.defaultScopeKey]

  assert.equal(Object.values(teamHistory.series).every((series) => series.points.length >= 2), true)
  // Charts close on the current standing, so it can never predate the last match. tests/snapshot.test.ts pins the exact date.
  assert.equal(Object.values(teamHistory.series).every((series) => series.currentStanding.asOf.slice(0, 10) >= series.points.at(-1)![0]), true)
  assert.equal(Object.values(teamHistory.series).flatMap((series) => series.points)
    .some((point) => (point[3] as { kind?: string } | undefined)?.kind === 'standing-adjustment'), false)
  assert.equal(Object.values(defaultRegionScope.leagueStrengthSeries).flatMap((series) => series.points).every((point) => point[3]?.source === 'league-strength-history'), true)
  assert.equal(Object.values(defaultRegionScope.regionPowerSeries).flatMap((series) => series.points).every((point) => point[3]?.source === 'region-power-history'), true)
})

test('generated confidence and lineups expose evidence limits instead of false precision', async () => {
  const shard = parsePublicRankingShard(await readJson(join(referencePublicDataDir, 'scopes/all.json')))
  const players = parsePublicPlayerDirectory(await readJson(join(referencePublicDataDir, 'entities/players.json')))
  const staleConfidence = shard.standings
    .filter((standing) => standing.eligibility.reasons.includes('stale'))
    .map((standing) => standing.confidence)

  assert.equal(Math.max(...staleConfidence) < 100, true)
  assert.equal(Object.values(players.currentLineups).every((lineup) => lineup.coveredRoles.length + lineup.missingRoles.length === 5), true)
  assert.equal(Object.values(players.currentLineups).every((lineup) => lineup.starters.length === lineup.coveredRoles.length), true)
})

test('public tournament movement index resolves versioned, boundary-correct shards', async () => {
  const summary = parsePublicRankingManifest(await readJson(join(referencePublicDataDir, 'ranking-summary.json')))
  const index = parsePublicTournamentMovementIndex(await readJson(publicPathForDataUrl(summary.tournamentMovementIndexUrl)))
  const ids = new Set<string>()
  const indexedPaths = new Set<string>()
  const shards = new Map<string, ReturnType<typeof parsePublicTournamentMovementShard>>()

  assert.equal(dataUrlPath(summary.tournamentMovementIndexUrl), '/data/history/tournament-moves/index.json')
  assert.ok(index.tournaments.length > 0)
  for (const entry of index.tournaments) {
    assert.equal(ids.has(entry.id), false, `duplicate tournament instance ${entry.id}`)
    ids.add(entry.id)
    const path = publicPathForDataUrl(entry.url)
    indexedPaths.add(path)
    assert.equal(existsSync(path), true, `missing tournament movement shard ${entry.url}`)
    const shard = parsePublicTournamentMovementShard(await readJson(path))
    shards.set(shard.id, shard)
    assert.equal(shard.id, entry.id)
    assert.equal(shard.participantCount, entry.participantCount)
    assert.equal(shard.teams.length, entry.participantCount)
    for (const team of shard.teams) {
      assert.equal(team.points[0]?.[3]?.kind, 'tournament-start')
      assert.equal(['tournament-end', 'tournament-today', 'tournament-latest-data'].includes(team.points.at(-1)?.[3]?.kind ?? ''), true)
      assert.equal(team.points.at(-1)?.[0], entry.boundaryDate)
      assert.equal(team.rankMovement, team.startRank - team.endRank)
      assert.equal(team.ratingDelta, team.endRating - team.startRating)
    }
  }
  assert.equal(shards.get('ewc:2026')?.startDate, '2026-07-15', 'EWC qualifiers must not move the main-event opening boundary')
  assert.equal(shards.get('worlds:2025')?.startDate, '2025-10-14', 'regional finals must not move the Worlds opening boundary')
  assert.equal(shards.get('msi:2025')?.teams.some((team) => team.team === 'GAM Esports'), true)
  assert.equal(shards.get('ewc:2025')?.teams.some((team) => team.team === 'GAM Esports'), true)
  const unindexedShardFiles = (await listJsonFiles(join(referencePublicDataDir, 'history/tournament-moves')))
    .filter((file) => !file.endsWith('/index.json') && !indexedPaths.has(file))
    .map((file) => relative(process.cwd(), file))
  assert.deepEqual(unindexedShardFiles, [], 'generated tournament movement shard files without index entries')
})

test('generated public artifacts share one model and generated-at provenance spine', async () => {
  const summary = parsePublicRankingManifest(await readJson(join(referencePublicDataDir, 'ranking-summary.json')))
  const players = parsePublicPlayerDirectory(await readJson(join(referencePublicDataDir, 'entities/players.json')))
  const teamHistoryIndex = parsePublicTeamHistoryIndex(await readJson(join(referencePublicDataDir, 'history/team-series/index.json')))
  const regionHistory = parsePublicRegionHistory(await readJson(join(referencePublicDataDir, 'history/region-series.json')))
  const tournamentMovementIndex = parsePublicTournamentMovementIndex(await readJson(publicPathForDataUrl(summary.tournamentMovementIndexUrl)))
  const snapshotIndex = summary.snapshotIndex ?? {}
  const defaultEntry = snapshotIndex[summary.defaultSnapshotKey]
  const defaultTeamHistoryEntry = teamHistoryIndex.scopeIndex[summary.defaultSnapshotKey]
  const defaultSnapshot = defaultEntry ? parsePublicRankingShard(await readJson(publicPathForDataUrl(defaultEntry.url))) : undefined
  const defaultTeamHistory = defaultTeamHistoryEntry ? parsePublicTeamHistoryShard(await readJson(publicPathForDataUrl(defaultTeamHistoryEntry.url))) : undefined
  const proof = summary.playerData?.ratingProof

  assert.ok(summary.generatedAt)
  assert.ok(summary.model?.version)
  assert.ok(summary.model?.configHash)
  assert.equal(dataUrlPath(summary.playerDirectoryUrl), '/data/entities/players.json')
  assert.equal(dataUrlPath(summary.teamDirectoryUrl), '/data/entities/teams.json')
  assert.equal(dataUrlPath(summary.teamHistoryIndexUrl), '/data/history/team-series/index.json')
  assert.equal(Object.prototype.hasOwnProperty.call(summary, 'teamHistoryUrl'), false)
  assert.equal(dataUrlPath(summary.regionHistoryUrl), '/data/history/region-series.json')
  assert.equal(summary.walkForward?.metrics?.modelVersion, summary.model.version)
  assert.equal(summary.walkForward?.metrics?.modelConfigHash, summary.model.configHash)
  assert.equal(proof?.modelVersion, summary.model.version)
  assert.equal(proof?.modelConfigHash, summary.model.configHash)
  assert.equal(defaultSnapshot?.modelVersion, summary.model.version)
  assert.equal(defaultSnapshot?.modelConfigHash, summary.model.configHash)

  assert.ok(defaultTeamHistory)
  for (const artifact of [players, teamHistoryIndex, defaultTeamHistory, regionHistory, tournamentMovementIndex]) {
    assert.equal(artifact.generatedAt, summary.generatedAt, `${artifact.artifactKind} generatedAt differs from manifest`)
    assert.equal(artifact.modelVersion, summary.model.version, `${artifact.artifactKind} modelVersion differs from manifest`)
    assert.equal(artifact.modelConfigHash, summary.model.configHash, `${artifact.artifactKind} modelConfigHash differs from manifest`)
  }


  for (const entry of tournamentMovementIndex.tournaments) {
    const shard = parsePublicTournamentMovementShard(await readJson(publicPathForDataUrl(entry.url)))
    assert.equal(shard.generatedAt, summary.generatedAt, `tournament shard generatedAt differs from manifest: ${entry.id}`)
    assert.equal(shard.modelVersion, summary.model.version, `tournament shard modelVersion differs from manifest: ${entry.id}`)
    assert.equal(shard.modelConfigHash, summary.model.configHash, `tournament shard modelConfigHash differs from manifest: ${entry.id}`)
  }

  for (const entry of Object.values(snapshotIndex)) {
    const shard = parsePublicRankingShard(await readJson(publicPathForDataUrl(entry.url)))
    assert.equal(shard.modelVersion, summary.model.version, `shard modelVersion differs from manifest: ${entry.url}`)
    assert.equal(shard.modelConfigHash, summary.model.configHash, `shard modelConfigHash differs from manifest: ${entry.url}`)
  }
})

test('generated public source coverage reconciles with default and shard snapshots', async () => {
  const summary = parsePublicRankingManifest(await readJson(join(referencePublicDataDir, 'ranking-summary.json')))
  const snapshotIndex = summary.snapshotIndex ?? {}
  const defaultEntry = summary.defaultSnapshotKey ? snapshotIndex[summary.defaultSnapshotKey] : undefined
  const defaultSnapshot = defaultEntry ? parsePublicRankingShard(await readJson(publicPathForDataUrl(defaultEntry.url))) : undefined
  const measuredSources = (summary.sources ?? []).filter((source) => source.status === 'active' && typeof source.rowCount === 'number' && ['match-data', 'game-stats', 'seed'].includes(source.kind))

  assert.ok(summary.coverage)
  assert.ok(defaultEntry)
  assert.ok(defaultSnapshot)
  assert.ok(measuredSources.length > 0)
  assert.equal(defaultEntry.matchCount, summary.coverage.matchCount)
  assert.equal(defaultSnapshot.matchCount, summary.coverage.matchCount)
  assert.equal(summary.walkForward?.metrics?.predictionCount, summary.coverage.matchCount)
  assert.deepEqual(
    summary.walkForward?.metrics?.baselineComparisons?.map((baseline) => baseline.key),
    ['coin-flip', 'pregame-win-rate', 'team-only'],
  )
  const crossRegionBaselineRows = summary.walkForward?.metrics?.baselineComparisons
    ?.map((baseline) => baseline.segments?.find((segment) => segment.key === 'cross-region'))
    .filter(Boolean)
  assert.equal(crossRegionBaselineRows?.length, 3)
  assert.equal(summary.coverage.latestMatchDate, summary.coverage.coverageEnd)
  assert.ok(Date.parse(`${summary.coverage.coverageStart}T00:00:00.000Z`) <= Date.parse(`${summary.coverage.coverageEnd}T00:00:00.000Z`))
  assert.ok(Date.parse(summary.generatedAt ?? '') >= Date.parse(`${summary.coverage.coverageEnd}T00:00:00.000Z`))
  assert.deepEqual(
    providersFor(defaultEntry.sourceBreakdown),
    summary.coverage.sourceProviders,
    'coverage sourceProviders differ from default snapshot sourceBreakdown providers',
  )

  const sourceCoverageStarts = measuredSources.map((source) => source.coverageStart).filter((date): date is string => Boolean(date)).sort()
  const sourceCoverageEnds = measuredSources.map((source) => source.coverageEnd).filter((date): date is string => Boolean(date)).sort()
  assert.equal(sourceCoverageStarts[0], summary.coverage.coverageStart)
  assert.equal(sourceCoverageEnds.at(-1), summary.coverage.coverageEnd)

  for (const source of measuredSources) {
    assert.ok((source.rowCount ?? 0) > 0, `active measured source has no rows: ${source.name}`)
    assert.ok(source.coverageStart, `active measured source missing coverageStart: ${source.name}`)
    assert.ok(source.coverageEnd, `active measured source missing coverageEnd: ${source.name}`)
    assert.ok(Date.parse(`${source.coverageStart}T00:00:00.000Z`) <= Date.parse(`${source.coverageEnd}T00:00:00.000Z`))
  }

  for (const entry of Object.values(snapshotIndex)) {
    const shard = parsePublicRankingShard(await readJson(publicPathForDataUrl(entry.url)))
    assert.equal(sumSourceBreakdown(shard.sourceBreakdown), shard.matchCount, `shard sourceBreakdown does not sum to matchCount: ${entry.url}`)
  }
})

test('generated 2026 scope exposes match-level display records and scoped history', async () => {
  const summary = parsePublicRankingManifest(await readJson(join(referencePublicDataDir, 'ranking-summary.json')))
  const entry = summary.snapshotIndex?.['2026__All__All']
  const teamHistoryIndex = parsePublicTeamHistoryIndex(await readJson(join(referencePublicDataDir, 'history/team-series/index.json')))
  const teamHistoryEntry = teamHistoryIndex.scopeIndex['2026__All__All']
  const teamHistory = teamHistoryEntry ? parsePublicTeamHistoryShard(await readJson(publicPathForDataUrl(teamHistoryEntry.url))) : undefined
  const scopedTeamIds = Object.keys(teamHistory?.series ?? {})

  assert.ok(entry)
  assert.ok(teamHistory)
  assert.ok(scopedTeamIds.length > 0)
  assert.deepEqual(entry.filter, { season: '2026', event: 'All', region: 'All' })

  const shard = parsePublicRankingShard(await readJson(publicPathForDataUrl(entry.url)))
  const displayedTeamRecordSides = shard.standings.reduce((total, standing) => total + standing.wins + standing.losses, 0)
  const sourceGameSides = shard.matchCount * 2
  const seriesRecentMatch = shard.standings
    .flatMap((standing) => standing.recentMatches)
    .find((match) => typeof match.games === 'number' && match.games > 1)
  const hle = shard.standings.find((standing) => standing.team === 'Hanwha Life Esports')
  assert.ok(hle)
  const hleVsGenGHistory = teamHistory.series[hle.teamId]?.points
    .filter((point) => point[0] === '2026-05-27' && point[3]?.opponent === 'Gen.G') ?? []
  const scopedDates = scopedTeamIds.flatMap((id) => teamHistory.series[id]?.points.map((point) => point[0]) ?? [])

  assert.ok(displayedTeamRecordSides > 0)
  assert.ok(displayedTeamRecordSides < sourceGameSides)
  assert.ok(seriesRecentMatch)
  assert.equal((seriesRecentMatch.wins ?? 0) + (seriesRecentMatch.losses ?? 0), seriesRecentMatch.games)
  assert.equal(hleVsGenGHistory.length, 1)
  assert.equal(hleVsGenGHistory[0]?.[3]?.wins, 1)
  assert.equal(hleVsGenGHistory[0]?.[3]?.losses, 2)
  assert.equal(hleVsGenGHistory[0]?.[3]?.games, 3)
  assert.equal(hleVsGenGHistory[0]?.[3]?.bestOf, 3)
  assert.ok(scopedDates.length > 0)
  const historyPoints = scopedTeamIds.flatMap((id) => teamHistory.series[id]?.points ?? [])
  assert.equal(historyPoints.every((point) => point[0].startsWith('2026-') || (point[0].startsWith('2025-12-') && /\b(?:dcup|demacia cup)\b/i.test(point[3]?.event ?? ''))), true)
})

test('generated public artifacts only include the published rated team universe', async () => {
  const summary = parsePublicRankingManifest(await readJson(join(referencePublicDataDir, 'ranking-summary.json')))
  const teamDirectory = parsePublicTeamDirectory(await readJson(join(referencePublicDataDir, 'entities/teams.json')))
  const playerDirectory = parsePublicPlayerDirectory(await readJson(join(referencePublicDataDir, 'entities/players.json')))
  const teamHistoryIndex = parsePublicTeamHistoryIndex(await readJson(join(referencePublicDataDir, 'history/team-series/index.json')))
  const regionHistory = parsePublicRegionHistory(await readJson(join(referencePublicDataDir, 'history/region-series.json')))
  const snapshotIndex = summary.snapshotIndex ?? {}
  const universeParameters = summary.model.parameters as { ratingUniverse?: { ratedTeamLeagues?: readonly string[] } }
  const disallowedSpotlightTeams = new Set(['Vitality Rising Bees', 'Vantex Esports'])

  assert.deepEqual(new Set(universeParameters.ratingUniverse?.ratedTeamLeagues ?? []), ratedTeamLeagueSet)
  assert.equal(summary.filterOptions.regions.every((region) => region === 'All' || ratedTeamLeagueSet.has(region)), true)
  assert.equal(teamDirectory.teams.every((team) => ratedTeamLeagueSet.has(team.league)), true)

  const allPlayers = [
    ...(playerDirectory.players ?? []),
    ...Object.values(playerDirectory.scopedPlayers ?? {}).flat(),
  ]
  assert.equal(allPlayers.every((player) => !player.league || ratedTeamLeagueSet.has(player.league)), true)

  for (const [key, entry] of Object.entries(snapshotIndex)) {
    const shard = parsePublicRankingShard(await readJson(publicPathForDataUrl(entry.url)))
    assertShardUsesRatedTeamUniverse(shard)
    assert.equal(
      shard.standings.some((standing) => disallowedSpotlightTeams.has(standing.team)),
      false,
      `disallowed movement spotlight team leaked into ${entry.url}`,
    )

    const historyEntry = teamHistoryIndex.scopeIndex[key]
    if (historyEntry) {
      const history = parsePublicTeamHistoryShard(await readJson(publicPathForDataUrl(historyEntry.url)))
      const standingTeamIds = new Set(shard.standings.map((standing) => standing.teamId))
      assert.equal(
        Object.keys(history.series).every((teamId) => standingTeamIds.has(teamId)),
        true,
        `team-history series leaked a team outside the ranking shard for ${key}`,
      )
    }
  }

  for (const [key, scope] of Object.entries(regionHistory.scopes)) {
    assert.equal(
      [...Object.values(scope.leagueStrengthSeries), ...Object.values(scope.regionPowerSeries)]
        .every((series) => ratedTeamLeagueSet.has(series.region)),
      true,
      `region-history scope leaked a non-rated region: ${key}`,
    )
    assert.equal(
      Object.values(scope.leagueStrengthSeries).every((series) =>
        series.points.every((point) => (point[3]?.leagues ?? []).every((league) => ratedTeamLeagueSet.has(league))),
      ),
      true,
      `region-history scope leaked a non-rated league context: ${key}`,
    )
  }
})

test('generated ranked player directory excludes teams outside the rated universe', async () => {
  const summary = parsePublicRankingManifest(await readJson(join(referencePublicDataDir, 'ranking-summary.json')))
  const playerDirectory = parsePublicPlayerDirectory(await readJson(join(referencePublicDataDir, 'entities/players.json')))
  const entry = summary.snapshotIndex?.['2026__All__All']

  assert.ok(entry)

  const shard = parsePublicRankingShard(await readJson(publicPathForDataUrl(entry.url)))
  const ratedTeams = new Set(shard.standings.map((standing) => standing.team))
  const scopedPlayers = playerDirectory.scopedPlayers?.['2026__All__All'] ?? []

  assert.equal(scopedPlayers.every((player) => ratedTeams.has(player.team)), true)
  assert.equal(scopedPlayers.every((player) => !player.league || ratedTeamLeagueSet.has(player.league)), true)
})

test('generated ranked player directory requires displayed-team and role samples', async () => {
  const playerDirectory = parsePublicPlayerDirectory(await readJson(join(referencePublicDataDir, 'entities/players.json')))
  const allRows = [
    ...(playerDirectory.players ?? []),
    ...Object.values(playerDirectory.scopedPlayers ?? {}).flat(),
  ]

  assert.ok(allRows.length > 0)
  assert.equal(
    allRows.every((player) => (player.teamGames ?? 0) >= 20),
    true,
    'public player rows must have at least 20 games for the displayed team',
  )
  assert.equal(
    allRows.every((player) => (player.appearance?.roleGames ?? player.games) >= 20),
    true,
    'public player rows must have at least 20 games for the displayed role',
  )
  assert.equal(
    (playerDirectory.scopedPlayers?.['2025__All__All'] ?? []).some((player) =>
      player.name === 'Viper' && player.team === 'Bilibili Gaming' && (player.teamGames ?? 0) < 20,
    ),
    false,
    '2025 Viper-style transfer rows must not be credited to a thin latest-team sample',
  )
})

const htmlEntityPattern = /&(?:[a-zA-Z][a-zA-Z0-9]+|#\d+|#x[0-9a-fA-F]+);/
const encodedHtmlEntityPattern = /%26(?:[a-zA-Z][a-zA-Z0-9]+|%23\d+|%23x[0-9a-fA-F]+)%3B/i

async function readJson(file: string): Promise<unknown> {
  return JSON.parse(await readFile(file, 'utf8'))
}

async function completed2026ArchiveSeries(expectedMeta?: ReturnType<typeof parsePublicRankingManifest>['artifactMeta']) {
  const index = parsePublicMatchHistoryIndex(await readJson(join(referencePublicDataDir, 'matches/index.json')))
  const entry = index.scopeIndex['2026__All__All']
  assert.ok(entry)
  const catalog = parsePublicMatchHistoryCatalog(await readJson(publicPathForDataUrl(entry.url)))
  const pages = await Promise.all(catalog.pages.map(async (page) =>
    parsePublicMatchHistoryPage(await readJson(publicPathForDataUrl(page.url)))))
  for (const file of [catalog, ...pages]) assert.deepEqual(file.artifactMeta, index.artifactMeta)
  if (expectedMeta) assert.deepEqual(index.artifactMeta, expectedMeta)
  // The season catalog also contains December lead-in games. Count only scored calendar-2026 series.
  const completed = pages.flatMap((page) => page.matches).filter((match) => match.date.startsWith('2026-')
    && match.seriesState === 'completed' && match.impact.unit === 'series-applied')
  return [...new Map(completed.map((match) => [match.seriesId, match])).values()]
}

async function listJsonFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true })
  const files = await Promise.all(
    entries.map(async (entry) => {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) return listJsonFiles(path)
      return entry.isFile() && entry.name.endsWith('.json') ? [path] : []
    }),
  )
  return files.flat().sort()
}

function containsHtmlEntityEscape(value: string) {
  return htmlEntityPattern.test(value) || encodedHtmlEntityPattern.test(value)
}

function formatViolationList(violations: string[]) {
  const visibleViolations = violations.slice(0, 20)
  const remaining = violations.length - visibleViolations.length
  return `${visibleViolations.join('\n')}${remaining > 0 ? `\n...and ${remaining} more` : ''}`
}

function snapshotKeyFromFilter(filter: SnapshotFilter) {
  return snapshotKey(filter)
}

function publicPathForDataUrl(url: string) {
  assert.equal(url.startsWith('/data/'), true, `snapshot URL must be rooted under /data: ${url}`)
  assert.equal(/[\\#]/.test(url), false, `snapshot URL must be a clean path: ${url}`)
  return join(referencePublicDir, ...dataUrlPath(url).slice(1).split('/').map(decodeUrlPathSegment))
}

function dataUrlPath(url: string | undefined) {
  assert.ok(url)
  return url.split('?', 1)[0]
}

function decodeUrlPathSegment(segment: string) {
  const decoded = decodeURIComponent(segment)
  assert.equal(decoded.includes('/') || decoded.includes('\\'), false, `data URL segment must not decode to a path separator: ${segment}`)
  assert.equal(decoded === '.' || decoded === '..', false, `data URL segment must not be traversal: ${segment}`)
  return decoded
}

function addLocalDataUrl(url: string | undefined, urls: Set<string>) {
  if (url?.startsWith('/data/')) urls.add(url)
}

function assertShardUsesRatedTeamUniverse(shard: ReturnType<typeof parsePublicRankingShard>) {
  assert.equal(
    shard.standings.every((standing) => ratedTeamLeagueSet.has(standing.league)),
    true,
    `ranking shard leaked standings outside rated leagues: ${shard.filter.season}/${shard.filter.event}/${shard.filter.region}`,
  )
  assert.equal(
    shard.leagues.every((league) => ratedTeamLeagueSet.has(league.league)),
    true,
    `ranking shard leaked league rows outside rated leagues: ${shard.filter.season}/${shard.filter.event}/${shard.filter.region}`,
  )
  assert.equal(
    shard.regions.every((region) => ratedTeamLeagueSet.has(region.region)),
    true,
    `ranking shard leaked region rows outside rated leagues: ${shard.filter.season}/${shard.filter.event}/${shard.filter.region}`,
  )
}

function standingFor(shard: ReturnType<typeof parsePublicRankingShard>, team: string) {
  const row = shard.standings.find((candidate) => candidate.team === team)
  assert.ok(row)
  return row
}

function sumSourceBreakdown(sourceBreakdown: SnapshotSourceBreakdown[] = []) {
  return sourceBreakdown.reduce((total, source) => total + (source.matchCount ?? 0), 0)
}

function standingComponent(standing: Record<string, unknown>, key: string) {
  return (standing.ratingComponents as Record<string, unknown> | undefined)?.[key]
}

function providersFor(sourceBreakdown: SnapshotSourceBreakdown[] = []) {
  return sourceBreakdown.map((source) => source.provider).filter((provider): provider is string => Boolean(provider)).sort()
}
