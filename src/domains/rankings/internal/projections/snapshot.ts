import { canonicalRecordLookup, hasProPosterior, matchedGameProbabilities, posteriorLeagues, posteriorStandings, projectWalkForwardPredictions, resolveProTeam, type ProPublication } from './proPosterior.ts'
import { gameDateRange, matchHistorySeries, seriesImpactKey, type SeriesImpact } from './matchHistory.ts'
import { createReplayEvidence } from './replayEvidence.ts'
import { compareCodeUnits } from '../../../../shared/codeUnitOrder.mjs'
import type {
  CompactPlayer, CompactPlayerRating, ComputedRankingSnapshot, DataCoverage, DataQualityAudit, DataQualityLeagueSummary, DataSourceInfo, EventSummary,
  LeagueStrengthHistoryPoint, LeagueTierName,
  MatchRecord, MatchRosterSnapshot,
  PlayerAppearanceSummary, PlayerComparisonMetricInfo, PlayerDirectory, PlayerIndividualResidual, PlayerLifecycleEvent, PlayerLifecycleReleaseEvent, PlayerMetricInfo, PlayerProfile, PlayerRatingProof, PlayerStanding, PublicCurrentLineup, PublicMatchHistoryCatalog, PublicMatchHistoryIndex, PublicMatchHistoryPage, PublicMatchHistoryPageRef, PublicMatchHistorySeriesRef, PublicRegionHistoryPoint, PublicRegionHistoryPointContext, PublicRegionHistoryScope, PublicRegionHistorySeries, PublicRollingWindow, PublicTeamDirectory, PublicTeamHistoryModelContext, PublicTeamHistoryPoint, PublicTeamHistoryPointContext, PublicTeamHistoryShard, PublicTeamRollingMovement, PublicTournamentMovementShard, PublicTournamentMovementTeam, PublishedRatingScale, RankingSummarySnapshot, Region, RegionHistoryDirectory, Role, SameTeamTopFiveClusteringDiagnostic, SeasonSummary, SnapshotCheckpointOption, SnapshotFilter, SnapshotSourceBreakdown, StaticRankingData, StaticRankingSummaryData, TeamDirectory, TeamEligibility, TeamHistoryArtifacts, TeamHistoryDirectory, TeamHistoryPoint, TeamHistoryPointCompact, TeamHistorySeries, TeamProfile,
  TeamStanding, TournamentMovementArtifacts
} from '../../types.ts'
import {
  deriveTournamentInstances,
  tournamentInstanceForEvent,
  type TournamentInstanceId,
  type TournamentScheduleReference,
} from '../evidence/internationalTournaments.ts'
import { homeLeagueForMatch } from '../evidence/matchContext.ts'
import { filterPublishedRatingUniverseInput } from '../evidence/ratingUniverse.ts'
import { currentTopTierRegionForLeague, currentTopTierRegions, isCurrentTopTierRegion } from '../evidence/regionTaxonomy.ts'
import { isSeasonHistoryLeadIn } from '../evidence/seasonHistory.ts'
import { gameNumberFor, resolveCanonicalSeries } from '../evidence/seriesResolver.ts'
import { canonicalTeamNameFor, regionForLeague } from '../evidence/teamIdentity.ts'
import { isCompetitionOnlyLeague, isUnknownLeague } from '../evidence/teamProfiles.ts'
import { leagueTierFor } from '../policy/leagueTiers.ts'
import { publishedRatingScale, winProbabilityEloScale } from '../policy/modelConfig.ts'
import { playerModelParameters } from '../policy/playerPolicy.ts'
import {
  PUBLIC_ARTIFACT_SCHEMA_VERSION,
  artifactMetaFor,
  compactStanding as compactPublicStanding,
  leagueIdFor,
  publicScoreFamilies,
  scopeArtifactFileNameForKey,
  snapshotKey,
  snapshotShardUrlPathForKey,
  teamHistoryShardUrlPathForKey,
  teamIdFor,
  tournamentMovementShardUrlPathForId,
} from '../published/schema.ts'
import {
  groupAdjacentTimelineEntries,
  groupEntriesByDate,
  groupTimelineEntriesByKey,
  inferBestOfForScore,
  isResolvedTimelineResult,
  summarizeTimelineResults,
  sumTimelineRatingDeltas,
  timelineGroupKey,
  timelineSourceSummary,
  uniqueValues,
} from '../queries/timelineCompaction.ts'
import { buildPlayerModel, buildRankingModel, buildRankingModelsAtCutoffs, isDevelopmentalTeamName, transparentGprModelMetadata, type RankingModelOutput } from '../replay/model.ts'
import {
  teamNamesForDssContext,
  withDeservedStandingComparison,
  withDeservedStandingRegionComparison,
  type ComputedTeamStanding,
} from './deservedStandingPublicComparison.ts'
import { evaluateTeamEligibility, leagueLastPlayedDates, matchLevelEligibilityHistory } from './eligibility.ts'
import { summarizePredictions } from './predictionModel.ts'
import {
  publishedRating,
  toPublishedLeagueStrength,
  toPublishedRegionStrength,
  toPublishedTeamStanding,
} from './publishedRatingArtifacts.ts'
import { deriveRegionStrength } from './regionStrength.ts'
export type { AwardSignalData, ComputedRankingSnapshot, DataCoverage, DataQualityAudit, DataQualityLeagueSummary, DataSourceInfo, DataSourceWarning, ModelInfo, PlayerDirectory, PlayerLifecycleEvent, PlayerLifecycleReleaseEvent, RankingSummarySnapshot, RankingSummaryStanding, RegionHistoryDirectory, SnapshotCheckpointOption, SnapshotFilter, SnapshotIndexEntry, SnapshotSourceBreakdown, StaticRankingData, StaticRankingSummaryData, TeamDirectory, TeamHistoryArtifacts, TeamHistoryDirectory, TeamHistoryPointCompact, TeamHistorySeries, TournamentMovementArtifacts } from './snapshotTypes.ts'

export { snapshotKey } from '../published/schema.ts'
export type { CompactPlayer, CompactPlayerRating, PlayerRatingProof } from '../published/schema.ts'

// Snapshot generation owns these derived outputs, but intentionally does not
// activate checkpoint resume until orchestration persists and validates the
// corresponding causal prefix summaries.
export const snapshotExternalCausalSurfaces = [
  'sourced-player',
  'dss-team',
  'dss-region',
  'roster-era',
  'player-resume-ledger',
] as const

export const rolePowerPlayerMetric: PlayerMetricInfo = {
  id: 'role-power',
  label: 'Role Power',
  shortLabel: 'Role Power',
  description: 'Role-conditioned player rating from sourced game stats.',
  interpretation: 'This metric includes team-result signal and should not be read as independent best-in-role proof.',
  teamResultSignal: 'included',
  independentSkillClaim: false,
}

export const individualResidualComparisonMetric: PlayerComparisonMetricInfo = {
  id: 'individual-residual',
  label: 'Individual Residual',
  shortLabel: 'Residual',
  description: 'Shadow player stat-residual score after reducing shared team-result and contextual bucket effects.',
  metricVersion: 'individual-residual-v0',
  teamResultSignal: 'reduced',
  independentSkillClaim: false,
}

type RankingModel = ReturnType<typeof buildRankingModel>
type RankingScope = {
  ranking: RankingModel
  teams: Record<string, TeamProfile>
}

/**
 * Flattens per-team rating history from the default snapshot into a compact,
 * browser-loadable time series keyed by team standing key, so the team view can
 * draw rating-over-time charts without the full artifact.
 */
export function createTeamHistory(data: StaticRankingData): TeamHistoryDirectory {
  const defaultSnapshot = data.snapshots[data.defaultSnapshotKey]
  const minimumPointsPerSeries = 2
  const ratingScale = data.model.ratingScale ?? publishedRatingScale
  const defaultHistory = buildTeamHistorySeries(publishedTeamStandings(defaultSnapshot?.standings ?? [], ratingScale), minimumPointsPerSeries, { asOf: scopeResultsThrough(defaultSnapshot) })
  const scopeIndex = Object.fromEntries(
    Object.entries(data.snapshots)
      .filter(([, snapshot]) => isSeasonHistoryScope(snapshot.filter))
      .map(([key, snapshot]) => [
        key,
        Object.keys(buildTeamHistorySeries(publishedTeamStandings(snapshot.standings, ratingScale), minimumPointsPerSeries, { includeContext: false }).series),
      ]),
  )

  return {
    artifactKind: 'team-history',
    schemaVersion: PUBLIC_ARTIFACT_SCHEMA_VERSION,
    artifactMeta: artifactMetaFor({
      generatedAt: data.generatedAt,
      modelVersion: data.model.version,
      modelConfigHash: data.model.configHash,
    }),
    generatedAt: data.generatedAt,
    modelVersion: data.model.version,
    modelConfigHash: data.model.configHash,
    ratingScale,
    omissionPolicy: {
      minimumPointsPerSeries,
      omittedSeriesCount: defaultHistory.omittedSeriesCount,
      reason: 'Standings with fewer than two resolved match series are omitted because a trend line needs at least two played series; current-standing state never counts toward this threshold.',
    },
    teamCount: Object.keys(defaultHistory.series).length,
    pointCount: defaultHistory.pointCount,
    series: defaultHistory.series,
    ...(Object.keys(scopeIndex).length > 0 ? { scopeIndex } : {}),
  }
}

export function createTeamHistoryArtifacts(
  data: StaticRankingData,
  {
    teamHistoryUrlForKey = teamHistoryShardUrlPathForKey,
  }: {
    teamHistoryUrlForKey?: (key: string) => string
  } = {},
): TeamHistoryArtifacts {
  const ratingScale = data.model.ratingScale ?? publishedRatingScale
  const historyScopes = Object.entries(data.snapshots)
    .filter(([key, snapshot]) => key === data.defaultSnapshotKey || isSeasonHistoryScope(snapshot.filter))
  const shards = Object.fromEntries(
    historyScopes.map(([key, snapshot]) => [key, createTeamHistoryShard(data, snapshot, ratingScale)]),
  )
  const defaultShard = shards[data.defaultSnapshotKey]
  const omissionPolicy = defaultShard?.omissionPolicy ?? {
    minimumPointsPerSeries: 2,
    omittedSeriesCount: 0,
    reason: 'Standings with fewer than two resolved match series are omitted because a trend line needs at least two played series; current-standing state never counts toward this threshold.',
  }

  return {
    index: {
      artifactKind: 'team-history-index',
      schemaVersion: PUBLIC_ARTIFACT_SCHEMA_VERSION,
      artifactMeta: artifactMetaFor({
        generatedAt: data.generatedAt,
        modelVersion: data.model.version,
        modelConfigHash: data.model.configHash,
      }),
      generatedAt: data.generatedAt,
      modelVersion: data.model.version,
      modelConfigHash: data.model.configHash,
      ratingScale,
      defaultScopeKey: data.defaultSnapshotKey,
      omissionPolicy,
      scopeIndex: Object.fromEntries(
        Object.entries(shards).map(([key, shard]) => [
          key,
          {
            filter: shard.filter,
            url: teamHistoryUrlForKey(key),
            teamCount: shard.teamCount,
            pointCount: shard.pointCount,
          },
        ]),
      ),
    },
    shards,
  }
}

export function createTournamentMovementArtifacts(
  data: StaticRankingData,
  {
    tournamentMovementUrlForId = tournamentMovementShardUrlPathForId,
  }: {
    tournamentMovementUrlForId?: (id: TournamentInstanceId) => string
  } = {},
): TournamentMovementArtifacts {
  const ratingScale = data.model.ratingScale ?? publishedRatingScale
  const shards = data.tournamentMovements
  return {
    index: {
      artifactKind: 'tournament-movement-index',
      schemaVersion: PUBLIC_ARTIFACT_SCHEMA_VERSION,
      artifactMeta: artifactMetaFor({
        generatedAt: data.generatedAt,
        modelVersion: data.model.version,
        modelConfigHash: data.model.configHash,
      }),
      ratingScale,
      generatedAt: data.generatedAt,
      modelVersion: data.model.version,
      modelConfigHash: data.model.configHash,
      tournaments: Object.values(shards)
        .map((shard) => ({
          id: shard.id,
          family: shard.family,
          season: shard.season,
          label: shard.label,
          status: shard.status,
          startDate: shard.startDate,
          boundaryDate: shard.boundaryDate,
          ratedThroughDate: shard.ratedThroughDate,
          ...(shard.scheduledEndDate ? { scheduledEndDate: shard.scheduledEndDate } : {}),
          dataLag: shard.dataLag,
          participantCount: shard.participantCount,
          url: tournamentMovementUrlForId(shard.id),
        }))
        .sort((left, right) => compareCodeUnits(right.startDate, left.startDate) || compareCodeUnits(left.label, right.label)),
    },
    shards,
  }
}

/**
 * A standing is current as of the scope's last result, the date the page shows
 * as "Results through". It is fixed once a season ends, so a completed season
 * shard stays immutable. Without a window, use each team's last match.
 */
function scopeResultsThrough(snapshot: ComputedRankingSnapshot | undefined) {
  return snapshot?.rollingWindow?.endDate ?? ''
}

function createTeamHistoryShard(
  data: StaticRankingData,
  snapshot: ComputedRankingSnapshot | undefined,
  ratingScale: PublishedRatingScale = data.model.ratingScale ?? publishedRatingScale,
): PublicTeamHistoryShard {
  const minimumPointsPerSeries = 2
  const history = buildTeamHistorySeries(publishedTeamStandings(snapshot?.standings ?? [], ratingScale), minimumPointsPerSeries, { asOf: scopeResultsThrough(snapshot) })
  return {
    artifactKind: 'team-history-scope',
    schemaVersion: PUBLIC_ARTIFACT_SCHEMA_VERSION,
    artifactMeta: artifactMetaFor({
      generatedAt: data.generatedAt,
      modelVersion: data.model.version,
      modelConfigHash: data.model.configHash,
    }),
    generatedAt: data.generatedAt,
    modelVersion: data.model.version,
    modelConfigHash: data.model.configHash,
    ratingScale,
    filter: snapshot?.filter ?? data.defaultFilter,
    omissionPolicy: {
      minimumPointsPerSeries,
      omittedSeriesCount: history.omittedSeriesCount,
      reason: 'Standings with fewer than two resolved match series are omitted because a trend line needs at least two played series; current-standing state never counts toward this threshold.',
    },
    teamCount: Object.keys(history.series).length,
    pointCount: history.pointCount,
    series: history.series,
  }
}

export function createRegionHistory(data: StaticRankingData): RegionHistoryDirectory {
  const ratingScale = data.model.ratingScale ?? publishedRatingScale
  const scopes = Object.fromEntries(
    Object.entries(data.snapshots)
      .filter(([key, snapshot]) => key === data.defaultSnapshotKey || isSeasonHistoryScope(snapshot.filter))
      .map(([key, snapshot]) => [key, createRegionHistoryScope(snapshot, ratingScale)]),
  )

  return {
    artifactKind: 'region-history',
    schemaVersion: PUBLIC_ARTIFACT_SCHEMA_VERSION,
    artifactMeta: artifactMetaFor({
      generatedAt: data.generatedAt,
      modelVersion: data.model.version,
      modelConfigHash: data.model.configHash,
    }),
    generatedAt: data.generatedAt,
    modelVersion: data.model.version,
    modelConfigHash: data.model.configHash,
    ratingScale,
    defaultScopeKey: data.defaultSnapshotKey,
    scopes,
  }
}

const REGION_HISTORY_TIER_RANK: Record<LeagueTierName, number> = {
  'tier-one': 0,
  'tier-two': 1,
  'tier-three': 2,
  emerging: 3,
  unknown: 4,
}

function createRegionHistoryScope(
  snapshot: ComputedRankingSnapshot,
  ratingScale: PublishedRatingScale,
): PublicRegionHistoryScope {
  const leagueStrengthSeries: Record<string, PublicRegionHistorySeries> = Object.fromEntries(
    snapshot.regions.map((region) => [region.region, { region: region.region, points: [] }]),
  )
  const publishedRegions = new Set(Object.keys(leagueStrengthSeries))
  const latestByLeague = new Map<string, LeagueStrengthHistoryPoint>()
  const pointsByDate = groupRegionLeagueHistoryByDate(snapshot.leagueHistory)

  for (const [date, points] of pointsByDate) {
    for (const point of points) {
      latestByLeague.set(point.league, point)
    }
    const rankedRegions = rankRegionHistoryRows(latestByLeague, publishedRegions)
    const touchedRegions = new Set<string>()
    for (const point of points) {
      const region = currentTopTierRegionForLeague(point.league, point.region)
      const row = rankedRegions.get(region)
      if (row?.flagshipLeagues.includes(point.league)) touchedRegions.add(region)
    }
    for (const region of touchedRegions) {
      const row = rankedRegions.get(region)
      const target = leagueStrengthSeries[region]
      if (!row || !target) continue
      const context = regionHistoryContext(region, points, row.flagshipLeagues)
      const point: PublicRegionHistoryPoint = context
        ? [date, publishedRating(row.score, ratingScale), row.rank, context]
        : [date, publishedRating(row.score, ratingScale), row.rank]
      const previous = target.points.at(-1)
      if (previous && previous[0] === point[0] && previous[1] === point[1] && previous[2] === point[2]) continue
      target.points.push(point)
    }
  }

  const regionPowerSeries = buildRegionPowerHistorySeries(snapshot, ratingScale)
  return {
    filter: snapshot.filter,
    regionCount: Object.keys(regionPowerSeries).length,
    pointCount: [...Object.values(leagueStrengthSeries), ...Object.values(regionPowerSeries)]
      .reduce((total, entry) => total + entry.points.length, 0),
    leagueStrengthSeries,
    regionPowerSeries,
    metricDefinitions: {
      leagueStrength: 'International evidence-weighted strength of the region flagship league layer.',
      regionPower: 'Average published power of the top three currently eligible flagship teams at each observed checkpoint.',
    },
  }
}

function groupRegionLeagueHistoryByDate(points: LeagueStrengthHistoryPoint[]) {
  return groupEntriesByDate(points, (point) => point.date)
    .map(({ date, entries }) => [date, entries] as const)
}

function rankRegionHistoryRows(latestByLeague: Map<string, LeagueStrengthHistoryPoint>, publishedRegions: Set<string>) {
  const pointsByRegion = new Map<string, LeagueStrengthHistoryPoint[]>()
  for (const point of latestByLeague.values()) {
    const region = currentTopTierRegionForLeague(point.league, point.region)
    if (!publishedRegions.has(region)) continue
    const bucket = pointsByRegion.get(region) ?? []
    bucket.push(point)
    pointsByRegion.set(region, bucket)
  }

  const rows = [...pointsByRegion.entries()]
    .map(([region, points]) => {
      const flagshipPoints = flagshipRegionHistoryPoints(points)
      return {
        region,
        score: regionHistoryScore(flagshipPoints),
        flagshipLeagues: uniqueValues(flagshipPoints.map((point) => point.league)),
      }
    })
    .filter((row) => row.flagshipLeagues.length > 0 && Number.isFinite(row.score))
    .sort((left, right) => right.score - left.score || compareCodeUnits(left.region, right.region))

  return new Map(rows.map((row, index) => [row.region, { ...row, rank: index + 1 }]))
}

function regionHistoryScore(flagshipPoints: LeagueStrengthHistoryPoint[]) {
  if (flagshipPoints.length === 0) return 0
  let weightedTotal = 0
  let weightTotal = 0
  for (const point of flagshipPoints) {
    const weight = Math.max(1, point.internationalMatches)
    weightedTotal += point.score * weight
    weightTotal += weight
  }
  return Number((weightTotal > 0 ? weightedTotal / weightTotal : meanRegionHistoryScore(flagshipPoints)).toFixed(1))
}

function flagshipRegionHistoryPoints(points: LeagueStrengthHistoryPoint[]) {
  if (points.length === 0) return []
  const bestTierRank = Math.min(...points.map((point) => REGION_HISTORY_TIER_RANK[leagueTierFor(point.league).tier]))
  return points.filter((point) => REGION_HISTORY_TIER_RANK[leagueTierFor(point.league).tier] === bestTierRank)
}

function meanRegionHistoryScore(points: LeagueStrengthHistoryPoint[]) {
  if (points.length === 0) return 0
  return points.reduce((total, point) => total + point.score, 0) / points.length
}

function regionHistoryContext(region: string, points: LeagueStrengthHistoryPoint[], flagshipLeagues: string[]): PublicRegionHistoryPointContext | undefined {
  const flagshipLeagueNames = new Set(flagshipLeagues)
  const regionPoints = points.filter((point) => currentTopTierRegionForLeague(point.league, point.region) === region && flagshipLeagueNames.has(point.league))
  if (regionPoints.length === 0) return undefined
  const latest = regionPoints.at(-1)!
  const context: PublicRegionHistoryPointContext = {
    event: latest.event,
    tier: latest.tier,
    leagues: uniqueValues(regionPoints.map((point) => point.league)),
    opponentRegions: uniqueValues(regionPoints.map((point) => currentTopTierRegionForLeague(point.opponentLeague, point.opponentRegion))),
    wins: regionPoints.reduce((total, point) => total + (point.result === 'W' ? 1 : 0), 0),
    losses: regionPoints.reduce((total, point) => total + (point.result === 'L' ? 1 : 0), 0),
    winsOverExpected: roundOptional(regionPoints.reduce((total, point) => total + (point.winsOverExpected ?? 0), 0), 2, { keepZero: true }),
    opponentAdjustedWinRate: roundOptional(latest.opponentAdjustedWinRate, 3, { keepZero: true }),
    source: 'league-strength-history',
  }
  return omitUndefined(context)
}

function buildRegionPowerHistorySeries(
  snapshot: ComputedRankingSnapshot,
  ratingScale: PublishedRatingScale,
) {
  const result: Record<string, PublicRegionHistorySeries> = Object.fromEntries(
    snapshot.regions.map((region) => [region.region, { region: region.region, points: [] }]),
  )
  const standings = snapshot.standings ?? []
  const standingByTeam = new Map(standings.map((standing) => [standing.team, standing]))
  const history = buildTeamHistorySeries(publishedTeamStandings(standings, ratingScale), 1, { includeContext: false, asOf: scopeResultsThrough(snapshot) })
  const updatesByDate = new Map<string, Array<{ region: string; team: string; rating: number }>>()
  const candidateTeamsByRegion = new Map<string, string[]>()

  for (const region of snapshot.regions) {
    const candidates = region.topTeams.map((team) => team.team)
    candidateTeamsByRegion.set(region.region, candidates)
    for (const team of candidates) {
      const standing = standingByTeam.get(team)
      if (!standing) continue
      const teamSeries = history.series[teamStandingKey(standing)]
      if (!teamSeries) continue
      // The current standing comes last, so the final checkpoint averages the Power the board shows.
      const ratings = [...teamSeries.points.map(([date, rating]) => [date, rating] as const), [teamSeries.currentStanding.asOf, teamSeries.currentStanding.rating] as const]
      for (const [date, rating] of ratings) {
        const updates = updatesByDate.get(date) ?? []
        updates.push({ region: region.region, team, rating })
        updatesByDate.set(date, updates)
      }
    }
  }

  const latestRatings = new Map<string, number>()
  for (const date of [...updatesByDate.keys()].sort()) {
    const touchedRegions = new Set<string>()
    for (const update of updatesByDate.get(date) ?? []) {
      latestRatings.set(update.team, update.rating)
      touchedRegions.add(update.region)
    }
    const rows = snapshot.regions
      .map((region) => {
        const contributors = (candidateTeamsByRegion.get(region.region) ?? [])
          .map((team) => ({ team, rating: latestRatings.get(team) }))
          .filter((entry): entry is { team: string; rating: number } => typeof entry.rating === 'number' && Number.isFinite(entry.rating))
          .sort((left, right) => right.rating - left.rating || compareCodeUnits(left.team, right.team))
          .slice(0, 3)
        const score = contributors.length > 0
          ? Number((contributors.reduce((total, entry) => total + entry.rating, 0) / contributors.length).toFixed(1))
          : undefined
        return { region: region.region, contributors, score }
      })
      .filter((row): row is { region: string; contributors: Array<{ team: string; rating: number }>; score: number } => typeof row.score === 'number')
      .sort((left, right) => right.score - left.score || compareCodeUnits(left.region, right.region))

    rows.forEach((row, index) => {
      if (!touchedRegions.has(row.region)) return
      result[row.region]?.points.push([
        date,
        row.score,
        index + 1,
        {
          event: 'Eligible top-team power checkpoint',
          source: 'region-power-history',
          contributingTeams: row.contributors.map((entry) => entry.team),
        },
      ])
    })
  }
  return result
}

function buildTeamHistorySeries(
  standings: TeamStanding[],
  minimumPointsPerSeries: number,
  { includeContext = true, asOf = '' }: { includeContext?: boolean; asOf?: string } = {},
) {
  const series: Record<string, TeamHistorySeries> = {}
  let omittedSeriesCount = 0
  let pointCount = 0

  for (const standing of standings) {
    const validHistory = (standing.history ?? []).filter((point) => Boolean(point.date) && Number.isFinite(point.rating))
    const points = groupTeamHistoryPointsIntoMatches(validHistory)
      .filter(isResolvedTeamHistoryMatchGroup)
      .map((group): TeamHistoryPointCompact => compactTeamHistoryMatchPoint(group, includeContext))
      .sort((left, right) => compareCodeUnits(left[0], right[0]))
    if (points.length < minimumPointsPerSeries) {
      omittedSeriesCount += 1
      continue
    }
    const key = teamStandingKey(standing)
    pointCount -= series[key]?.points.length ?? 0
    pointCount += points.length
    series[key] = {
      team: standing.team,
      code: standing.code,
      region: standing.region,
      points,
      currentStanding: compactCurrentStanding(standing, points, asOf),
    }
  }

  return { series, omittedSeriesCount, pointCount }
}

function publishedTeamStandings(standings: ComputedTeamStanding[], ratingScale: PublishedRatingScale) {
  return standings.map((standing) => toPublishedTeamStanding(standing, ratingScale))
}

function compactCurrentStanding(standing: TeamStanding, points: TeamHistoryPointCompact[], asOf: string) {
  if (points.length === 0) {
    throw new Error(`Cannot publish current standing without a resolved match history for ${standing.team}`)
  }
  const latest = points.at(-1)!
  const finalRating = Number.isFinite(standing.rating) ? Math.round(standing.rating) : latest[1]
  const finalRank = Number.isFinite(standing.rank) ? standing.rank : latest[2]
  const adjustment = finalRating - latest[1]
  const components = compactTeamHistoryComponents(standing.ratingComponents)
  return {
    asOf: asOf || latest[0],
    rating: finalRating,
    rank: finalRank,
    lastMatchRating: latest[1],
    adjustment: Number(adjustment.toFixed(1)),
    ...(components ? { model: { c: components } } : {}),
  }
}

type TeamHistoryPublicMatchGroup = {
  key: string
  entries: TeamHistoryPoint[]
}

function groupTeamHistoryPointsIntoMatches(history: TeamHistoryPoint[]): TeamHistoryPublicMatchGroup[] {
  return groupAdjacentTimelineEntries(history, teamHistoryPublicMatchKey)
}

function isResolvedTeamHistoryMatchGroup(group: TeamHistoryPublicMatchGroup) {
  const canonicalState = group.entries.at(-1)?.source?.seriesState
  if (canonicalState !== undefined) return canonicalState === 'completed'
  return isResolvedTimelineResult(summarizeTimelineResults(group.entries, (entry) => entry.result))
}

function teamHistoryPublicMatchKey(point: TeamHistoryPoint) {
  if (point.source?.seriesId) return timelineGroupKey(['canonical-series', point.source.seriesId])
  return timelineGroupKey([
    'series',
    point.date,
    point.event ?? '',
    point.opponent ?? '',
    point.source?.provider ?? '',
    teamHistorySourceSeriesKey(point),
    point.source?.fileName ?? '',
    String(point.source?.bestOf ?? ''),
  ])
}

function teamHistorySourceSeriesKey(point: TeamHistoryPoint) {
  const source = point.source
  if (source?.officialMatchId) return `official-match:${source.officialMatchId}`
  if (source?.matchId) return `source-match:${sourceSeriesId(source.matchId)}`
  const sourceGameSeriesId = teamHistorySourceGameSeriesId(source?.gameId, source?.bestOf)
  return sourceGameSeriesId ? `source-game-series:${sourceGameSeriesId}` : ''
}

function teamHistorySourceGameSeriesId(sourceGameId: string | undefined, bestOf: number | undefined) {
  if (!sourceGameId) return undefined
  const explicitGameSuffix = /(?:[_-]game[_-][1-5])$/i
  if (explicitGameSuffix.test(sourceGameId)) return sourceGameId.replace(explicitGameSuffix, '')
  if (typeof bestOf === 'number' && bestOf > 1 && /_[1-5]$/.test(sourceGameId)) {
    return sourceGameId.replace(/_[1-5]$/, '')
  }
  return undefined
}

function compactTeamHistoryMatchPoint(group: TeamHistoryPublicMatchGroup, includeContext: boolean): TeamHistoryPointCompact {
  const latest = group.entries.at(-1)!
  const base: TeamHistoryPointCompact = [latest.date, Math.round(latest.rating), latest.rank]
  if (!includeContext) return base

  const resultSummary = summarizeTimelineResults(group.entries, (entry) => entry.result)
  const result = latest.source?.seriesOutcome === 0.5 ? 'T' : resultSummary.result
  const bestOf = inferBestOfForScore(resultSummary.wins, resultSummary.losses, latest.source?.bestOf)
  const sourceSummary = timelineSourceSummary(group.entries, (entry) => entry.source)
  const delta = sumTimelineRatingDeltas(group.entries)
  const modelContext = compactTeamHistoryModelContext(group.entries)

  return [
    latest.date,
    Math.round(latest.rating),
    latest.rank,
    {
      event: latest.event,
      opponent: latest.opponent,
      delta: Number(delta.toFixed(1)),
      tier: latest.tier,
      result,
      wins: resultSummary.wins,
      losses: resultSummary.losses,
      games: resultSummary.games,
      ...(typeof bestOf === 'number' ? { bestOf } : {}),
      ...sourceSummary,
      ...(latest.recordedChanceSource ? { gameNumber: latest.source.gameNumber } : {}),
      ...(modelContext ? { model: modelContext } : {}),
    },
  ]
}

function compactTeamHistoryModelContext(
  entries: TeamHistoryPoint[],
): PublicTeamHistoryModelContext | undefined {
  const update = latestInformativeRatingUpdate(entries)
  const expected = finiteNumber(entries.at(-1)?.recordedSeriesWinProbability)
  const components = compactTeamHistoryComponents(entries.at(-1)?.ratingComponents)
  const context: PublicTeamHistoryModelContext = {
    chanceSource: entries.at(-1)?.recordedChanceSource,
    e: roundOptional(expected, 3, { keepZero: true }),
    r: roundOptional(update?.neutralResultResidual, 3, { keepZero: true }),
    w: roundOptional(update?.eventWeight, 3, { keepZero: true }),
    ...(components ? { c: components } : {}),
  }
  return omitUndefined(context)
}

function compactTeamHistoryComponents(
  components: TeamHistoryPoint['ratingComponents'] | undefined,
): PublicTeamHistoryModelContext['c'] | undefined {
  if (!components) return undefined
  const values = [
    finiteNumber(components.leagueAnchor),
    finiteNumber(components.teamStableOffset),
    finiteNumber(components.rosterPriorOffset),
    finiteNumber(components.momentum),
    finiteNumber(components.contextAdjustment),
  ]
  if (values.some((value) => typeof value !== 'number')) return undefined
  return values.map((value) => roundRequired(value ?? 0, 1)) as PublicTeamHistoryModelContext['c']
}

function latestInformativeRatingUpdate(entries: TeamHistoryPoint[]) {
  return entries
    .toReversed()
    .map((entry) => entry.ratingUpdate)
    .find((update) => Boolean(update && (
      update.updateUnit !== 'series-member-no-team-update'
      || hasFiniteRatingUpdateField(update, 'resultEvidence')
      || hasFiniteRatingUpdateField(update, 'neutralResultResidual')
      || hasFiniteRatingUpdateField(update, 'seriesStrengthSignal')
    )))
}

function hasFiniteRatingUpdateField(update: TeamHistoryPoint['ratingUpdate'], key: keyof TeamHistoryPoint['ratingUpdate']) {
  return typeof finiteNumber(update[key]) === 'number'
}

function finiteNumber(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function roundOptional(value: number | undefined, decimals: number, { keepZero = false }: { keepZero?: boolean } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  const factor = 10 ** decimals
  const rounded = Math.round(value * factor) / factor
  const normalized = Object.is(rounded, -0) ? 0 : rounded
  if (!keepZero && Math.abs(normalized) < 0.05) return undefined
  return normalized
}

function roundRequired(value: number, decimals: number) {
  const factor = 10 ** decimals
  const rounded = Math.round(value * factor) / factor
  return Object.is(rounded, -0) ? 0 : rounded
}

function omitUndefined<T extends Record<string, unknown>>(value: T): T | undefined {
  const entries = Object.entries(value).filter(([, entry]) => entry !== undefined)
  return entries.length > 0 ? Object.fromEntries(entries) as T : undefined
}

function isSeasonHistoryScope(filter: SnapshotFilter | undefined) {
  return Boolean(filter && filter.season !== 'All' && filter.event === 'All' && filter.region === 'All')
}

function isSeasonPlayerScope(filter: SnapshotFilter | undefined) {
  return isSeasonHistoryScope(filter) && !filter?.checkpoint
}

/** Mirrors the UI `teamKey` so history can be looked up from a summary standing. */
export function teamStandingKey(standing: Pick<TeamStanding, 'team' | 'region' | 'code'>) {
  return teamIdFor(standing)
}

export function createStaticRankingSummaryData(
  data: StaticRankingData,
  {
    fullSnapshotUrl,
    playerDirectoryUrl,
    teamDirectoryUrl,
    teamHistoryIndexUrl,
    regionHistoryUrl,
    tournamentMovementIndexUrl = '/data/history/tournament-moves/index.json',
    matchHistoryIndexUrl,
    replayPredictionsUrl,
    scoutingIndexUrl,
    tournamentReportIndexUrl,
    snapshotUrlForKey = snapshotShardUrlPathForKey,
  }: {
    fullSnapshotUrl?: string
    playerDirectoryUrl?: string
    teamDirectoryUrl?: string
    teamHistoryIndexUrl?: string
    regionHistoryUrl?: string
    tournamentMovementIndexUrl?: string
    matchHistoryIndexUrl?: string
    replayPredictionsUrl?: string
    scoutingIndexUrl?: string
    tournamentReportIndexUrl?: string
    snapshotUrlForKey?: (key: string) => string
  } = {},
): {
  manifest: StaticRankingSummaryData
  snapshots: Record<string, RankingSummarySnapshot>
} {
  const ratingScale = data.model.ratingScale ?? publishedRatingScale
  const snapshots = Object.fromEntries(
    Object.entries(data.snapshots)
      .filter(([key, snapshot]) => shouldPublishPublicScope(key, snapshot, data.defaultSnapshotKey))
      .map(([key, snapshot]) => [key, compactSnapshot(snapshot, data.generatedAt, ratingScale, data.teams, data.model.version)]),
  )
  const snapshotIndex = Object.fromEntries(
    Object.entries(snapshots).map(([key, snapshot]) => [
      key,
      {
        filter: snapshot.filter,
        url: snapshotUrlForKey(key),
        ...(snapshot.checkpointPlayers ? { checkpointPlayerCount: snapshot.checkpointPlayers.length } : {}),
        matchCount: snapshot.matchCount,
        sourceBreakdown: snapshot.sourceBreakdown,
      },
    ]),
  )
  const {
    artifactKind: _artifactKind,
    snapshots: _snapshots,
    tournamentMovements: _tournamentMovements,
    teams: _teams,
    matches: _matches,
    precomputedPlayerDirectory: _precomputedPlayerDirectory,
    replayEvidence: _replayEvidence,
    ...manifestBase
  } = data
  void _artifactKind
  void _snapshots
  void _tournamentMovements
  void _teams
  void _matches
  void _precomputedPlayerDirectory
  void _replayEvidence

  return {
    manifest: {
      ...manifestBase,
      artifactKind: 'public-ranking-manifest',
      artifactMeta: artifactMetaFor({
        generatedAt: data.generatedAt,
        modelVersion: data.model.version,
        modelConfigHash: data.model.configHash,
      }),
      ratingScale,
      summaryMode: 'browser-summary',
      ...(fullSnapshotUrl ? { fullSnapshotUrl } : {}),
      ...(playerDirectoryUrl ? { playerDirectoryUrl } : {}),
      ...(teamDirectoryUrl ? { teamDirectoryUrl } : {}),
      ...(teamHistoryIndexUrl ? { teamHistoryIndexUrl } : {}),
      ...(regionHistoryUrl ? { regionHistoryUrl } : {}),
      tournamentMovementIndexUrl,
      ...(matchHistoryIndexUrl ? { matchHistoryIndexUrl } : {}),
      ...(replayPredictionsUrl ? { replayPredictionsUrl } : {}),
      ...(scoutingIndexUrl ? { scoutingIndexUrl } : {}),
      ...(tournamentReportIndexUrl ? { tournamentReportIndexUrl } : {}),
      teamCount: Object.keys(data.teams).length,
      snapshotIndex,
    },
    snapshots,
  }
}

function compactSnapshot(
  snapshot: ComputedRankingSnapshot,
  generatedAt: string,
  ratingScale: PublishedRatingScale,
  teams: Record<string, TeamProfile>,
  currentVersion: string,
): RankingSummarySnapshot {
  const {
    artifactKind: _artifactKind,
    standings,
    leagues,
    regions,
    players: _players,
    events: _events,
    seasons: _seasons,
    leagueHistory: _leagueHistory,
    ...summary
  } = snapshot
  void _artifactKind
  void _players
  void _events
  void _seasons
  void _leagueHistory

  const checkpointPlayers = snapshot.filter.checkpoint
    ? compactPlayersForSnapshot(snapshot, teams, { detail: 'scope' }) : []
  return {
    ...summary,
    ...(checkpointPlayers.length ? { checkpointPlayers } : {}),
    artifactKind: 'public-snapshot-shard',
    artifactMeta: artifactMetaFor({
      generatedAt,
      modelVersion: summary.modelVersion,
      modelConfigHash: summary.modelConfigHash,
    }),
    ratingScale,
    scoreFamilies: [...publicScoreFamilies],
    leagues: leagues.map((league) => toPublishedLeagueStrength(league, ratingScale)),
    regions: regions.map((region) => toPublishedRegionStrength(region, ratingScale)),
    standings: standings.map((standing, index) => {
      const row = compactPublicStanding(toPublishedTeamStanding(standing, ratingScale), {
        includeRecentMatches: index < 100,
        includeRatingUpdate: false,
      })
      if (currentVersion !== summary.modelVersion) {
        row.replayModel = { version: summary.modelVersion, configHash: summary.modelConfigHash }
      } else if (standing.replayModel) {
        row.replayModel = standing.replayModel
      }
      return row
    }),
  }
}

function shouldPublishPublicScope(key: string, snapshot: ComputedRankingSnapshot, defaultSnapshotKey: string) {
  return key === defaultSnapshotKey || isSeasonHistoryScope(snapshot.filter)
}

function createTournamentMovementShards({
  pro,
  matches,
  teams,
  generatedAt,
  scheduleReferences,
  materializeTournamentIds,
}: {
  matches: MatchRecord[]
  teams: Record<string, TeamProfile>
  generatedAt: string
  scheduleReferences: TournamentScheduleReference[]
  pro?: ProPublication
  materializeTournamentIds?: ReadonlySet<TournamentInstanceId>
}): Record<TournamentInstanceId, PublicTournamentMovementShard> {
  // The current posterior alone cannot reconstruct a tournament baseline.
  if (pro && !pro.history) return {}
  const allInstances = deriveTournamentInstances({ matches, scheduleReferences, generatedAt })
  const instances = allInstances.filter((instance) => !materializeTournamentIds || materializeTournamentIds.has(instance.id))
  const rankingOptions = {
    tournamentLifecycles: new Map(allInstances.map((instance) => [instance.id, {
      status: instance.status,
      boundaryDate: instance.boundaryDate,
      ratedThroughDate: instance.ratedThroughDate,
      dataLag: instance.dataLag,
      resultCoverageComplete: instance.resultCoverageComplete,
    }] as const)),
  }
  const ratingScale = transparentGprModelMetadata.ratingScale ?? publishedRatingScale
  const modelVersion = pro?.modelVersion ?? transparentGprModelMetadata.version
  const modelConfigHash = pro?.modelConfigHash ?? transparentGprModelMetadata.configHash
  const artifactMeta = artifactMetaFor({ generatedAt, modelVersion, modelConfigHash })

  const calendarMatches = matches.filter(isCalendarAlignedSeasonMatch)
  const cutoffSpecs = new Map<string, { key: string; endDate: string; teams: Record<string, TeamProfile> }>()
  const instanceMeta = instances.map((instance) => {
    const instanceMatches = matches.filter((match) => (
      tournamentInstanceForEvent(match.event, match.season)?.id === instance.id
      && match.date >= instance.startDate
      && match.date <= instance.ratedThroughDate
    ))
    const baselineMatches = calendarMatches.filter((match) => match.date < instance.startDate)
    const endpointMatches = calendarMatches.filter((match) => match.date <= instance.boundaryDate)
    const baselineEndDate = baselineMatches.reduce((latest, m) => (m.date > latest ? m.date : latest), '')
    const endpointEndDate = endpointMatches.reduce((latest, m) => (m.date > latest ? m.date : latest), '')
    const baselineKey = baselineEndDate ? `d:${baselineEndDate}` : 'empty'
    const endpointKey = endpointEndDate ? `d:${endpointEndDate}` : 'empty'
    if (baselineEndDate && !cutoffSpecs.has(baselineKey)) {
      cutoffSpecs.set(baselineKey, {
        key: baselineKey,
        endDate: baselineEndDate,
        teams: teamProfilesForRankingScope(baselineMatches, teams),
      })
    }
    if (endpointEndDate && !cutoffSpecs.has(endpointKey)) {
      cutoffSpecs.set(endpointKey, {
        key: endpointKey,
        endDate: endpointEndDate,
        teams: teamProfilesForRankingScope(endpointMatches, teams),
      })
    }
    return { instance, instanceMatches, baselineKey, endpointKey, baselineMatches, endpointMatches }
  })
  const emptyModel = buildRankingModel([], {}, rankingOptions)
  const cutoffModels = buildRankingModelsAtCutoffs(calendarMatches, teams, [...cutoffSpecs.values()], rankingOptions)

  if (pro) {
    const proHistory = canonicalRecordLookup(pro.history)
    for (const [key, cutoff] of cutoffModels) {
      const asOfDate = cutoffSpecs.get(key)!.endDate
      // Exclude teams with no dated evidence yet. A current rating would leak later results.
      const dated = cutoff.standings.filter(({ team }) =>
        Object.entries(proHistory.get(canonicalTeamNameFor(team)) ?? {}).some(([date, value]) => date <= asOfDate && Number.isFinite(value)))
      const projected = posteriorStandings(dated, pro, generatedAt, { asOfDate })
      cutoffModels.set(key, { ...cutoff, standings: rankedScopedStandings(projected) })
    }
  }

  return Object.fromEntries(instanceMeta.map(({ instance, instanceMatches, baselineKey, endpointKey }) => {
    const entrantNames = new Set(instanceMatches.flatMap((match) => [match.teamA, match.teamB]))
    const baseline = cutoffModels.get(baselineKey) ?? emptyModel
    const endpoint = cutoffModels.get(endpointKey) ?? emptyModel
    const baselineByTeam = new Map(baseline.standings.map((standing) => [standing.team, standing]))
    const endpointByTeam = new Map(endpoint.standings.map((standing) => [standing.team, standing]))
    const movementTeams = [...entrantNames]
      .flatMap((teamName): PublicTournamentMovementTeam[] => {
        const startStanding = baselineByTeam.get(teamName)
        const endStanding = endpointByTeam.get(teamName)
        if (!startStanding || !endStanding) return []
        const publishedStart = toPublishedTeamStanding(startStanding, ratingScale)
        const publishedEnd = toPublishedTeamStanding(endStanding, ratingScale)
        const matchPoints = groupTeamHistoryPointsIntoMatches(
          publishedEnd.history.filter((point) => (
            tournamentInstanceForEvent(point.event, instance.season)?.id === instance.id
            && point.date >= instance.startDate
            && point.date <= instance.ratedThroughDate
          )),
        )
          .filter(isResolvedTeamHistoryMatchGroup)
          .map((group) => compactTeamHistoryMatchPoint(group, true))
          .sort((left, right) => compareCodeUnits(left[0], right[0]))
        const endpointKind: NonNullable<PublicTeamHistoryPointContext['kind']> = instance.status === 'completed'
          ? 'tournament-end'
          : instance.status === 'ongoing'
            ? 'tournament-today'
            : 'tournament-latest-data'
        const points: PublicTeamHistoryPoint[] = [
          [
            instance.startDate,
            publishedStart.rating,
            publishedStart.rank,
            { kind: 'tournament-start', event: `${instance.label} start` },
          ],
          ...matchPoints,
          [
            instance.boundaryDate,
            publishedEnd.rating,
            publishedEnd.rank,
            { kind: endpointKind, event: `${instance.label} ${tournamentEndpointLabel(instance.status)}` },
          ],
        ]
        return [{
          teamId: teamIdFor(publishedEnd),
          team: publishedEnd.team,
          code: publishedEnd.code,
          eligible: publishedEnd.eligibility.eligible,
          eligibilityReasons: publishedEnd.eligibility.reasons,
          startRank: publishedStart.rank,
          endRank: publishedEnd.rank,
          rankMovement: publishedStart.rank - publishedEnd.rank,
          startRating: publishedStart.rating,
          endRating: publishedEnd.rating,
          ratingDelta: publishedEnd.rating - publishedStart.rating,
          points,
        }]
      })
      .sort((left, right) => left.endRank - right.endRank || right.endRating - left.endRating || compareCodeUnits(left.team, right.team))

    const shard: PublicTournamentMovementShard = {
      artifactKind: 'tournament-movement',
      schemaVersion: PUBLIC_ARTIFACT_SCHEMA_VERSION,
      artifactMeta,
      ratingScale,
      generatedAt,
      modelVersion,
      modelConfigHash,
      ...instance,
      participantCount: movementTeams.length,
      teams: movementTeams,
    }
    return [instance.id, shard]
  })) as Record<TournamentInstanceId, PublicTournamentMovementShard>
}

function tournamentEndpointLabel(status: 'ongoing' | 'completed' | 'unknown') {
  if (status === 'completed') return 'final'
  if (status === 'ongoing') return 'today'
  return 'latest data'
}

/**
 * The public source list: provider entries first, then the fixed reference entries. A
 * metadata-only refresh rebuilds it from the previous root, so both paths must share it.
 */
export function rankingSourceList({ externalSources, seedSource, hasOracleSource, hasLeaguepediaSource }: {
  externalSources: DataSourceInfo[]
  seedSource?: DataSourceInfo
  hasOracleSource: boolean
  hasLeaguepediaSource: boolean
}): DataSourceInfo[] {
  return [
    ...externalSources,
    ...(seedSource ? [seedSource] : []),
    ...(externalSources.some((source) => source.name.toLowerCase().includes('lol esports schedule api'))
      ? []
      : [{
          name: 'LoL Esports schedule API',
          kind: 'official-reference' as const,
          url: 'https://esports-api.lolesports.com/persisted/gw/getSchedule',
          description: 'Planned cached reference layer for schedule windows, event states, series results, match IDs, game IDs, sides, and VOD references. It uses public LoL Esports site endpoints and must remain unsupported/reference-only.',
          status: 'planned' as const,
          warnings: [{
            kind: 'source-policy' as const,
            severity: 'warning' as const,
            message: 'LoL Esports persisted APIs are public site endpoints, not a supported official data API; cache responses and keep them reference-only.',
          }],
        }]),
    {
      name: 'Leaguepedia Cargo API',
      kind: 'match-data',
      url: 'https://lol.fandom.com/wiki/Help:Leaguepedia_API',
      description: 'Throttled backup and audit source for broad historical events, team aliases, match metadata, and result gap-fill when Oracle stats are unavailable.',
      status: hasLeaguepediaSource ? 'active' : 'planned',
    },
    {
      name: "Oracle's Elixir CSVs",
      kind: 'game-stats',
      url: 'https://oracleselixir.com/tools/downloads',
      description: 'Primary rich stats source for game-level and player-level model inputs from yearly CSV snapshots.',
      status: hasOracleSource ? 'active' : 'planned',
    },
    {
      name: 'Data Dragon static data',
      kind: 'static-metadata',
      url: 'https://ddragon.leagueoflegends.com/api/versions.json',
      description: 'Reference-only static Riot metadata and assets for champions, items, runes, spells, and patch-pinned images. Not an esports schedule/result source.',
      status: 'reference-only',
    },
    {
      name: 'CommunityDragon static data',
      kind: 'static-metadata',
      url: 'https://raw.communitydragon.org/latest/plugins/rcp-be-lol-game-data/global/default/v1/',
      description: 'Reference-only supplemental static metadata/assets when Data Dragon does not expose the needed path. Not an esports schedule/result source.',
      status: 'reference-only',
    },
    {
      name: 'PandaScore LoL API experiment',
      kind: 'experimental-api',
      url: 'https://www.pandascore.co/pricing',
      description: 'Limited free-tier vendor experiment for fixture/context coverage comparison only. Not part of default model provenance or raw ranking inputs.',
      status: 'reference-only',
    },
    {
      name: 'Cito LoL API experiment',
      kind: 'experimental-api',
      url: 'https://citoapi.com/lol-esports-api/',
      description: 'Limited free-tier vendor experiment for endpoint ergonomics and low-volume coverage comparison only. Not part of default model provenance or raw ranking inputs.',
      status: 'reference-only',
    },
  ]
}

export function createStaticRankingData({
  matches,
  teams,
  rosters,
  generatedAt = new Date().toISOString(),
  source = 'seeded sample data',
  dataMode,
  externalSources = [],
  tournamentScheduleReferences = [],
  pipelineAudit,
  precomputedGlobalRanking,
  pro,
  materializeSnapshotKeys,
  materializeTournamentIds,
  compactPlayerDirectory = false,
  onPlayerLifecycleStage,
  onPlayerLifecycleRelease,
}: {
  matches: MatchRecord[]
  teams: Record<string, TeamProfile>
  rosters: Record<string, PlayerProfile[]>
  generatedAt?: string
  source?: string
  dataMode?: StaticRankingData['dataMode']
  externalSources?: DataSourceInfo[]
  tournamentScheduleReferences?: TournamentScheduleReference[]
  pipelineAudit?: { importedMatchCount: number }
  /** A rating-checkpoint replay may provide the authoritative global model. */
  precomputedGlobalRanking?: RankingModelOutput
  pro?: ProPublication
  /** Incremental publication may materialize only public scopes selected by the dependency graph. */
  materializeSnapshotKeys?: ReadonlySet<string>
  /** Incremental publication may materialize only tournament shards selected by the dependency graph. */
  materializeTournamentIds?: ReadonlySet<TournamentInstanceId>
  /** Build and retain only public player rows for incremental publication. */
  compactPlayerDirectory?: boolean
  /** Observe bounded player work without retaining model history. */
  onPlayerLifecycleStage?: (event: PlayerLifecycleEvent) => void
  /** Release full player histories between independently materialized scopes. */
  onPlayerLifecycleRelease?: (event: PlayerLifecycleReleaseEvent) => void
}): StaticRankingData {
  const ratingUniverse = filterPublishedRatingUniverseInput(matches, teams)
  matches = ratingUniverse.matches
  teams = ratingUniverse.teams
  const resolvedDataMode = dataMode ?? (matches.length === 0 ? 'no-data' : 'seeded-sample')
  const tournamentLifecycles = new Map(
    deriveTournamentInstances({ matches, scheduleReferences: tournamentScheduleReferences, generatedAt })
      .map((instance) => [instance.id, {
        status: instance.status,
        boundaryDate: instance.boundaryDate,
        ratedThroughDate: instance.ratedThroughDate,
        dataLag: instance.dataLag,
        resultCoverageComplete: instance.resultCoverageComplete,
      }] as const),
  )
  const rankingOptions = { tournamentLifecycles }
  const hasOracleSource = matches.some((match) => match.sourceProvider === 'oracles-elixir')
  const hasLeaguepediaSource = matches.some((match) => match.sourceProvider === 'leaguepedia-cargo')
  const seasons = ['All', ...Array.from(new Set(matches.filter(isCalendarAlignedSeasonMatch).map(matchSeasonKey))).sort().reverse()]
  const events = ['All', ...Array.from(new Set(matches.map((match) => match.event))).sort()]
  const checkpointOptions = buildSeasonCheckpointOptions(matches, tournamentLifecycles)
  const checkpointByFilterKey = new Map(
    Object.values(checkpointOptions)
      .flat()
      .map((checkpoint) => [checkpointFilterKey(checkpoint.season, checkpoint.id), checkpoint]),
  )
  const observedCurrentRegions = new Set(
    Object.values(teams)
      .map((team) => currentTopTierRegionForLeague(team.league, team.region))
      .filter(isCurrentTopTierRegion),
  )
  const regions = ['All', ...currentTopTierRegions.filter((region) => observedCurrentRegions.has(region))] as Array<Region | 'All'>
  const snapshots: Record<string, ComputedRankingSnapshot> = {}
  const replay = precomputedGlobalRanking ?? buildRankingModel(matches, teams, rankingOptions)
  const globalLeagueState = pro ? posteriorLeagues(replay.leagues, replay.leagueHistory, pro) : { leagues: replay.leagues, leagueHistory: replay.leagueHistory }
  const globalRanking = pro ? { ...replay, ...globalLeagueState, standings: rankedScopedStandings(posteriorStandings(replay.standings, pro, generatedAt)) } : replay
  const model = pro ? {
    ...transparentGprModelMetadata, name: 'Pro state space', version: pro.modelVersion, configHash: pro.modelConfigHash,
    parameters: { winProbabilityEloScale, winProbabilityUncertaintyScale: winProbabilityEloScale, winProbabilityUncertaintyFloor: 0,
      meta: pro.meta, edge: pro.edge, quadrature: pro.quadrature,
      teams: Object.fromEntries(globalRanking.standings
        .map(({ team }) => [team, resolveProTeam(pro, team)] as const)
        .filter((entry): entry is readonly [string, NonNullable<typeof entry[1]>] => entry[1] !== undefined)) },
  } : transparentGprModelMetadata
  const style = pro?.styleMatchups
  const globalRankingScope: RankingScope = { ranking: globalRanking, teams }
  const latestSeason = matches.reduce((latest, match) => {
    if (!isCalendarAlignedSeasonMatch(match)) return latest
    const key = matchSeasonKey(match)
    return key > latest ? key : latest
  }, '')
  const seasonRankingCache = new Map<string, RankingScope>()
  const calendarAlignedMatches = matches.filter(isCalendarAlignedSeasonMatch)
  const allFilters = buildSnapshotFilters(matches, teams, checkpointOptions)
  const activeFilters = materializeSnapshotKeys
    ? allFilters.filter((filter) => materializeSnapshotKeys.has(snapshotKey(filter)))
    : allFilters
  const precomputedCutoffSpecs = new Map<string, { key: string; endDate: string; teams: Record<string, TeamProfile> }>()
  for (const filter of activeFilters) {
    const checkpoint = checkpointForFilter(filter, checkpointByFilterKey)
    if (filter.season !== 'All' && (checkpoint || filter.season !== latestSeason)) {
      const scopeMatches = checkpoint ? matchesThroughDate(matches, checkpoint.endDate) : matchesThroughSeason(matches, filter.season)
      if (scopeMatches.length !== matches.length) {
        const endDate = scopeMatches.reduce((latest, m) => (m.date > latest ? m.date : latest), '')
        if (endDate && !precomputedCutoffSpecs.has(endDate)) {
          precomputedCutoffSpecs.set(endDate, {
            key: endDate,
            endDate,
            teams: teamProfilesForRankingScope(scopeMatches, teams),
          })
        }
      }
    }
    if (checkpoint) {
      const baselineMatches = checkpoint.previousEndDate
        ? matchesThroughDate(matches, checkpoint.previousEndDate)
        : calendarAlignedMatches.filter((match) => match.date < checkpoint.startDate)
      const endDate = baselineMatches.reduce((latest, m) => (m.date > latest ? m.date : latest), '')
      if (endDate && !precomputedCutoffSpecs.has(endDate)) {
        precomputedCutoffSpecs.set(endDate, {
          key: endDate,
          endDate,
          teams: teamProfilesForRankingScope(baselineMatches, teams),
        })
      }
    }
  }
  const precomputedCutoffModels = buildRankingModelsAtCutoffs(
    calendarAlignedMatches,
    teams,
    [...precomputedCutoffSpecs.values()],
    rankingOptions,
  )
  const checkpointBaselineCache = new Map<string, RankingModel>()
  const rankingScopeForFilter = (filter: SnapshotFilter): RankingScope => {
    if (filter.season === 'All') return globalRankingScope
    const cacheKey = snapshotKey(filter)
    const cached = seasonRankingCache.get(cacheKey)
    if (cached) return cached

    const checkpoint = checkpointForFilter(filter, checkpointByFilterKey)
    if (!checkpoint && filter.season === latestSeason) {
      seasonRankingCache.set(cacheKey, globalRankingScope)
      return globalRankingScope
    }
    const scopeMatches = checkpoint ? matchesThroughDate(matches, checkpoint.endDate) : matchesThroughSeason(matches, filter.season)
    if (scopeMatches.length === matches.length) {
      seasonRankingCache.set(cacheKey, globalRankingScope)
      return globalRankingScope
    }
    const scopeTeams = teamProfilesForRankingScope(scopeMatches, teams)
    const scopeAsOfDate = checkpoint?.endDate ?? scopeMatches.reduce((latest, m) => (m.date > latest ? m.date : latest), '')
    const scopeEndDate = scopeMatches.reduce((latest, m) => (m.date > latest ? m.date : latest), '')
    const scopeReplay = (scopeEndDate ? precomputedCutoffModels.get(scopeEndDate) : undefined)
      ?? buildRankingModel(scopeMatches, scopeTeams, rankingOptions)
    const scopeRanking = pro?.history && scopeAsOfDate
      ? {
          ...scopeReplay,
          ...posteriorLeagues(scopeReplay.leagues, scopeReplay.leagueHistory, pro, scopeAsOfDate),
          standings: rankedScopedStandings(posteriorStandings(scopeReplay.standings, pro, generatedAt, { asOfDate: scopeAsOfDate })),
        }
      : scopeReplay
    const scope = { ranking: scopeRanking, teams: scopeTeams }
    seasonRankingCache.set(cacheKey, scope)
    return scope
  }
  const hasObservedGameRosters = matches.some((match) => match.teamARoster || match.teamBRoster)
  const hasRosterProfiles = Object.keys(rosters).length > 0
  const runPlayerLifecycleStage = <T extends PlayerStanding[] | CompactPlayer[] | PlayerDirectory>(
    name: PlayerLifecycleEvent['name'],
    scope: PlayerLifecycleEvent['scope'],
    scopeKey: string,
    operation: () => T,
  ): T => {
    const startedAt = performance.now()
    const result = operation()
    onPlayerLifecycleStage?.({
      name,
      scope,
      scopeKey,
      durationMs: Math.max(0, performance.now() - startedAt),
      playerCount: Array.isArray(result) ? result.length : result.players.length,
    })
    return result
  }
  // Incremental setup derives several full-corpus indexes before player work.
  // They are no longer needed once the scope closures above exist, and the
  // refresh worker exposes GC so their transient allocations do not overlap
  // the player replay.
  if (compactPlayerDirectory) (globalThis as { gc?: () => void }).gc?.()
  let globalPlayers = runPlayerLifecycleStage('player-build', 'global', 'All__All__All', () => (
    hasObservedGameRosters || hasRosterProfiles
      ? buildPlayerModel(matches, rosters, {
          teams,
          leagueStrengths: globalRanking.leagues,
          ...(compactPlayerDirectory ? { historySeriesLimit: 3 } : {}),
        })
      : []
  ))
  const seasonPlayerCache = compactPlayerDirectory ? undefined : new Map<string, PlayerStanding[]>()
  const playersForFilter = (filter: SnapshotFilter, filteredMatches: MatchRecord[], scope: RankingScope): PlayerStanding[] => {
    if (filter.event !== 'All' || filter.region !== 'All') return []
    if (filter.season === 'All') return globalPlayers
    const cacheKey = snapshotKey(filter)
    const cached = seasonPlayerCache?.get(cacheKey)
    if (cached) return cached
    const players = runPlayerLifecycleStage('player-build', 'season', cacheKey, () => (
      buildPlayerModel(filteredMatches, rosters, {
        teams: scope.teams,
        leagueStrengths: scope.ranking.leagues,
        ...(compactPlayerDirectory ? { historySeriesLimit: 3 } : {}),
      })
    ))
    seasonPlayerCache?.set(cacheKey, players)
    return players
  }
  const hasRosters = hasRosterProfiles
  const playerRatingProof = buildPlayerRatingProof(globalPlayers)
  const seedMatches = matches.filter((match) => (match.sourceProvider ?? 'seed') === 'seed')
  const seedCoverage = dateBounds(seedMatches)
  const defaultFilter: SnapshotFilter = { season: 'All', event: 'All', region: 'All' }
  const defaultPlayerSnapshotKey = snapshotKey(defaultFilter)
  let precomputedDefaultPlayers: CompactPlayer[] | undefined
  const precomputedScopedPlayers: Record<string, CompactPlayer[]> = {}

  for (const filter of activeFilters) {
    const checkpoint = checkpointForFilter(filter, checkpointByFilterKey)
    const filteredMatches = filterMatches(matches, teams, filter, checkpoint)
    const snapshotScope = rankingScopeForFilter(filter)
    const filteredTeamNames = teamNamesForFilter(filteredMatches, snapshotScope.teams, filter)
    const snapshotLeagues = snapshotScope.ranking.leagues.filter((league) => filter.region === 'All' || currentTopTierRegionForLeague(league.league, league.region) === filter.region)
    const checkpointBaselineStandings = checkpoint
      ? (() => {
          const baseKey = checkpoint.previousEndDate ?? `<${checkpoint.startDate}`
          let base = checkpointBaselineCache.get(baseKey)
          if (!base) {
            base = baselineRankingForCheckpoint(checkpoint, matches, teams, rankingOptions, precomputedCutoffModels)
            checkpointBaselineCache.set(baseKey, base)
          }
          if (!pro?.history) return base.standings
          const baseAsOf = checkpoint.previousEndDate ?? checkpoint.startDate
          return rankedScopedStandings(posteriorStandings(base.standings, pro, generatedAt, { asOfDate: baseAsOf }))
        })()
      : undefined
    const snapshotStandings = withCheckpointMovement(
      filteredStandings(snapshotScope.ranking.standings, filteredMatches, filteredTeamNames, filter, snapshotScope.teams, pro),
      checkpointBaselineStandings,
    )
    const dssContextStandings = filter.region === 'All'
      ? snapshotStandings
      : withCheckpointMovement(
          filteredStandings(
            snapshotScope.ranking.standings,
            filteredMatches,
            teamNamesForDssContext(filteredMatches),
            filter,
            snapshotScope.teams,
            pro,
          ),
          checkpointBaselineStandings,
        )
    const standingsWithDss = withDeservedStandingComparison(snapshotStandings, filteredMatches, {
      contextStandings: dssContextStandings,
      useCheckpointBaseline: Boolean(checkpoint),
    })
    const isCurrentProScope = Boolean(pro && snapshotScope === globalRankingScope)
    const isArchivedProScope = Boolean(pro?.history && snapshotScope !== globalRankingScope)
    const checkpointReplayModel = isArchivedProScope
      ? { version: `${model.version}-checkpoint`, configHash: model.configHash }
      : undefined
    // A P1 movement needs two dated P1 snapshots. Replay history uses a different estimator.
    const rolling = pro && snapshotScope === globalRankingScope && !pro.history
      ? { standings: standingsWithDss, window: undefined }
      : rollingMovementForScope({
          filteredMatches,
          currentStandings: standingsWithDss,
          modelVersion: pro ? model.version : transparentGprModelMetadata.version,
          modelConfigHash: pro ? model.configHash : transparentGprModelMetadata.configHash,
        })
    const finalStandings = checkpointReplayModel
      ? rolling.standings.map((standing) => ({ ...standing, replayModel: checkpointReplayModel }))
      : rolling.standings
    const snapshotLeagueHistory = leagueHistoryForFilter(snapshotScope.ranking.leagueHistory, filteredMatches, snapshotScope.teams, filter)
    const snapshotRegions = withDeservedStandingRegionComparison(
      deriveRegionStrength(snapshotLeagues, standingsWithDss),
      filteredMatches,
      snapshotScope.teams,
      standingsWithDss,
      { contextStandings: dssContextStandings, useCheckpointBaseline: Boolean(checkpoint) },
    )
    const key = snapshotKey(filter)
    let snapshotPlayers = playersForFilter(filter, filteredMatches, snapshotScope)
    const snapshot: ComputedRankingSnapshot = {
      artifactKind: 'full-ranking-snapshot',
      filter,
      modelVersion: isCurrentProScope || isArchivedProScope ? model.version : transparentGprModelMetadata.version,
      modelConfigHash: isCurrentProScope || isArchivedProScope ? model.configHash : transparentGprModelMetadata.configHash,
      matchCount: filteredMatches.length,
      sourceBreakdown: sourceBreakdown(filteredMatches),
      ...(rolling.window ? { rollingWindow: rolling.window } : {}),
      standings: finalStandings,
      leagues: snapshotLeagues,
      leagueHistory: snapshotLeagueHistory,
      players: snapshotPlayers,
      events: filterEventSummaries(snapshotScope.ranking.events, filteredMatches),
      seasons: filterSeasonSummaries(snapshotScope.ranking.seasons, filteredMatches),
      regions: snapshotRegions,
    }
    if (compactPlayerDirectory && key === defaultPlayerSnapshotKey) {
      precomputedDefaultPlayers = runPlayerLifecycleStage('player-compaction', 'global', key, () => (
        compactPlayersForSnapshot(snapshot, teams)
      ))
      snapshot.players = []
      globalPlayers = []
      // Drop the loop-local full history before the production release hook collects.
      // eslint-disable-next-line no-useless-assignment
      snapshotPlayers = []
      onPlayerLifecycleRelease?.({ scope: 'global', scopeKey: key })
    } else if (compactPlayerDirectory && isSeasonPlayerScope(filter)) {
      const compact = runPlayerLifecycleStage('player-compaction', 'season', key, () => (
        compactPlayersForSnapshot(snapshot, teams, { detail: 'scope' })
      ))
      if (compact.length > 0) precomputedScopedPlayers[key] = compact
      snapshot.players = []
      // Drop the loop-local full history before the production release hook collects.
      // eslint-disable-next-line no-useless-assignment
      snapshotPlayers = []
      onPlayerLifecycleRelease?.({ scope: 'season', scopeKey: key })
    }
    snapshots[key] = snapshot
  }

  const walkForwardModel = pro?.gamePredictions
    ? { version: pro.modelVersion, configHash: pro.modelConfigHash }
    : { version: transparentGprModelMetadata.version, configHash: transparentGprModelMetadata.configHash }
  const probabilities = pro?.gamePredictions ? matchedGameProbabilities(matches, pro) : undefined
  const walkForwardPredictions = pro?.gamePredictions
    ? projectWalkForwardPredictions(globalRanking.predictions, matches, pro, probabilities)
    : globalRanking.predictions

  const result: StaticRankingData = {
    artifactKind: 'full-ranking-artifact',
    schemaVersion: PUBLIC_ARTIFACT_SCHEMA_VERSION,
    generatedAt,
    source,
    sources: rankingSourceList({
      externalSources,
      seedSource: seedMatches.length > 0
        ? {
            name: 'Seeded sample match records',
            kind: 'seed' as const,
            description: 'Checked-in sample matches used only when seeded sample mode is explicitly enabled.',
            status: resolvedDataMode === 'seeded-sample' ? 'active' as const : 'reference-only' as const,
            retrievedAt: generatedAt,
            ...seedCoverage,
            rowCount: seedMatches.length,
          }
        : undefined,
      hasOracleSource,
      hasLeaguepediaSource,
    }),
    model,
    ...(style && style.heldOut.games > 0 && style.heldOut.styleLogLoss < style.heldOut.baselineLogLoss
      ? { styleMatchups: style } : {}),
    coverage: coverageFor(matches),
    dataQuality: dataQualityFor(matches, teams, pipelineAudit),
    playerData: {
      status: hasObservedGameRosters || playerRatingProof ? 'sourced-player-stats' : matches.length === 0 || !hasRosters ? 'no-data' : 'seeded-demo-rosters',
      description: playerRatingProof
        ? "Oracle's Elixir player rows provide observed game rosters, value-weighted roster continuity for team ratings, Role Power player ratings, and gated prior-only player-rating prediction adjustments. Role Power includes team-result signal and is not independent best-in-role proof."
        : hasObservedGameRosters
          ? "Oracle's Elixir player rows provide observed game rosters and value-weighted roster continuity for team ratings; Role Power ratings require sourced player stat rows."
        : matches.length === 0 || !hasRosters
          ? 'No sourced player timeline or roster-continuity data is available for this snapshot.'
          : 'Player timelines use checked-in demo rosters and a transparent dynamic-share model, not official sourced player ratings.',
      metric: rolePowerPlayerMetric,
      awardSignals: {
        status: 'source-missing',
        description: 'Oracle CSVs and Leaguepedia ScoreboardGames do not provide dated human MVP/POG/All-Pro signal in this local pipeline, so AwardResidualZ remains unapplied instead of inferred from visible stats.',
        sourceProvidersChecked: ['oracles-elixir', 'leaguepedia-cargo'],
        awardResidualsApplied: false,
      },
      ratingProof: playerRatingProof,
    },
    replayEvidence: createReplayEvidence({ matches, predictions: walkForwardPredictions,
      replayIds: probabilities ? new Set(probabilities.keys()) : undefined,
      model: walkForwardModel, dataMode: resolvedDataMode }),
    walkForward: {
      metrics: summarizePredictions(walkForwardPredictions, walkForwardModel),
    },
    dataMode: resolvedDataMode,
    filterOptions: { seasons, events, regions, ...(Object.keys(checkpointOptions).length > 0 ? { checkpoints: checkpointOptions } : {}) },
    defaultFilter,
    defaultSnapshotKey: snapshotKey(defaultFilter),
    snapshots,
    tournamentMovements: createTournamentMovementShards({
      pro,
      matches,
      teams,
      generatedAt,
      scheduleReferences: tournamentScheduleReferences,
      ...(materializeTournamentIds ? { materializeTournamentIds } : {}),
    }),
    teams,
    matches,
  }
  if (compactPlayerDirectory) {
    result.precomputedPlayerDirectory = runPlayerLifecycleStage('player-compaction', 'directory', 'players', () => (
      playerDirectoryFromCompact(
        result,
        precomputedDefaultPlayers ?? [],
        precomputedScopedPlayers,
      )
    ))
  }
  return result
}

export function createMatchHistoryArtifacts(
  data: StaticRankingData,
  {
    matchHistoryCatalogUrlForKey = (key: string) => `/data/matches/${encodeURIComponent(scopeArtifactFileNameForKey(key))}`,
    matchHistoryPageUrlForKey = (key: string, page: number) => `/data/matches/pages/${encodeURIComponent(scopeArtifactFileNameForKey(key).replace(/\.json$/, ''))}-${page}.json`,
  }: {
    matchHistoryCatalogUrlForKey?: (key: string) => string
    matchHistoryPageUrlForKey?: (key: string, page: number) => string
  } = {},
): { index: PublicMatchHistoryIndex; catalogs: Record<string, PublicMatchHistoryCatalog>; pages: Record<string, Record<number, PublicMatchHistoryPage>> } {
  const ratingScale = data.model.ratingScale ?? publishedRatingScale
  const publishedScopes = Object.entries(data.snapshots)
    .filter(([key, snapshot]) => shouldPublishPublicScope(key, snapshot, data.defaultSnapshotKey))
  const artifacts = publishedScopes.map(([key, snapshot]) => {
    const checkpoint = snapshot.filter.checkpoint
      ? data.filterOptions.checkpoints?.[snapshot.filter.season]?.find((entry) => entry.id === snapshot.filter.checkpoint)
      : undefined
    const matches = filterMatches(data.matches, data.teams, snapshot.filter, checkpoint)
    const leadInMatches = data.matches.filter((match) => (
      isSeasonHistoryLeadIn(match.date, match.event, snapshot.filter)
      && (snapshot.filter.region === 'All' || matchBelongsToRegion(match, data.teams, snapshot.filter.region))
    ))
    const standings = publishedTeamStandings(snapshot.standings, ratingScale)
    const impact = matchImpactLookup(standings)
    const series = matchHistorySeries([...leadInMatches, ...matches], data.teams, impact)
    // Page identities are chronological and therefore stable for latest
    // appends. The catalog remains newest-first for display and points each
    // series at its stable storage page.
    // Storage page IDs are local to a UTC year. Keep each complete series in
    // the year of its earliest game, including series spanning New Year.
    const groupsByYear = new Map<string, typeof series>()
    for (const entry of series) {
      const year = entry.startUtcDate.slice(0, 4)
      if (!groupsByYear.has(year)) groupsByYear.set(year, [])
      groupsByYear.get(year)!.push(entry)
    }
    const stablePageBySeriesId = new Map<string, number>()
    const artifactMeta = artifactMetaFor({ generatedAt: data.generatedAt, modelVersion: data.model.version, modelConfigHash: data.model.configHash })
    const pages: Record<number, PublicMatchHistoryPage> = {}
    for (const [year, yearSeries] of groupsByYear) {
      if (!/^\d{4}$/.test(year)) throw new Error(`Invalid match history storage year ${year}`)
      const pageGroups = chunk(yearSeries, 25)
      if (pageGroups.length >= 1_000_000) throw new Error(`Match history year ${year} exceeds page address space`)
      for (const [index, group] of pageGroups.entries()) {
        const page = Number(year) * 1_000_000 + index + 1
        group.forEach((entry) => stablePageBySeriesId.set(entry.id, page))
        const pageMatches = group.flatMap((entry) => entry.games)
        pages[page] = {
          artifactKind: 'match-history-page', schemaVersion: PUBLIC_ARTIFACT_SCHEMA_VERSION,
          artifactMeta, generatedAt: data.generatedAt, modelVersion: data.model.version,
          modelConfigHash: data.model.configHash, filter: snapshot.filter, page,
          storageYear: year, seriesCount: group.length, gameCount: pageMatches.length, matches: pageMatches,
        }
      }
    }
    const catalogSeries: PublicMatchHistorySeriesRef[] = series.toReversed().map((entry) => ({
      id: entry.id,
      date: entry.summary.date,
      ...(entry.summary.datetimeUtc ? { datetimeUtc: entry.summary.datetimeUtc } : {}),
      event: entry.summary.event,
      league: entry.summary.league,
      teamA: entry.summary.teamA,
      teamB: entry.summary.teamB,
      page: stablePageBySeriesId.get(entry.id)!,
      storageYear: String(Math.floor(stablePageBySeriesId.get(entry.id)! / 1_000_000)),
      startUtcDate: entry.startUtcDate,
      endUtcDate: entry.endUtcDate,
      gameCount: entry.games.length,
    }))
    const dependencyPages: PublicMatchHistoryPageRef[] = Object.values(pages).map(page => ({
      page: page.page,
      storageYear: page.storageYear,
      url: matchHistoryPageUrlForKey(key, page.page),
      seriesCount: page.seriesCount,
      gameCount: page.gameCount,
      seriesIds: [...new Set(page.matches.map(match => match.seriesId))],
      ...gameDateRange(page.matches),
    }))
    const catalog: PublicMatchHistoryCatalog = {
      artifactKind: 'match-history-catalog',
      schemaVersion: PUBLIC_ARTIFACT_SCHEMA_VERSION,
      artifactMeta,
      generatedAt: data.generatedAt,
      modelVersion: data.model.version,
      modelConfigHash: data.model.configHash,
      filter: snapshot.filter,
      gameCount: matches.length + leadInMatches.length,
      seriesCount: series.length,
      pages: dependencyPages.map(({ page, storageYear, startUtcDate, endUtcDate, url, seriesCount, gameCount }) => ({
        page, storageYear, startUtcDate, endUtcDate, url, seriesCount, gameCount,
      })),
      series: catalogSeries,
    }
    return [key, { catalog, pages, dependencyPages }] as const
  })
  const catalogs = Object.fromEntries(artifacts.map(([key, artifact]) => [key, artifact.catalog]))
  const pages = Object.fromEntries(artifacts.map(([key, artifact]) => [key, artifact.pages]))
  const scopeIndex = Object.fromEntries(artifacts.map(([key, { catalog, dependencyPages }]) => [key, {
    filter: catalog.filter,
    url: matchHistoryCatalogUrlForKey(key),
    gameCount: catalog.gameCount,
    seriesCount: catalog.seriesCount,
    pageCount: catalog.pages.length,
    years: [...new Set(dependencyPages.flatMap((page) => [page.storageYear, page.startUtcDate?.slice(0, 4), page.endUtcDate?.slice(0, 4)].filter((year): year is string => Boolean(year))))].sort().reverse(),
    // Dependency metadata belongs only in the index consumed by the refresh
    // planner. Repeating it in browser catalogs adds no runtime capability and
    // made every series identifier count twice against the public byte budget.
    pages: dependencyPages,
  }]))
  return {
    index: {
      artifactKind: 'match-history-index',
      schemaVersion: PUBLIC_ARTIFACT_SCHEMA_VERSION,
      artifactMeta: artifactMetaFor({ generatedAt: data.generatedAt, modelVersion: data.model.version, modelConfigHash: data.model.configHash }),
      generatedAt: data.generatedAt,
      modelVersion: data.model.version,
      modelConfigHash: data.model.configHash,
      defaultScopeKey: data.defaultSnapshotKey,
      scopeIndex,
    },
    catalogs,
    pages,
  }
}

function chunk<T>(items: T[], size: number): T[][] {
  const groups: T[][] = []
  for (let index = 0; index < items.length; index += size) groups.push(items.slice(index, index + size))
  return groups
}

function matchImpactLookup(standings: TeamStanding[]) {
  const lookup = new Map<string, SeriesImpact>()
  for (const standing of standings) {
    const history = standing.history ?? []
    const groups = new Map<string, TeamHistoryPoint[]>()
    for (const point of history) {
      const seriesId = point.source.seriesId
      if (!seriesId) continue
      const current = groups.get(seriesId)
      if (current) current.push(point)
      else groups.set(seriesId, [point])
    }
    for (const [seriesId, points] of groups) {
      const update = latestInformativeRatingUpdate(points)
      const latest = points.at(-1)
      const validP1Chance = latest?.recordedChanceSource === 'p1-pregame-series'
        || (latest?.recordedChanceSource === 'p1-pregame' && points.length === 1)
      const expected = latest?.recordedChanceSource && !validP1Chance ? undefined : finiteNumber(latest?.recordedSeriesWinProbability)
      const displayDelta = sumTimelineRatingDeltas(points)
      lookup.set(seriesImpactKey(canonicalTeamNameFor(standing.team), seriesId), {
        delta: Number(displayDelta.toFixed(1)),
        ...(typeof expected === 'number' ? { expected: Number(expected.toFixed(3)), chanceSource: latest?.recordedChanceSource } : {}),
        ...(typeof update?.eventWeight === 'number' ? { eventWeight: Number(update.eventWeight.toFixed(3)) } : {}),
      })
    }
  }
  return lookup
}

const ROLE_ORDER: Role[] = ['Top', 'Jungle', 'Mid', 'Bot', 'Support']

/**
 * Flattens the full sourced-player list from the default snapshot into a compact,
 * browser-loadable directory. Region and league are joined from team standings so
 * the player view can group and filter without the 195MB full artifact.
 */
export function createPlayerDirectory(data: StaticRankingData): PlayerDirectory {
  const defaultSnapshot = data.snapshots[data.defaultSnapshotKey]
  const players = compactPlayersForSnapshot(defaultSnapshot, data.teams)
  const scopedPlayers: Record<string, CompactPlayer[]> = Object.fromEntries(
    Object.entries(data.snapshots)
      .filter(([key, snapshot]) => key !== data.defaultSnapshotKey && isSeasonPlayerScope(snapshot.filter))
      .map(([key, snapshot]) => [key, compactPlayersForSnapshot(snapshot, data.teams, { detail: 'scope' })])
      .filter(([, rows]) => rows.length > 0),
  )
  return playerDirectoryFromCompact(data, players, scopedPlayers)
}

function playerDirectoryFromCompact(
  data: StaticRankingData,
  players: CompactPlayer[],
  scopedPlayers: Record<string, CompactPlayer[]>,
): PlayerDirectory {
  const scopedSameTeamTopFiveClustering: Record<string, SameTeamTopFiveClusteringDiagnostic> = Object.fromEntries(
    Object.entries(scopedPlayers).map(([key, rows]) => [key, sameTeamTopFiveClustering(rows, key)]),
  )

  return {
    artifactKind: 'player-directory',
    schemaVersion: PUBLIC_ARTIFACT_SCHEMA_VERSION,
    artifactMeta: artifactMetaFor({
      generatedAt: data.generatedAt,
      modelVersion: data.model.version,
      modelConfigHash: data.model.configHash,
    }),
    generatedAt: data.generatedAt,
    modelVersion: data.model.version,
    modelConfigHash: data.model.configHash,
    sourceProvider: 'oracles-elixir',
    metric: rolePowerPlayerMetric,
    comparisonMetrics: [individualResidualComparisonMetric],
    diagnostics: {
      sameTeamTopFiveClustering: sameTeamTopFiveClustering(players, data.defaultSnapshotKey),
      ...(Object.keys(scopedSameTeamTopFiveClustering).length > 0 ? { scopedSameTeamTopFiveClustering } : {}),
    },
    ratedPlayerCount: players.length,
    ratedTeamCount: new Set(players.map((player) => player.team)).size,
    roles: ROLE_ORDER.filter((role) => players.some((player) => player.role === role)),
    players,
    ...(Object.keys(scopedPlayers).length > 0 ? { scopedPlayers } : {}),
    currentLineups: currentLineupsForMatches(data, players),
  }
}

export function createTeamDirectory(data: StaticRankingData): TeamDirectory {
  const teams = Object.values(data.teams)
    .map((team) => ({
      teamId: teamIdFor({ team: team.name, region: team.region, code: team.code }),
      name: team.name,
      code: team.code,
      region: team.region,
      league: team.league,
      leagueId: leagueIdFor(team),
      providerAliases: {
        'oracles-elixir': uniqueValues([team.name, team.code].filter(Boolean)),
        'leaguepedia-cargo': uniqueValues([team.name, team.code].filter(Boolean)),
      },
      ...teamLineageFor(team.name),
    }))
    .sort((left, right) => compareCodeUnits(left.name, right.name))

  return {
    artifactKind: 'team-directory',
    schemaVersion: PUBLIC_ARTIFACT_SCHEMA_VERSION,
    artifactMeta: artifactMetaFor({
      generatedAt: data.generatedAt,
      modelVersion: data.model.version,
      modelConfigHash: data.model.configHash,
    }),
    generatedAt: data.generatedAt,
    modelVersion: data.model.version,
    modelConfigHash: data.model.configHash,
    teamCount: teams.length,
    teams,
  }
}

function teamLineageFor(teamName: string): Pick<PublicTeamDirectory['teams'][number], 'lineage'> | Record<string, never> {
  if (teamName === 'MGN Vikings Esports') {
    return {
      lineage: {
        status: 'unresolved',
        relatedTeamNames: ['MVK Esports'],
        note: 'Possible organizational continuity detected in source history; source identifiers are insufficient for an automatic merge.',
      },
    }
  }
  if (teamName === 'MVK Esports') {
    return {
      lineage: {
        status: 'unresolved',
        relatedTeamNames: ['MGN Vikings Esports'],
        note: 'Possible organizational continuity detected in source history; source identifiers are insufficient for an automatic merge.',
      },
    }
  }
  return {}
}

function compactPlayersForSnapshot(
  snapshot: Pick<ComputedRankingSnapshot, 'filter' | 'players' | 'standings'> | undefined,
  teams: Record<string, TeamProfile>,
  { detail = 'default' }: { detail?: 'default' | 'scope' } = {},
): CompactPlayer[] {
  const sourced = (snapshot?.players ?? [])
    .filter((player) =>
      player.ratingBasis === 'sourced-player-stats'
      && player.games >= playerModelParameters.minimumRankedSourcedPlayerGames,
    )
    .toSorted((left, right) => left.rank - right.rank)

  const teamMeta = new Map<string, { code?: string; region?: Region; league?: string; eligibility?: TeamEligibility }>()
  for (const standing of snapshot?.standings ?? []) {
    teamMeta.set(standing.team, { code: standing.code, region: standing.region, league: standing.league, eligibility: standing.eligibility })
  }
  for (const team of Object.values(teams)) {
    if (!teamMeta.has(team.name)) {
      teamMeta.set(team.name, { code: team.code, region: team.region, league: team.league })
    }
  }

  const players = sourced
    .filter((player) => {
      const creditedTeam = creditedTeamForPlayer(player, snapshot?.filter)
      const meta = teamMeta.get(creditedTeam.team)
      return !meta?.eligibility?.reasons.includes('unanchored-league')
        && creditedTeam.games >= playerModelParameters.minimumRankedSourcedPlayerGames
        && (player.appearance?.roleGames ?? player.games) >= playerModelParameters.minimumRankedSourcedPlayerGames
    })
  const compactPlayers = players
    .map((player, index) => {
      const creditedTeam = creditedTeamForPlayer(player, snapshot?.filter)
      const meta = teamMeta.get(creditedTeam.team)
      const teamId = teamIdFor({ team: creditedTeam.team, region: meta?.region, code: meta?.code })
      const compact: CompactPlayer = {
        id: player.id,
        playerId: player.id,
        name: player.name,
        team: creditedTeam.team,
        teamId,
        teamCode: meta?.code,
        teamGames: creditedTeam.games,
        teamShare: creditedTeam.share,
        region: meta?.region,
        league: meta?.league,
        role: player.role,
        rank: index + 1,
        rating: player.rating,
        games: player.games,
        delta: player.delta,
        ...(player.diagnostics?.performance ? {
          diagnostics: {
            sourceProvider: player.diagnostics.sourceProvider,
            scope: player.diagnostics.scope,
            sampleGames: player.diagnostics.sampleGames,
            performance: player.diagnostics.performance,
          },
        } : {}),
        ...(detail === 'default' ? {
          form: player.form,
          availability: player.availability,
          roleCertainty: player.roleCertainty,
          impactDrivers: player.impactDrivers,
          individualResidual: compactPlayerResidual(player.individualResidual),
        } : {}),
        ...(detail === 'default' ? { recentMatches: compactPlayerRecentMatches(player) } : {}),
        impactMultiplier: player.impactMultiplier,
        ratingBasis: player.ratingBasis,
        sourceProvider: player.source?.provider,
        latestObservedAt: player.source?.date,
        latestObservedEvent: player.source?.event,
        ...(detail === 'default' ? { appearance: compactPlayerAppearance(player.appearance) } : {}),
        ...(player.statsPower ? { statsPower: player.statsPower } : {}),
      }
      return compact
    })

  return assignCompactPlayerResidualRanks(compactPlayers)
}

type ObservedLineupGame = {
  match: MatchRecord
  roster: MatchRosterSnapshot
  seriesId?: string
}

function currentLineupsForMatches(data: StaticRankingData, players: CompactPlayer[]): Record<string, PublicCurrentLineup> {
  const byTeam = new Map<string, { observedAt: string; observations: ObservedLineupGame[] }>()
  for (const series of resolveCanonicalSeries(data.matches ?? [])) {
    for (const match of series.games) {
      if (match.sourceProvider === 'seed') continue
      for (const [name, roster] of [[match.teamA, match.teamARoster], [match.teamB, match.teamBRoster]] as const) {
        if (!roster) continue
        const team = canonicalTeamNameFor(name)
        const observedAt = roster.observedAt.slice(0, 10)
        const previous = byTeam.get(team)
        if (previous && previous.observedAt > observedAt) continue
        const observation: ObservedLineupGame = {
          match,
          roster,
          seriesId: roster.sourceSeriesId ?? (series.id.startsWith('fallback\u0000') ? undefined : series.id),
        }
        if (previous?.observedAt === observedAt) previous.observations.push(observation)
        else byTeam.set(team, { observedAt, observations: [observation] })
      }
    }
  }

  const ratings = new Map(players.map((player) => [
    `${canonicalTeamNameFor(player.team)}\u0000${player.role}\u0000${player.playerId ?? player.id}`,
    player.rating,
  ]))
  const teamCodes = new Map(Object.values(data.teams).map((team) => [canonicalTeamNameFor(team.name), team.code]))
  for (const standing of data.snapshots[data.defaultSnapshotKey]?.standings ?? []) {
    teamCodes.set(canonicalTeamNameFor(standing.team), standing.code)
  }
  const lineups: Record<string, PublicCurrentLineup> = {}
  for (const [team, { observedAt, observations }] of byTeam) {
    const latest = observations.filter((candidate) => !observations.some((other) => observedLineupGameIsLater(other, candidate)))
    const rosterKeys = new Set(latest.map(({ roster }) => JSON.stringify(
      roster.players.map((player) => [player.role, player.id]).sort((left, right) =>
        compareCodeUnits(left[0], right[0]) || compareCodeUnits(left[1], right[1])),
    )))
    const first = latest[0]
    if (!first || rosterKeys.size !== 1) continue

    const starters = ROLE_ORDER.flatMap((role) => {
      const rolePlayers = first.roster.players.filter((player) => player.role === role)
      if (rolePlayers.length !== 1) return []
      const player = rolePlayers[0]
      if (first.roster.players.filter((other) => other.id === player.id).length !== 1) return []
      const rating = ratings.get(`${team}\u0000${role}\u0000${player.id}`)
      return [{
        playerId: player.id,
        name: player.name,
        role,
        ...(rating !== undefined ? { rating } : {}),
        latestObservedAt: observedAt,
      }]
    })
    if (starters.length === 0) continue
    const coveredRoles = starters.map((player) => player.role)
    const missingRoles = ROLE_ORDER.filter((role) => !coveredRoles.includes(role))
    const teamCode = teamCodes.get(team)
    const teamId = teamIdFor({ team, code: teamCode })
    const observedEvents = new Set(latest.map(({ match }) => match.event))
    lineups[teamId] = {
      team,
      teamId,
      teamCode,
      observedAt,
      ...(observedEvents.size === 1 ? { observedEvent: first.match.event } : {}),
      freshnessDays: wholeDaysBetween(observedAt, data.generatedAt.slice(0, 10)),
      sourceProvider: first.roster.sourceProvider,
      claim: 'last-observed',
      evidenceBasis: 'scored-series',
      completeness: missingRoles.length === 0 && latest.every(({ roster }) => roster.completeness === 'complete-five-role')
        ? 'complete-five-role' : 'partial',
      coveredRoles,
      missingRoles,
      starters,
      substitutes: [],
    }
  }
  return lineups
}

function observedLineupGameIsLater(left: ObservedLineupGame, right: ObservedLineupGame): boolean {
  let sameStart = false
  if (left.match.datetimeUtc && right.match.datetimeUtc) {
    const timeDifference = Date.parse(left.match.datetimeUtc) - Date.parse(right.match.datetimeUtc)
    if (timeDifference !== 0) return timeDifference > 0
    sameStart = true
  }
  const leftGame = gameNumberFor(left.match)
  const rightGame = gameNumberFor(right.match)
  const gameOrder = left.seriesId !== undefined && left.seriesId === right.seriesId
    && leftGame !== Number.MAX_SAFE_INTEGER && rightGame !== Number.MAX_SAFE_INTEGER ? leftGame - rightGame : 0
  if (sameStart) return gameOrder > 0
  if (left.match.gameCompletedAtUtc && right.match.gameCompletedAtUtc) {
    const timeDifference = Date.parse(left.match.gameCompletedAtUtc) - Date.parse(right.match.gameCompletedAtUtc)
    if (timeDifference !== 0) return timeDifference > 0
  }
  return gameOrder > 0
}

function wholeDaysBetween(start: string, end: string) {
  return Math.max(0, Math.floor((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000))
}

function assignCompactPlayerResidualRanks(players: CompactPlayer[]): CompactPlayer[] {
  const residualRanks = new Map(
    players
      .filter((player) =>
        player.individualResidual
        && player.individualResidual.sampleGames >= playerModelParameters.minimumRankedSourcedPlayerGames,
      )
      .toSorted((left, right) =>
        (right.individualResidual?.score ?? -Infinity) - (left.individualResidual?.score ?? -Infinity)
        || right.games - left.games
        || compareCodeUnits(left.name, right.name),
      )
      .map((player, index) => [player.id, index + 1]),
  )

  return players.map((player) => {
    if (!player.individualResidual) return player
    const residualRank = residualRanks.get(player.id)
    return {
      ...player,
      individualResidual: {
        ...player.individualResidual,
        rank: residualRank,
        rolePowerRank: player.rank,
        rankDelta: residualRank ? player.rank - residualRank : undefined,
      },
    }
  })
}

function compactPlayerResidual(residual: PlayerIndividualResidual | undefined): CompactPlayer['individualResidual'] {
  if (!residual) return undefined
  return {
    sourceProvider: residual.sourceProvider,
    metricVersion: residual.metricVersion,
    scope: residual.scope,
    score: residual.score,
    confidence: residual.confidence,
    sampleGames: residual.sampleGames,
  }
}

function compactPlayerAppearance(appearance: PlayerAppearanceSummary | undefined): CompactPlayer['appearance'] {
  if (!appearance) return undefined
  return {
    primaryTeam: appearance.primaryTeam,
    primaryTeamGames: appearance.primaryTeamGames,
    primaryTeamShare: appearance.primaryTeamShare,
    latestTeamGames: appearance.latestTeamGames,
    latestTeamShare: appearance.latestTeamShare,
    roleGames: appearance.roleGames,
    roleShare: appearance.roleShare,
    teamsPlayed: appearance.teamsPlayed,
    rolesPlayed: appearance.rolesPlayed,
    teamHistory: appearance.teamHistory.slice(0, 4),
    roleHistory: appearance.roleHistory,
    flags: appearance.flags,
  }
}

function sameTeamTopFiveClustering(players: CompactPlayer[], scope: string): SameTeamTopFiveClusteringDiagnostic {
  const topN = 5
  const teams = new Map<string, { team: string; teamCode?: string; roles: Role[]; players: string[] }>()
  for (const player of players.slice(0, topN)) {
    const current = teams.get(player.team) ?? { team: player.team, teamCode: player.teamCode, roles: [], players: [] }
    current.roles.push(player.role)
    current.players.push(player.name)
    teams.set(player.team, current)
  }

  return {
    status: 'diagnostic-not-failure',
    topN,
    scope,
    teams: Array.from(teams.values())
      .map((team) => ({
        ...team,
        count: team.players.length,
      }))
      .filter((team) => team.count > 1)
      .toSorted((left, right) => right.count - left.count || compareCodeUnits(left.team, right.team)),
  }
}

type PlayerHistoryEntry = PlayerStanding['history'][number]

type PlayerMatchGroup = {
  key: string
  entries: PlayerHistoryEntry[]
}

export function compactPlayerRecentMatches(player: PlayerStanding): CompactPlayer['recentMatches'] {
  const recent = groupPlayerHistoryIntoMatches(player.history.filter((entry) => entry.result && entry.opponent))
    .filter(({ entries }) => {
      const canonicalState = entries.at(-1)?.source?.seriesState
      if (canonicalState !== undefined) return canonicalState === 'completed'
      return isResolvedTimelineResult(summarizeTimelineResults(entries, (entry) => entry.result))
    })
    .filter(({ entries }) => Boolean(playerMatchResult(entries)))
    .slice(-2)

  if (recent.length === 0) return undefined

  return recent.map(({ entries }) => {
    const latest = entries.at(-1)!
    const resultSummary = summarizeTimelineResults(entries, (entry) => entry.result)
    const result = playerMatchResult(entries)
    if (!result) return undefined
    const bestOf = inferBestOfForScore(resultSummary.wins, resultSummary.losses, latest.bestOf ?? latest.source?.bestOf)
    return {
      date: latest.date,
      event: latest.event,
      opponent: latest.opponent ?? 'Unknown opponent',
      opponentTeamCode: latest.opponentTeamCode,
      playerTeam: latest.playerTeam,
      playerTeamCode: latest.playerTeamCode,
      result,
      wins: resultSummary.wins,
      losses: resultSummary.losses,
      games: resultSummary.games,
      ...(typeof bestOf === 'number' ? { bestOf } : {}),
      ...(latest.source?.seriesId ? { seriesId: latest.source.seriesId } : {}),
      ...(latest.source?.formatBasis ? { formatBasis: latest.source.formatBasis } : {}),
      ...(latest.source?.formatConfidence ? { formatConfidence: latest.source.formatConfidence } : {}),
    }
  }).filter((match): match is NonNullable<typeof match> => Boolean(match))
}

function playerMatchResult(entries: PlayerHistoryEntry[]) {
  const latest = entries.at(-1)
  if (latest?.source?.seriesState === 'completed') {
    if (latest.source.seriesOutcome === 0.5) return 'T' as const
    if (latest.source.seriesOutcome === 1) return 'W' as const
    if (latest.source.seriesOutcome === 0) return 'L' as const
  }
  return summarizeTimelineResults(entries, (entry) => entry.result).result
}

function groupPlayerHistoryIntoMatches(history: PlayerHistoryEntry[]): PlayerMatchGroup[] {
  return groupAdjacentTimelineEntries(history, playerHistoryMatchKey)
}

function playerHistoryMatchKey(entry: PlayerHistoryEntry) {
  if (entry.source?.seriesId) return timelineGroupKey(['canonical-series', entry.source.seriesId])
  return timelineGroupKey([
    'series',
    entry.date,
    entry.event,
    entry.playerTeam ?? '',
    entry.opponent ?? '',
    entry.source?.provider ?? '',
    entry.source?.fileName ?? '',
    String(entry.bestOf ?? entry.source?.bestOf ?? ''),
  ])
}

function creditedTeamForPlayer(player: PlayerStanding, filter: SnapshotFilter | undefined) {
  const appearance = player.appearance
  const usePrimaryTeam = Boolean(filter && filter.season !== 'All')
  if (appearance && usePrimaryTeam) {
    return {
      team: appearance.primaryTeam,
      games: appearance.primaryTeamGames,
      share: appearance.primaryTeamShare,
    }
  }

  return {
    team: player.team,
    games: appearance?.latestTeamGames ?? player.games,
    share: appearance?.latestTeamShare ?? 1,
  }
}

function buildPlayerRatingProof(players: PlayerStanding[]): PlayerRatingProof | undefined {
  const sourcedPlayers = players
    .filter((player) => player.ratingBasis === 'sourced-player-stats' && player.games > 0)
    .toSorted((left, right) => left.rank - right.rank)

  if (sourcedPlayers.length === 0) return undefined

  return {
    sourceProvider: 'oracles-elixir',
    modelVersion: transparentGprModelMetadata.version,
    modelConfigHash: transparentGprModelMetadata.configHash,
    ratedPlayerCount: sourcedPlayers.length,
    ratedTeamCount: new Set(sourcedPlayers.map((player) => player.team)).size,
    sampleSize: sourcedPlayers.reduce((total, player) => total + player.games, 0),
    topPlayers: sourcedPlayers.slice(0, 10).map(compactPlayerRating),
  }
}

function compactPlayerRating(player: PlayerStanding): CompactPlayerRating {
  return {
    id: player.id,
    name: player.name,
    team: player.team,
    role: player.role,
    rank: player.rank,
    rating: player.rating,
    games: player.games,
    ratingBasis: player.ratingBasis,
    sourceProvider: player.source?.provider,
    sourceFileName: player.source?.fileName,
    sourceGameId: player.source?.gameId,
    sourceUrl: player.source?.url,
    latestObservedAt: player.source?.date,
    latestObservedEvent: player.source?.event,
    appearance: player.appearance,
  }
}

function dataQualityFor(
  matches: MatchRecord[],
  teams: Record<string, TeamProfile>,
  pipelineAudit?: { importedMatchCount: number },
): DataQualityAudit {
  const importedMatchCount = pipelineAudit?.importedMatchCount ?? matches.length
  const missing = { sourceProviderCount: 0, sourceGameIdCount: 0, patchCount: 0, sideCount: 0 }
  const rosterCoverage = {
    rosterSides: matches.length * 2,
    completeRosterSides: 0,
    partialRosterSides: 0,
    missingRosterSides: 0,
    playerStatRows: 0,
    unresolvedPlayerRows: 0,
    postgameObservedRosterSides: 0,
  }
  for (const match of matches) {
    if (!match.sourceProvider) missing.sourceProviderCount++
    if (!match.sourceGameId) missing.sourceGameIdCount++
    if (!match.patch) missing.patchCount++
    if (!match.teamASide || !match.teamBSide) missing.sideCount++
    for (const roster of [match.teamARoster, match.teamBRoster]) {
      if (!roster) {
        rosterCoverage.missingRosterSides++
        continue
      }
      rosterCoverage.postgameObservedRosterSides++
      if (roster.completeness === 'complete-five-role') rosterCoverage.completeRosterSides++
      if (roster.completeness === 'partial') rosterCoverage.partialRosterSides++
      for (const player of roster.players) {
        if (player.stats) rosterCoverage.playerStatRows++
        if (player.id.startsWith('oe:player:unresolved:')) rosterCoverage.unresolvedPlayerRows++
      }
    }
  }

  const profiles = Object.values(teams)
  const identityCoverage = {
    teamProfileCount: profiles.length,
    mappedTeamProfileCount: profiles.filter(team => team.league !== 'Unknown' && team.region !== 'International').length,
    unknownLeagueTeamCount: profiles.filter(team => team.league === 'Unknown').length,
    internationalRegionTeamCount: profiles.filter(team => team.region === 'International').length,
    unresolvedLeagueSummaries: unresolvedLeagueSummariesFor(matches, teams),
    duplicateTeamCodes: duplicateTeamCodesFor(teams),
    unresolvedLineages: unresolvedTeamLineagesFor(teams),
  }
  return {
    matchCount: matches.length,
    pipelineCounts: {
      importedMatchCount,
      publishedMatchCount: matches.length,
      filteredMatchCount: Math.max(0, importedMatchCount - matches.length),
    },
    sourceProviderCounts: countBy(matches, match => match.sourceProvider ?? 'unknown'),
    dataCompletenessCounts: countBy(matches, match => match.dataCompleteness ?? 'unspecified'),
    missing,
    rosterCoverage,
    identityCoverage,
    notes: dataQualityNotes(missing, rosterCoverage.missingRosterSides, identityCoverage),
  }
}

function dataQualityNotes(
  missing: DataQualityAudit['missing'],
  missingRosterSides: number,
  { unknownLeagueTeamCount, internationalRegionTeamCount, unresolvedLeagueSummaries, duplicateTeamCodes, unresolvedLineages }: DataQualityAudit['identityCoverage'],
) {
  const notes: string[] = []
  if (missing.sourceProviderCount > 0) notes.push(`${missing.sourceProviderCount} matches are missing source provider metadata.`)
  if (missing.sourceGameIdCount > 0) notes.push(`${missing.sourceGameIdCount} matches are missing source game ids.`)
  if (missing.patchCount > 0) notes.push(`${missing.patchCount} matches are missing patch metadata.`)
  if (missing.sideCount > 0) notes.push(`${missing.sideCount} matches are missing side-selection metadata; these rows cannot train side priors.`)
  if (missingRosterSides > 0) notes.push(`${missingRosterSides} team-sides have no sourced roster snapshot; roster continuity falls back to assumed/unknown basis.`)
  if (unknownLeagueTeamCount > 0 || internationalRegionTeamCount > 0) {
    notes.push(`${unknownLeagueTeamCount} teams have unknown league profiles and ${internationalRegionTeamCount} teams still map to International region profiles.`)
  }
  if (unresolvedLeagueSummaries.length > 0) {
    notes.push('Unresolved league summaries list the largest remaining identity gaps by team count and match touches.')
  }
  if (duplicateTeamCodes.length > 0) {
    notes.push(`${duplicateTeamCodes.length} display code collisions are retained safely under distinct canonical team ids.`)
  }
  if (unresolvedLineages.length > 0) {
    notes.push(`${unresolvedLineages.length} possible organizational lineages remain explicit and are not merged without source-id evidence.`)
  }
  return notes
}

function duplicateTeamCodesFor(teams: Record<string, TeamProfile>) {
  const teamsByCode = new Map<string, TeamProfile[]>()
  for (const team of Object.values(teams)) {
    const code = team.code.trim().toUpperCase()
    if (!code) continue
    const entries = teamsByCode.get(code) ?? []
    entries.push(team)
    teamsByCode.set(code, entries)
  }
  return [...teamsByCode.entries()]
    .filter(([, entries]) => entries.length > 1)
    .map(([code, entries]) => ({
      code,
      teamNames: entries.map((team) => team.name).sort(),
      teamIds: entries.map((team) => teamIdFor({ team: team.name, region: team.region, code: team.code })).sort(),
    }))
    .sort((left, right) => compareCodeUnits(left.code, right.code))
}

function unresolvedTeamLineagesFor(teams: Record<string, TeamProfile>) {
  if (!teams['MGN Vikings Esports'] || !teams['MVK Esports']) return []
  return [{
    teamNames: ['MGN Vikings Esports', 'MVK Esports'],
    note: 'Possible continuity requires source-id confirmation before histories can be merged.',
  }]
}

function unresolvedLeagueSummariesFor(matches: MatchRecord[], teams: Record<string, TeamProfile>): DataQualityLeagueSummary[] {
  const matchTouches = new Map<string, number>()
  for (const match of matches) {
    for (const teamName of [match.teamA, match.teamB]) {
      matchTouches.set(teamName, (matchTouches.get(teamName) ?? 0) + 1)
    }
  }

  const byLeague = new Map<string, { league: string; region?: Region; tier?: LeagueTierName; teams: TeamProfile[]; matchTouches: number }>()
  for (const team of Object.values(teams)) {
    const tier = leagueTierFor(team.league).tier
    if (team.league !== 'Unknown' && team.region !== 'International' && tier !== 'unknown') continue
    const key = `${team.league}\u0000${team.region}`
    const summary = byLeague.get(key) ?? { league: team.league, region: team.region, tier, teams: [], matchTouches: 0 }
    summary.teams.push(team)
    summary.matchTouches += matchTouches.get(team.name) ?? 0
    byLeague.set(key, summary)
  }

  return Array.from(byLeague.values())
    .map((summary) => ({
      league: summary.league,
      region: summary.region,
      tier: summary.tier,
      teamCount: summary.teams.length,
      matchTouches: summary.matchTouches,
      sampleTeams: summary.teams
        .slice()
        .sort((left, right) => (matchTouches.get(right.name) ?? 0) - (matchTouches.get(left.name) ?? 0) || compareCodeUnits(left.name, right.name))
        .slice(0, 5)
        .map((team) => team.name),
    }))
    .sort((left, right) => right.teamCount - left.teamCount || right.matchTouches - left.matchTouches || compareCodeUnits(left.league, right.league))
    .slice(0, 12)
}

function countBy<T>(items: T[], keyFor: (item: T) => string) {
  const counts: Record<string, number> = {}
  for (const item of items) {
    const key = keyFor(item)
    counts[key] = (counts[key] ?? 0) + 1
  }
  return Object.fromEntries(Object.entries(counts).sort(([left], [right]) => compareCodeUnits(left, right)))
}

function coverageFor(matches: MatchRecord[]): DataCoverage {
  const { coverageStart, coverageEnd } = dateBounds(matches)
  const sourceProviders = Array.from(new Set(matches.map((match) => match.sourceProvider ?? 'unknown'))).sort()
  return {
    matchCount: matches.length,
    coverageStart,
    coverageEnd,
    latestMatchDate: coverageEnd,
    sourceProviders,
    seededSample: sourceProviders.includes('seed'),
  }
}

function dateBounds(matches: MatchRecord[]) {
  let coverageStart: string | undefined
  let coverageEnd: string | undefined
  for (const { date } of matches) {
    if (!date) continue
    if (!coverageStart || date < coverageStart) coverageStart = date
    if (!coverageEnd || date > coverageEnd) coverageEnd = date
  }
  return { coverageStart, coverageEnd }
}

function sourceBreakdown(matches: MatchRecord[]): SnapshotSourceBreakdown[] {
  const byProvider = new Map<string, { matchCount: number; completeness: Set<string> }>()
  for (const match of matches) {
    const provider = match.sourceProvider ?? 'unknown'
    let summary = byProvider.get(provider)
    if (!summary) {
      summary = { matchCount: 0, completeness: new Set() }
      byProvider.set(provider, summary)
    }
    summary.matchCount++
    if (match.dataCompleteness) summary.completeness.add(match.dataCompleteness)
  }
  return Array.from(byProvider, ([provider, { matchCount, completeness }]) => ({
    provider, matchCount, completeness: [...completeness].sort(),
  })).sort((left, right) => compareCodeUnits(left.provider, right.provider))
}

export function leagueHistoryForFilter(
  history: LeagueStrengthHistoryPoint[],
  matches: MatchRecord[],
  teams: Record<string, TeamProfile>,
  filter: SnapshotFilter,
) {
  if (isDefaultFilter(filter)) return history
  if (history.length === 0 || matches.length === 0) return []

  const scopedKeys = leagueHistoryKeysForMatches(matches, teams, filter)
  return history.filter((point) => scopedKeys.has(leagueHistoryPointKey(point)))
}

function leagueHistoryKeysForMatches(
  matches: MatchRecord[],
  teams: Record<string, TeamProfile>,
  filter: SnapshotFilter,
) {
  const keys = new Set<string>()
  const sortedMatches = matches.toSorted((left, right) => compareCodeUnits(left.date, right.date))

  for (const dateGroup of groupEntriesByDate(sortedMatches, (match) => match.date)) {
    for (const seriesGroup of groupTimelineEntriesByKey(dateGroup.entries, rankingSeriesKeyForMatch)) {
      const finalMatch = seriesGroup.entries.at(-1)
      if (!finalMatch) continue
      addLeagueHistoryPointKey(keys, finalMatch, teams, filter, 'A')
      addLeagueHistoryPointKey(keys, finalMatch, teams, filter, 'B')
    }
  }

  return keys
}

function addLeagueHistoryPointKey(
  keys: Set<string>,
  match: MatchRecord,
  teams: Record<string, TeamProfile>,
  filter: SnapshotFilter,
  side: 'A' | 'B',
) {
  const opponentSide = side === 'A' ? 'B' : 'A'
  const league = homeLeagueForMatch(match, side, teams)
  const region = modelRegionForMatchSide(match, side, teams)
  if (filter.region !== 'All' && currentTopTierRegionForLeague(league, region) !== filter.region) return

  keys.add(leagueHistoryPointKey({
    date: match.date,
    event: match.event,
    tier: match.tier,
    league,
    region,
    opponentLeague: homeLeagueForMatch(match, opponentSide, teams),
    opponentRegion: modelRegionForMatchSide(match, opponentSide, teams),
  }))
}

function leagueHistoryPointKey(point: Pick<LeagueStrengthHistoryPoint, 'date' | 'event' | 'tier' | 'league' | 'region' | 'opponentLeague' | 'opponentRegion'>) {
  return timelineGroupKey([
    point.date,
    point.event,
    point.tier,
    point.league,
    point.region,
    point.opponentLeague,
    point.opponentRegion,
  ])
}

function rankingSeriesKeyForMatch(match: MatchRecord) {
  const provider = match.sourceProvider ?? 'unknown'
  if (match.sourceMatchId) return timelineGroupKey(['source-match', provider, sourceSeriesId(match.sourceMatchId)])
  const [left, right] = [match.teamA, match.teamB].sort((a, b) => compareCodeUnits(a, b))
  return timelineGroupKey(['inferred-series', match.date, provider, match.event, left, right])
}

function sourceSeriesId(sourceMatchId: string) {
  return sourceMatchId.replace(/_[1-5]$/, '')
}

function modelRegionForMatchSide(match: MatchRecord, side: 'A' | 'B', teams: Record<string, TeamProfile>): Region {
  if (side === 'A') return match.teamARegion ?? teams[match.teamA]?.region ?? match.region
  return match.teamBRegion ?? teams[match.teamB]?.region ?? match.region
}

function filterMatches(
  matches: MatchRecord[],
  teams: Record<string, TeamProfile>,
  filter: SnapshotFilter,
  checkpoint?: SnapshotCheckpointOption,
) {
  return matches.filter((match) => {
    const seasonMatches = checkpoint
      ? matchBelongsToCheckpointScope(match, checkpoint)
      : filter.season === 'All' || matchBelongsToSeasonScope(match, filter.season)
    const eventMatches = filter.event === 'All' || match.event === filter.event
    const regionMatches = filter.region === 'All' || matchBelongsToRegion(match, teams, filter.region)
    return seasonMatches && eventMatches && regionMatches
  })
}

function matchBelongsToRegion(match: MatchRecord, teams: Record<string, TeamProfile>, region: Region) {
  return regionsForMatch(match, teams).includes(region)
}

function matchesThroughSeason(matches: MatchRecord[], season: string) {
  const seasonNumber = Number(season)
  if (!Number.isFinite(seasonNumber)) return matches
  return matches.filter((match) => {
    const year = Number(matchSeasonKey(match))
    return Number.isFinite(year) && year <= seasonNumber && isCalendarAlignedSeasonMatch(match)
  })
}

function matchesThroughDate(matches: MatchRecord[], endDate: string) {
  return matches.filter((match) => match.date <= endDate && isCalendarAlignedSeasonMatch(match))
}

function baselineRankingForCheckpoint(
  checkpoint: SnapshotCheckpointOption,
  matches: MatchRecord[],
  teams: Record<string, TeamProfile>,
  rankingOptions: Parameters<typeof buildRankingModel>[2],
  precomputedCutoffModels?: ReadonlyMap<string, RankingModel>,
) {
  const baselineMatches = checkpoint.previousEndDate
    ? matchesThroughDate(matches, checkpoint.previousEndDate)
    : matches.filter((match) => match.date < checkpoint.startDate && isCalendarAlignedSeasonMatch(match))
  if (precomputedCutoffModels) {
    const endDate = baselineMatches.reduce((latest, m) => (m.date > latest ? m.date : latest), '')
    const hit = endDate ? precomputedCutoffModels.get(endDate) : undefined
    if (hit) return hit
  }
  const baselineTeams = teamProfilesForRankingScope(baselineMatches, teams)
  return buildRankingModel(baselineMatches, baselineTeams, rankingOptions)
}

const ROLLING_MOVEMENT_DAYS = 30 as const

function rollingMovementForScope({
  filteredMatches,
  currentStandings,
  modelVersion = transparentGprModelMetadata.version,
  modelConfigHash = transparentGprModelMetadata.configHash,
}: {
  filteredMatches: MatchRecord[]
  currentStandings: ComputedTeamStanding[]
  modelVersion?: string
  modelConfigHash?: string
}): { window?: PublicRollingWindow, standings: ComputedTeamStanding[] } {
  const completedSeries = resolveCanonicalSeries(filteredMatches).filter((series) => series.state === 'completed')
  const endDate = completedSeries.map((series) => series.finalMatch.date).sort().at(-1)
  if (!endDate) return { standings: currentStandings }
  const startDate = shiftUtcDate(endDate, -ROLLING_MOVEMENT_DAYS)
  const currentTeamNames = new Set(currentStandings.map((standing) => standing.team))
  const baselineRanking = rollingRankingFromStandingHistory(currentStandings, startDate)
  const endpointRanking = rollingRankingFromStandingHistory(currentStandings, endDate)
  const baselineByTeam = baselineRanking.teams
  const endpointByTeam = endpointRanking.teams
  const baselineRanks = rollingRankMap(baselineRanking, currentTeamNames)
  const activeSeriesByTeam = new Map<string, number>()
  for (const series of completedSeries) {
    if (series.finalMatch.date <= startDate || series.finalMatch.date > endDate) continue
    activeSeriesByTeam.set(series.teamA, (activeSeriesByTeam.get(series.teamA) ?? 0) + 1)
    activeSeriesByTeam.set(series.teamB, (activeSeriesByTeam.get(series.teamB) ?? 0) + 1)
  }

  const standings = currentStandings.map((standing): ComputedTeamStanding => {
    const baseline = baselineByTeam.get(standing.team)
    const endpoint = endpointByTeam.get(standing.team)
    const scoredSeries = activeSeriesByTeam.get(standing.team) ?? 0
    const baselineRank = baselineRanks.get(standing.team)
    // The endpoint must match the board, which includes published model
    // adjustments beyond the last match-history rating.
    const currentRank = standing.rank
    const historicalRanks = new Map<string, number>()
    for (const point of standing.history) {
      if (point.date <= startDate || point.date > endDate) continue
      historicalRanks.set(point.date, point.rank)
    }
    const rankPoints: Array<[string, number]> = [
      ...(baselineRank === undefined ? [] : [[startDate, baselineRank] as [string, number]]),
      ...[...historicalRanks.entries()].sort(([left], [right]) => compareCodeUnits(left, right)),
    ]
    if (rankPoints.at(-1)?.[0] === endDate) rankPoints[rankPoints.length - 1] = [endDate, currentRank]
    else rankPoints.push([endDate, currentRank])
    const biggestUpsetWin = rollingUpsetWin(standing, completedSeries, startDate, endDate)
    const hasBaseline = Boolean(baseline?.hasHistory && baselineRank !== undefined)
    const rollingMovement: PublicTeamRollingMovement = hasBaseline && baseline && endpoint && baselineRank !== undefined
      ? {
          status: scoredSeries > 0 ? 'active' : 'inactive',
          baselineRating: baseline.rating,
          currentRating: endpoint.rating,
          ratingDelta: endpoint.rating - baseline.rating,
          baselineRank,
          currentRank,
          rankMovement: baselineRank - currentRank,
          scoredSeries,
          rankPoints,
          ...(biggestUpsetWin ? { biggestUpsetWin } : {}),
        }
      : {
          status: 'missing-baseline',
          currentRating: endpoint?.rating ?? standing.rating,
          currentRank,
          scoredSeries,
          rankPoints,
          ...(biggestUpsetWin ? { biggestUpsetWin } : {}),
        }
    return { ...standing, rollingMovement }
  })
  return {
    window: {
      kind: 'rolling-power-movement',
      days: ROLLING_MOVEMENT_DAYS,
      startDate,
      endDate,
      modelVersion,
      modelConfigHash,
    },
    standings,
  }
}

function rollingRankingFromStandingHistory(standings: readonly ComputedTeamStanding[], date: string): RollingRankingState {
  return {
    teams: new Map(standings.map((standing) => {
      const point = standing.history.findLast((entry) => entry.date <= date)
      return [standing.team, {
        rating: point?.predictiveRating ?? point?.rating ?? standing.rating,
        eligible: standing.eligibility.eligible,
        hasHistory: Boolean(point),
      }]
    })),
  }
}

type RollingRankingState = {
  teams: Map<string, { rating: number, eligible: boolean, hasHistory: boolean }>
}

function rollingRankMap(ranking: RollingRankingState, teamUniverse: ReadonlySet<string>) {
  return new Map(
    [...ranking.teams]
      .filter(([team]) => teamUniverse.has(team))
      .sort(([leftTeam, left], [rightTeam, right]) => Number(right.eligible) - Number(left.eligible) || right.rating - left.rating || compareCodeUnits(leftTeam, rightTeam))
      .map(([team], index) => [team, index + 1]),
  )
}

function rollingUpsetWin(
  standing: TeamStanding,
  completedSeries: ReturnType<typeof resolveCanonicalSeries>,
  startDate: string,
  endDate: string,
) {
  const permitted = new Set(completedSeries.flatMap((series) => {
    if (series.finalMatch.date <= startDate || series.finalMatch.date > endDate) return []
    if (series.teamA === standing.team) return [`${series.finalMatch.date}\u0000${series.finalMatch.event}\u0000${series.teamB}`]
    if (series.teamB === standing.team) return [`${series.finalMatch.date}\u0000${series.finalMatch.event}\u0000${series.teamA}`]
    return []
  }))
  return groupTeamHistoryPointsIntoMatches(standing.history)
    .flatMap((group) => {
      const latest = group.entries.at(-1)
      if (!latest || latest.source.seriesState !== 'completed' || latest.source.seriesOutcome !== 1) return []
      if (!permitted.has(`${latest.date}\u0000${latest.event}\u0000${latest.opponent}`)) return []
      const expectedWinProbability = latest.recordedSeriesWinProbability
      if (expectedWinProbability === undefined) return []
      if (!Number.isFinite(expectedWinProbability) || expectedWinProbability < 0 || expectedWinProbability > 1) return []
      return [{
        date: latest.date,
        event: latest.event,
        opponent: latest.opponent,
        expectedWinProbability,
        ...(latest.recordedChanceSource ? { chanceSource: latest.recordedChanceSource, gameNumber: latest.source.gameNumber } : {}),
        ratingDelta: Math.round(group.entries.reduce((sum, point) => sum + point.delta, 0)),
      }]
    })
    .sort((left, right) => left.expectedWinProbability - right.expectedWinProbability || compareCodeUnits(right.date, left.date))[0]
}

function shiftUtcDate(date: string, days: number) {
  const value = new Date(`${date}T00:00:00.000Z`)
  value.setUTCDate(value.getUTCDate() + days)
  return value.toISOString().slice(0, 10)
}

function withCheckpointMovement(standings: TeamStanding[], baselineStandings: TeamStanding[] | undefined) {
  if (!baselineStandings) return standings
  const currentTeamNames = new Set(standings.map((standing) => standing.team))
  const baseline = new Map(
    baselineStandings
      .filter((standing) => currentTeamNames.has(standing.team))
      .sort((left, right) => Number(right.eligibility.eligible) - Number(left.eligibility.eligible) || right.rating - left.rating)
      .map((standing, index) => [standing.team, { ...standing, rank: index + 1 }]),
  )

  return standings.map((standing) => {
    const previous = baseline.get(standing.team)
    if (!previous) return { ...standing, previousRank: standing.rank, previousRating: standing.rating, movement: 0, delta: 0 }
    return {
      ...standing,
      previousRank: previous.rank,
      previousRating: previous.rating,
      movement: previous.rank - standing.rank,
      delta: standing.rating - previous.rating,
    }
  })
}

function buildSnapshotFilters(
  matches: MatchRecord[],
  teams: Record<string, TeamProfile>,
  checkpoints: Record<string, SnapshotCheckpointOption[]>,
) {
  const filters = new Map<string, SnapshotFilter>()
  const addFilter = (filter: SnapshotFilter) => filters.set(snapshotKey(filter), filter)
  addFilter({ season: 'All', event: 'All', region: 'All' })

  for (const match of matches) {
    const season = matchSeasonKey(match)
    if (isCalendarAlignedSeasonMatch(match)) addFilter({ season, event: 'All', region: 'All' })
    addFilter({ season: 'All', event: match.event, region: 'All' })

    for (const region of regionsForMatch(match, teams)) {
      addFilter({ season: 'All', event: 'All', region })
    }
  }

  for (const checkpoint of Object.values(checkpoints).flat()) {
    addFilter({ season: checkpoint.season, event: 'All', region: 'All', checkpoint: checkpoint.id })
  }

  return Array.from(filters.values()).sort((left, right) => {
    if (snapshotKey(left) === snapshotKey({ season: 'All', event: 'All', region: 'All' })) return -1
    if (snapshotKey(right) === snapshotKey({ season: 'All', event: 'All', region: 'All' })) return 1
    return compareCodeUnits(snapshotKey(left), snapshotKey(right))
  })
}

function matchSeasonKey(match: MatchRecord) {
  return Number.isFinite(match.season) ? String(match.season) : match.date?.slice(0, 4) || String(match.season)
}

function matchBelongsToSeasonScope(match: MatchRecord, season: string) {
  return matchSeasonKey(match) === season && isCalendarAlignedSeasonMatch(match)
}

function matchBelongsToCheckpointScope(match: MatchRecord, checkpoint: SnapshotCheckpointOption) {
  if (!matchBelongsToSeasonScope(match, checkpoint.season)) return false
  if (match.date > checkpoint.endDate) return false
  if (checkpoint.previousEndDate && match.date <= checkpoint.previousEndDate) return false
  return match.date >= checkpoint.startDate
}

const checkpointBoundaryDefinitions = [
  { id: 'split-1', label: 'Split 1', kind: 'first-stand' },
  { id: 'split-2', label: 'Split 2', kind: 'msi' },
  { id: 'split-3', label: 'Split 3', kind: 'worlds' },
] as const

type CheckpointBoundaryDefinition = typeof checkpointBoundaryDefinitions[number]
type CheckpointBoundaryKind = CheckpointBoundaryDefinition['kind']
type CheckpointBoundaryEvent = {
  definition: CheckpointBoundaryDefinition
  event: string
  firstMatchDate: string
  endDate: string
}

function buildSeasonCheckpointOptions(
  matches: MatchRecord[],
  tournamentLifecycles: ReadonlyMap<string, { status: string }> = new Map(),
) {
  const checkpointsBySeason = new Map<string, Map<CheckpointBoundaryKind, CheckpointBoundaryEvent>>()
  const latestMatchBySeason = new Map<string, MatchRecord>()

  for (const match of matches) {
    const season = matchSeasonKey(match)
    if (matchBelongsToSeasonScope(match, season)) {
      const latestMatch = latestMatchBySeason.get(season)
      if (!latestMatch || match.date > latestMatch.date) latestMatchBySeason.set(season, match)
    }
    const definition = checkpointBoundaryDefinitionForMatch(match)
    if (!definition) continue
    if (!matchBelongsToSeasonScope(match, season)) continue
    const byBoundary = checkpointsBySeason.get(season) ?? new Map<CheckpointBoundaryKind, CheckpointBoundaryEvent>()
    checkpointsBySeason.set(season, byBoundary)
    const current = byBoundary.get(definition.kind) ?? {
      definition,
      event: match.event,
      firstMatchDate: match.date,
      endDate: match.date,
    }
    byBoundary.set(definition.kind, {
      definition,
      event: match.date >= current.endDate ? match.event : current.event,
      firstMatchDate: match.date < current.firstMatchDate ? match.date : current.firstMatchDate,
      endDate: match.date > current.endDate ? match.date : current.endDate,
    })
  }

  const latestSeason = Array.from(latestMatchBySeason.keys()).sort().at(-1)

  return Object.fromEntries(
    Array.from(checkpointsBySeason.entries())
      .map(([season, boundaries]) => {
        let previousEndDate: string | undefined
        const seasonStart = `${season}-01-01`
        const checkpoints = checkpointBoundaryDefinitions
          .map((definition): SnapshotCheckpointOption | undefined => {
            const boundary = boundaries.get(definition.kind)
            if (!boundary) return undefined
            const tournament = tournamentInstanceForEvent(boundary.event, season)
            const ongoing = tournament ? tournamentLifecycles.get(tournament.id)?.status === 'ongoing' : false
            const checkpoint: SnapshotCheckpointOption = {
              id: definition.id,
              season,
              label: definition.label,
              startDate: previousEndDate ? nextCalendarDate(previousEndDate) : seasonStart,
              endDate: boundary.endDate,
              boundaryEvent: boundary.event,
              ...(previousEndDate ? { previousEndDate } : {}),
              ...(ongoing ? { ongoing: true } : {}),
              description: `${season} ${definition.label} through ${boundary.event}`,
            }
            previousEndDate = boundary.endDate
            return checkpoint
          })
          .filter((checkpoint): checkpoint is SnapshotCheckpointOption => Boolean(checkpoint))
        const latestMatch = latestMatchBySeason.get(season)
        const latestCheckpoint = checkpoints.at(-1)
        const nextDefinition = latestCheckpoint
          ? checkpointBoundaryDefinitions[checkpointBoundaryDefinitions.findIndex(({ id }) => id === latestCheckpoint.id) + 1]
          : undefined
        if (season === latestSeason && latestMatch && latestCheckpoint && !latestCheckpoint.ongoing
          && nextDefinition && latestMatch.date > latestCheckpoint.endDate) {
          checkpoints.push({
            id: nextDefinition.id,
            season,
            label: nextDefinition.label,
            startDate: nextCalendarDate(latestCheckpoint.endDate),
            endDate: latestMatch.date,
            boundaryEvent: 'Latest rated match',
            previousEndDate: latestCheckpoint.endDate,
            ongoing: true,
            description: `${season} ${nextDefinition.label} through the latest rated match`,
          })
        }
        return checkpoints.length > 0 ? [season, checkpoints] as const : undefined
      })
      .filter((entry): entry is readonly [string, SnapshotCheckpointOption[]] => Boolean(entry)),
  )
}

function checkpointBoundaryDefinitionForMatch(match: MatchRecord): CheckpointBoundaryDefinition | undefined {
  const text = `${match.league} ${match.event}`.toUpperCase()
  if (match.tier === 'qualifier') return undefined
  if (/\bQUALIFIERS?\b/.test(text)) return undefined
  if (!isCheckpointBoundaryCompetition(match)) return undefined
  if (/\bFST\b/.test(text) || text.includes('FIRST STAND')) return checkpointBoundaryDefinitions[0]
  if (/\bMSI\b/.test(text) || text.includes('MID-SEASON INVITATIONAL')) return checkpointBoundaryDefinitions[1]
  if (/\bWLDS?\b/.test(text) || /\bWORLDS\b/.test(text) || text.includes('WORLD CHAMPIONSHIP')) return checkpointBoundaryDefinitions[2]
  return undefined
}

function isCheckpointBoundaryCompetition(match: MatchRecord) {
  if (match.region === 'International') return true
  const league = match.league.toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim()
  return ['FST', 'MSI', 'WLD', 'WLDS', 'WORLDS', 'WORLD CHAMPIONSHIP'].includes(league)
}

function nextCalendarDate(date: string) {
  const parsed = new Date(`${date}T00:00:00.000Z`)
  parsed.setUTCDate(parsed.getUTCDate() + 1)
  return parsed.toISOString().slice(0, 10)
}

function checkpointForFilter(
  filter: SnapshotFilter,
  checkpoints: Map<string, SnapshotCheckpointOption>,
) {
  return filter.checkpoint ? checkpoints.get(checkpointFilterKey(filter.season, filter.checkpoint)) : undefined
}

function checkpointFilterKey(season: string, checkpoint: string) {
  return `${season}\u0000${checkpoint}`
}

function isCalendarAlignedSeasonMatch(match: MatchRecord) {
  const sourceSeason = Number(matchSeasonKey(match))
  const calendarYear = Number(match.date?.slice(0, 4))
  if (!Number.isFinite(sourceSeason) || !Number.isFinite(calendarYear)) return true
  return sourceSeason === calendarYear
}

function regionsForMatch(match: MatchRecord, teams: Record<string, TeamProfile>) {
  const regions = [
    currentTopTierRegionForLeague(match.league, match.region),
    sideCurrentTopTierRegionForMatch(match, 'A', teams),
    sideCurrentTopTierRegionForMatch(match, 'B', teams),
  ].filter((region): region is Region => Boolean(region) && isCurrentTopTierRegion(region))
  return Array.from(new Set(regions))
}

function filteredStandings(
  standings: TeamStanding[],
  matches: MatchRecord[],
  teamNames: Set<string>,
  filter: SnapshotFilter,
  teams: Record<string, TeamProfile>,
  pro?: ProPublication,
) {
  if (isDefaultFilter(filter)) {
    return standings.filter((standing) => teamNames.has(standing.team))
  }

  const historyKeys = historyKeysForMatches(matches)
  const seriesSiblingKeys = seriesSiblingKeysForMatches(matches)
  const scopedProfiles = scopedTeamProfilesForMatches(matches, teams)
  const lastDate = dateBounds(matches).coverageEnd ?? new Date().toISOString().slice(0, 10)
  const leagueInternationalMatches = leagueInternationalMatchesFor(matches, teams)
  const scopedHistories = new Map(standings
    .filter((standing) => teamNames.has(standing.team))
    .map((standing) => [standing.team, standing.history.filter((point) =>
      historyKeys.has(historyKey(standing.team, point.date, point.event, point.opponent))
      || seriesSiblingKeys.has(seriesSiblingKey(standing.team, point.date, point.opponent)),
    )]))
  const leagueByTeam = new Map(standings.map((standing) => [standing.team, scopedProfiles.get(standing.team)?.league ?? standing.league]))
  const leagueLastPlayed = leagueLastPlayedDates(scopedHistories, (team) => leagueByTeam.get(team))
  const scopedStandings = standings
    .filter((standing) => teamNames.has(standing.team))
    .map((standing) => {
      const history = scopedHistories.get(standing.team)!
      const scopedWins = history.filter((point) => point.result === 'W').length
      const scopedLosses = history.filter((point) => point.result === 'L').length
      const eligibilityHistory = matchLevelEligibilityHistory(history)
      const scopedProfile = scopedProfiles.get(standing.team)
      const league = scopedProfile?.league ?? standing.league
      const region = scopedProfile?.region ?? standing.region
      const scopedEligibilityRaw = evaluateTeamEligibility({
        history: eligibilityHistory,
        lastDate,
        leagueLastPlayed: leagueLastPlayed.get(league),
        uncertainty: standing.uncertainty,
        league,
        leagueTier: leagueTierFor(league).tier,
        leagueInternationalMatches: leagueInternationalMatches.get(league) ?? 0,
        isDevelopmentalTeam: isDevelopmentalTeamName(standing.team),
      })
      const scopedEligibility = pro && !hasProPosterior(pro, standing.team)
        ? {
            ...scopedEligibilityRaw,
            eligible: false,
            reasons: scopedEligibilityRaw.reasons.includes('high-uncertainty')
              ? scopedEligibilityRaw.reasons
              : [...scopedEligibilityRaw.reasons, 'high-uncertainty' as const],
          }
        : scopedEligibilityRaw
      return {
        ...standing,
        league,
        region,
        wins: scopedWins,
        losses: scopedLosses,
        form: history.slice(-5).map((point) => point.result),
        history: [
          ...standing.history.filter((point) => isSeasonHistoryLeadIn(point.date, point.event, filter)),
          ...history,
        ],
        recentEvents: Array.from(new Set(history.slice(-4).map((point) => point.event))).reverse(),
        eligibility: filter.checkpoint ? standing.eligibility : scopedEligibility,
      }
    })

  return rankedScopedStandings(scopedStandings)
}

function rankedScopedStandings(standings: TeamStanding[]) {
  const previousRankMap = scopedStandingRankMap(standings, (standing) => standing.previousRating)
  return [...standings]
    .sort(compareScopedStandingsByRating((standing) => standing.rating))
    .map((standing, index) => {
      const rank = index + 1
      const previousRank = previousRankMap.get(standing.team) ?? rank
      return {
        ...standing,
        rank,
        previousRank,
        movement: previousRank - rank,
      }
    })
}

function scopedStandingRankMap(standings: TeamStanding[], ratingFor: (standing: TeamStanding) => number) {
  return new Map(
    [...standings]
      .sort(compareScopedStandingsByRating(ratingFor))
      .map((standing, index) => [standing.team, index + 1]),
  )
}

function compareScopedStandingsByRating(ratingFor: (standing: TeamStanding) => number) {
  return (left: TeamStanding, right: TeamStanding) =>
    Number(right.eligibility.eligible) - Number(left.eligibility.eligible)
    || ratingFor(right) - ratingFor(left)
}

function teamProfilesForRankingScope(matches: MatchRecord[], teams: Record<string, TeamProfile>) {
  const scopedProfiles = scopedTeamProfilesForMatches(matches, teams)
  const teamNames = new Set([
    ...Object.keys(teams),
    ...matches.flatMap((match) => [match.teamA, match.teamB]),
  ])
  const scopedTeams: Record<string, TeamProfile> = {}

  for (const teamName of teamNames) {
    const fallback = teams[teamName] ?? {
      name: teamName,
      code: teamName.slice(0, 3).toUpperCase(),
      region: 'International' as Region,
      league: 'Unknown',
    }
    const scopedProfile = scopedProfiles.get(teamName)
    scopedTeams[teamName] = scopedProfile
      ? { ...fallback, name: teamName, league: scopedProfile.league, region: scopedProfile.region }
      : { ...fallback, name: teamName }
  }

  return scopedTeams
}

type ScopedTeamProfileObservation = {
  league: string
  region: Region
  count: number
  lastObserved: string
}

function scopedTeamProfilesForMatches(matches: MatchRecord[], teams: Record<string, TeamProfile>) {
  const observations = new Map<string, Map<string, ScopedTeamProfileObservation>>()
  for (const match of matches) {
    observeScopedTeamProfile(match.teamA, match.teamAHomeLeague, match.teamARegion, match.date, observations, teams)
    observeScopedTeamProfile(match.teamB, match.teamBHomeLeague, match.teamBRegion, match.date, observations, teams)
  }

  return new Map(
    Array.from(observations.entries())
      .map(([team, teamObservations]) => {
        const profile = bestScopedTeamProfile(teamObservations)
        return profile ? [team, { league: profile.league, region: profile.region }] as const : undefined
      })
      .filter((entry): entry is readonly [string, Pick<TeamProfile, 'league' | 'region'>] => Boolean(entry)),
  )
}

function observeScopedTeamProfile(
  team: string,
  homeLeague: string | undefined,
  homeRegion: Region | undefined,
  observedAt: string,
  observations: Map<string, Map<string, ScopedTeamProfileObservation>>,
  teams: Record<string, TeamProfile>,
) {
  if (!homeLeague || isUnknownLeague(homeLeague) || isCompetitionOnlyLeague(homeLeague)) return
  const fallback = teams[team]
  const byLeague = observations.get(team) ?? new Map<string, ScopedTeamProfileObservation>()
  observations.set(team, byLeague)
  const current = byLeague.get(homeLeague) ?? {
    league: homeLeague,
    region: homeRegion ?? (fallback?.league === homeLeague ? fallback.region : regionForLeague(homeLeague)),
    count: 0,
    lastObserved: '',
  }
  byLeague.set(homeLeague, {
    ...current,
    region: homeRegion ?? current.region,
    count: current.count + 1,
    lastObserved: observedAt > current.lastObserved ? observedAt : current.lastObserved,
  })
}

function bestScopedTeamProfile(observations: Map<string, ScopedTeamProfileObservation>) {
  return Array.from(observations.values()).sort((left, right) =>
    compareCodeUnits(right.lastObserved, left.lastObserved)
    || right.count - left.count
    || compareCodeUnits(right.league, left.league),
  )[0]
}

function historyKeysForMatches(matches: MatchRecord[]) {
  const keys = new Set<string>()
  for (const match of matches) {
    keys.add(historyKey(match.teamA, match.date, match.event, match.teamB))
    keys.add(historyKey(match.teamB, match.date, match.event, match.teamA))
  }
  return keys
}

function seriesSiblingKeysForMatches(matches: MatchRecord[]) {
  const keys = new Set<string>()
  for (const match of matches) {
    if (match.bestOf <= 1) continue
    keys.add(seriesSiblingKey(match.teamA, match.date, match.teamB))
    keys.add(seriesSiblingKey(match.teamB, match.date, match.teamA))
  }
  return keys
}

function historyKey(team: string, date: string, event: string, opponent: string) {
  return `${team}\u0000${date}\u0000${event}\u0000${opponent}`
}

function seriesSiblingKey(team: string, date: string, opponent: string) {
  return `${team}\u0000${date}\u0000${opponent}`
}

function leagueInternationalMatchesFor(matches: MatchRecord[], teams: Record<string, TeamProfile>) {
  const counts = new Map<string, number>()
  for (const match of matches) {
    const leagueA = sideHomeLeagueForEligibility(match, 'A', teams)
    const leagueB = sideHomeLeagueForEligibility(match, 'B', teams)
    if (!leagueA || !leagueB || leagueA === leagueB) continue
    counts.set(leagueA, (counts.get(leagueA) ?? 0) + 1)
    counts.set(leagueB, (counts.get(leagueB) ?? 0) + 1)
  }
  return counts
}

function sideHomeLeagueForEligibility(match: MatchRecord, side: 'A' | 'B', teams: Record<string, TeamProfile>) {
  const homeLeague = side === 'A' ? match.teamAHomeLeague : match.teamBHomeLeague
  if (homeLeague && !isUnknownLeague(homeLeague) && !isCompetitionOnlyLeague(homeLeague)) return homeLeague
  const team = side === 'A' ? match.teamA : match.teamB
  const fallback = teams[team]?.league
  if (fallback && !isUnknownLeague(fallback) && !isCompetitionOnlyLeague(fallback)) return fallback
  return undefined
}

function isDefaultFilter(filter: SnapshotFilter) {
  return filter.season === 'All' && filter.event === 'All' && filter.region === 'All'
}

function teamNamesForFilter(matches: MatchRecord[], teams: Record<string, TeamProfile>, filter: SnapshotFilter) {
  if (filter.season === 'All' && filter.event === 'All' && filter.region === 'All') {
    return new Set(Object.keys(teams))
  }

  if (filter.region !== 'All') {
    return teamNamesForRegionFilter(matches, teams, filter.region)
  }

  const teamNames = new Set(matches.flatMap((match) => [match.teamA, match.teamB]))
  return teamNames
}

function teamNamesForRegionFilter(matches: MatchRecord[], teams: Record<string, TeamProfile>, region: Region) {
  const teamNames = new Set<string>()
  for (const match of matches) {
    if (sideBelongsToRegion(match, 'A', teams, region)) teamNames.add(match.teamA)
    if (sideBelongsToRegion(match, 'B', teams, region)) teamNames.add(match.teamB)
  }
  return teamNames
}

function sideBelongsToRegion(match: MatchRecord, side: 'A' | 'B', teams: Record<string, TeamProfile>, region: Region) {
  return sideCurrentTopTierRegionForMatch(match, side, teams) === region
}

function sideCurrentTopTierRegionForMatch(match: MatchRecord, side: 'A' | 'B', teams: Record<string, TeamProfile>) {
  const observedRegion = observedSideRegionForMatch(match, side)
  const homeLeague = side === 'A' ? match.teamAHomeLeague : match.teamBHomeLeague
  if (observedRegion || homeLeague) return currentTopTierRegionForLeague(homeLeague, observedRegion)
  const team = side === 'A' ? match.teamA : match.teamB
  return currentTopTierRegionForLeague(teams[team]?.league, teams[team]?.region)
}

function observedSideRegionForMatch(match: MatchRecord, side: 'A' | 'B'): Region | undefined {
  const sideRegion = side === 'A' ? match.teamARegion : match.teamBRegion
  if (sideRegion) return sideRegion
  const homeLeague = side === 'A' ? match.teamAHomeLeague : match.teamBHomeLeague
  if (homeLeague && !isUnknownLeague(homeLeague) && !isCompetitionOnlyLeague(homeLeague)) {
    return regionForLeague(homeLeague)
  }
  if (match.region !== 'International' && !isCompetitionOnlyLeague(match.league)) return match.region
  return undefined
}

function filterEventSummaries(events: EventSummary[], matches: MatchRecord[]) {
  const eventNames = new Set(matches.map((match) => match.event))
  return events.filter((event) => eventNames.has(event.event))
}

function filterSeasonSummaries(seasons: SeasonSummary[], matches: MatchRecord[]) {
  const seasonNumbers = new Set(matches.map((match) => match.season))
  return seasons.filter((season) => seasonNumbers.has(season.season))
}
