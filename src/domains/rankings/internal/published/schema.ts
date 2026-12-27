import { compareCodeUnits } from '../../../../shared/codeUnitOrder.mjs'
import { sumTimelineRatingDeltas } from '../queries/timelineCompaction.ts'
import type {
  ArtifactMeta, DataSourceInfo, FactorBreakdown,
  LeagueStrength, PublicDeservedStandingComparison, PublicMatchHistoryCatalog, PublicMatchHistoryEntry, PublicMatchHistoryIndex, PublicMatchHistoryPage, PublicMatchHistoryTeam, PublicPlayerDirectory, PublicRankingManifest, PublicRankingShard, PublicRecentMatch, PublicRegionHistoryDirectory, PublicRegionHistoryScope, PublicRegionHistorySeries, PublicRollingUpsetWin, PublicRollingWindow, PublicScoreFamilyInfo, PublicSnapshotIndexEntry, PublicStandingCompactionOptions, PublicTeamDirectory, PublicTeamEntity, PublicTeamHistoryIndex, PublicTeamHistoryIndexEntry, PublicTeamHistoryPoint, PublicTeamHistorySeries, PublicTeamHistoryShard, PublicTeamRollingMovement, PublicTeamStanding, PublicTournamentAppearance, PublicTournamentMovementIndex, PublicTournamentMovementIndexEntry, PublicTournamentMovementShard, PublicTournamentMovementTeam, PublishedRatingScale,
  RatingComponents,
  RatingUpdateLedger, SnapshotCheckpointOption, SnapshotFilter, SnapshotSourceBreakdown, TeamHistoryPoint
} from '../../types.ts'
import {
  tournamentFamilyForEvent,
  type InternationalTournamentFamilyId,
  type TournamentInstanceId
} from '../evidence/internationalTournaments.ts'
import { playerPerformanceMetricKeys } from '../players/playerPerformance.ts'
import { playerPerformancePolicy } from '../policy/playerPerformancePolicy.ts'
import { statsPowerPolicy } from '../policy/statsPowerPolicy.ts'
import type { RegionStrength } from '../projections/regionStrength.ts'
export type { ArtifactMeta, CompactPlayer, CompactPlayerRating, PlayerComparisonMetricInfo, PlayerDirectoryDiagnostics, PlayerMetricInfo, PlayerRatingProof, ProviderAliasMap, PublicCurrentLineup, PublicCurrentLineupPlayer, PublicDeservedStandingComparison, PublicMatchHistoryCatalog, PublicMatchHistoryEntry, PublicMatchHistoryImpact, PublicMatchHistoryIndex, PublicMatchHistoryPage, PublicMatchHistoryPageRef, PublicMatchHistoryScopeIndexEntry, PublicMatchHistorySeriesRef, PublicMatchHistoryTeam, PublicPlayerDirectory, PublicRankingManifest, PublicRankingShard, PublicRecentMatch, PublicRecordBasis, PublicRegionHistoryDirectory, PublicRegionHistoryPoint, PublicRegionHistoryPointContext, PublicRegionHistoryScope, PublicRegionHistorySeries, PublicRollingMovementPoint, PublicRollingUpsetWin, PublicRollingWindow, PublicScoreFamilyId, PublicScoreFamilyInfo, PublicSnapshotIndexEntry, PublicStandingCompactionOptions, PublicTeamCurrentStanding, PublicTeamDirectory, PublicTeamEntity, PublicTeamHistoryAttribution, PublicTeamHistoryAttributionKey, PublicTeamHistoryComponentSnapshot, PublicTeamHistoryDirectory, PublicTeamHistoryIndex, PublicTeamHistoryIndexEntry, PublicTeamHistoryModelContext, PublicTeamHistoryPoint, PublicTeamHistoryPointContext, PublicTeamHistorySeries, PublicTeamHistoryShard, PublicTeamRollingMovement, PublicTeamStanding, PublicTournamentAppearance, PublicTournamentMovementIndex, PublicTournamentMovementIndexEntry, PublicTournamentMovementShard, PublicTournamentMovementTeam, SameTeamTopFiveClusteringDiagnostic } from '../queries/publishedTypes.ts'

export type { SnapshotCheckpointOption, SnapshotFilter, SnapshotSourceBreakdown } from '../projections/snapshot.ts'

export const PUBLIC_ARTIFACT_SCHEMA_VERSION = 24 as const
const PUBLIC_TEAM_RECENT_MATCH_LIMIT = 25

export const publicScoreFamilies = [
  {
    id: 'power-index',
    label: 'Power Index',
    description: 'Predictive latent team-strength score; records are evidence, not the rank target.',
    rankField: 'rank',
    scoreField: 'rating',
    target: 'context-neutral-latent-team-strength',
  },
] as const satisfies readonly PublicScoreFamilyInfo[]

type PublicTeamStandingInput = Omit<PublicTeamStanding, 'recentMatches' | 'teamId' | 'leagueId' | 'recordBasis' | 'scoreFamily'> & Partial<Pick<PublicTeamStanding, 'teamId' | 'leagueId' | 'recordBasis' | 'scoreFamily'>> & {
  history?: TeamHistoryPoint[]
  recentMatches?: PublicRecentMatch[]
}

// Compact browser-history model context. Short keys keep team-history.json inside
// the public data budget: e=expected win probability, r=result residual,
// v=result evidence, s=series strength signal, w=applied event weight, a=update attribution entries,
// c=current rating components [league, stable, roster, form, context].

export function snapshotKey(filter: SnapshotFilter) {
  return [filter.season, filter.event, filter.region, filter.checkpoint].filter((value): value is string => Boolean(value)).map(encodeURIComponent).join('__')
}

export function snapshotShardFileName(key: string) {
  return scopeArtifactFileNameForKey(key)
}

export function snapshotShardUrlPathForKey(key: string, basePath = '/data/scopes') {
  const normalizedBase = basePath.replace(/\/$/, '')
  return `${normalizedBase}/${encodeURIComponent(snapshotShardFileName(key))}`
}

export function scopeArtifactFileNameForKey(key: string) {
  return `${scopeSlugForFilter(filterFromSnapshotKey(key))}.json`
}

export function scopeSlugForFilter(filter: SnapshotFilter) {
  if (filter.season === 'All' && filter.event === 'All' && filter.region === 'All') return 'all'
  if (/^\d{4}$/.test(filter.season) && filter.event === 'All' && filter.region === 'All' && filter.checkpoint) return `season-${filter.season}-${stableArtifactSlug(filter.checkpoint)}`
  if (/^\d{4}$/.test(filter.season) && filter.event === 'All' && filter.region === 'All') return `season-${filter.season}`
  if (filter.season === 'All' && filter.event === 'All' && filter.region !== 'All') return `region-${stableArtifactSlug(filter.region)}`
  return `scope-${stableArtifactSlug(snapshotKey(filter))}`
}

export function filterFromSnapshotKey(key: string): SnapshotFilter {
  const [season = 'All', event = 'All', region = 'All', checkpoint] = key.split('__').map((part) => decodeURIComponent(part))
  return { season, event, region: region as SnapshotFilter['region'], ...(checkpoint ? { checkpoint } : {}) }
}

export function teamHistoryShardFileName(key: string) {
  return `${key}.json`
}

export function teamHistoryShardUrlPathForKey(key: string, basePath = '/data/history/team-series') {
  const normalizedBase = basePath.replace(/\/$/, '')
  return `${normalizedBase}/${encodeURIComponent(teamHistoryShardFileName(key))}`
}

export function tournamentMovementShardFileName(id: TournamentInstanceId) {
  return `${id.replace(':', '-')}.json`
}

export function tournamentMovementShardUrlPathForId(id: TournamentInstanceId, basePath = '/data/history/tournament-moves') {
  const normalizedBase = basePath.replace(/\/$/, '')
  return `${normalizedBase}/${encodeURIComponent(tournamentMovementShardFileName(id))}`
}

export function artifactMetaFor({
  generatedAt,
  modelVersion,
  modelConfigHash,
}: {
  generatedAt: string
  modelVersion: string
  modelConfigHash: string
}): ArtifactMeta {
  return {
    schemaVersion: PUBLIC_ARTIFACT_SCHEMA_VERSION,
    runId: runIdForArtifact({ generatedAt, modelVersion, modelConfigHash }),
    generatedAt,
    modelVersion,
    modelConfigHash,
  }
}

export function runIdForArtifact({
  generatedAt,
  modelVersion,
  modelConfigHash,
}: {
  generatedAt: string
  modelVersion: string
  modelConfigHash: string
}) {
  const dateSlug = generatedAt.replace(/[^0-9]/g, '').slice(0, 14) || 'unknown'
  return `run_${dateSlug}_${stableArtifactSlug(modelVersion)}_${stableArtifactSlug(modelConfigHash).slice(0, 16)}`
}

export function teamIdFor(team: { team: string; region?: string; code?: string }) {
  return `team:${stableArtifactSlug(team.code || team.team)}:${stableArtifactSlug(team.team).slice(0, 56)}`
}

export function leagueIdFor(league: { league: string; region?: string }) {
  return `league:${stableArtifactSlug(league.region ?? 'global')}:${stableArtifactSlug(league.league)}`
}

function stableArtifactSlug(value: string) {
  const slug = value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return slug || 'unknown'
}

export function compactStanding(
  standing: PublicTeamStandingInput,
  {
    includeRecentMatches = true,
    includeRatingUpdate = true,
  }: PublicStandingCompactionOptions = {},
): PublicTeamStanding {
  const matchRecord = standing.history ? teamMatchRecord(standing.history) : undefined
  const tournamentAppearances = matchRecord?.tournamentAppearances ?? standing.tournamentAppearances ?? []
  return {
    teamId: standing.teamId ?? teamIdFor(standing),
    leagueId: standing.leagueId ?? leagueIdFor(standing),
    team: standing.team,
    code: standing.code,
    region: standing.region,
    league: standing.league,
    rosterBasis: standing.rosterBasis,
    rosterContinuity: standing.rosterContinuity,
    baseRating: standing.baseRating,
    leagueScore: standing.leagueScore,
    leagueAdjustment: standing.leagueAdjustment,
    leagueDelta: standing.leagueDelta,
    ratingComponents: standing.ratingComponents,
    ...(includeRatingUpdate ? { ratingUpdate: compactRatingUpdate(standing.ratingUpdate) } : {}),
    rating: standing.rating,
    ...(typeof standing.predictiveRating === 'number' && Number.isFinite(standing.predictiveRating) ? { predictiveRating: standing.predictiveRating } : {}),
    ...(typeof standing.predictiveUncertainty === 'number' && Number.isFinite(standing.predictiveUncertainty) ? { predictiveUncertainty: standing.predictiveUncertainty } : {}),
    previousRating: standing.previousRating,
    delta: standing.delta,
    rank: standing.rank,
    previousRank: standing.previousRank,
    movement: standing.movement,
    ...(standing.rollingMovement ? { rollingMovement: standing.rollingMovement } : {}),
    wins: matchRecord?.wins ?? standing.wins,
    losses: matchRecord?.losses ?? standing.losses,
    recordBasis: standing.recordBasis ?? (matchRecord ? 'grouped-match-record-from-scope-history' : 'standing-record-from-ranking-model'),
    scoreFamily: standing.scoreFamily ?? 'power-index',
    confidence: standing.confidence,
    uncertainty: standing.uncertainty,
    form: matchRecord?.form ?? standing.form,
    strongestFactor: standing.strongestFactor,
    eligibility: compactEligibility(standing.eligibility),
    factors: standing.factors,
    recentEvents: standing.recentEvents,
    ...(tournamentAppearances.length ? { tournamentAppearances } : {}),
    recentMatches: includeRecentMatches ? matchRecord?.recentMatches ?? standing.recentMatches ?? [] : [],
    ...(standing.deservedStanding ? { deservedStanding: standing.deservedStanding } : {}),
  }
}

function compactEligibility(eligibility: PublicTeamStandingInput['eligibility']): PublicTeamStanding['eligibility'] {
  return {
    eligible: eligibility?.eligible ?? true,
    reasons: eligibility?.reasons ?? [],
  }
}

function compactRatingUpdate(update?: Partial<RatingUpdateLedger>): Partial<RatingUpdateLedger> {
  return {
    teamStableDelta: update?.teamStableDelta ?? 0,
    leagueGameDelta: update?.leagueGameDelta ?? 0,
    leaguePlacementDelta: update?.leaguePlacementDelta ?? 0,
    momentumDelta: update?.momentumDelta ?? 0,
    rosterPriorDelta: update?.rosterPriorDelta ?? 0,
    uncertaintyDelta: update?.uncertaintyDelta ?? 0,
    sideAdjustment: update?.sideAdjustment ?? 0,
    patchAdjustment: update?.patchAdjustment ?? 0,
    resultEvidence: update?.resultEvidence ?? 0,
    baseTeamStableDelta: update?.baseTeamStableDelta ?? 0,
    baseTeamFormDelta: update?.baseTeamFormDelta ?? 0,
    baseLeagueDelta: update?.baseLeagueDelta ?? 0,
    uncertaintyMultiplier: update?.uncertaintyMultiplier ?? 1,
    rosterVolatilityMultiplier: update?.rosterVolatilityMultiplier ?? 1,
    stableTransferWeight: update?.stableTransferWeight ?? 1,
    neutralResultResidual: update?.neutralResultResidual ?? 0,
    seriesStrengthSignal: update?.seriesStrengthSignal ?? 1,
    teamStableShare: update?.teamStableShare ?? 0,
    teamFormShare: update?.teamFormShare ?? 0,
    leagueSignalShare: update?.leagueSignalShare ?? 0,
  }
}

function teamMatchRecord(history: TeamHistoryPoint[] = []) {
  const matches = groupTeamHistoryIntoMatches(history.filter((point) => Boolean(point.date) && Boolean(point.event) && Boolean(point.opponent)))
  const resolvedMatches = matches
    .map((match) => ({ match, result: teamMatchResult(match) }))
    .filter((record): record is { match: TeamMatchGroup; result: 'W' | 'L' | 'T' } => Boolean(record.result))
  const recentMatches = resolvedMatches
    .map(({ match, result }, index) => teamRecentMatch(match, result, resolvedMatches[index - 1]?.match))
    .slice(-PUBLIC_TEAM_RECENT_MATCH_LIMIT)
  const wins = resolvedMatches.filter((match) => match.result === 'W').length
  const losses = resolvedMatches.filter((match) => match.result === 'L').length

  return {
    wins,
    losses,
    form: resolvedMatches.slice(-5).map((match) => match.result),
    tournamentAppearances: tournamentAppearancesForMatches(resolvedMatches.map((record) => record.match)),
    recentMatches,
  }
}

function tournamentAppearancesForMatches(matches: TeamMatchGroup[]): PublicTournamentAppearance[] {
  const appearances = new Map<InternationalTournamentFamilyId, PublicTournamentAppearance>()

  for (const match of matches) {
    const latest = match.entries.at(-1)
    if (!latest) continue
    const family = tournamentFamilyForEvent(latest.event)
    if (!family) continue

    const current = appearances.get(family)
    appearances.set(family, {
      family,
      event: !current || latest.date >= current.lastDate ? latest.event : current.event,
      lastDate: !current || latest.date >= current.lastDate ? latest.date : current.lastDate,
      matchCount: (current?.matchCount ?? 0) + 1,
    })
  }

  return [...appearances.values()].sort((left, right) => compareCodeUnits(right.lastDate, left.lastDate) || compareCodeUnits(left.family, right.family))
}

type TeamMatchGroup = {
  key: string
  entries: TeamHistoryPoint[]
}

function groupTeamHistoryIntoMatches(history: TeamHistoryPoint[]): TeamMatchGroup[] {
  const groups: TeamMatchGroup[] = []

  for (const point of history) {
    const key = teamHistoryMatchKey(point)
    const current = groups.at(-1)
    if (current?.key === key) {
      current.entries.push(point)
      continue
    }
    groups.push({ key, entries: [point] })
  }

  return groups
}

function teamHistoryMatchKey(point: TeamHistoryPoint) {
  if (point.source?.seriesId) return ['canonical-series', point.source.seriesId].join('\u0000')
  return [
    'series',
    point.date,
    point.opponent,
  ].join('\u0000')
}

function teamRecentMatch(group: TeamMatchGroup, result: 'W' | 'L' | 'T', previousGroup?: TeamMatchGroup): PublicRecentMatch {
  const latest = group.entries.at(-1)!
  const previous = previousGroup?.entries.at(-1)
  const wins = group.entries.filter((entry) => entry.result === 'W').length
  const losses = group.entries.length - wins
  const bestOf = bestOfForScore(wins, losses, latest.source.bestOf)
  const expectedWinProbability = latest.recordedSeriesWinProbability

  return {
    date: latest.date,
    event: latest.event,
    opponent: latest.opponent,
    result,
    rating: Math.round(latest.rating),
    delta: previous ? Math.round(latest.rating) - Math.round(previous.rating) : group.entries.reduce((total, entry) => total + Math.round(entry.delta), 0),
    matchImpact: sumTimelineRatingDeltas(group.entries),
    ...(expectedWinProbability !== undefined ? { expectedWinProbability } : {}),
    ...(latest.recordedChanceSource ? { chanceSource: latest.recordedChanceSource, gameNumber: latest.source.gameNumber } : {}),
    wins,
    losses,
    games: group.entries.length,
    ...(typeof bestOf === 'number' ? { bestOf } : {}),
    ...(latest.source.seriesId ? { seriesId: latest.source.seriesId } : {}),
    ...(latest.source.formatBasis ? { formatBasis: latest.source.formatBasis } : {}),
    ...(latest.source.formatConfidence ? { formatConfidence: latest.source.formatConfidence } : {}),
  }
}

function teamMatchResult(group: TeamMatchGroup) {
  const latest = group.entries.at(-1)
  if (latest?.source?.seriesState !== undefined) {
    if (latest.source.seriesState !== 'completed') return undefined
    if (latest.source.seriesOutcome === 0.5) return 'T'
    if (latest.source.seriesOutcome === 1) return 'W'
    if (latest.source.seriesOutcome === 0) return 'L'
    return undefined
  }
  const wins = group.entries.filter((entry) => entry.result === 'W').length
  const losses = group.entries.length - wins
  if (wins === losses) return undefined
  return wins > losses ? 'W' : 'L'
}

function bestOfForScore(wins: number, losses: number, explicit?: number) {
  const games = wins + losses
  if (games <= 0) return explicit
  const requiredWins = Math.max(wins, losses)
  const inferred = wins === losses ? games : Math.max(games, requiredWins * 2 - 1)
  if (typeof explicit !== 'number' || !Number.isFinite(explicit)) return inferred

  const explicitGames = Math.trunc(explicit)
  const winsNeeded = Math.floor(explicitGames / 2) + 1
  return games <= explicitGames && requiredWins >= winsNeeded ? explicitGames : inferred
}

export function parsePublicRankingManifest(value: unknown): PublicRankingManifest {
  assertObject(value, 'ranking manifest')
  assertEqual(value.artifactKind, 'public-ranking-manifest', 'ranking manifest artifactKind')
  assertSchemaVersion(value, 'ranking manifest')
  assertArtifactMeta(value.artifactMeta, 'ranking manifest artifactMeta')
  assertEqual(value.summaryMode, 'browser-summary', 'ranking manifest summaryMode')
  assertPublishedRatingScale(value.ratingScale, 'ranking manifest ratingScale')
  assertString(value.generatedAt, 'ranking manifest generatedAt')
  assertString(value.defaultSnapshotKey, 'ranking manifest defaultSnapshotKey')
  assertObject(value.model, 'ranking manifest model')
  assertObject(value.coverage, 'ranking manifest coverage')
  assertObject(value.dataQuality, 'ranking manifest dataQuality')
  assertArray(value.sources, 'ranking manifest sources')
  value.sources.forEach((source, index) => assertDataSourceInfo(source, `ranking manifest sources[${index}]`))
  assertObject(value.playerData, 'ranking manifest playerData')
  assertObject(value.playerData.metric, 'ranking manifest playerData metric')
  assertObject(value.walkForward, 'ranking manifest walkForward')
  assertObject(value.filterOptions, 'ranking manifest filterOptions')
  assertStringArray(value.filterOptions.seasons, 'ranking manifest filterOptions seasons')
  assertStringArray(value.filterOptions.events, 'ranking manifest filterOptions events')
  assertStringArray(value.filterOptions.regions, 'ranking manifest filterOptions regions')
  if (value.filterOptions.checkpoints !== undefined) assertCheckpointOptions(value.filterOptions.checkpoints, 'ranking manifest filterOptions checkpoints')
  assertSnapshotFilter(value.defaultFilter, 'ranking manifest defaultFilter')
  if (snapshotKey(value.defaultFilter) !== value.defaultSnapshotKey) {
    throw new Error('Invalid public artifact: ranking manifest defaultSnapshotKey must match defaultFilter')
  }
  assertOptionalDataUrlPath(value.fullSnapshotUrl, 'ranking manifest fullSnapshotUrl')
  assertOptionalDataUrlPath(value.playerDirectoryUrl, 'ranking manifest playerDirectoryUrl')
  assertOptionalDataUrlPath(value.teamDirectoryUrl, 'ranking manifest teamDirectoryUrl')
  assertOptionalDataUrlPath(value.teamHistoryIndexUrl, 'ranking manifest teamHistoryIndexUrl', '/data/history')
  assertOptionalDataUrlPath(value.matchHistoryIndexUrl, 'ranking manifest matchHistoryIndexUrl', '/data/matches')
  assertOptionalDataUrlPath(value.replayPredictionsUrl, 'ranking manifest replayPredictionsUrl', '/data/evaluation')
  assertOptionalDataUrlPath(value.scoutingIndexUrl, 'ranking manifest scoutingIndexUrl', '/data/scouting')
  assertOptionalDataUrlPath(value.tournamentReportIndexUrl, 'ranking manifest tournamentReportIndexUrl', '/data/tournament-reports')
  if (value.replayEvidence !== undefined || value.predictions !== undefined) throw new Error('Ranking manifest must not embed replay predictions')
  assertOptionalDataUrlPath(value.regionHistoryUrl, 'ranking manifest regionHistoryUrl', '/data/history')
  assertArtifactUrl(value.tournamentMovementIndexUrl, 'ranking manifest tournamentMovementIndexUrl', '/data/history/tournament-moves')
  assertNonNegativeInteger(value.teamCount, 'ranking manifest teamCount')
  assertObject(value.snapshotIndex, 'ranking manifest snapshotIndex')
  if (value.snapshots !== undefined) {
    assertObject(value.snapshots, 'ranking manifest snapshots')
    if (Object.keys(value.snapshots).length > 0) {
      throw new Error('Invalid public artifact: ranking manifest must not embed snapshots')
    }
  }
  for (const [key, entry] of Object.entries(value.snapshotIndex)) {
    assertPublicSnapshotIndexEntry(key, entry)
  }
  if (!value.snapshotIndex[value.defaultSnapshotKey]) {
    throw new Error('Invalid public artifact: ranking manifest defaultSnapshotKey must exist in snapshotIndex')
  }
  return value as PublicRankingManifest
}

function singleGameWin(match: Pick<PublicRecentMatch, 'bestOf' | 'gameNumber' | 'games' | 'wins' | 'losses'>) {
  return match.bestOf === 1 && match.gameNumber === 1 && match.games === 1 && ((match.wins === 1 && match.losses === 0) || (match.wins === 0 && match.losses === 1))
}

function decisiveConfirmedSeries(match: Pick<PublicRecentMatch, 'bestOf' | 'games' | 'wins' | 'losses'>) {
  if (match.bestOf !== 3 && match.bestOf !== 5) return false
  if (typeof match.wins !== 'number' || typeof match.losses !== 'number' || typeof match.games !== 'number') return false
  const target = Math.ceil(match.bestOf / 2)
  return Math.max(match.wins, match.losses) === target
    && match.wins !== match.losses
    && match.games === match.wins + match.losses
    && match.games <= match.bestOf
}

function verifiedP1SeriesChance(
  chanceSource: 'p1-pregame' | 'p1-pregame-series' | undefined,
  match: Pick<PublicRecentMatch, 'bestOf' | 'gameNumber' | 'games' | 'wins' | 'losses'>,
) {
  if (chanceSource === 'p1-pregame') return singleGameWin(match)
  if (chanceSource === 'p1-pregame-series') return decisiveConfirmedSeries(match)
  return false
}

export function parsePublicRankingShard(value: unknown): PublicRankingShard {
  assertObject(value, 'ranking shard')
  assertEqual(value.artifactKind, 'public-snapshot-shard', 'ranking shard artifactKind')
  assertArtifactMeta(value.artifactMeta, 'ranking shard artifactMeta')
  assertPublishedRatingScale(value.ratingScale, 'ranking shard ratingScale')
  assertSnapshotFilter(value.filter, 'ranking shard filter')
  if (value.checkpointPlayers !== undefined) {
    if (!value.filter.checkpoint) throw new Error('Checkpoint players require a checkpoint filter')
    assertArray(value.checkpointPlayers, 'ranking shard checkpoint players')
    value.checkpointPlayers.forEach(assertCompactPlayer)
  }
  assertString(value.modelVersion, 'ranking shard modelVersion')
  assertString(value.modelConfigHash, 'ranking shard modelConfigHash')
  assertNonNegativeInteger(value.matchCount, 'ranking shard matchCount')
  if (value.rollingWindow !== undefined) assertPublicRollingWindow(value.rollingWindow, 'ranking shard rollingWindow', value)
  assertArray(value.sourceBreakdown, 'ranking shard sourceBreakdown')
  assertArray(value.scoreFamilies, 'ranking shard scoreFamilies')
  value.scoreFamilies.forEach((family, index) => assertPublicScoreFamily(family, `ranking shard scoreFamilies[${index}]`))
  assertArray(value.standings, 'ranking shard standings')
  assertArray(value.leagues, 'ranking shard leagues')
  assertArray(value.regions, 'ranking shard regions')
  value.sourceBreakdown.forEach((source, index) => assertSnapshotSourceBreakdown(source, `ranking shard sourceBreakdown[${index}]`))
  value.standings.forEach((standing, index) => assertPublicTeamStanding(standing, `ranking shard standings[${index}]`))
  if (value.rollingWindow !== undefined) {
    value.standings.forEach((standing, index) => {
      assertPublicTeamStanding(standing, `ranking shard standings[${index}]`)
      assertRollingMovementWithinWindow(
        standing.rollingMovement,
        value.rollingWindow as PublicRollingWindow,
        `ranking shard standings[${index}] rollingMovement`,
      )
    })
  }
  value.leagues.forEach((league, index) => assertLeagueStrength(league, `ranking shard leagues[${index}]`))
  value.regions.forEach((region, index) => assertRegionStrength(region, `ranking shard regions[${index}]`))
  const shard = value as PublicRankingShard
  if (shard.modelVersion !== 'p1-state-space-v1') return shard
  // Older P1 shards carried replay probabilities. Filter before choosing the
  // biggest upset or falling back to recent matches while history loads.
  const standings = shard.standings.map(standing => {
    const movement = standing.rollingMovement
    const upset = movement?.biggestUpsetWin
    return {
      ...standing,
      ...(movement && upset && !(upset.chanceSource === 'p1-pregame-series' || (upset.chanceSource === 'p1-pregame' && upset.gameNumber === 1)) ? { rollingMovement: { ...movement, biggestUpsetWin: undefined } } : {}),
      recentMatches: standing.recentMatches.map(match => verifiedP1SeriesChance(match.chanceSource, match)
        ? match : { ...match, expectedWinProbability: undefined }),
    }
  })
  return { ...shard, standings }
}

function assertRollingMovementWithinWindow(movement: PublicTeamRollingMovement | undefined, window: PublicRollingWindow, label: string) {
  if (!movement) return
  for (const [date] of movement.rankPoints) {
    if (date < window.startDate || date > window.endDate) {
      throw new Error(`Invalid public artifact: ${label} rank point date must fall inside rollingWindow`)
    }
  }
  const upsetDate = movement.biggestUpsetWin?.date
  if (upsetDate !== undefined && (upsetDate <= window.startDate || upsetDate > window.endDate)) {
    throw new Error(`Invalid public artifact: ${label} biggestUpsetWin date must fall inside the active rollingWindow interval`)
  }
}

function assertPublicScoreFamily(value: unknown, label: string): asserts value is PublicScoreFamilyInfo {
  assertObject(value, label)
  assertEnum(value.id, ['power-index', 'deserved-standing'], `${label} id`)
  assertString(value.label, `${label} label`)
  assertString(value.description, `${label} description`)
  assertString(value.rankField, `${label} rankField`)
  assertString(value.scoreField, `${label} scoreField`)
  assertString(value.target, `${label} target`)
  if (value.recordBasis !== undefined) {
    assertEnum(value.recordBasis, ['standing-record-from-ranking-model', 'grouped-match-record-from-scope-history'], `${label} recordBasis`)
  }
}

export function parsePublicPlayerDirectory(value: unknown): PublicPlayerDirectory {
  assertObject(value, 'player directory')
  assertEqual(value.artifactKind, 'player-directory', 'player directory artifactKind')
  assertSchemaVersion(value, 'player directory')
  assertArtifactMeta(value.artifactMeta, 'player directory artifactMeta')
  assertString(value.generatedAt, 'player directory generatedAt')
  assertString(value.modelVersion, 'player directory modelVersion')
  assertString(value.modelConfigHash, 'player directory modelConfigHash')
  assertObject(value.metric, 'player directory metric')
  if ('comparisonMetrics' in value) assertArray(value.comparisonMetrics, 'player directory comparisonMetrics')
  if ('diagnostics' in value) assertObject(value.diagnostics, 'player directory diagnostics')
  assertArray(value.players, 'player directory players')
  value.players.forEach(assertCompactPlayer)
  if ('scopedPlayers' in value) {
    assertObject(value.scopedPlayers, 'player directory scopedPlayers')
    for (const rows of Object.values(value.scopedPlayers)) {
      assertArray(rows, 'player directory scoped players')
      rows.forEach(assertCompactPlayer)
    }
  }
  assertObject(value.currentLineups, 'player directory currentLineups')
  for (const [teamId, lineup] of Object.entries(value.currentLineups)) {
    assertCurrentLineup(lineup, `player directory currentLineups ${teamId}`)
  }
  return value as PublicPlayerDirectory
}

function assertCompactPlayer(player: unknown) {
  assertObject(player, 'player')
  assertPlayerStatsPower(player)
  assertPlayerPerformance(player)
}

function assertPlayerStatsPower(player: Record<string, unknown>) {
  const power = player.statsPower
  if (power === undefined) return
  assertObject(power, 'player statsPower')
  assertEqual(power.version, statsPowerPolicy.version, 'statsPower version')
  assertNumber(power.score, 'statsPower score')
  assertNumber(power.leagueAnchor, 'statsPower leagueAnchor')
  assertEqual(power.role, player.role, 'statsPower role')
  assertEnum(power.role, Object.keys(statsPowerPolicy.roleMetrics) as Array<keyof typeof statsPowerPolicy.roleMetrics>, 'statsPower role')
  assertNonNegativeInteger(power.eligibleGames, 'statsPower eligibleGames')
  assertNonNegativeInteger(power.sampleGames, 'statsPower sampleGames')
  if (power.eligibleGames === 0 || power.sampleGames > power.eligibleGames) throw new Error('Invalid public artifact: statsPower sampleGames must fit positive eligibleGames')
  assertEqual(power.priorOnly, power.sampleGames === 0, 'statsPower priorOnly')
  if (power.priorOnly && power.score !== power.leagueAnchor) throw new Error('Invalid public artifact: prior-only statsPower score must equal its leagueAnchor')
  assertDateString(power.evidenceThrough, 'statsPower evidenceThrough')
  assertObject(power.metrics, 'statsPower metrics')
  const metrics: readonly string[] = statsPowerPolicy.roleMetrics[power.role]
  if (Object.keys(power.metrics).length !== metrics.length) throw new Error('Invalid public artifact: statsPower metrics must match the role policy')
  for (const key of metrics) {
    const metric: unknown = power.metrics[key]
    assertObject(metric, `statsPower ${key}`)
    assertNonNegativeInteger(metric.observed, `statsPower ${key} observed`)
    assertNonNegativeInteger(metric.missing, `statsPower ${key} missing`)
    assertNonNegativeNumber(metric.effectiveGames, `statsPower ${key} effectiveGames`)
    if (metric.observed + metric.missing !== power.eligibleGames) throw new Error(`Invalid public artifact: statsPower ${key} coverage must match eligibleGames`)
    if (metric.effectiveGames > metric.observed || (metric.observed > 0) !== (metric.effectiveGames > 0)) {
      throw new Error(`Invalid public artifact: statsPower ${key} effectiveGames must fit observed games`)
    }
  }
}

function assertPlayerPerformance(player: Record<string, unknown>) {
  if (player.diagnostics === undefined) return
  assertObject(player.diagnostics, 'player diagnostics')
  const { performance, sampleGames } = player.diagnostics
  if (performance === undefined) return
  assertEqual(player.diagnostics.sourceProvider, 'oracles-elixir', 'performance source')
  assertEqual(player.diagnostics.scope, 'rated-complete-role-matchups', 'performance scope')
  assertNonNegativeInteger(sampleGames, 'performance sampleGames')
  assertObject(performance, 'player performance')
  assertEqual(performance.version, playerPerformancePolicy.version, 'performance version')
  assertEqual(performance.aggregation, playerPerformancePolicy.aggregation, 'performance aggregation')
  assertEqual(performance.ratingEffect, 'none', 'performance ratingEffect')
  assertObject(performance.metrics, 'performance metrics')
  for (const key of playerPerformanceMetricKeys) {
    const metric: unknown = performance.metrics[key]
    assertObject(metric, `performance ${key}`)
    assertNonNegativeInteger(metric.games, `${key} games`)
    assertNonNegativeInteger(metric.missing, `${key} missing`)
    if (metric.games + metric.missing !== sampleGames) throw new Error(`Invalid public artifact: ${key} coverage must match sampleGames`)
    if (metric.games === 0) assertEqual(metric.value, null, `${key} unavailable value`)
    else {
      assertNumber(metric.value, `${key} value`)
      if (key === 'killParticipation' && (metric.value < 0 || metric.value > 1)) throw new Error('Invalid public artifact: kill participation range')
      if (key === 'damageGoldShareGap' && Math.abs(metric.value) > 1) throw new Error('Invalid public artifact: damage–gold share gap range')
      if (key.endsWith('PerMinute') && metric.value < 0) throw new Error(`Invalid public artifact: ${key} negative rate`)
    }
  }
}

export function parsePublicTeamDirectory(value: unknown): PublicTeamDirectory {
  assertObject(value, 'team directory')
  assertEqual(value.artifactKind, 'team-directory', 'team directory artifactKind')
  assertSchemaVersion(value, 'team directory')
  assertArtifactMeta(value.artifactMeta, 'team directory artifactMeta')
  assertString(value.generatedAt, 'team directory generatedAt')
  assertString(value.modelVersion, 'team directory modelVersion')
  assertString(value.modelConfigHash, 'team directory modelConfigHash')
  assertNonNegativeInteger(value.teamCount, 'team directory teamCount')
  assertArray(value.teams, 'team directory teams')
  for (const [index, team] of value.teams.entries()) {
    assertTeamEntity(team, `team directory teams[${index}]`)
  }
  if (value.teams.length !== value.teamCount) {
    throw new Error('Invalid public artifact: team directory teamCount must match teams length')
  }
  return value as PublicTeamDirectory
}

export function parsePublicTeamHistoryIndex(value: unknown): PublicTeamHistoryIndex {
  assertObject(value, 'team history index')
  assertEqual(value.artifactKind, 'team-history-index', 'team history index artifactKind')
  assertSchemaVersion(value, 'team history index')
  assertArtifactMeta(value.artifactMeta, 'team history index artifactMeta')
  assertPublishedRatingScale(value.ratingScale, 'team history index ratingScale')
  assertString(value.generatedAt, 'team history index generatedAt')
  assertString(value.modelVersion, 'team history index modelVersion')
  assertString(value.modelConfigHash, 'team history index modelConfigHash')
  assertString(value.defaultScopeKey, 'team history index defaultScopeKey')
  assertTeamHistoryOmissionPolicy(value.omissionPolicy, 'team history index omissionPolicy')
  assertObject(value.scopeIndex, 'team history index scopeIndex')
  for (const [key, entry] of Object.entries(value.scopeIndex)) {
    assertTeamHistoryIndexEntry(key, entry)
  }
  if (!value.scopeIndex[value.defaultScopeKey]) {
    throw new Error('Invalid public artifact: team history index defaultScopeKey must exist in scopeIndex')
  }
  return value as PublicTeamHistoryIndex
}

export function parsePublicTeamHistoryShard(value: unknown): PublicTeamHistoryShard {
  assertObject(value, 'team history shard')
  assertEqual(value.artifactKind, 'team-history-scope', 'team history shard artifactKind')
  assertSchemaVersion(value, 'team history shard')
  assertArtifactMeta(value.artifactMeta, 'team history shard artifactMeta')
  assertPublishedRatingScale(value.ratingScale, 'team history shard ratingScale')
  assertString(value.generatedAt, 'team history shard generatedAt')
  assertString(value.modelVersion, 'team history shard modelVersion')
  assertString(value.modelConfigHash, 'team history shard modelConfigHash')
  assertSnapshotFilter(value.filter, 'team history shard filter')
  assertTeamHistoryOmissionPolicy(value.omissionPolicy, 'team history shard omissionPolicy')
  assertNonNegativeInteger(value.teamCount, 'team history shard teamCount')
  assertNonNegativeInteger(value.pointCount, 'team history shard pointCount')
  const seriesCounts = assertTeamHistorySeriesRecord(value.series, 'team history shard series')
  if (seriesCounts.seriesCount !== value.teamCount) {
    throw new Error('Invalid public artifact: team history shard teamCount must match series count')
  }
  if (seriesCounts.pointCount !== value.pointCount) {
    throw new Error('Invalid public artifact: team history shard pointCount must match series points')
  }
  const shard = value as PublicTeamHistoryShard
  if (shard.modelVersion !== 'p1-state-space-v1') return shard
  const series: PublicTeamHistoryShard['series'] = {}
  for (const [key, team] of Object.entries(shard.series)) {
    const points = team.points.map((point): PublicTeamHistoryPoint => {
      const [date, rating, rank, context] = point
      if (!context?.model) return point
      const model = context.model
      // Replay residuals and event weights never describe P1.
      const e = context.seriesState === 'completed' && verifiedP1SeriesChance(model.chanceSource, context) ? model.e : undefined
      return [date, rating, rank, { ...context, model: { ...model, e, r: undefined, w: undefined } }]
    })
    series[key] = { ...team, points }
  }
  return { ...shard, series }
}

export function parsePublicTournamentMovementIndex(value: unknown): PublicTournamentMovementIndex {
  assertObject(value, 'tournament movement index')
  assertEqual(value.artifactKind, 'tournament-movement-index', 'tournament movement index artifactKind')
  assertSchemaVersion(value, 'tournament movement index')
  assertArtifactMeta(value.artifactMeta, 'tournament movement index artifactMeta')
  assertPublishedRatingScale(value.ratingScale, 'tournament movement index ratingScale')
  assertString(value.generatedAt, 'tournament movement index generatedAt')
  assertString(value.modelVersion, 'tournament movement index modelVersion')
  assertString(value.modelConfigHash, 'tournament movement index modelConfigHash')
  assertArray(value.tournaments, 'tournament movement index tournaments')
  const ids = new Set<string>()
  for (const [index, entry] of value.tournaments.entries()) {
    assertTournamentMovementIndexEntry(entry, `tournament movement index tournaments[${index}]`)
    if (ids.has(entry.id)) throw new Error(`Invalid public artifact: duplicate tournament movement id ${entry.id}`)
    ids.add(entry.id)
  }
  return value as PublicTournamentMovementIndex
}

export function parsePublicTournamentMovementShard(value: unknown): PublicTournamentMovementShard {
  assertObject(value, 'tournament movement shard')
  assertEqual(value.artifactKind, 'tournament-movement', 'tournament movement shard artifactKind')
  assertSchemaVersion(value, 'tournament movement shard')
  assertArtifactMeta(value.artifactMeta, 'tournament movement shard artifactMeta')
  assertPublishedRatingScale(value.ratingScale, 'tournament movement shard ratingScale')
  assertString(value.generatedAt, 'tournament movement shard generatedAt')
  assertString(value.modelVersion, 'tournament movement shard modelVersion')
  assertString(value.modelConfigHash, 'tournament movement shard modelConfigHash')
  assertTournamentIdentity(value, 'tournament movement shard')
  assertDateString(value.startDate, 'tournament movement shard startDate')
  assertDateString(value.boundaryDate, 'tournament movement shard boundaryDate')
  assertDateString(value.ratedThroughDate, 'tournament movement shard ratedThroughDate')
  if (value.scheduledEndDate !== undefined) assertDateString(value.scheduledEndDate, 'tournament movement shard scheduledEndDate')
  assertBoolean(value.dataLag, 'tournament movement shard dataLag')
  assertNonNegativeInteger(value.participantCount, 'tournament movement shard participantCount')
  assertArray(value.teams, 'tournament movement shard teams')
  value.teams.forEach((team, index) => assertTournamentMovementTeam(team, `tournament movement shard teams[${index}]`))
  if (value.teams.length !== value.participantCount) {
    throw new Error('Invalid public artifact: tournament movement shard participantCount must match teams length')
  }
  return value as PublicTournamentMovementShard
}

export function parsePublicRegionHistory(value: unknown): PublicRegionHistoryDirectory {
  assertObject(value, 'region history')
  assertEqual(value.artifactKind, 'region-history', 'region history artifactKind')
  assertSchemaVersion(value, 'region history')
  assertArtifactMeta(value.artifactMeta, 'region history artifactMeta')
  assertPublishedRatingScale(value.ratingScale, 'region history ratingScale')
  assertString(value.generatedAt, 'region history generatedAt')
  assertString(value.modelVersion, 'region history modelVersion')
  assertString(value.modelConfigHash, 'region history modelConfigHash')
  assertString(value.defaultScopeKey, 'region history defaultScopeKey')
  assertObject(value.scopes, 'region history scopes')
  for (const [key, scope] of Object.entries(value.scopes)) {
    assertRegionHistoryScope(key, scope)
  }
  if (!value.scopes[value.defaultScopeKey]) {
    throw new Error('Invalid public artifact: region history defaultScopeKey must exist in scopes')
  }
  return value as PublicRegionHistoryDirectory
}

export function parsePublicMatchHistoryIndex(value: unknown): PublicMatchHistoryIndex {
  assertObject(value, 'match history index')
  assertEqual(value.artifactKind, 'match-history-index', 'match history index artifactKind')
  assertSchemaVersion(value, 'match history index')
  assertArtifactMeta(value.artifactMeta, 'match history index artifactMeta')
  assertString(value.generatedAt, 'match history index generatedAt')
  assertString(value.modelVersion, 'match history index modelVersion')
  assertString(value.modelConfigHash, 'match history index modelConfigHash')
  assertString(value.defaultScopeKey, 'match history index defaultScopeKey')
  assertObject(value.scopeIndex, 'match history index scopeIndex')
  for (const [key, entry] of Object.entries(value.scopeIndex)) {
    assertObject(entry, `match history index scopeIndex ${key}`)
    assertSnapshotFilter(entry.filter, `match history index scopeIndex ${key} filter`)
    assertArtifactUrl(entry.url, `match history index scopeIndex ${key} url`, '/data/matches')
    assertNonNegativeInteger(entry.gameCount, `match history index scopeIndex ${key} gameCount`)
    assertNonNegativeInteger(entry.seriesCount, `match history index scopeIndex ${key} seriesCount`)
    if (entry.years !== undefined) {
      assertStringArray(entry.years, 'match history storage years')
      if (entry.years.some((year: string) => !/^\d{4}$/.test(year))) throw new Error('Invalid match history storage year')
    }
    assertNonNegativeInteger(entry.pageCount, `match history index scopeIndex ${key} pageCount`)
    if (entry.pages !== undefined) {
      assertArray(entry.pages, `match history index scopeIndex ${key} pages`)
      entry.pages.forEach((page, index) => assertPublicMatchHistoryPageRef(page, `match history index scopeIndex ${key} pages[${index}]`))
    }
    if (snapshotKey(entry.filter as SnapshotFilter) !== key) throw new Error(`Invalid public artifact: match history index scopeIndex key ${key} must match its filter`)
  }
  if (!value.scopeIndex[value.defaultScopeKey as string]) throw new Error('Invalid public artifact: match history index defaultScopeKey must exist in scopeIndex')
  return value as PublicMatchHistoryIndex
}

export function parsePublicMatchHistoryCatalog(value: unknown): PublicMatchHistoryCatalog {
  assertObject(value, 'match history catalog')
  assertEqual(value.artifactKind, 'match-history-catalog', 'match history catalog artifactKind')
  assertMatchHistoryArtifactHeader(value, 'match history catalog')
  assertNonNegativeInteger(value.gameCount, 'match history catalog gameCount')
  assertNonNegativeInteger(value.seriesCount, 'match history catalog seriesCount')
  assertArray(value.pages, 'match history catalog pages')
  value.pages.forEach((page, index) => assertPublicMatchHistoryPageRef(page, `match history catalog pages[${index}]`))
  assertArray(value.series, 'match history catalog series')
  value.series.forEach((entry, index) => assertPublicMatchHistorySeriesRef(entry, `match history catalog series[${index}]`))
  if (value.series.length !== value.seriesCount) throw new Error('Invalid public artifact: match history catalog seriesCount must match series length')
  return value as PublicMatchHistoryCatalog
}

function assertPublicMatchHistoryPageRef(value: unknown, label: string) {
  assertObject(value, label)
  if (value.storageYear !== undefined && (typeof value.storageYear !== 'string' || !/^\d{4}$/.test(value.storageYear))) throw new Error('Invalid match history storage year')
  assertNonNegativeInteger(value.page, `${label} page`)
  assertArtifactUrl(value.url, `${label} url`, '/data/matches')
  assertNonNegativeInteger(value.seriesCount, `${label} seriesCount`)
  assertNonNegativeInteger(value.gameCount, `${label} gameCount`)
  if (value.seriesIds !== undefined) assertStringArray(value.seriesIds, `${label} seriesIds`)
  if (value.startUtcDate !== undefined) assertString(value.startUtcDate, `${label} startUtcDate`)
  if (value.endUtcDate !== undefined) assertString(value.endUtcDate, `${label} endUtcDate`)
}

export function parsePublicMatchHistoryPage(value: unknown): PublicMatchHistoryPage {
  assertObject(value, 'match history page')
  assertEqual(value.artifactKind, 'match-history-page', 'match history page artifactKind')
  assertMatchHistoryArtifactHeader(value, 'match history page')
  assertNonNegativeInteger(value.page, 'match history page page')
  if (value.storageYear !== undefined && (typeof value.storageYear !== 'string' || !/^\d{4}$/.test(value.storageYear) || Math.floor(value.page / 1_000_000) !== Number(value.storageYear))) throw new Error('Invalid match history page storage year')
  assertNonNegativeInteger(value.seriesCount, 'match history page seriesCount')
  assertNonNegativeInteger(value.gameCount, 'match history page gameCount')
  assertArray(value.matches, 'match history page matches')
  value.matches.forEach((entry, index) => assertPublicMatchHistoryEntry(entry, `match history page matches[${index}]`))
  if (value.matches.length !== value.gameCount) throw new Error('Invalid public artifact: match history page gameCount must match matches length')
  if (new Set((value.matches as PublicMatchHistoryEntry[]).map((match) => match.seriesId)).size !== value.seriesCount) throw new Error('Invalid public artifact: match history page seriesCount must match distinct series')
  return value as PublicMatchHistoryPage
}

function assertMatchHistoryArtifactHeader(value: Record<string, unknown>, label: string) {
  assertSchemaVersion(value, label)
  assertArtifactMeta(value.artifactMeta, `${label} artifactMeta`)
  assertString(value.generatedAt, `${label} generatedAt`)
  assertString(value.modelVersion, `${label} modelVersion`)
  assertString(value.modelConfigHash, `${label} modelConfigHash`)
  assertSnapshotFilter(value.filter, `${label} filter`)
}

function assertPublicMatchHistorySeriesRef(value: unknown, label: string) {
  assertObject(value, label)
  for (const key of ['id', 'date', 'event', 'league'] as const) assertString(value[key], `${label} ${key}`)
  assertOptionalString(value.datetimeUtc, `${label} datetimeUtc`)
  if (value.startUtcDate !== undefined) assertDateString(value.startUtcDate, `${label} startUtcDate`)
  if (value.endUtcDate !== undefined) assertDateString(value.endUtcDate, `${label} endUtcDate`)
  if (value.storageYear !== undefined && (typeof value.storageYear !== 'string' || !/^\d{4}$/.test(value.storageYear))) throw new Error('Invalid match history storage year')
  assertNonNegativeInteger(value.page, `${label} page`)
  assertNonNegativeInteger(value.gameCount, `${label} gameCount`)
  for (const teamKey of ['teamA', 'teamB'] as const) {
    const team = value[teamKey]
    assertObject(team, `${label} ${teamKey}`)
    assertString(team.id, `${label} ${teamKey} id`)
    assertString(team.name, `${label} ${teamKey} name`)
    assertString(team.code, `${label} ${teamKey} code`)
  }
}

function assertPublicMatchHistoryEntry(value: unknown, label: string) {
  assertObject(value, label)
  for (const key of ['id', 'date', 'event', 'phase', 'league', 'seriesId', 'winnerId'] as const) assertString(value[key], `${label} ${key}`)
  assertStringValue(value.patch, `${label} patch`)
  assertOptionalString(value.datetimeUtc, `${label} datetimeUtc`)
  assertString(value.region, `${label} region`)
  assertNonNegativeInteger(value.bestOf, `${label} bestOf`)
  assertNonNegativeInteger(value.gameNumber, `${label} gameNumber`)
  assertEnum(value.seriesState, ['scheduled', 'ongoing', 'completed', 'unknown'], `${label} seriesState`)
  assertNonNegativeInteger(value.seriesWinsA, `${label} seriesWinsA`)
  assertNonNegativeInteger(value.seriesWinsB, `${label} seriesWinsB`)
  for (const teamKey of ['teamA', 'teamB'] as const) {
    const team = value[teamKey]
    assertObject(team, `${label} ${teamKey}`)
    assertString(team.id, `${label} ${teamKey} id`)
    assertString(team.name, `${label} ${teamKey} name`)
    assertString(team.code, `${label} ${teamKey} code`)
  }
  const teamA = value.teamA as PublicMatchHistoryTeam
  const teamB = value.teamB as PublicMatchHistoryTeam
  if (value.winnerId !== teamA.id && value.winnerId !== teamB.id) throw new Error(`Invalid public artifact: ${label} winnerId must identify a team`)
  if (value.picks !== undefined) {
    assertObject(value.picks, `${label} picks`)
    for (const teamKey of ['teamA', 'teamB'] as const) {
      const picks = value.picks[teamKey]
      assertArray(picks, `${label} picks ${teamKey}`)
      if (picks.length !== 5) throw new Error(`Invalid public artifact: ${label} picks ${teamKey} must list five roles`)
      picks.forEach((champion, index) => { if (champion !== null) assertString(champion, `${label} picks ${teamKey}[${index}]`) })
    }
  }
  assertObject(value.impact, `${label} impact`)
  assertEnum(value.impact.unit, ['held', 'series-applied'], `${label} impact unit`)
  assertOptionalNumber(value.impact.teamA, `${label} impact teamA`)
  assertOptionalNumber(value.impact.teamB, `${label} impact teamB`)
  assertOptionalNumber(value.impact.expectedTeamA, `${label} impact expectedTeamA`)
  assertOptionalNumber(value.impact.expectedTeamB, `${label} impact expectedTeamB`)
  if (value.impact.chanceSource !== undefined) assertEnum(value.impact.chanceSource, ['p1-pregame', 'p1-pregame-series'], `${label} impact chanceSource`)
  assertOptionalNumber(value.impact.eventWeight, `${label} impact eventWeight`)
  assertObject(value.source, `${label} source`)
  assertEnum(value.source.provider, ['oracles-elixir', 'leaguepedia-cargo', 'seed'], `${label} source provider`)
  for (const key of ['completeness', 'gameId', 'matchId', 'officialGameId', 'url'] as const) assertOptionalString(value.source[key], `${label} source ${key}`)
}

function assertPublicSnapshotIndexEntry(key: string, value: unknown): asserts value is PublicSnapshotIndexEntry {
  assertObject(value, `ranking manifest snapshotIndex ${key}`)
  assertSnapshotFilter(value.filter, `ranking manifest snapshotIndex ${key} filter`)
  if (value.checkpointPlayerCount !== undefined) {
    if (!value.filter.checkpoint) throw new Error('Checkpoint player count requires a checkpoint filter')
    assertNonNegativeInteger(value.checkpointPlayerCount, `ranking manifest snapshotIndex ${key} checkpointPlayerCount`)
  }
  if (snapshotKey(value.filter) !== key) {
    throw new Error(`Invalid public artifact: ranking manifest snapshotIndex key ${key} must match its filter`)
  }
  const url = value.url
  assertArtifactUrl(url, `ranking manifest snapshotIndex ${key} url`, '/data/scopes')
  if (isLocalDataUrl(url)) assertEqual(localDataUrlPath(url), snapshotShardUrlPathForKey(key), `ranking manifest snapshotIndex ${key} url`)
  assertNonNegativeInteger(value.matchCount, `ranking manifest snapshotIndex ${key} matchCount`)
  assertArray(value.sourceBreakdown, `ranking manifest snapshotIndex ${key} sourceBreakdown`)
  value.sourceBreakdown.forEach((source, index) => assertSnapshotSourceBreakdown(source, `ranking manifest snapshotIndex ${key} sourceBreakdown[${index}]`))
}

function assertSnapshotSourceBreakdown(value: unknown, label: string): asserts value is SnapshotSourceBreakdown {
  assertObject(value, label)
  assertString(value.provider, `${label} provider`)
  assertNonNegativeInteger(value.matchCount, `${label} matchCount`)
  assertStringArray(value.completeness, `${label} completeness`)
}

function assertPublicTeamStanding(value: unknown, label: string): asserts value is PublicTeamStanding {
  assertObject(value, label)
  assertString(value.teamId, `${label} teamId`)
  assertString(value.leagueId, `${label} leagueId`)
  assertString(value.team, `${label} team`)
  assertString(value.code, `${label} code`)
  assertString(value.region, `${label} region`)
  assertString(value.league, `${label} league`)
  assertEnum(value.rosterBasis, ['sourced', 'assumed-continuous', 'unknown'], `${label} rosterBasis`)
  assertOptionalNumber(value.rosterContinuity, `${label} rosterContinuity`)
  assertNumber(value.baseRating, `${label} baseRating`)
  assertNumber(value.leagueScore, `${label} leagueScore`)
  assertNumber(value.leagueAdjustment, `${label} leagueAdjustment`)
  assertNumber(value.leagueDelta, `${label} leagueDelta`)
  assertRatingComponents(value.ratingComponents, `${label} ratingComponents`)
  if (value.ratingUpdate !== undefined) assertRatingUpdate(value.ratingUpdate, `${label} ratingUpdate`)
  assertNumber(value.rating, `${label} rating`)
  assertOptionalNumber(value.predictiveRating, `${label} predictiveRating`)
  assertOptionalNumber(value.predictiveUncertainty, `${label} predictiveUncertainty`)
  assertNumber(value.previousRating, `${label} previousRating`)
  assertNumber(value.delta, `${label} delta`)
  assertNonNegativeInteger(value.rank, `${label} rank`)
  assertNonNegativeInteger(value.previousRank, `${label} previousRank`)
  assertNumber(value.movement, `${label} movement`)
  if (value.rollingMovement !== undefined) assertPublicTeamRollingMovement(value.rollingMovement, `${label} rollingMovement`)
  assertNonNegativeInteger(value.wins, `${label} wins`)
  assertNonNegativeInteger(value.losses, `${label} losses`)
  assertEnum(value.recordBasis, ['standing-record-from-ranking-model', 'grouped-match-record-from-scope-history'], `${label} recordBasis`)
  assertEnum(value.scoreFamily, ['power-index', 'deserved-standing'], `${label} scoreFamily`)
  assertNumber(value.confidence, `${label} confidence`)
  assertNumber(value.uncertainty, `${label} uncertainty`)
  assertStringArray(value.form, `${label} form`)
  assertEnum(value.strongestFactor, ['context', 'recency', 'execution', 'opponent', 'league'], `${label} strongestFactor`)
  assertTeamEligibility(value.eligibility, `${label} eligibility`)
  assertFactorBreakdown(value.factors, `${label} factors`)
  assertStringArray(value.recentEvents, `${label} recentEvents`)
  if (value.tournamentAppearances !== undefined) {
    assertArray(value.tournamentAppearances, `${label} tournamentAppearances`)
    value.tournamentAppearances.forEach((appearance, index) => assertPublicTournamentAppearance(appearance, `${label} tournamentAppearances[${index}]`))
  }
  assertArray(value.recentMatches, `${label} recentMatches`)
  value.recentMatches.forEach((match, index) => assertPublicRecentMatch(match, `${label} recentMatches[${index}]`))
  if (value.deservedStanding !== undefined) assertPublicDeservedStanding(value.deservedStanding, `${label} deservedStanding`)
}

function assertPublicRollingWindow(value: unknown, label: string, shard: Record<string, unknown>): asserts value is PublicRollingWindow {
  assertObject(value, label)
  assertEqual(value.kind, 'rolling-power-movement', `${label} kind`)
  assertEqual(value.days, 30, `${label} days`)
  assertDateString(value.startDate, `${label} startDate`)
  assertDateString(value.endDate, `${label} endDate`)
  if (value.startDate >= value.endDate) throw new Error(`Invalid public artifact: ${label} startDate must precede endDate`)
  assertString(value.modelVersion, `${label} modelVersion`)
  assertString(value.modelConfigHash, `${label} modelConfigHash`)
  assertEqual(value.modelVersion, shard.modelVersion, `${label} modelVersion`)
  assertEqual(value.modelConfigHash, shard.modelConfigHash, `${label} modelConfigHash`)
}

function assertPublicTeamRollingMovement(value: unknown, label: string): asserts value is PublicTeamRollingMovement {
  assertObject(value, label)
  assertEnum(value.status, ['active', 'inactive', 'missing-baseline'], `${label} status`)
  assertNumber(value.currentRating, `${label} currentRating`)
  assertNonNegativeInteger(value.currentRank, `${label} currentRank`)
  assertNonNegativeInteger(value.scoredSeries, `${label} scoredSeries`)
  assertArray(value.rankPoints, `${label} rankPoints`)
  value.rankPoints.forEach((point, index) => {
    assertArray(point, `${label} rankPoints[${index}]`)
    if (point.length !== 2) throw new Error(`Invalid public artifact: ${label} rankPoints[${index}] must contain date and rank`)
    assertDateString(point[0], `${label} rankPoints[${index}] date`)
    assertNonNegativeInteger(point[1], `${label} rankPoints[${index}] rank`)
  })
  if (value.biggestUpsetWin !== undefined) assertPublicRollingUpsetWin(value.biggestUpsetWin, `${label} biggestUpsetWin`)
  if (value.status === 'missing-baseline') {
    if (value.baselineRating !== undefined || value.ratingDelta !== undefined || value.baselineRank !== undefined || value.rankMovement !== undefined) {
      throw new Error(`Invalid public artifact: ${label} missing baseline must not publish baseline deltas`)
    }
    return
  }
  assertNumber(value.baselineRating, `${label} baselineRating`)
  assertNumber(value.ratingDelta, `${label} ratingDelta`)
  assertNonNegativeInteger(value.baselineRank, `${label} baselineRank`)
  assertNumber(value.rankMovement, `${label} rankMovement`)
  if (value.ratingDelta !== value.currentRating - value.baselineRating) throw new Error(`Invalid public artifact: ${label} ratingDelta mismatch`)
  if (value.rankMovement !== value.baselineRank - value.currentRank) throw new Error(`Invalid public artifact: ${label} rankMovement mismatch`)
  if (value.status === 'inactive' && value.scoredSeries !== 0) throw new Error(`Invalid public artifact: ${label} inactive status requires zero scored series`)
  if (value.status === 'active' && value.scoredSeries === 0) throw new Error(`Invalid public artifact: ${label} active status requires scored series`)
}

function assertPublicRollingUpsetWin(value: unknown, label: string): asserts value is PublicRollingUpsetWin {
  assertObject(value, label)
  if (value.gameNumber !== undefined) assertNonNegativeInteger(value.gameNumber, `${label} gameNumber`)
  assertDateString(value.date, `${label} date`)
  assertString(value.event, `${label} event`)
  assertString(value.opponent, `${label} opponent`)
  if (value.chanceSource !== undefined) assertEnum(value.chanceSource, ['p1-pregame', 'p1-pregame-series'], `${label} chanceSource`)
  assertNumber(value.expectedWinProbability, `${label} expectedWinProbability`)
  if (value.expectedWinProbability < 0 || value.expectedWinProbability > 1) {
    throw new Error(`Invalid public artifact: ${label} expectedWinProbability must be between 0 and 1`)
  }
  assertNumber(value.ratingDelta, `${label} ratingDelta`)
}

function assertLeagueStrength(value: unknown, label: string): asserts value is LeagueStrength {
  assertObject(value, label)
  assertString(value.league, `${label} league`)
  assertString(value.region, `${label} region`)
  assertEnum(value.tier, ['tier-one', 'tier-two', 'tier-three', 'emerging', 'unknown'], `${label} tier`)
  assertNumber(value.priorScore, `${label} priorScore`)
  assertNumber(value.rawScore, `${label} rawScore`)
  assertNumber(value.connectivity, `${label} connectivity`)
  assertNumber(value.score, `${label} score`)
  assertNumber(value.adjustment, `${label} adjustment`)
  assertNumber(value.delta, `${label} delta`)
  assertNonNegativeNumber(value.wins, `${label} wins`)
  assertNonNegativeNumber(value.losses, `${label} losses`)
  assertOptionalNumber(value.expectedWins, `${label} expectedWins`)
  assertOptionalNumber(value.winsOverExpected, `${label} winsOverExpected`)
  assertOptionalNumber(value.opponentAdjustedWinRate, `${label} opponentAdjustedWinRate`)
  assertOptionalNumber(value.averageOpponentRating, `${label} averageOpponentRating`)
  assertNonNegativeInteger(value.internationalMatches, `${label} internationalMatches`)
  assertStringArray(value.form, `${label} form`)
  assertOptionalString(value.lastEvent, `${label} lastEvent`)
  assertOptionalString(value.lastUpdated, `${label} lastUpdated`)
}

function assertRatingComponents(value: unknown, label: string): asserts value is RatingComponents {
  assertObject(value, label)
  assertNumber(value.leagueAnchor, `${label} leagueAnchor`)
  assertNumber(value.teamStableOffset, `${label} teamStableOffset`)
  assertNumber(value.rosterPriorOffset, `${label} rosterPriorOffset`)
  assertNumber(value.momentum, `${label} momentum`)
  assertNumber(value.contextAdjustment, `${label} contextAdjustment`)
  assertNumber(value.uncertainty, `${label} uncertainty`)
}

function assertRatingUpdate(value: unknown, label: string): asserts value is Partial<RatingUpdateLedger> {
  assertObject(value, label)
  for (const key of [
    'teamStableDelta',
    'leagueGameDelta',
    'leaguePlacementDelta',
    'momentumDelta',
    'rosterPriorDelta',
    'uncertaintyDelta',
    'sideAdjustment',
    'patchAdjustment',
    'resultEvidence',
    'baseTeamStableDelta',
    'baseTeamFormDelta',
    'baseLeagueDelta',
    'uncertaintyMultiplier',
    'rosterVolatilityMultiplier',
    'stableTransferWeight',
    'neutralResultResidual',
    'seriesStrengthSignal',
    'teamStableShare',
    'teamFormShare',
    'playerSignalShare',
    'lineupSignalShare',
    'leagueSignalShare',
    'directRegionSignalShare',
    'playerSignalDelta',
    'lineupSignalDelta',
    'directRegionSignalDelta',
  ]) {
    assertOptionalNumber(value[key], `${label} ${key}`)
  }
  assertOptionalString(value.ratingTarget, `${label} ratingTarget`)
  assertOptionalString(value.updateUnit, `${label} updateUnit`)
  if (value.unavailableChannels !== undefined) assertStringArray(value.unavailableChannels, `${label} unavailableChannels`)
}

function assertTeamEligibility(value: unknown, label: string): asserts value is PublicTeamStanding['eligibility'] {
  assertObject(value, label)
  assertBoolean(value.eligible, `${label} eligible`)
  assertStringArray(value.reasons, `${label} reasons`)
  assertOptionalNonNegativeInteger(value.totalGames, `${label} totalGames`)
  assertOptionalNonNegativeInteger(value.minTotalGames, `${label} minTotalGames`)
  assertOptionalNonNegativeInteger(value.currentWindowGames, `${label} currentWindowGames`)
  assertOptionalNonNegativeInteger(value.minCurrentWindowGames, `${label} minCurrentWindowGames`)
  assertOptionalNonNegativeInteger(value.windowDays, `${label} windowDays`)
  assertOptionalNonNegativeInteger(value.daysSinceLastMatch, `${label} daysSinceLastMatch`)
  assertOptionalString(value.lastPlayed, `${label} lastPlayed`)
}

function assertFactorBreakdown(value: unknown, label: string): asserts value is FactorBreakdown {
  assertObject(value, label)
  assertNumber(value.context, `${label} context`)
  assertNumber(value.recency, `${label} recency`)
  assertNumber(value.execution, `${label} execution`)
  assertNumber(value.opponent, `${label} opponent`)
  assertNumber(value.league, `${label} league`)
}

function assertPublicTournamentAppearance(value: unknown, label: string): asserts value is PublicTournamentAppearance {
  assertObject(value, label)
  assertEnum(value.family, ['first-stand', 'msi', 'worlds', 'ewc'], `${label} family`)
  assertString(value.event, `${label} event`)
  assertDateString(value.lastDate, `${label} lastDate`)
  assertNonNegativeInteger(value.matchCount, `${label} matchCount`)
}

function assertPublicRecentMatch(value: unknown, label: string): asserts value is PublicRecentMatch {
  assertObject(value, label)
  if (value.gameNumber !== undefined) assertNonNegativeInteger(value.gameNumber, `${label} gameNumber`)
  assertDateString(value.date, `${label} date`)
  assertString(value.event, `${label} event`)
  assertString(value.opponent, `${label} opponent`)
  assertEnum(value.result, ['W', 'L', 'T'], `${label} result`)
  assertNumber(value.rating, `${label} rating`)
  assertNumber(value.delta, `${label} delta`)
  if (value.chanceSource !== undefined) assertEnum(value.chanceSource, ['p1-pregame', 'p1-pregame-series'], `${label} chanceSource`)
  assertOptionalNumber(value.expectedWinProbability, `${label} expectedWinProbability`)
  assertOptionalNumber(value.matchImpact, `${label} matchImpact`)
  if (typeof value.expectedWinProbability === 'number' && (value.expectedWinProbability < 0 || value.expectedWinProbability > 1)) {
    throw new Error(`Invalid public artifact: ${label} expectedWinProbability must be between 0 and 1`)
  }
  assertOptionalNonNegativeInteger(value.wins, `${label} wins`)
  assertOptionalNonNegativeInteger(value.losses, `${label} losses`)
  assertOptionalNonNegativeInteger(value.games, `${label} games`)
  assertOptionalNonNegativeInteger(value.bestOf, `${label} bestOf`)
  assertOptionalString(value.seriesId, `${label} seriesId`)
  assertOptionalEnum(value.formatBasis, ['official', 'provider', 'score-inferred', 'fallback'], `${label} formatBasis`)
  assertOptionalEnum(value.formatConfidence, ['high', 'medium', 'low'], `${label} formatConfidence`)
}

function assertPublicDeservedStanding(value: unknown, label: string): asserts value is PublicDeservedStandingComparison {
  assertObject(value, label)
  assertEnum(value.leaderboard, ['main-deserved-standings', 'conservative-deserved-standings', 'predictive-power'], `${label} leaderboard`)
  assertNonNegativeInteger(value.rank, `${label} rank`)
  assertNumber(value.score, `${label} score`)
  assertNumber(value.rankDeltaFromPower, `${label} rankDeltaFromPower`)
  assertNumber(value.scoreDeltaFromPower, `${label} scoreDeltaFromPower`)
  assertString(value.eligibility, `${label} eligibility`)
  assertNumber(value.rosterValidity, `${label} rosterValidity`)
  assertNumber(value.winsAboveExpectation, `${label} winsAboveExpectation`)
  assertNumber(value.gameDifferentialAboveExpectation, `${label} gameDifferentialAboveExpectation`)
  assertNumber(value.resumePoints, `${label} resumePoints`)
  assertNumber(value.scheduleStrengthPoints, `${label} scheduleStrengthPoints`)
  assertNumber(value.stagePoints, `${label} stagePoints`)
  assertNumber(value.incomingPlayerBridgeCredit, `${label} incomingPlayerBridgeCredit`)
}

function assertDataSourceInfo(value: unknown, label: string): asserts value is DataSourceInfo {
  assertObject(value, label)
  assertString(value.name, `${label} name`)
  assertEnum(value.kind, ['match-data', 'game-stats', 'official-reference', 'static-metadata', 'experimental-api', 'seed'], `${label} kind`)
  assertString(value.description, `${label} description`)
  assertEnum(value.status, ['active', 'planned', 'reference-only'], `${label} status`)
  assertOptionalString(value.url, `${label} url`)
  assertOptionalString(value.retrievedAt, `${label} retrievedAt`)
  assertOptionalString(value.coverageStart, `${label} coverageStart`)
  assertOptionalString(value.coverageEnd, `${label} coverageEnd`)
  assertOptionalNonNegativeInteger(value.rowCount, `${label} rowCount`)
  if (value.warnings !== undefined) {
    assertArray(value.warnings, `${label} warnings`)
    value.warnings.forEach((warning, index) => assertDataSourceWarning(warning, `${label} warnings[${index}]`))
  }
  if (value.refreshReceipt !== undefined) {
    assertObject(value.refreshReceipt, `${label} refreshReceipt`)
    assertOptionalString(value.refreshReceipt.requestedStart, `${label} refreshReceipt requestedStart`)
    assertOptionalString(value.refreshReceipt.requestedEnd, `${label} refreshReceipt requestedEnd`)
    assertOptionalString(value.refreshReceipt.attemptedAt, `${label} refreshReceipt attemptedAt`)
    assertString(value.refreshReceipt.status, `${label} refreshReceipt status`)
    assertNonNegativeInteger(value.refreshReceipt.downloadedCount, `${label} refreshReceipt downloadedCount`)
    assertNonNegativeInteger(value.refreshReceipt.reusedCount, `${label} refreshReceipt reusedCount`)
    assertNonNegativeInteger(value.refreshReceipt.failedCount, `${label} refreshReceipt failedCount`)
  }
}

function assertDataSourceWarning(value: unknown, label: string) {
  assertObject(value, label)
  assertEnum(value.kind, ['freshness', 'rate-limit', 'download', 'coverage', 'source-policy'], `${label} kind`)
  assertEnum(value.severity, ['info', 'warning', 'error'], `${label} severity`)
  assertString(value.message, `${label} message`)
  assertOptionalString(value.observedAt, `${label} observedAt`)
}

function assertTeamHistoryIndexEntry(key: string, value: unknown): asserts value is PublicTeamHistoryIndexEntry {
  assertObject(value, `team history index scopeIndex ${key}`)
  assertSnapshotFilter(value.filter, `team history index scopeIndex ${key} filter`)
  if (snapshotKey(value.filter) !== key) {
    throw new Error(`Invalid public artifact: team history index scopeIndex key ${key} must match its filter`)
  }
  const url = value.url
  assertArtifactUrl(url, `team history index scopeIndex ${key} url`, '/data/history')
  if (isLocalDataUrl(url)) assertEqual(localDataUrlPath(url), teamHistoryShardUrlPathForKey(key), `team history index scopeIndex ${key} url`)
  assertNonNegativeInteger(value.teamCount, `team history index scopeIndex ${key} teamCount`)
  assertNonNegativeInteger(value.pointCount, `team history index scopeIndex ${key} pointCount`)
}

function assertTournamentMovementIndexEntry(value: unknown, label: string): asserts value is PublicTournamentMovementIndexEntry {
  assertObject(value, label)
  assertTournamentIdentity(value, label)
  assertDateString(value.startDate, `${label} startDate`)
  assertDateString(value.boundaryDate, `${label} boundaryDate`)
  assertDateString(value.ratedThroughDate, `${label} ratedThroughDate`)
  if (value.scheduledEndDate !== undefined) assertDateString(value.scheduledEndDate, `${label} scheduledEndDate`)
  assertBoolean(value.dataLag, `${label} dataLag`)
  assertNonNegativeInteger(value.participantCount, `${label} participantCount`)
  assertArtifactUrl(value.url, `${label} url`, '/data/history/tournament-moves')
  if (isLocalDataUrl(value.url)) {
    assertEqual(localDataUrlPath(value.url), tournamentMovementShardUrlPathForId(value.id as TournamentInstanceId), `${label} url`)
  }
}

function assertTournamentIdentity(value: Record<string, unknown>, label: string) {
  assertString(value.id, `${label} id`)
  if (!/^(?:first-stand|msi|worlds|ewc):20\d{2}$/.test(value.id)) {
    throw new Error(`Invalid public artifact: ${label} id must be a family:season identifier`)
  }
  assertEnum(value.family, ['first-stand', 'msi', 'worlds', 'ewc'], `${label} family`)
  assertString(value.season, `${label} season`)
  assertString(value.label, `${label} label`)
  assertEnum(value.status, ['ongoing', 'completed', 'unknown'], `${label} status`)
  if (value.id !== `${value.family}:${value.season}`) {
    throw new Error(`Invalid public artifact: ${label} id must match family and season`)
  }
}

function assertTournamentMovementTeam(value: unknown, label: string): asserts value is PublicTournamentMovementTeam {
  assertObject(value, label)
  assertString(value.teamId, `${label} teamId`)
  assertString(value.team, `${label} team`)
  assertString(value.code, `${label} code`)
  assertBoolean(value.eligible, `${label} eligible`)
  assertStringArray(value.eligibilityReasons, `${label} eligibilityReasons`)
  assertNonNegativeInteger(value.startRank, `${label} startRank`)
  assertNonNegativeInteger(value.endRank, `${label} endRank`)
  assertNumber(value.rankMovement, `${label} rankMovement`)
  assertNumber(value.startRating, `${label} startRating`)
  assertNumber(value.endRating, `${label} endRating`)
  assertNumber(value.ratingDelta, `${label} ratingDelta`)
  assertArray(value.points, `${label} points`)
  value.points.forEach((point, index) => assertHistoryPoint(point, `${label} points[${index}]`, assertTeamHistoryPointContext))
  if (value.points.length < 2) throw new Error(`Invalid public artifact: ${label} must include start and endpoint boundaries`)
  const points = value.points as PublicTeamHistoryPoint[]
  const startKind = points[0]?.[3]?.kind
  const endKind = points.at(-1)?.[3]?.kind
  if (startKind !== 'tournament-start') throw new Error(`Invalid public artifact: ${label} must start with a tournament-start boundary`)
  if (!['tournament-end', 'tournament-today', 'tournament-latest-data'].includes(endKind ?? '')) {
    throw new Error(`Invalid public artifact: ${label} must end with a tournament boundary`)
  }
}

function assertTeamEntity(value: unknown, label: string): asserts value is PublicTeamEntity {
  assertObject(value, label)
  assertString(value.teamId, `${label} teamId`)
  assertString(value.name, `${label} name`)
  assertString(value.code, `${label} code`)
  assertString(value.region, `${label} region`)
  assertString(value.league, `${label} league`)
  assertString(value.leagueId, `${label} leagueId`)
  if (value.providerAliases !== undefined) {
    assertObject(value.providerAliases, `${label} providerAliases`)
    for (const [provider, aliases] of Object.entries(value.providerAliases)) {
      assertEnum(provider, ['oracles-elixir', 'leaguepedia-cargo', 'manual'], `${label} providerAliases provider`)
      assertStringArray(aliases, `${label} providerAliases ${provider}`)
    }
  }
  if (value.lineage !== undefined) {
    assertObject(value.lineage, `${label} lineage`)
    assertEqual(value.lineage.status, 'unresolved', `${label} lineage status`)
    assertStringArray(value.lineage.relatedTeamNames, `${label} lineage relatedTeamNames`)
    assertString(value.lineage.note, `${label} lineage note`)
  }
}

function assertRegionHistoryScope(key: string, value: unknown): asserts value is PublicRegionHistoryScope {
  assertObject(value, `region history scopes ${key}`)
  assertSnapshotFilter(value.filter, `region history scopes ${key} filter`)
  if (snapshotKey(value.filter) !== key) {
    throw new Error(`Invalid public artifact: region history scopes key ${key} must match its filter`)
  }
  assertNonNegativeInteger(value.regionCount, `region history scopes ${key} regionCount`)
  assertNonNegativeInteger(value.pointCount, `region history scopes ${key} pointCount`)
  assertObject(value.metricDefinitions, `region history scopes ${key} metricDefinitions`)
  assertString(value.metricDefinitions.leagueStrength, `region history scopes ${key} metricDefinitions leagueStrength`)
  assertString(value.metricDefinitions.regionPower, `region history scopes ${key} metricDefinitions regionPower`)
  const leagueStrengthCounts = assertRegionHistorySeriesRecord(value.leagueStrengthSeries, `region history scopes ${key} leagueStrengthSeries`)
  const regionPowerCounts = assertRegionHistorySeriesRecord(value.regionPowerSeries, `region history scopes ${key} regionPowerSeries`)
  if (regionPowerCounts.seriesCount !== value.regionCount) {
    throw new Error(`Invalid public artifact: region history scopes ${key} regionCount must match region power series count`)
  }
  if (leagueStrengthCounts.pointCount + regionPowerCounts.pointCount !== value.pointCount) {
    throw new Error(`Invalid public artifact: region history scopes ${key} pointCount must match both metric series points`)
  }
}

function assertTeamHistorySeriesRecord(value: unknown, label: string) {
  assertObject(value, label)
  let pointCount = 0
  for (const [key, series] of Object.entries(value)) {
    assertTeamHistorySeries(series, `${label} ${key}`)
    pointCount += series.points.length
  }
  return { seriesCount: Object.keys(value).length, pointCount }
}

function assertTeamHistorySeries(value: unknown, label: string): asserts value is PublicTeamHistorySeries {
  assertObject(value, label)
  assertString(value.team, `${label} team`)
  assertOptionalString(value.code, `${label} code`)
  assertOptionalString(value.region, `${label} region`)
  assertArray(value.points, `${label} points`)
  for (const [index, point] of value.points.entries()) {
    assertHistoryPoint(point, `${label} points[${index}]`, assertTeamHistoryPointContext)
  }
  assertObject(value.currentStanding, `${label} currentStanding`)
  assertString(value.currentStanding.asOf, `${label} currentStanding asOf`)
  assertNumber(value.currentStanding.rating, `${label} currentStanding rating`)
  assertNonNegativeInteger(value.currentStanding.rank, `${label} currentStanding rank`)
  assertNumber(value.currentStanding.lastMatchRating, `${label} currentStanding lastMatchRating`)
  assertNumber(value.currentStanding.adjustment, `${label} currentStanding adjustment`)
  if (value.currentStanding.model !== undefined) {
    assertTeamHistoryModelContext(value.currentStanding.model, `${label} currentStanding model`)
  }
}

function assertRegionHistorySeriesRecord(value: unknown, label: string) {
  assertObject(value, label)
  let pointCount = 0
  for (const [key, series] of Object.entries(value)) {
    assertRegionHistorySeries(series, `${label} ${key}`)
    pointCount += series.points.length
  }
  return { seriesCount: Object.keys(value).length, pointCount }
}

function assertRegionHistorySeries(value: unknown, label: string): asserts value is PublicRegionHistorySeries {
  assertObject(value, label)
  assertString(value.region, `${label} region`)
  assertArray(value.points, `${label} points`)
  for (const [index, point] of value.points.entries()) {
    assertHistoryPoint(point, `${label} points[${index}]`, assertRegionHistoryPointContext)
  }
}

function assertHistoryPoint(
  value: unknown,
  label: string,
  assertContext: (value: Record<string, unknown>, label: string) => void,
) {
  assertArray(value, label)
  if (value.length < 3 || value.length > 4) {
    throw new Error(`Invalid public artifact: ${label} must be a [date, score, rank, context?] tuple`)
  }
  assertDateString(value[0], `${label} date`)
  assertNumber(value[1], `${label} score`)
  assertNonNegativeInteger(value[2], `${label} rank`)
  if (value[3] !== undefined) {
    assertObject(value[3], `${label} context`)
    assertContext(value[3], `${label} context`)
  }
}

function assertTeamHistoryPointContext(value: Record<string, unknown>, label: string) {
  if (value.gameNumber !== undefined) assertNonNegativeInteger(value.gameNumber, `${label} gameNumber`)
  assertOptionalEnum(value.kind, ['match', 'tournament-start', 'tournament-end', 'tournament-today', 'tournament-latest-data'], `${label} kind`)
  assertOptionalString(value.event, `${label} event`)
  assertOptionalString(value.opponent, `${label} opponent`)
  assertOptionalNumber(value.delta, `${label} delta`)
  assertOptionalString(value.tier, `${label} tier`)
  assertOptionalEnum(value.result, ['W', 'L', 'T'], `${label} result`)
  assertOptionalNonNegativeInteger(value.wins, `${label} wins`)
  assertOptionalNonNegativeInteger(value.losses, `${label} losses`)
  assertOptionalNonNegativeInteger(value.games, `${label} games`)
  assertOptionalNonNegativeInteger(value.bestOf, `${label} bestOf`)
  assertOptionalString(value.seriesId, `${label} seriesId`)
  assertOptionalEnum(value.formatBasis, ['official', 'provider', 'score-inferred', 'fallback'], `${label} formatBasis`)
  assertOptionalEnum(value.formatConfidence, ['high', 'medium', 'low'], `${label} formatConfidence`)
  assertOptionalEnum(value.seriesState, ['scheduled', 'ongoing', 'completed', 'unknown'], `${label} seriesState`)
  assertOptionalString(value.sourceProvider, `${label} sourceProvider`)
  assertOptionalString(value.sourceGameId, `${label} sourceGameId`)
  assertOptionalString(value.sourceMatchId, `${label} sourceMatchId`)
  assertOptionalString(value.officialEventId, `${label} officialEventId`)
  assertOptionalString(value.officialMatchId, `${label} officialMatchId`)
  assertOptionalString(value.officialGameId, `${label} officialGameId`)
  assertOptionalString(value.sourceFileName, `${label} sourceFileName`)
  assertOptionalString(value.sourceUrl, `${label} sourceUrl`)
  if (value.sourceGameIds !== undefined) assertStringArray(value.sourceGameIds, `${label} sourceGameIds`)
  if (value.model !== undefined) assertTeamHistoryModelContext(value.model, `${label} model`)
}

function assertTeamHistoryModelContext(value: unknown, label: string) {
  assertObject(value, label)
  if (value.chanceSource !== undefined) assertEnum(value.chanceSource, ['p1-pregame', 'p1-pregame-series'], `${label} chanceSource`)
  assertOptionalNumber(value.e, `${label} e`)
  assertOptionalNumber(value.r, `${label} r`)
  assertOptionalNumber(value.v, `${label} v`)
  assertOptionalNumber(value.s, `${label} s`)
  assertOptionalNumber(value.w, `${label} w`)
  if (value.a !== undefined) {
    assertArray(value.a, `${label} a`)
    for (const [index, entry] of value.a.entries()) {
      assertArray(entry, `${label} a[${index}]`)
      if (entry.length !== 2) {
        throw new Error(`Invalid public artifact: ${label} a[${index}] must be a [key, value] tuple`)
      }
      assertEnum(entry[0], ['s', 'l', 'p', 'f', 'r', 'u'], `${label} a[${index}] key`)
      assertNumber(entry[1], `${label} a[${index}] value`)
    }
  }
  if (value.c !== undefined) {
    assertArray(value.c, `${label} c`)
    if (value.c.length !== 5) {
      throw new Error(`Invalid public artifact: ${label} c must be a five-number component tuple`)
    }
    for (const [index, entry] of value.c.entries()) {
      assertNumber(entry, `${label} c[${index}]`)
    }
  }
}

function assertRegionHistoryPointContext(value: Record<string, unknown>, label: string) {
  assertOptionalString(value.event, `${label} event`)
  assertOptionalString(value.tier, `${label} tier`)
  if (value.leagues !== undefined) assertStringArray(value.leagues, `${label} leagues`)
  if (value.opponentRegions !== undefined) assertStringArray(value.opponentRegions, `${label} opponentRegions`)
  assertOptionalNonNegativeInteger(value.wins, `${label} wins`)
  assertOptionalNonNegativeInteger(value.losses, `${label} losses`)
  assertOptionalNumber(value.winsOverExpected, `${label} winsOverExpected`)
  assertOptionalNumber(value.opponentAdjustedWinRate, `${label} opponentAdjustedWinRate`)
  assertOptionalEnum(value.source, ['league-strength-history', 'region-power-history'], `${label} source`)
  if (value.contributingTeams !== undefined) assertStringArray(value.contributingTeams, `${label} contributingTeams`)
}

function assertCurrentLineup(value: unknown, label: string) {
  assertObject(value, label)
  assertString(value.team, `${label} team`)
  assertString(value.teamId, `${label} teamId`)
  assertOptionalString(value.teamCode, `${label} teamCode`)
  assertString(value.observedAt, `${label} observedAt`)
  assertOptionalString(value.observedEvent, `${label} observedEvent`)
  assertOptionalNumber(value.freshnessDays, `${label} freshnessDays`)
  assertString(value.sourceProvider, `${label} sourceProvider`)
  if (value.claim !== undefined) assertEnum(value.claim, ['last-observed'], `${label} claim`)
  if (value.evidenceBasis !== undefined) assertEnum(value.evidenceBasis, ['scored-series', 'official-announcement', 'official-schedule'], `${label} evidenceBasis`)
  assertEnum(value.completeness, ['complete-five-role', 'partial'], `${label} completeness`)
  assertStringArray(value.coveredRoles, `${label} coveredRoles`)
  assertStringArray(value.missingRoles, `${label} missingRoles`)
  assertArray(value.starters, `${label} starters`)
  assertArray(value.substitutes, `${label} substitutes`)
  for (const [index, player] of [...value.starters, ...value.substitutes].entries()) {
    assertObject(player, `${label} players[${index}]`)
    assertString(player.playerId, `${label} players[${index}] playerId`)
    assertString(player.name, `${label} players[${index}] name`)
    assertString(player.role, `${label} players[${index}] role`)
    assertOptionalNumber(player.rating, `${label} players[${index}] rating`)
    assertOptionalString(player.latestObservedAt, `${label} players[${index}] latestObservedAt`)
  }
}

function assertSnapshotFilter(value: unknown, label: string): asserts value is SnapshotFilter {
  assertObject(value, label)
  assertString(value.season, `${label} season`)
  assertString(value.event, `${label} event`)
  assertString(value.region, `${label} region`)
  assertOptionalString(value.checkpoint, `${label} checkpoint`)
}

function assertCheckpointOptions(value: unknown, label: string): asserts value is Record<string, SnapshotCheckpointOption[]> {
  assertObject(value, label)
  for (const [season, entries] of Object.entries(value)) {
    assertArray(entries, `${label} ${season}`)
    entries.forEach((entry, index) => assertCheckpointOption(entry, `${label} ${season}[${index}]`))
  }
}

function assertCheckpointOption(value: unknown, label: string): asserts value is SnapshotCheckpointOption {
  assertObject(value, label)
  assertString(value.id, `${label} id`)
  assertString(value.season, `${label} season`)
  assertString(value.label, `${label} label`)
  assertString(value.startDate, `${label} startDate`)
  assertString(value.endDate, `${label} endDate`)
  assertString(value.boundaryEvent, `${label} boundaryEvent`)
  assertOptionalString(value.previousEndDate, `${label} previousEndDate`)
  if (value.ongoing !== undefined) assertBoolean(value.ongoing, `${label} ongoing`)
  assertString(value.description, `${label} description`)
}

function assertSchemaVersion(value: Record<string, unknown>, label: string) {
  assertEqual(value.schemaVersion, PUBLIC_ARTIFACT_SCHEMA_VERSION, `${label} schemaVersion`)
}

function assertArtifactMeta(value: unknown, label: string): asserts value is ArtifactMeta {
  assertObject(value, label)
  assertEqual(value.schemaVersion, PUBLIC_ARTIFACT_SCHEMA_VERSION, `${label} schemaVersion`)
  assertString(value.runId, `${label} runId`)
  assertString(value.generatedAt, `${label} generatedAt`)
  assertString(value.modelVersion, `${label} modelVersion`)
  assertString(value.modelConfigHash, `${label} modelConfigHash`)
}

function assertOptionalDataUrlPath(value: unknown, label: string, basePath = '/data') {
  if (value === undefined) return
  assertArtifactUrl(value, label, basePath)
}

function assertArtifactUrl(value: unknown, label: string, basePath = '/data'): asserts value is string {
  assertString(value, label)
  if (isLocalDataUrl(value)) {
    assertDataUrlPath(value, label, basePath)
    return
  }
  assertHttpsArtifactUrl(value, label)
}

function assertDataUrlPath(value: unknown, label: string, basePath = '/data'): asserts value is string {
  assertString(value, label)
  assertCleanLocalDataUrl(value, label)
  const path = localDataUrlPath(value)
  const normalizedBase = basePath.replace(/\/$/, '')
  if (!path.startsWith(`${normalizedBase}/`)) {
    throw new Error(`Invalid public artifact: ${label} must be rooted under ${normalizedBase}/`)
  }
  assertCleanUrlPath(path, label)
  const segments = path.split('/')
  assertCleanPathSegments(segments, label)
}

function assertHttpsArtifactUrl(value: string, label: string) {
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new Error(`Invalid public artifact: ${label} must be a /data path or https URL`)
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new Error(`Invalid public artifact: ${label} must be a clean https URL`)
  }
  if (parsed.search || parsed.hash) {
    throw new Error(`Invalid public artifact: ${label} must be a clean URL path`)
  }
  assertCleanUrlPath(value, label)
  assertCleanPathSegments(parsed.pathname.split('/'), label)
}

function assertCleanUrlPath(value: string, label: string) {
  if (value.includes('\\') || value.includes('?') || value.includes('#') || hasControlCharacter(value)) {
    throw new Error(`Invalid public artifact: ${label} must be a clean URL path`)
  }
}

function assertCleanPathSegments(segments: string[], label: string) {
  if (segments.some((segment, index) => index > 0 && segment.length === 0)) {
    throw new Error(`Invalid public artifact: ${label} must not contain empty path segments`)
  }
  for (const segment of segments.slice(1)) {
    let decoded: string
    try {
      decoded = decodeURIComponent(segment)
    } catch {
      throw new Error(`Invalid public artifact: ${label} must use valid percent encoding`)
    }
    if (decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')) {
      throw new Error(`Invalid public artifact: ${label} must not contain traversal or encoded path separators`)
    }
  }
}

function isLocalDataUrl(value: string) {
  return value.startsWith('/data/')
}

function localDataUrlPath(value: string) {
  return value.split('?', 1)[0]
}

function assertCleanLocalDataUrl(value: string, label: string) {
  if (value.includes('#') || hasControlCharacter(value)) {
    throw new Error(`Invalid public artifact: ${label} must be a clean URL path`)
  }
  const queryStart = value.indexOf('?')
  if (queryStart === -1) return

  const search = value.slice(queryStart + 1)
  const params = new URLSearchParams(search)
  const entries = Array.from(params.entries())
  const version = entries[0]?.[1]
  if (entries.length !== 1 || entries[0][0] !== 'v' || !version || !/^[A-Za-z0-9._~-]+$/.test(version)) {
    throw new Error(`Invalid public artifact: ${label} may only include a non-empty v query parameter`)
  }
}

function hasControlCharacter(value: string) {
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) <= 0x1f) return true
  }
  return false
}

function assertRegionStrength(value: unknown, label: string): asserts value is RegionStrength {
  assertObject(value, label)
  assertString(value.region, `${label} region`)
  assertNumber(value.rank, `${label} rank`)
  assertNumber(value.score, `${label} score`)
  if (value.deservedStanding !== undefined) assertRegionDeservedStanding(value.deservedStanding, `${label} deservedStanding`)
  assertNumber(value.topTeamRating, `${label} topTeamRating`)
  assertNumber(value.topThreeTeamRating, `${label} topThreeTeamRating`)
  assertNumber(value.totalTeamRating, `${label} totalTeamRating`)
  assertNonNegativeInteger(value.teamCount, `${label} teamCount`)
  assertNonNegativeInteger(value.ecosystemTeamCount, `${label} ecosystemTeamCount`)
  assertNonNegativeInteger(value.leagueCount, `${label} leagueCount`)
  assertNonNegativeInteger(value.ecosystemLeagueCount, `${label} ecosystemLeagueCount`)
  assertStringArray(value.flagshipLeagues, `${label} flagshipLeagues`)
  assertNumber(value.connectivity, `${label} connectivity`)
  assertNumber(value.internationalWins, `${label} internationalWins`)
  assertNumber(value.internationalLosses, `${label} internationalLosses`)
  if (value.internationalWinRate !== undefined) assertNumber(value.internationalWinRate, `${label} internationalWinRate`)
  if (value.expectedWins !== undefined) assertNumber(value.expectedWins, `${label} expectedWins`)
  if (value.winsOverExpected !== undefined) assertNumber(value.winsOverExpected, `${label} winsOverExpected`)
  if (value.opponentAdjustedWinRate !== undefined) assertNumber(value.opponentAdjustedWinRate, `${label} opponentAdjustedWinRate`)
  if (value.averageOpponentRating !== undefined) assertNumber(value.averageOpponentRating, `${label} averageOpponentRating`)
  if (value.flagshipLeague !== undefined) assertString(value.flagshipLeague, `${label} flagshipLeague`)
  if (value.tier !== undefined) assertString(value.tier, `${label} tier`)
  assertArray(value.topTeams, `${label} topTeams`)
  value.topTeams.forEach((team, index) => assertRegionTopTeam(team, `${label} topTeams[${index}]`))
}

function assertRegionDeservedStanding(value: unknown, label: string) {
  assertObject(value, label)
  assertNumber(value.rank, `${label} rank`)
  assertNumber(value.score, `${label} score`)
  assertNumber(value.rankDeltaFromPower, `${label} rankDeltaFromPower`)
  assertNumber(value.scoreDeltaFromPower, `${label} scoreDeltaFromPower`)
  assertNumber(value.internationalResumePoints, `${label} internationalResumePoints`)
  assertNumber(value.seedPerformancePoints, `${label} seedPerformancePoints`)
  assertNumber(value.stagePoints, `${label} stagePoints`)
  assertNumber(value.seedPerformanceRate, `${label} seedPerformanceRate`)
  assertNumber(value.internationalWinsAboveExpectation, `${label} internationalWinsAboveExpectation`)
  assertNumber(value.connectivity, `${label} connectivity`)
}

function assertRegionTopTeam(value: unknown, label: string) {
  assertObject(value, label)
  assertString(value.team, `${label} team`)
  if (value.code !== undefined) assertString(value.code, `${label} code`)
  assertNumber(value.rating, `${label} rating`)
  if (value.rank !== undefined) assertNumber(value.rank, `${label} rank`)
}

function assertPublishedRatingScale(value: unknown, label: string): asserts value is PublishedRatingScale {
  assertObject(value, label)
  assertString(value.version, `${label} version`)
  assertNumber(value.internalAnchor, `${label} internalAnchor`)
  assertNumber(value.publishedAnchor, `${label} publishedAnchor`)
  assertNumber(value.spreadMultiplier, `${label} spreadMultiplier`)
  assertNumber(value.publishedMinimum, `${label} publishedMinimum`)
  assertNumber(value.publishedMaximum, `${label} publishedMaximum`)
  assertString(value.label, `${label} label`)
  assertString(value.shortLabel, `${label} shortLabel`)
  assertString(value.description, `${label} description`)
  if (value.spreadMultiplier <= 0) {
    throw new Error(`Invalid public artifact: ${label} spreadMultiplier must be positive`)
  }
  if (value.publishedMinimum >= value.publishedMaximum) {
    throw new Error(`Invalid public artifact: ${label} minimum must be lower than maximum`)
  }
}

function assertObject(value: unknown, label: string): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Invalid public artifact: ${label} must be an object`)
  }
}

function assertArray(value: unknown, label: string): asserts value is unknown[] {
  if (!Array.isArray(value)) {
    throw new Error(`Invalid public artifact: ${label} must be an array`)
  }
}

function assertString(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`Invalid public artifact: ${label} must be a non-empty string`)
  }
}

function assertStringValue(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string') {
    throw new Error(`Invalid public artifact: ${label} must be a string`)
  }
}

function assertBoolean(value: unknown, label: string): asserts value is boolean {
  if (typeof value !== 'boolean') {
    throw new Error(`Invalid public artifact: ${label} must be a boolean`)
  }
}

function assertOptionalString(value: unknown, label: string): asserts value is string | undefined {
  if (value === undefined) return
  assertString(value, label)
}

function assertDateString(value: unknown, label: string): asserts value is string {
  assertString(value, label)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new Error(`Invalid public artifact: ${label} must be an ISO date string`)
  }
}

function assertStringArray(value: unknown, label: string): asserts value is string[] {
  assertArray(value, label)
  for (const [index, entry] of value.entries()) {
    assertString(entry, `${label}[${index}]`)
  }
}

function assertNumber(value: unknown, label: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`Invalid public artifact: ${label} must be a finite number`)
  }
}

function assertOptionalNumber(value: unknown, label: string): asserts value is number | undefined {
  if (value === undefined) return
  assertNumber(value, label)
}

function assertNonNegativeInteger(value: unknown, label: string): asserts value is number {
  assertNumber(value, label)
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`Invalid public artifact: ${label} must be a non-negative integer`)
  }
}

function assertNonNegativeNumber(value: unknown, label: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error(`Invalid public artifact: ${label} must be a non-negative number`)
  }
}

function assertOptionalNonNegativeInteger(value: unknown, label: string): asserts value is number | undefined {
  if (value === undefined) return
  assertNonNegativeInteger(value, label)
}

function assertEnum<T extends string>(value: unknown, options: readonly T[], label: string): asserts value is T {
  assertString(value, label)
  if (!options.includes(value as T)) {
    throw new Error(`Invalid public artifact: ${label} must be one of ${options.join(', ')}`)
  }
}

function assertOptionalEnum<T extends string>(value: unknown, options: readonly T[], label: string): asserts value is T | undefined {
  if (value === undefined) return
  assertEnum(value, options, label)
}

function assertTeamHistoryOmissionPolicy(value: unknown, label: string) {
  assertObject(value, label)
  assertNonNegativeInteger(value.minimumPointsPerSeries, `${label} minimumPointsPerSeries`)
  assertNonNegativeInteger(value.omittedSeriesCount, `${label} omittedSeriesCount`)
  assertString(value.reason, `${label} reason`)
}

function assertEqual<T>(value: unknown, expected: T, label: string): asserts value is T {
  if (value !== expected) {
    throw new Error(`Invalid public artifact: ${label} must be ${String(expected)}`)
  }
}
