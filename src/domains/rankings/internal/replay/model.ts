import { executionResidualPredictionWeight } from '../policy/executionResidual.ts'
import { effectiveLeagueRating, leagueTierFor } from '../policy/leagueTiers.ts'
import type {
  EventSummary,
  FactorBreakdown,
  LeagueStrengthHistoryPoint,
  LeagueStrength,
  MatchRecord,
  PregamePrediction,
  Region,
  RosterBasis,
  SeasonSummary,
  TeamHistoryPoint,
  TeamProfile,
  TeamStanding,
} from '../../types.ts'
import { evaluateTeamEligibility, leagueLastPlayedDates, matchLevelEligibilityHistory } from '../projections/eligibility.ts'
import { eventWeightContextForMatches } from './eventWeighting.ts'
import { ensureLeague } from './leagueRatings.ts'
import { homeLeagueForMatch, matchesByDate } from '../evidence/matchContext.ts'
import { buildEventSummaries, buildLeagueStrengths, buildSeasonSummaries } from '../projections/modelSummaries.ts'
import { buildPregamePlayerRatingEdges, type PregamePlayerRatingEdge } from '../players/playerModel.ts'
import {
  applyCompletedPlacementResiduals,
  startEventTrackersForDate,
} from './placementResiduals.ts'
import { applyEntityLocalContextDecayForDate } from './ratingContext.ts'
import {
  clamp,
  emptyRatingUpdateLedger,
  leagueAdjustment,
  powerRating,
  recencyWeight,
  ratingFromComponents,
} from './ratingCalculations.ts'
import { createRatingRunState, ensureMatchRunEntities, type RatingRunState } from './ratingRunState.ts'
import type { PlacementTournamentLifecycle } from './placementResiduals.ts'
import { resolveCanonicalSeries } from '../evidence/seriesResolver.ts'
import { emitPregamePredictionsForDate, processRatingSeriesForDate, ratingBatchSnapshot } from '../../../../lib/ratingSeriesEngine.ts'
import type { SeriesPassObserver } from './seriesPass.ts'
import { observeSeriesPassDateStart, withSeriesPassCommit, type SeriesPassDateStart } from './seriesPassCapture.ts'
import { roundedContinuity } from './rosterContinuityRating.ts'
import { rosterBasisByTeam } from '../players/rosters.ts'
import { sideAdjustmentsFromSamples } from './sideAdjustments.ts'
import {
  initialLeagueRating,
  initialTeamRating,
  leagueEloWeight,
  maximumUncertainty,
  momentumPatchRetention,
  momentumSplitRetention,
  normalPatchTeamRetention,
  recencyHalfLifeDays,
  seasonStartLeagueRetention,
  seasonStartTeamRetention,
  splitBreakLeagueRetention,
  splitBreakMinimumGapDays,
  splitBreakTeamRetention,
} from '../policy/modelConfig.ts'
import { compareCodeUnits } from '../../../../shared/codeUnitOrder.mjs'

export { buildPlayerModel } from '../players/playerModel.ts'
export { factorLabel, transparentGprModelMetadata } from '../policy/modelConfig.ts'

export type RankingModelOutput = {
  standings: TeamStanding[]
  leagues: LeagueStrength[]
  events: EventSummary[]
  seasons: SeasonSummary[]
  regions: Region[]
  leagueHistory: LeagueStrengthHistoryPoint[]
  predictions: PregamePrediction[]
}

export type RatingEventContext = {
  authoritativeMatches: MatchRecord[]
  eventWeightContext: ReturnType<typeof eventWeightContextForMatches>
  lastDate: string
}

export type RatingReplayContext = RatingEventContext & {
  teams: Record<string, TeamProfile>
  pregamePlayerRatingEdges: Map<string, PregamePlayerRatingEdge>
  teamRosterBasis: Map<string, RosterBasis>
  tournamentLifecycles: ReadonlyMap<string, PlacementTournamentLifecycle>
}

export function createRatingEventContext(authoritativeMatches: readonly MatchRecord[]): RatingEventContext {
  const sortedMatches = authoritativeMatches.toSorted(compareReplayMatches)
  return {
    authoritativeMatches: sortedMatches,
    eventWeightContext: eventWeightContextForMatches(sortedMatches),
    lastDate: sortedMatches.at(-1)?.date ?? new Date().toISOString().slice(0, 10),
  }
}

const authoritativeIdsByDateCache = new WeakMap<readonly MatchRecord[], Map<string, string>>()
const stateRecencyTargetDate = new WeakMap<RatingRunState, string>()

function authoritativeDateSignature(authoritativeMatches: readonly MatchRecord[]) {
  let map = authoritativeIdsByDateCache.get(authoritativeMatches)
  if (map) return map
  const grouped = new Map<string, string[]>()
  for (const match of authoritativeMatches) {
    let list = grouped.get(match.date)
    if (!list) {
      list = []
      grouped.set(match.date, list)
    }
    list.push(replayMatchIdentity(match))
  }
  map = new Map<string, string>()
  for (const [date, ids] of grouped) {
    ids.sort()
    map.set(date, ids.join('\u0000'))
  }
  authoritativeIdsByDateCache.set(authoritativeMatches, map)
  return map
}

export function createRatingReplayContext(
  authoritativeMatches: readonly MatchRecord[],
  teams: Record<string, TeamProfile>,
  {
    tournamentLifecycles = new Map(),
    precomputedPregamePlayerRatingEdges,
  }: {
    tournamentLifecycles?: ReadonlyMap<string, PlacementTournamentLifecycle>
    precomputedPregamePlayerRatingEdges?: Map<string, PregamePlayerRatingEdge>
  } = {},
): RatingReplayContext {
  const eventContext = createRatingEventContext(authoritativeMatches)
  return {
    ...eventContext,
    teams,
    pregamePlayerRatingEdges: precomputedPregamePlayerRatingEdges
      ?? buildPregamePlayerRatingEdges(eventContext.authoritativeMatches, { teams, eventWeightContext: eventContext.eventWeightContext }),
    teamRosterBasis: rosterBasisByTeam(eventContext.authoritativeMatches),
    tournamentLifecycles,
  }
}

export function replayRatingDates({
  context,
  state = createRatingRunState(
    context.authoritativeMatches,
    context.teams,
    context.eventWeightContext,
    context.tournamentLifecycles,
  ),
  replayMatches,
  onSeriesPassDate,
}: {
  context: RatingReplayContext
  state?: RatingRunState
  replayMatches: readonly MatchRecord[]
  onSeriesPassDate?: SeriesPassObserver
}) {
  const sortedReplayMatches = replayMatches.toSorted(compareReplayMatches)
  if (state.processedThroughUtcDate && stateRecencyTargetDate.get(state) !== context.lastDate) {
    rebaseCheckpointRecencyFactors(state, context.lastDate)
  }
  const replayGroups = matchesByDate(sortedReplayMatches)
  if (state.processedThroughUtcDate && replayGroups.some((group) => group[0].date <= state.processedThroughUtcDate!)) {
    throw new Error(`Rating replay must start strictly after checkpoint ${state.processedThroughUtcDate}`)
  }
  const authoritativeByDate = authoritativeDateSignature(context.authoritativeMatches)
  for (const group of replayGroups) {
    const date = group[0].date
    const replaySig = group.map(replayMatchIdentity).sort().join('\u0000')
    if ((authoritativeByDate.get(date) ?? '') !== replaySig) {
      throw new Error(`Rating replay for ${date} must contain the complete authoritative UTC date`)
    }
  }

  for (const team of Object.keys(context.teams)) {
    ensureLeague(context.teams[team]?.league ?? 'Unknown', state.leagueScores, state.previousLeagueScores, state.leagueWins, state.leagueLosses, state.leagueExpectedWins, state.leagueOpponentRatingSums, state.leagueForms, state.leagueMatchCounts)
  }
  for (const dateMatches of replayGroups) {
    processRatingUtcDateBoundary({
      dateMatches,
      teams: context.teams,
      state,
      lastDate: context.lastDate,
      pregamePlayerRatingEdges: context.pregamePlayerRatingEdges,
      onSeriesPassDate,
    })
  }
  stateRecencyTargetDate.set(state, context.lastDate)
  return state
}

/** Checkpoint factor sums were evaluated against the prior corpus end date. */
function rebaseCheckpointRecencyFactors(state: RatingRunState, lastDate: string) {
  for (const [team, factors] of state.factorSums) {
    const history = state.histories.get(team) ?? []
    state.factorSums.set(team, {
      ...factors,
      recency: history.reduce((sum, point) => sum + recencyWeight(point.date, lastDate), 0),
    })
  }
}

export type RatingUtcDateBoundaryInput = {
  dateMatches: MatchRecord[]
  teams: Record<string, TeamProfile>
  state: RatingRunState
  lastDate: string
  pregamePlayerRatingEdges: Map<string, PregamePlayerRatingEdge>
  onSeriesPassDate?: SeriesPassObserver
}

export function prepareRatingUtcDateBoundary({
  dateMatches,
  teams,
  state,
  onDateStart,
}: Pick<RatingUtcDateBoundaryInput, 'dateMatches' | 'teams' | 'state'> & { onDateStart?: () => void }) {
  const firstMatch = dateMatches[0]
  if (!firstMatch) throw new Error('A rating UTC date boundary cannot be empty')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(firstMatch.date)) {
    throw new Error(`Invalid UTC rating boundary date: ${firstMatch.date}`)
  }
  if (dateMatches.some((match) => match.date !== firstMatch.date)) {
    throw new Error(`Rating boundary ${firstMatch.date} contains matches from another UTC date`)
  }
  if (state.processedThroughUtcDate && firstMatch.date <= state.processedThroughUtcDate) {
    throw new Error(`Rating boundary ${firstMatch.date} does not follow ${state.processedThroughUtcDate}`)
  }

  applyCompletedPlacementResiduals({
    cutoffDate: firstMatch.date,
    eventTrackers: state.eventTrackers,
    teams,
    ratings: state.ratings,
    leagueScores: state.leagueScores,
    previousLeagueScores: state.previousLeagueScores,
    leagueLastEvents: state.leagueLastEvents,
    leagueLastUpdated: state.leagueLastUpdated,
    leaguePlacementDeltas: state.leaguePlacementDeltas,
    latestRatingUpdates: state.latestRatingUpdates,
  })
  onDateStart?.()

  applyEntityLocalContextDecayForDate(
    dateMatches,
    teams,
    [state.ratings, state.executionRatings],
    state.momentums,
    state.leagueScores,
    {
      teamLastRatedDates: state.teamLastRatedDates,
      teamLastSeasons: state.teamLastSeasons,
      teamLastSplits: state.teamLastSplits,
      leagueLastRatedDates: state.leagueLastRatedDates,
      leagueLastSeasons: state.leagueLastSeasons,
      leagueLastSplits: state.leagueLastSplits,
      lastPatchByTeam: state.lastPatchByTeam,
    },
    {
      initialTeamRating,
      recencyHalfLifeDays,
      normalPatchTeamRetention,
      splitBreakTeamRetention,
      seasonStartTeamRetention,
      splitBreakLeagueRetention,
      seasonStartLeagueRetention,
      splitBreakMinimumGapDays,
      momentumSplitRetention,
      momentumPatchRetention,
    },
  )

  for (const match of dateMatches) {
    ensureMatchRunEntities(state, match, teams)
    ensureLeague(homeLeagueForMatch(match, 'A', teams), state.leagueScores, state.previousLeagueScores, state.leagueWins, state.leagueLosses, state.leagueExpectedWins, state.leagueOpponentRatingSums, state.leagueForms, state.leagueMatchCounts)
    ensureLeague(homeLeagueForMatch(match, 'B', teams), state.leagueScores, state.previousLeagueScores, state.leagueWins, state.leagueLosses, state.leagueExpectedWins, state.leagueOpponentRatingSums, state.leagueForms, state.leagueMatchCounts)
  }

  startEventTrackersForDate(dateMatches, state.eventTrackers, teams, state.ratings, state.momentums, state.rosterPriorOffsets, state.uncertainties, state.leagueScores, state.leagueMatchCounts)
}

export function processRatingUtcDateBoundary(input: RatingUtcDateBoundaryInput) {
  const { dateMatches, teams, state, lastDate, pregamePlayerRatingEdges, onSeriesPassDate } = input
  let dateStart: SeriesPassDateStart | undefined
  prepareRatingUtcDateBoundary({
    ...input,
    onDateStart: onSeriesPassDate && (() => { dateStart = observeSeriesPassDateStart(dateMatches, teams, state) }),
  })
  const firstMatch = dateMatches[0]
  const sideAdjustments = sideAdjustmentsFromSamples(state.sideAdjustmentSamples)
  const batch = ratingBatchSnapshot(state, dateMatches, teams)
  const canonicalSeries = resolveCanonicalSeries(dateMatches)
  const predictionsByMatchId = emitPregamePredictionsForDate({
    matches: dateMatches,
    teams,
    state,
    pregamePlayerRatingEdges,
    sideAdjustments,
    batch,
    canonicalSeries,
  })
  const capture = processRatingSeriesForDate({
    matches: dateMatches,
    teams,
    state,
    sideAdjustments,
    lastDate,
    pregamePlayerRatingEdges,
    capture: onSeriesPassDate !== undefined,
    dateStart,
    batch,
    canonicalSeries,
    predictionsByMatchId,
  })
  for (const team of new Set(dateMatches.flatMap(match => [match.teamA, match.teamB]))) {
    const latest = state.histories.get(team)?.at(-1)
    if (latest?.date !== firstMatch.date) continue
    const league = teams[team]?.league ?? 'Unknown'
    const score = effectiveLeagueRating(league, state.leagueScores.get(league) ?? leagueTierFor(league).priorRating, state.leagueMatchCounts.get(league) ?? 0)
    latest.predictiveRating = predictiveStanding(state, team, score).predictiveRating
  }
  state.processedThroughUtcDate = firstMatch.date
  state.processedThroughUtcDateMatchIds = dateMatches
    .map(replayMatchIdentity)
    .sort()
  if (onSeriesPassDate) onSeriesPassDate(withSeriesPassCommit(capture!, state))
}

export function finalizeRatingRunStateAtUtcBoundary(
  state: RatingRunState,
  teams: Record<string, TeamProfile>,
) {
  const processedThroughUtcDate = state.processedThroughUtcDate
  if (!processedThroughUtcDate) return undefined
  applyCompletedPlacementResiduals({
    cutoffDate: utcDateAfter(processedThroughUtcDate),
    eventTrackers: state.eventTrackers,
    teams,
    ratings: state.ratings,
    leagueScores: state.leagueScores,
    previousLeagueScores: state.previousLeagueScores,
    leagueLastEvents: state.leagueLastEvents,
    leagueLastUpdated: state.leagueLastUpdated,
    leaguePlacementDeltas: state.leaguePlacementDeltas,
    latestRatingUpdates: state.latestRatingUpdates,
  })
  return processedThroughUtcDate
}

function utcDateAfter(date: string) {
  const parsed = new Date(`${date}T00:00:00.000Z`)
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new Error(`Invalid processed-through UTC date ${date}`)
  }
  parsed.setUTCDate(parsed.getUTCDate() + 1)
  return parsed.toISOString().slice(0, 10)
}

export function buildRankingModel(
  matches: MatchRecord[],
  teams: Record<string, TeamProfile>,
  {
    tournamentLifecycles = new Map(),
    precomputedPregamePlayerRatingEdges,
  }: {
    tournamentLifecycles?: ReadonlyMap<string, PlacementTournamentLifecycle>
    precomputedPregamePlayerRatingEdges?: Map<string, PregamePlayerRatingEdge>
  } = {},
): RankingModelOutput {
  const context = createRatingReplayContext(matches, teams, {
    tournamentLifecycles,
    precomputedPregamePlayerRatingEdges,
  })
  const state = replayRatingDates({ context, replayMatches: context.authoritativeMatches })
  return materializeRankingModel({ context, state })
}

export function buildRankingModelsAtCutoffs(
  allMatches: readonly MatchRecord[],
  allTeams: Record<string, TeamProfile>,
  cutoffs: readonly { key: string; endDate: string; teams: Record<string, TeamProfile> }[],
  { tournamentLifecycles = new Map() }: { tournamentLifecycles?: ReadonlyMap<string, PlacementTournamentLifecycle> } = {},
): Map<string, RankingModelOutput> {
  const results = new Map<string, RankingModelOutput>()
  if (cutoffs.length === 0) return results
  const fullContext = createRatingReplayContext(allMatches, allTeams, { tournamentLifecycles })
  const sortedMatches = fullContext.authoritativeMatches
  const byDate = new Map<string, MatchRecord[]>()
  for (const match of sortedMatches) {
    let list = byDate.get(match.date)
    if (!list) {
      list = []
      byDate.set(match.date, list)
    }
    list.push(match)
  }
  const uniqueDates = [...byDate.keys()]
  const orderedCutoffs = [...cutoffs].sort((a, b) => compareCodeUnits(a.endDate, b.endDate))
  let state: RatingRunState | undefined
  let dateIndex = 0
  let prefixCount = 0
  const prefixMatches: MatchRecord[] = []
  for (const cutoff of orderedCutoffs) {
    while (dateIndex < uniqueDates.length && uniqueDates[dateIndex] <= cutoff.endDate) {
      const dateMatches = byDate.get(uniqueDates[dateIndex])!
      state = replayRatingDates({
        context: fullContext,
        ...(state ? { state } : {}),
        replayMatches: dateMatches,
      })
      for (const m of dateMatches) prefixMatches.push(m)
      prefixCount += dateMatches.length
      dateIndex += 1
    }
    if (prefixCount === 0 || !state) {
      results.set(cutoff.key, buildRankingModel([], cutoff.teams, { tournamentLifecycles }))
      continue
    }
    const snapshotMatches = prefixMatches.slice()
    const snapshotLastDate = snapshotMatches.at(-1)!.date
    const clonedState = structuredClone(state)
    if (snapshotLastDate !== fullContext.lastDate) {
      rebaseCheckpointRecencyFactors(clonedState, snapshotLastDate)
    }
    const cutoffContext: RatingReplayContext = {
      authoritativeMatches: snapshotMatches,
      eventWeightContext: eventWeightContextForMatches(snapshotMatches),
      lastDate: snapshotLastDate,
      teams: cutoff.teams,
      pregamePlayerRatingEdges: fullContext.pregamePlayerRatingEdges,
      teamRosterBasis: rosterBasisByTeam(snapshotMatches),
      tournamentLifecycles,
    }
    results.set(cutoff.key, materializeRankingModel({ context: cutoffContext, state: clonedState }))
  }
  return results
}

function predictiveStanding(state: RatingRunState, team: string, leagueScore: number) {
  const baseRating = state.ratings.get(team) ?? initialTeamRating
  const components = {
    leagueAnchor: powerRating(initialTeamRating, leagueScore),
    teamStableOffset: baseRating - initialTeamRating,
    rosterPriorOffset: state.rosterPriorOffsets.get(team) ?? 0,
    momentum: state.momentums.get(team) ?? 0,
    contextAdjustment: ((state.executionRatings.get(team) ?? initialTeamRating) - baseRating) * executionResidualPredictionWeight,
    uncertainty: Math.round(state.uncertainties.get(team) ?? maximumUncertainty),
  }
  return { components, predictiveRating: Number(ratingFromComponents(components).toFixed(2)) }
}

export function materializeRankingModel({
  context,
  state,
}: {
  context: RatingReplayContext
  state: RatingRunState
}): RankingModelOutput {
  const sortedMatches = context.authoritativeMatches
  const teams = context.teams
  const teamRosterBasis = context.teamRosterBasis
  const {
    ratings,
    previousDisplayRatings,
    latestRatingUpdates,
    wins,
    losses,
    forms,
    histories,
    factorSums,
    factorCounts,
    leagueScores,
    previousLeagueScores,
    uncertainties,
    leagueWins,
    leagueLosses,
    leagueExpectedWins,
    leagueOpponentRatingSums,
    leagueForms,
    leagueMatchCounts,
    leagueLastEvents,
    leagueLastUpdated,
    leagueHistory,
    predictions,
    currentRosterContinuity,
  } = state
  const lastDate = context.lastDate

  finalizeRatingRunStateAtUtcBoundary(state, teams)

  const leagues = buildLeagueStrengths(
    teams,
    leagueScores,
    previousLeagueScores,
    leagueWins,
    leagueLosses,
    leagueExpectedWins,
    leagueOpponentRatingSums,
    leagueForms,
    leagueMatchCounts,
    leagueLastEvents,
    leagueLastUpdated,
    { initialLeagueRating, leagueEloWeight },
  )

  const leagueLastPlayed = leagueLastPlayedDates(histories, (team) => teams[team]?.league)
  const draftStandings = Array.from(ratings.entries())
    .map(([team]) => {
      const profile = teams[team] ?? { name: team, code: team.slice(0, 3).toUpperCase(), region: 'International' as Region, league: 'Unknown' }
      const baseRating = ratings.get(team) ?? initialTeamRating
      const leagueTier = leagueTierFor(profile.league)
      const leagueScore = effectiveLeagueRating(profile.league, leagueScores.get(profile.league) ?? leagueTier.priorRating, leagueMatchCounts.get(profile.league) ?? 0)
      const previousLeagueScore = effectiveLeagueRating(profile.league, previousLeagueScores.get(profile.league) ?? leagueTier.priorRating, leagueMatchCounts.get(profile.league) ?? 0)
      const history = histories.get(team) ?? []
      const eligibilityHistory = matchLevelEligibilityHistory(history)
      const currentLeagueAdjustment = leagueAdjustment(baseRating, leagueScore)
      const rawUncertainty = uncertainties.get(team) ?? maximumUncertainty
      const uncertainty = Math.round(rawUncertainty)
      const { components, predictiveRating } = predictiveStanding(state, team, leagueScore)
      const predictiveUncertainty = Number(rawUncertainty.toFixed(2))
      const priorDisplayRating = previousDisplayRatings.get(team) ?? initialTeamRating
      const factors = averageFactors(factorSums.get(team), factorCounts.get(team) ?? 0)
      const recentEvents = Array.from(new Set(history.slice(-4).map((point) => point.event))).reverse()
      const eligibility = evaluateTeamEligibility({
        history: eligibilityHistory,
        lastDate,
        leagueLastPlayed: leagueLastPlayed.get(profile.league),
        uncertainty,
        league: profile.league,
        leagueTier: leagueTier.tier,
        leagueInternationalMatches: leagueMatchCounts.get(profile.league) ?? 0,
        isDevelopmentalTeam: isDevelopmentalTeamName(team),
      })

      return {
        team,
        code: profile.code,
        region: profile.region,
        league: profile.league,
        rosterBasis: teamRosterBasis.get(team) ?? 'unknown',
        rosterContinuity: roundedContinuity(currentRosterContinuity.get(team)),
        baseRating: Math.round(baseRating),
        leagueScore: Math.round(leagueScore),
        leagueAdjustment: currentLeagueAdjustment,
        leagueDelta: Math.round(leagueScore - previousLeagueScore),
        ratingComponents: components,
        ratingUpdate: latestRatingUpdates.get(team) ?? emptyRatingUpdateLedger(),
        rating: predictiveRating,
        predictiveRating,
        predictiveUncertainty,
        previousRating: Math.round(priorDisplayRating),
        delta: Math.round(predictiveRating - priorDisplayRating),
        rank: 0,
        previousRank: 0,
        movement: 0,
        wins: wins.get(team) ?? 0,
        losses: losses.get(team) ?? 0,
        confidence: confidenceFor({
          history: eligibilityHistory,
          uncertainty,
          eligibility,
          rosterBasis: teamRosterBasis.get(team) ?? 'unknown',
          lastDate,
        }),
        uncertainty,
        form: forms.get(team) ?? [],
        strongestFactor: strongestFactor(factors),
        eligibility,
        factors,
        history,
        recentEvents,
      }
    })
  const previousRankMap = makeStandingRankMap(draftStandings, (standing) => standing.previousRating)
  const standings = draftStandings
    .sort((a, b) => compareStandingsByRating(a, b, (standing) => standing.rating))
    .map((standing, index) => {
      const rank = index + 1
      const previousRank = previousRankMap.get(standing.team) ?? rank
      return { ...standing, rank, previousRank, movement: previousRank - rank }
    })

  return {
    standings,
    leagues,
    events: buildEventSummaries(sortedMatches, histories),
    seasons: buildSeasonSummaries(sortedMatches, standings),
    regions: Array.from(new Set(standings.map((standing) => standing.region))).sort(),
    leagueHistory,
    predictions,
  }
}

function compareReplayMatches(left: MatchRecord, right: MatchRecord) {
  return compareCodeUnits(left.date, right.date)
    || compareCodeUnits(left.datetimeUtc ?? '', right.datetimeUtc ?? '')
    || (left.gameNumber ?? 0) - (right.gameNumber ?? 0)
    || compareCodeUnits(replayMatchIdentity(left), replayMatchIdentity(right))
}

function replayMatchIdentity(match: MatchRecord) {
  return match.officialGameId ?? match.sourceGameId ?? match.id
}

function averageFactors(sum?: FactorBreakdown, count = 0): FactorBreakdown {
  if (!sum || count === 0) return { context: 0, recency: 0, execution: 0, opponent: 0, league: 0.5 }
  return {
    context: Number((sum.context / count).toFixed(3)),
    recency: Number((sum.recency / count).toFixed(3)),
    execution: Number((sum.execution / count).toFixed(3)),
    opponent: Number((sum.opponent / count).toFixed(3)),
    league: Number((sum.league / count).toFixed(3)),
  }
}

function makeStandingRankMap(standings: TeamStanding[], ratingFor: (standing: TeamStanding) => number) {
  return new Map(
    [...standings]
      .sort((a, b) => compareStandingsByRating(a, b, ratingFor))
      .map((standing, index) => [standing.team, index + 1]),
  )
}

function compareStandingsByRating(
  a: TeamStanding,
  b: TeamStanding,
  ratingFor: (standing: TeamStanding) => number,
) {
  return Number(b.eligibility.eligible) - Number(a.eligibility.eligible)
    || ratingFor(b) - ratingFor(a)
    || compareCodeUnits(a.team, b.team)
}

function strongestFactor(factors: FactorBreakdown): keyof FactorBreakdown {
  let strongest: keyof FactorBreakdown = 'context'
  let strongestValue = Number.NEGATIVE_INFINITY
  for (const [factor, value] of Object.entries(factors) as [keyof FactorBreakdown, number][]) {
    if (value > strongestValue) {
      strongest = factor
      strongestValue = value
    }
  }
  return strongest
}

function daysBetween(date: string, lastDate: string) {
  return Math.max(0, Math.floor((Date.parse(lastDate) - Date.parse(date)) / 86_400_000))
}

function confidenceFor({
  history,
  uncertainty,
  eligibility,
  rosterBasis,
  lastDate,
}: {
  history: TeamHistoryPoint[]
  uncertainty: number
  eligibility: TeamStanding['eligibility']
  rosterBasis: RosterBasis
  lastDate: string
}) {
  const volume = clamp(history.length / 20, 0, 1)
  const daysSinceLastMatch = history.at(-1)?.date ? daysBetween(history.at(-1)!.date, lastDate) : 365
  const recency = clamp(1 - daysSinceLastMatch / 120, 0, 1)
  const uncertaintyEvidence = clamp((maximumUncertainty - uncertainty) / (maximumUncertainty - 35), 0, 1)
  const rosterEvidence = rosterBasis === 'sourced' ? 1 : rosterBasis === 'assumed-continuous' ? 0.55 : 0.3
  const base = 0.4 * volume + 0.25 * recency + 0.25 * uncertaintyEvidence + 0.1 * rosterEvidence
  const eligibilityScale = eligibility.eligible ? 1 : eligibility.reasons.includes('stale') ? 0.55 : 0.72
  return Math.min(99, Math.round(base * eligibilityScale * 100))
}

export function isDevelopmentalTeamName(team: string) {
  return /\b(?:academy|challengers?|youth)\b/i.test(team)
}
