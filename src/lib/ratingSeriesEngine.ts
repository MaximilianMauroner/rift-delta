import type { ExactPregameProbabilityState } from '../domains/rankings/internal/projections/pregameForecastTypes.ts'
import { effectiveLeagueRating, leaguePriorFor } from '../domains/rankings/internal/policy/leagueTiers.ts'
import type {
  FactorBreakdown,
  LeagueStrengthHistoryPoint,
  MatchRecord,
  PregamePrediction,
  RatingComponents,
  RatingUpdateLedger,
  Region,
  TeamHistoryPoint,
  TeamProfile,
} from '../domains/rankings/types.ts'
import {
  executionResidualPredictionWeight,
  executionResidualShadowWeight,
  executionSoftOutcome,
  teamExecutionIndex,
} from '../domains/rankings/internal/policy/executionResidual.ts'
import { eventKFactorForMatch, eventWeightForMatch } from '../domains/rankings/internal/replay/eventWeighting.ts'
import { updateLeagueStrengthForSeries } from '../domains/rankings/internal/replay/leagueRatings.ts'
import { homeLeagueForMatch, sourceTraceFor } from '../domains/rankings/internal/evidence/matchContext.ts'
import type { PregamePlayerRatingEdge } from '../domains/rankings/internal/players/playerModel.ts'
import { trackMatchForPlacement } from '../domains/rankings/internal/replay/placementResiduals.ts'
import { predictionSegmentsFor, recordTeamContext } from '../domains/rankings/internal/projections/predictionContext.ts'
import { predictionVariantFromWinProbability } from '../domains/rankings/internal/projections/predictionVariants.ts'
import {
  clamp,
  expectedScore,
  gameKFor,
  isInternationalMatch,
  leagueAdjustment,
  normalize,
  nextUncertainty,
  powerRating,
  publishedRosterPriorOffset,
  ratingComponents,
  ratingFromComponents,
  recencyWeight,
  roundedRatingUpdateLedger,
} from '../domains/rankings/internal/replay/ratingCalculations.ts'
import type { RatingRunState } from '../domains/rankings/internal/replay/ratingRunState.ts'
import { makeRankMap } from '../domains/rankings/internal/replay/ratingRunState.ts'
import { applyRosterContinuityForSeries, roundedContinuity } from '../domains/rankings/internal/replay/rosterContinuityRating.ts'
import { recordSideAdjustmentSample, sideAdjustmentFor } from '../domains/rankings/internal/replay/sideAdjustments.ts'
import { resolveCanonicalSeries, type CanonicalSeries } from '../domains/rankings/internal/evidence/seriesResolver.ts'
import { neutralWinProbability } from '../domains/rankings/internal/queries/winProbability.ts'
import { calculateSeriesResultUpdate, seriesStrengthSignal, type SeriesResultInput } from '../domains/rankings/internal/replay/seriesResultUpdate.ts'
import { SeriesPassRecorder, type SeriesPassDateStart } from '../domains/rankings/internal/replay/seriesPassCapture.ts'
import type { SeriesPassSample } from '../domains/rankings/internal/replay/seriesPass.ts'
import {
  initialTeamRating,
  latentStrengthResultBudgetShares,
  maximumUncertainty,
  momentumCap,
  momentumGameDecay,
  playerRatingPredictionWeight,
  playerRatingShadowWeight,
  ratingUpdateRecencyWeight,
  transparentGprModelMetadata,
  winProbabilityEloScale,
} from '../domains/rankings/internal/policy/modelConfig.ts'

type PregamePlayerRatingEdges = Map<string, PregamePlayerRatingEdge>

export type RatingBatchSnapshot = Pick<RatingRunState,
  'ratings' | 'executionRatings' | 'momentums' | 'rosterPriorOffsets' | 'uncertainties' | 'leagueScores' | 'leagueMatchCounts'
>

export function ratingBatchSnapshot(
  state: RatingRunState,
  matches: readonly MatchRecord[],
  teams: Record<string, TeamProfile>,
): RatingBatchSnapshot {
  const ratings = new Map<string, number>()
  const executionRatings = new Map<string, number>()
  const momentums = new Map<string, number>()
  const rosterPriorOffsets = new Map<string, number>()
  const uncertainties = new Map<string, number>()
  const leagueScores = new Map<string, number>()
  const leagueMatchCounts = new Map<string, number>()
  const seenTeams = new Set<string>()
  const seenLeagues = new Set<string>()

  const copyTeam = (team: string) => {
    if (seenTeams.has(team)) return
    seenTeams.add(team)
    const rating = state.ratings.get(team)
    if (rating !== undefined) ratings.set(team, rating)
    const executionRating = state.executionRatings.get(team)
    if (executionRating !== undefined) executionRatings.set(team, executionRating)
    const momentum = state.momentums.get(team)
    if (momentum !== undefined) momentums.set(team, momentum)
    const rosterPriorOffset = state.rosterPriorOffsets.get(team)
    if (rosterPriorOffset !== undefined) rosterPriorOffsets.set(team, rosterPriorOffset)
    const uncertainty = state.uncertainties.get(team)
    if (uncertainty !== undefined) uncertainties.set(team, uncertainty)
  }

  const copyLeague = (league: string) => {
    if (seenLeagues.has(league)) return
    seenLeagues.add(league)
    const leagueScore = state.leagueScores.get(league)
    if (leagueScore !== undefined) leagueScores.set(league, leagueScore)
    const leagueMatchCount = state.leagueMatchCounts.get(league)
    if (leagueMatchCount !== undefined) leagueMatchCounts.set(league, leagueMatchCount)
  }

  for (const match of matches) {
    copyTeam(match.teamA)
    copyTeam(match.teamB)
    copyLeague(homeLeagueForMatch(match, 'A', teams))
    copyLeague(homeLeagueForMatch(match, 'B', teams))
  }

  return {
    ratings,
    executionRatings,
    momentums,
    rosterPriorOffsets,
    uncertainties,
    leagueScores,
    leagueMatchCounts,
  }
}

export function emitPregamePredictionsForDate({
  matches,
  teams,
  state,
  pregamePlayerRatingEdges,
  sideAdjustments,
  onExactState,
  batch = ratingBatchSnapshot(state, matches, teams),
  canonicalSeries = resolveCanonicalSeries(matches),
}: {
  matches: MatchRecord[]
  teams: Record<string, TeamProfile>
  state: RatingRunState
  pregamePlayerRatingEdges: PregamePlayerRatingEdges
  sideAdjustments: Map<string, number>
  onExactState?: (state: ExactPregameProbabilityState) => void
  batch?: RatingBatchSnapshot
  canonicalSeries?: readonly CanonicalSeries[]
}): Map<string, PregamePrediction> {
  const emittedByMatchId = new Map<string, PregamePrediction>()
  for (const series of canonicalSeries) {
    for (const match of series.games) {
      const prediction = pregamePredictionForMatch({
        match,
        series,
        teams,
        state,
        batch,
        pregamePlayerRatingEdges,
        sideAdjustments,
        onExactState,
      })
      state.predictions.push(prediction)
      emittedByMatchId.set(prediction.id, prediction)
    }
  }
  return emittedByMatchId
}

export function processRatingSeriesForDate({
  matches,
  teams,
  state,
  sideAdjustments,
  lastDate,
  pregamePlayerRatingEdges,
  capture = false,
  dateStart,
  batch = ratingBatchSnapshot(state, matches, teams),
  canonicalSeries = resolveCanonicalSeries(matches),
  predictionsByMatchId,
}: {
  matches: MatchRecord[]
  teams: Record<string, TeamProfile>
  state: RatingRunState
  sideAdjustments: Map<string, number>
  lastDate: string
  pregamePlayerRatingEdges: PregamePlayerRatingEdges
  capture?: boolean
  /** The state before date preparation, which makes the capture a date start. */
  dateStart?: SeriesPassDateStart
  batch?: RatingBatchSnapshot
  canonicalSeries?: readonly CanonicalSeries[]
  predictionsByMatchId?: ReadonlyMap<string, PregamePrediction>
}) {
  const groups = ratingSeriesGroupsForDate(canonicalSeries, state.predictions, predictionsByMatchId)
  const resultRatings = new Map(batch.ratings)
  const recorder = capture ? new SeriesPassRecorder({
    groups, matches, profiles: teams, state, lastDate, sideAdjustments, playerEdges: pregamePlayerRatingEdges, dateStart,
  }) : undefined
  for (const [seriesIndex, series] of groups.entries()) {
    const preserved = applyRosterContinuityForSeries(
      series.finalMatch,
      [state.ratings, state.executionRatings, resultRatings],
      state.uncertainties,
      state.lastRosterByTeam,
      state.currentRosterContinuity,
      pregamePlayerRatingEdges.get(series.finalMatch.id),
    )
    recorder?.recordRosterRetention(seriesIndex, preserved)
    processRatingSeries({ series, teams, state, batch, resultRatings, sideAdjustments, lastDate, pregamePlayerRatingEdges, recorder, seriesIndex })
  }
  return recorder?.finish()
}

function pregamePredictionForMatch({
  match,
  series,
  teams,
  state,
  batch,
  pregamePlayerRatingEdges,
  sideAdjustments,
  onExactState,
}: {
  match: MatchRecord
  series: CanonicalSeries
  teams: Record<string, TeamProfile>
  state: RatingRunState
  batch: RatingBatchSnapshot
  pregamePlayerRatingEdges: PregamePlayerRatingEdges
  sideAdjustments: Map<string, number>
  onExactState?: (state: ExactPregameProbabilityState) => void
}): PregamePrediction {
  const leagueA = homeLeagueForMatch(match, 'A', teams)
  const leagueB = homeLeagueForMatch(match, 'B', teams)
  const ratingA = batch.ratings.get(match.teamA) ?? initialTeamRating
  const ratingB = batch.ratings.get(match.teamB) ?? initialTeamRating
  const executionRatingA = batch.executionRatings.get(match.teamA) ?? initialTeamRating
  const executionRatingB = batch.executionRatings.get(match.teamB) ?? initialTeamRating
  const leagueScoreA = effectiveLeagueRating(leagueA, batch.leagueScores.get(leagueA) ?? leaguePriorFor(leagueA), batch.leagueMatchCounts.get(leagueA) ?? 0)
  const leagueScoreB = effectiveLeagueRating(leagueB, batch.leagueScores.get(leagueB) ?? leaguePriorFor(leagueB), batch.leagueMatchCounts.get(leagueB) ?? 0)
  const powerRatingA = powerRating(ratingA, leagueScoreA)
  const powerRatingB = powerRating(ratingB, leagueScoreB)
  const executionPowerRatingA = powerRating(executionRatingA, leagueScoreA)
  const executionPowerRatingB = powerRating(executionRatingB, leagueScoreB)
  const executionResidualAdjustmentA = executionPowerRatingA - powerRatingA
  const executionResidualAdjustmentB = executionPowerRatingB - powerRatingB
  const playerRatingEdge = pregamePlayerRatingEdges.get(match.id)
  const playerRatingAdjustmentA = playerRatingEdge?.teamAAdjustment ?? 0
  const playerRatingAdjustmentB = playerRatingEdge?.teamBAdjustment ?? 0
  const rosterPriorOffsetA = playerRatingEdge?.teamAEvidenceBasis === 'prior-observed'
    ? playerRatingAdjustmentA * playerRatingPredictionWeight
    : batch.rosterPriorOffsets.get(match.teamA) ?? 0
  const rosterPriorOffsetB = playerRatingEdge?.teamBEvidenceBasis === 'prior-observed'
    ? playerRatingAdjustmentB * playerRatingPredictionWeight
    : batch.rosterPriorOffsets.get(match.teamB) ?? 0
  const momentumA = batch.momentums.get(match.teamA) ?? 0
  const momentumB = batch.momentums.get(match.teamB) ?? 0
  const noExecutionRatingA = powerRatingA + rosterPriorOffsetA + momentumA
  const noExecutionRatingB = powerRatingB + rosterPriorOffsetB + momentumB
  const predictionRatingA = noExecutionRatingA + executionResidualAdjustmentA * executionResidualPredictionWeight
  const predictionRatingB = noExecutionRatingB + executionResidualAdjustmentB * executionResidualPredictionWeight
  const hasKnownOppositeSides = (match.teamASide === 'blue' && match.teamBSide === 'red')
    || (match.teamASide === 'red' && match.teamBSide === 'blue')
  const sideScale = winProbabilityEloScale / 400
  const sideAdjustmentA = hasKnownOppositeSides ? sideAdjustmentFor(match, 'A', sideAdjustments) * sideScale : 0
  const sideAdjustmentB = hasKnownOppositeSides ? sideAdjustmentFor(match, 'B', sideAdjustments) * sideScale : 0
  const publishedRatingA = predictionRatingA + sideAdjustmentA
  const publishedRatingB = predictionRatingB + sideAdjustmentB
  const playerAdjustedRatingA = powerRatingA + playerRatingAdjustmentA * playerRatingShadowWeight + momentumA + sideAdjustmentA
  const playerAdjustedRatingB = powerRatingB + playerRatingAdjustmentB * playerRatingShadowWeight + momentumB + sideAdjustmentB
  const executionBaselineRatingA = noExecutionRatingA + sideAdjustmentA
  const executionBaselineRatingB = noExecutionRatingB + sideAdjustmentB
  const executionAdjustedRatingA = noExecutionRatingA + executionResidualAdjustmentA * executionResidualShadowWeight + sideAdjustmentA
  const executionAdjustedRatingB = noExecutionRatingB + executionResidualAdjustmentB * executionResidualShadowWeight + sideAdjustmentB
  const teamOnlyPrediction = neutralWinProbability(
    { team: match.teamA, rating: powerRatingA, uncertainty: batch.uncertainties.get(match.teamA) ?? maximumUncertainty },
    { team: match.teamB, rating: powerRatingB, uncertainty: batch.uncertainties.get(match.teamB) ?? maximumUncertainty },
    series.format,
  )
  const executionBaselinePrediction = neutralWinProbability(
    { team: match.teamA, rating: executionBaselineRatingA, uncertainty: batch.uncertainties.get(match.teamA) ?? maximumUncertainty },
    { team: match.teamB, rating: executionBaselineRatingB, uncertainty: batch.uncertainties.get(match.teamB) ?? maximumUncertainty },
    series.format,
  )
  const publishedPrediction = neutralWinProbability(
    { team: match.teamA, rating: publishedRatingA, uncertainty: batch.uncertainties.get(match.teamA) ?? maximumUncertainty },
    { team: match.teamB, rating: publishedRatingB, uncertainty: batch.uncertainties.get(match.teamB) ?? maximumUncertainty },
    series.format,
  )
  const playerAdjustedPrediction = neutralWinProbability(
    { team: match.teamA, rating: playerAdjustedRatingA, uncertainty: batch.uncertainties.get(match.teamA) ?? maximumUncertainty },
    { team: match.teamB, rating: playerAdjustedRatingB, uncertainty: batch.uncertainties.get(match.teamB) ?? maximumUncertainty },
    series.format,
  )
  const executionAdjustedPrediction = neutralWinProbability(
    { team: match.teamA, rating: executionAdjustedRatingA, uncertainty: batch.uncertainties.get(match.teamA) ?? maximumUncertainty },
    { team: match.teamB, rating: executionAdjustedRatingB, uncertainty: batch.uncertainties.get(match.teamB) ?? maximumUncertainty },
    series.format,
  )
  const variants = {
    published: predictionVariantFromWinProbability(publishedPrediction, publishedRatingA, publishedRatingB),
    'team-only': predictionVariantFromWinProbability(teamOnlyPrediction, powerRatingA, powerRatingB),
    'player-adjusted': predictionVariantFromWinProbability(playerAdjustedPrediction, playerAdjustedRatingA, playerAdjustedRatingB),
    'execution-baseline': predictionVariantFromWinProbability(executionBaselinePrediction, executionBaselineRatingA, executionBaselineRatingB),
    'execution-adjusted': predictionVariantFromWinProbability(executionAdjustedPrediction, executionAdjustedRatingA, executionAdjustedRatingB),
  }

  onExactState?.({
    precision: 'full', policy: 'prior-date', throughDate: state.processedThroughUtcDate ?? '',
    home: { team: match.teamA, rating: predictionRatingA, uncertainty: batch.uncertainties.get(match.teamA)!,
      games: (state.wins.get(match.teamA) ?? 0) + (state.losses.get(match.teamA) ?? 0) },
    away: { team: match.teamB, rating: predictionRatingB, uncertainty: batch.uncertainties.get(match.teamB)!,
      games: (state.wins.get(match.teamB) ?? 0) + (state.losses.get(match.teamB) ?? 0) },
  })

  return {
    id: match.id,
    seriesId: series.id,
    date: match.date,
    event: match.event,
    patch: match.patch,
    bestOf: publishedPrediction.bestOf,
    formatBasis: series.formatBasis,
    formatConfidence: series.formatConfidence,
    teamA: match.teamA,
    teamB: match.teamB,
    teamASide: match.teamASide,
    teamBSide: match.teamBSide,
    actualWinner: match.winner,
    predictedWinner: publishedPrediction.teamAGameWinProbability >= 0.5 ? match.teamA : match.teamB,
    teamAGameWinProbability: publishedPrediction.teamAGameWinProbability,
    teamBGameWinProbability: publishedPrediction.teamBGameWinProbability,
    teamASeriesWinProbability: publishedPrediction.teamASeriesWinProbability,
    teamBSeriesWinProbability: publishedPrediction.teamBSeriesWinProbability,
    teamAExpectedSeriesPoints: publishedPrediction.teamAExpectedSeriesPoints,
    teamBExpectedSeriesPoints: publishedPrediction.teamBExpectedSeriesPoints,
    teamAGameWinProbabilityTeamOnly: teamOnlyPrediction.teamAGameWinProbability,
    teamBGameWinProbabilityTeamOnly: teamOnlyPrediction.teamBGameWinProbability,
    teamASeriesWinProbabilityTeamOnly: teamOnlyPrediction.teamASeriesWinProbability,
    teamBSeriesWinProbabilityTeamOnly: teamOnlyPrediction.teamBSeriesWinProbability,
    teamAGameWinProbabilityExecutionBaseline: executionBaselinePrediction.teamAGameWinProbability,
    teamBGameWinProbabilityExecutionBaseline: executionBaselinePrediction.teamBGameWinProbability,
    teamASeriesWinProbabilityExecutionBaseline: executionBaselinePrediction.teamASeriesWinProbability,
    teamBSeriesWinProbabilityExecutionBaseline: executionBaselinePrediction.teamBSeriesWinProbability,
    uncertaintyPenalty: publishedPrediction.uncertaintyPenalty,
    teamARating: Math.round(predictionRatingA),
    teamBRating: Math.round(predictionRatingB),
    teamAUncertainty: Math.round(batch.uncertainties.get(match.teamA) ?? maximumUncertainty),
    teamBUncertainty: Math.round(batch.uncertainties.get(match.teamB) ?? maximumUncertainty),
    teamAPregameWins: state.wins.get(match.teamA) ?? 0,
    teamAPregameLosses: state.losses.get(match.teamA) ?? 0,
    teamBPregameWins: state.wins.get(match.teamB) ?? 0,
    teamBPregameLosses: state.losses.get(match.teamB) ?? 0,
    teamARosterContinuity: roundedContinuity(state.currentRosterContinuity.get(match.teamA)),
    teamBRosterContinuity: roundedContinuity(state.currentRosterContinuity.get(match.teamB)),
    teamAPlayerRatingAdjustment: playerRatingAdjustmentA,
    teamBPlayerRatingAdjustment: playerRatingAdjustmentB,
    teamASideAdjustment: Number((sideAdjustmentA === 0 ? 0 : sideAdjustmentA).toFixed(1)),
    teamBSideAdjustment: Number((sideAdjustmentB === 0 ? 0 : sideAdjustmentB).toFixed(1)),
    teamAPlayerRatingCoverage: playerRatingEdge?.teamACoverage ?? 0,
    teamBPlayerRatingCoverage: playerRatingEdge?.teamBCoverage ?? 0,
    teamALineupEvidenceBasis: playerRatingEdge?.teamAEvidenceBasis ?? 'unavailable',
    teamBLineupEvidenceBasis: playerRatingEdge?.teamBEvidenceBasis ?? 'unavailable',
    teamALineupObservedAt: playerRatingEdge?.teamAObservedAt,
    teamBLineupObservedAt: playerRatingEdge?.teamBObservedAt,
    teamALineupFreshnessWeight: playerRatingEdge?.teamAFreshnessWeight ?? 0,
    teamBLineupFreshnessWeight: playerRatingEdge?.teamBFreshnessWeight ?? 0,
    teamAGameWinProbabilityPlayerAdjusted: playerAdjustedPrediction.teamAGameWinProbability,
    teamBGameWinProbabilityPlayerAdjusted: playerAdjustedPrediction.teamBGameWinProbability,
    teamASeriesWinProbabilityPlayerAdjusted: playerAdjustedPrediction.teamASeriesWinProbability,
    teamBSeriesWinProbabilityPlayerAdjusted: playerAdjustedPrediction.teamBSeriesWinProbability,
    playerRatingPredictionWeight,
    teamAExecutionResidualAdjustment: Number(executionResidualAdjustmentA.toFixed(1)),
    teamBExecutionResidualAdjustment: Number(executionResidualAdjustmentB.toFixed(1)),
    teamAGameWinProbabilityExecutionAdjusted: executionAdjustedPrediction.teamAGameWinProbability,
    teamBGameWinProbabilityExecutionAdjusted: executionAdjustedPrediction.teamBGameWinProbability,
    teamASeriesWinProbabilityExecutionAdjusted: executionAdjustedPrediction.teamASeriesWinProbability,
    teamBSeriesWinProbabilityExecutionAdjusted: executionAdjustedPrediction.teamBSeriesWinProbability,
    executionResidualPredictionWeight,
    variants,
    segments: [
      ...predictionSegmentsFor(match, teams, state.lastPatchByTeam, state.lastRosterFingerprintByTeam, series.format),
      ...lineupCoverageSegments(playerRatingEdge),
    ],
    trainingMatchCount: state.processedMatchCount,
    dataCutoff: state.previousMatch?.date,
    modelVersion: transparentGprModelMetadata.version,
    modelConfigHash: transparentGprModelMetadata.configHash,
    source: sourceTraceFor(match, series),
  }
}

function lineupCoverageSegments(edge: PregamePlayerRatingEdge | undefined): Array<'partial-lineup' | 'unknown-lineup'> {
  if (!edge || edge.teamAEvidenceBasis === 'unavailable' || edge.teamBEvidenceBasis === 'unavailable') return ['unknown-lineup']
  if (edge.teamALineupCompleteness === 'partial' || edge.teamBLineupCompleteness === 'partial') return ['partial-lineup']
  return []
}

function rosterPriorOffsetsForMatch(
  match: MatchRecord,
  pregamePlayerRatingEdges: PregamePlayerRatingEdges,
  previousRosterPriorOffsets: Map<string, number>,
) {
  const playerRatingEdge = pregamePlayerRatingEdges.get(match.id)
  return {
    teamA: rosterPriorOffsetForSide(match.teamARoster, playerRatingEdge?.teamAAdjustment, previousRosterPriorOffsets.get(match.teamA)),
    teamB: rosterPriorOffsetForSide(match.teamBRoster, playerRatingEdge?.teamBAdjustment, previousRosterPriorOffsets.get(match.teamB)),
  }
}

function rosterPriorOffsetForSide(
  roster: MatchRecord['teamARoster'],
  playerRatingAdjustment: number | undefined,
  previousRosterPriorOffset: number | undefined,
) {
  if (!roster) return previousRosterPriorOffset ?? 0
  return (playerRatingAdjustment ?? 0) * playerRatingPredictionWeight
}

function processRatingSeries({
  series,
  teams,
  state,
  batch,
  resultRatings,
  sideAdjustments,
  lastDate,
  pregamePlayerRatingEdges,
  recorder,
  seriesIndex,
}: {
  series: RatingSeriesGroup
  teams: Record<string, TeamProfile>
  state: RatingRunState
  batch: RatingBatchSnapshot
  resultRatings: ReadonlyMap<string, number>
  sideAdjustments: Map<string, number>
  lastDate: string
  pregamePlayerRatingEdges: PregamePlayerRatingEdges
  recorder?: SeriesPassRecorder
  seriesIndex: number
}) {
  const finalMatch = series.finalMatch
  const seriesLeagueA = homeLeagueForTeam(finalMatch, series.teamA, teams)
  const seriesLeagueB = homeLeagueForTeam(finalMatch, series.teamB, teams)
  const seriesRatingA = resultRatings.get(series.teamA) ?? initialTeamRating
  const seriesRatingB = resultRatings.get(series.teamB) ?? initialTeamRating
  const seriesRawLeagueScoreA = batch.leagueScores.get(seriesLeagueA) ?? leaguePriorFor(seriesLeagueA)
  const seriesRawLeagueScoreB = batch.leagueScores.get(seriesLeagueB) ?? leaguePriorFor(seriesLeagueB)
  const seriesLeagueScoreA = effectiveLeagueRating(seriesLeagueA, seriesRawLeagueScoreA, batch.leagueMatchCounts.get(seriesLeagueA) ?? 0)
  const seriesLeagueScoreB = effectiveLeagueRating(seriesLeagueB, seriesRawLeagueScoreB, batch.leagueMatchCounts.get(seriesLeagueB) ?? 0)
  const seriesPowerRatingA = powerRating(seriesRatingA, seriesLeagueScoreA)
  const seriesPowerRatingB = powerRating(seriesRatingB, seriesLeagueScoreB)
  const finalRosterPriorOffsets = rosterPriorOffsetsForMatch(finalMatch, pregamePlayerRatingEdges, batch.rosterPriorOffsets)
  const seriesRosterPriorOffsetA = finalMatch.teamA === series.teamA ? finalRosterPriorOffsets.teamA : finalRosterPriorOffsets.teamB
  const seriesRosterPriorOffsetB = finalMatch.teamB === series.teamB ? finalRosterPriorOffsets.teamB : finalRosterPriorOffsets.teamA
  const seriesMomentumA = batch.momentums.get(series.teamA) ?? 0
  const seriesMomentumB = batch.momentums.get(series.teamB) ?? 0
  const seriesCurrentPowerRatingA = seriesPowerRatingA + seriesRosterPriorOffsetA + seriesMomentumA
  const seriesCurrentPowerRatingB = seriesPowerRatingB + seriesRosterPriorOffsetB + seriesMomentumB
  const seriesUncertaintyA = batch.uncertainties.get(series.teamA) ?? maximumUncertainty
  const seriesUncertaintyB = batch.uncertainties.get(series.teamB) ?? maximumUncertainty
  const input: SeriesResultInput = {
    teams: [
      { team: series.teamA, league: seriesLeagueA, currentPowerRating: seriesCurrentPowerRatingA,
        uncertainty: seriesUncertaintyA, rosterContinuity: state.currentRosterContinuity.get(series.teamA) },
      { team: series.teamB, league: seriesLeagueB, currentPowerRating: seriesCurrentPowerRatingB,
        uncertainty: seriesUncertaintyB, rosterContinuity: state.currentRosterContinuity.get(series.teamB) },
    ],
    bestOf: series.bestOf, observedOutcomeA: series.observedOutcomeA, observedOutcomeB: series.observedOutcomeB,
    strengthSignal: series.strengthSignal, eventK: eventKFactorForMatch(finalMatch, state.eventWeightContext),
    international: isInternationalMatch(finalMatch),
  }
  const nodeResult = calculateSeriesResultUpdate(input)
  recorder?.recordSeries(seriesIndex, input, nodeResult)
  const {
    expectedOutcomeA, expectedOutcomeB, leagueSignalShare, teamFormShare,
    seriesResidualA, seriesResidualB, seriesResultEvidenceA, seriesResultEvidenceB,
    uncertaintyMultiplierA, uncertaintyMultiplierB, rosterMultiplierA, rosterMultiplierB,
    stableTransferWeightA, stableTransferWeightB, appliedTeamStableShareA, appliedTeamStableShareB,
    baseStableDeltaA, baseStableDeltaB, baseFormDeltaA, baseFormDeltaB, baseLeagueDeltaA, baseLeagueDeltaB,
    seriesDeltaA, seriesDeltaB,
  } = nodeResult
  const seriesDeltaByTeam = new Map([[series.teamA, seriesDeltaA], [series.teamB, seriesDeltaB]])
  const seriesResidualByTeam = new Map([[series.teamA, seriesResidualA], [series.teamB, seriesResidualB]])
  const seriesEvidenceByTeam = new Map([[series.teamA, seriesResultEvidenceA], [series.teamB, seriesResultEvidenceB]])
  const seriesBaseStableByTeam = new Map([[series.teamA, baseStableDeltaA], [series.teamB, baseStableDeltaB]])
  const seriesBaseFormByTeam = new Map([[series.teamA, baseFormDeltaA], [series.teamB, baseFormDeltaB]])
  const seriesBaseLeagueByTeam = new Map([[series.teamA, baseLeagueDeltaA], [series.teamB, baseLeagueDeltaB]])
  const seriesUncertaintyMultiplierByTeam = new Map([[series.teamA, uncertaintyMultiplierA], [series.teamB, uncertaintyMultiplierB]])
  const seriesRosterMultiplierByTeam = new Map([[series.teamA, rosterMultiplierA], [series.teamB, rosterMultiplierB]])
  const seriesExpectedByTeam = new Map([[series.teamA, expectedOutcomeA], [series.teamB, expectedOutcomeB]])
  const seriesObservedByTeam = new Map([[series.teamA, series.observedOutcomeA], [series.teamB, series.observedOutcomeB]])
  const seriesExecutionRatings = new Map(batch.executionRatings)

  for (const [memberIndex, match] of series.matches.entries()) {
    processSeriesMember({
      recorder, seriesIndex, memberIndex,
      match,
      finalMatch,
      series,
      teams,
      state,
      batch,
      seriesExecutionRatings,
      sideAdjustments,
      lastDate,
      seriesDeltaByTeam,
      seriesResidualByTeam,
      seriesEvidenceByTeam,
      seriesBaseStableByTeam,
      seriesBaseFormByTeam,
      seriesBaseLeagueByTeam,
      seriesUncertaintyMultiplierByTeam,
      seriesRosterMultiplierByTeam,
      seriesExpectedByTeam,
      seriesObservedByTeam,
      stableTransferWeightA,
      stableTransferWeightB,
      appliedTeamStableShareA,
      appliedTeamStableShareB,
      teamFormShare,
      leagueSignalShare,
      pregamePlayerRatingEdges,
    })
  }
}

function processSeriesMember({
  recorder, seriesIndex, memberIndex,
  match,
  finalMatch,
  series,
  teams,
  state,
  batch,
  seriesExecutionRatings,
  sideAdjustments,
  lastDate,
  seriesDeltaByTeam,
  seriesResidualByTeam,
  seriesEvidenceByTeam,
  seriesBaseStableByTeam,
  seriesBaseFormByTeam,
  seriesBaseLeagueByTeam,
  seriesUncertaintyMultiplierByTeam,
  seriesRosterMultiplierByTeam,
  seriesExpectedByTeam,
  seriesObservedByTeam,
  stableTransferWeightA,
  stableTransferWeightB,
  appliedTeamStableShareA,
  appliedTeamStableShareB,
  teamFormShare,
  leagueSignalShare,
  pregamePlayerRatingEdges,
}: {
  recorder?: SeriesPassRecorder
  seriesIndex: number
  memberIndex: number
  match: MatchRecord
  finalMatch: MatchRecord
  series: RatingSeriesGroup
  teams: Record<string, TeamProfile>
  state: RatingRunState
  batch: RatingBatchSnapshot
  seriesExecutionRatings: Map<string, number>
  sideAdjustments: Map<string, number>
  lastDate: string
  seriesDeltaByTeam: Map<string, number>
  seriesResidualByTeam: Map<string, number>
  seriesEvidenceByTeam: Map<string, number>
  seriesBaseStableByTeam: Map<string, number>
  seriesBaseFormByTeam: Map<string, number>
  seriesBaseLeagueByTeam: Map<string, number>
  seriesUncertaintyMultiplierByTeam: Map<string, number>
  seriesRosterMultiplierByTeam: Map<string, number>
  seriesExpectedByTeam: Map<string, number>
  seriesObservedByTeam: Map<string, number>
  stableTransferWeightA: number
  stableTransferWeightB: number
  appliedTeamStableShareA: number
  appliedTeamStableShareB: number
  teamFormShare: number
  leagueSignalShare: number
  pregamePlayerRatingEdges: PregamePlayerRatingEdges
}) {
  const leagueHistoryStart = recorder ? state.leagueHistory.length : 0
  const ratingA = batch.ratings.get(match.teamA) ?? initialTeamRating
  const ratingB = batch.ratings.get(match.teamB) ?? initialTeamRating
  const executionRatingA = seriesExecutionRatings.get(match.teamA) ?? initialTeamRating
  const executionRatingB = seriesExecutionRatings.get(match.teamB) ?? initialTeamRating
  const leagueA = homeLeagueForMatch(match, 'A', teams)
  const leagueB = homeLeagueForMatch(match, 'B', teams)
  const rawLeagueScoreA = batch.leagueScores.get(leagueA) ?? leaguePriorFor(leagueA)
  const rawLeagueScoreB = batch.leagueScores.get(leagueB) ?? leaguePriorFor(leagueB)
  const leagueScoreA = effectiveLeagueRating(leagueA, rawLeagueScoreA, batch.leagueMatchCounts.get(leagueA) ?? 0)
  const leagueScoreB = effectiveLeagueRating(leagueB, rawLeagueScoreB, batch.leagueMatchCounts.get(leagueB) ?? 0)
  const powerRatingA = powerRating(ratingA, leagueScoreA)
  const powerRatingB = powerRating(ratingB, leagueScoreB)
  const executionPowerRatingA = powerRating(executionRatingA, leagueScoreA)
  const executionPowerRatingB = powerRating(executionRatingB, leagueScoreB)
  const sideAdjustmentA = sideAdjustmentFor(match, 'A', sideAdjustments)
  const sideAdjustmentB = sideAdjustmentFor(match, 'B', sideAdjustments)
  const { teamA: rosterPriorOffsetA, teamB: rosterPriorOffsetB } = rosterPriorOffsetsForMatch(match, pregamePlayerRatingEdges, batch.rosterPriorOffsets)
  const currentWinsA = state.wins.get(match.teamA) ?? 0
  const currentLossesA = state.losses.get(match.teamA) ?? 0
  const currentWinsB = state.wins.get(match.teamB) ?? 0
  const currentLossesB = state.losses.get(match.teamB) ?? 0
  const publishedRosterPriorOffsetA = publishedRosterPriorOffset(rosterPriorOffsetA, currentWinsA, currentLossesA)
  const publishedRosterPriorOffsetB = publishedRosterPriorOffset(rosterPriorOffsetB, currentWinsB, currentLossesB)
  const momentumA = batch.momentums.get(match.teamA) ?? 0
  const momentumB = batch.momentums.get(match.teamB) ?? 0
  const liveRatingBeforeA = state.ratings.get(match.teamA) ?? initialTeamRating
  const liveRatingBeforeB = state.ratings.get(match.teamB) ?? initialTeamRating
  const liveLeagueScoreBeforeA = effectiveLeagueRating(leagueA, state.leagueScores.get(leagueA) ?? leaguePriorFor(leagueA), state.leagueMatchCounts.get(leagueA) ?? 0)
  const liveLeagueScoreBeforeB = effectiveLeagueRating(leagueB, state.leagueScores.get(leagueB) ?? leaguePriorFor(leagueB), state.leagueMatchCounts.get(leagueB) ?? 0)
  const liveMomentumBeforeA = state.momentums.get(match.teamA) ?? 0
  const liveMomentumBeforeB = state.momentums.get(match.teamB) ?? 0
  const liveUncertaintyBeforeA = state.uncertainties.get(match.teamA) ?? maximumUncertainty
  const liveUncertaintyBeforeB = state.uncertainties.get(match.teamB) ?? maximumUncertainty
  // Use the same public component projection on both sides of the update.
  // The latent team offset may exceed the public soft cap; subtracting it
  // directly manufactured negative impact even for a winning team.
  const previousComponentsA = ratingComponents({
    teamRating: liveRatingBeforeA, leagueScore: liveLeagueScoreBeforeA,
    rosterPriorOffset: publishedRosterPriorOffsetA, momentum: liveMomentumBeforeA,
    contextAdjustment: 0, uncertainty: liveUncertaintyBeforeA,
  })
  const previousPublishedPowerRatingA = ratingFromComponents(previousComponentsA)
  const previousComponentsB = ratingComponents({
    teamRating: liveRatingBeforeB, leagueScore: liveLeagueScoreBeforeB,
    rosterPriorOffset: publishedRosterPriorOffsetB, momentum: liveMomentumBeforeB,
    contextAdjustment: 0, uncertainty: liveUncertaintyBeforeB,
  })
  const previousPublishedPowerRatingB = ratingFromComponents(previousComponentsB)
  const currentPowerRatingA = powerRatingA + rosterPriorOffsetA + momentumA
  const currentPowerRatingB = powerRatingB + rosterPriorOffsetB + momentumB
  const effectiveRatingA = currentPowerRatingA + sideAdjustmentA
  const effectiveRatingB = currentPowerRatingB + sideAdjustmentB
  const executionEffectiveRatingA = executionPowerRatingA + rosterPriorOffsetA + momentumA + sideAdjustmentA
  const executionEffectiveRatingB = executionPowerRatingB + rosterPriorOffsetB + momentumB + sideAdjustmentB
  const matchEventK = eventKFactorForMatch(match, state.eventWeightContext)
  const matchEventWeight = eventWeightForMatch(match, state.eventWeightContext)
  const gameK = gameKFor(match, state.eventWeightContext, series.bestOf)
  const factorRecency = recencyWeight(match.date, lastDate)
  const aWon = match.winner === match.teamA
  const isSeriesFinal = series.state === 'completed' && match.id === finalMatch.id
  const resultResidualA = isSeriesFinal ? (seriesResidualByTeam.get(match.teamA) ?? 0) : 0
  const resultResidualB = isSeriesFinal ? (seriesResidualByTeam.get(match.teamB) ?? 0) : 0
  const resultEvidenceA = isSeriesFinal ? (seriesEvidenceByTeam.get(match.teamA) ?? 0) : 0
  const resultEvidenceB = isSeriesFinal ? (seriesEvidenceByTeam.get(match.teamB) ?? 0) : 0
  const baseStableDeltaA = isSeriesFinal ? (seriesBaseStableByTeam.get(match.teamA) ?? 0) : 0
  const baseStableDeltaB = isSeriesFinal ? (seriesBaseStableByTeam.get(match.teamB) ?? 0) : 0
  const baseFormDeltaA = isSeriesFinal ? (seriesBaseFormByTeam.get(match.teamA) ?? 0) : 0
  const baseFormDeltaB = isSeriesFinal ? (seriesBaseFormByTeam.get(match.teamB) ?? 0) : 0
  const baseLeagueDeltaA = isSeriesFinal ? (seriesBaseLeagueByTeam.get(match.teamA) ?? 0) : 0
  const baseLeagueDeltaB = isSeriesFinal ? (seriesBaseLeagueByTeam.get(match.teamB) ?? 0) : 0
  const uncertaintyMultiplierA = isSeriesFinal ? (seriesUncertaintyMultiplierByTeam.get(match.teamA) ?? 1) : 1
  const uncertaintyMultiplierB = isSeriesFinal ? (seriesUncertaintyMultiplierByTeam.get(match.teamB) ?? 1) : 1
  const rosterMultiplierA = isSeriesFinal ? (seriesRosterMultiplierByTeam.get(match.teamA) ?? 1) : 1
  const rosterMultiplierB = isSeriesFinal ? (seriesRosterMultiplierByTeam.get(match.teamB) ?? 1) : 1
  const deltaA = isSeriesFinal ? (seriesDeltaByTeam.get(match.teamA) ?? 0) : 0
  const deltaB = isSeriesFinal ? (seriesDeltaByTeam.get(match.teamB) ?? 0) : 0
  const ledgerTeamStableShareA = isSeriesFinal ? appliedTeamStableShareA : 0
  const ledgerTeamStableShareB = isSeriesFinal ? appliedTeamStableShareB : 0
  const ledgerTeamFormShare = isSeriesFinal ? teamFormShare : 0
  const ledgerLeagueSignalShare = isSeriesFinal ? leagueSignalShare : 0
  const seriesStrengthSignal = isSeriesFinal ? series.strengthSignal : 0
  const executionExpectedA = expectedScore(executionEffectiveRatingA, executionEffectiveRatingB)
  const executionExpectedB = 1 - executionExpectedA
  const executionIndexA = teamExecutionIndex(match, 'A')
  const executionOutcomeA = executionSoftOutcome(aWon ? 1 : 0, executionIndexA)
  const executionIndexB = teamExecutionIndex(match, 'B')
  const executionOutcomeB = executionSoftOutcome(aWon ? 0 : 1, executionIndexB)
  const executionDeltaA = Math.round(gameK * ratingUpdateRecencyWeight * (executionOutcomeA - executionExpectedA))
  const executionDeltaB = Math.round(gameK * ratingUpdateRecencyWeight * (executionOutcomeB - executionExpectedB))

  state.previousDisplayRatings.set(match.teamA, previousPublishedPowerRatingA)
  state.previousDisplayRatings.set(match.teamB, previousPublishedPowerRatingB)
  addRatingDelta(state.ratings, match.teamA, deltaA)
  addRatingDelta(state.ratings, match.teamB, deltaB)
  seriesExecutionRatings.set(match.teamA, executionRatingA + executionDeltaA)
  seriesExecutionRatings.set(match.teamB, executionRatingB + executionDeltaB)
  addRatingDelta(state.executionRatings, match.teamA, executionDeltaA)
  addRatingDelta(state.executionRatings, match.teamB, executionDeltaB)
  state.rosterPriorOffsets.set(match.teamA, rosterPriorOffsetA)
  state.rosterPriorOffsets.set(match.teamB, rosterPriorOffsetB)
  const nextUncertaintyA = isSeriesFinal ? nextUncertainty(liveUncertaintyBeforeA, match, leagueA, leagueB, state.eventWeightContext) : liveUncertaintyBeforeA
  const nextUncertaintyB = isSeriesFinal ? nextUncertainty(liveUncertaintyBeforeB, match, leagueB, leagueA, state.eventWeightContext) : liveUncertaintyBeforeB
  state.uncertainties.set(match.teamA, nextUncertaintyA)
  state.uncertainties.set(match.teamB, nextUncertaintyB)
  const leagueDelta = isSeriesFinal
    ? updateLeagueStrengthForSeries({
      match,
      leagueA,
      leagueB,
      leagueScoreA: rawLeagueScoreA,
      leagueScoreB: rawLeagueScoreB,
      leagueExpectedRatingA: currentPowerRatingA,
      leagueExpectedRatingB: currentPowerRatingB,
      expectedOutcomeA: seriesExpectedByTeam.get(match.teamA) ?? 0,
      expectedOutcomeB: seriesExpectedByTeam.get(match.teamB) ?? 0,
      observedOutcomeA: seriesObservedByTeam.get(match.teamA) ?? 0,
      observedOutcomeB: seriesObservedByTeam.get(match.teamB) ?? 0,
      baseLeagueDeltaA,
      baseLeagueDeltaB,
      // updateLeagueStrengthForSeries only writes to these two maps; applyLeagueDelta updates state below.
      leagueScores: new Map<string, number>(),
      previousLeagueScores: new Map<string, number>(),
      leagueWins: state.leagueWins,
      leagueLosses: state.leagueLosses,
      leagueExpectedWins: state.leagueExpectedWins,
      leagueOpponentRatingSums: state.leagueOpponentRatingSums,
      leagueForms: state.leagueForms,
      leagueMatchCounts: state.leagueMatchCounts,
      leagueLastEvents: state.leagueLastEvents,
      leagueLastUpdated: state.leagueLastUpdated,
    })
    : { deltaA: 0, deltaB: 0 }
  applyLeagueDelta(leagueA, leagueDelta.deltaA, state.leagueScores, state.previousLeagueScores)
  applyLeagueDelta(leagueB, leagueDelta.deltaB, state.leagueScores, state.previousLeagueScores)
  const updatedLeagueScoreA = effectiveLeagueRating(leagueA, state.leagueScores.get(leagueA) ?? leaguePriorFor(leagueA), state.leagueMatchCounts.get(leagueA) ?? 0)
  const updatedLeagueScoreB = effectiveLeagueRating(leagueB, state.leagueScores.get(leagueB) ?? leaguePriorFor(leagueB), state.leagueMatchCounts.get(leagueB) ?? 0)
  if (isSeriesFinal && series.observedOutcomeA !== series.observedOutcomeB) {
    recordLeagueStrengthHistory({
      match,
      leagueA,
      leagueB,
      regionA: teamRegionForMatch(match, 'A', teams),
      regionB: teamRegionForMatch(match, 'B', teams),
      scoreA: updatedLeagueScoreA,
      scoreB: updatedLeagueScoreB,
      deltaA: leagueDelta.deltaA,
      deltaB: leagueDelta.deltaB,
      state,
    })
  }
  const liveRatingAfterA = state.ratings.get(match.teamA) ?? initialTeamRating
  const liveRatingAfterB = state.ratings.get(match.teamB) ?? initialTeamRating
  const updatedLeagueAdjustmentA = leagueAdjustment(liveRatingAfterA, updatedLeagueScoreA)
  const updatedLeagueAdjustmentB = leagueAdjustment(liveRatingAfterB, updatedLeagueScoreB)
  const momentumDeltaA = baseFormDeltaA
  const momentumDeltaB = baseFormDeltaB
  const updatedMomentumA = isSeriesFinal ? clamp(liveMomentumBeforeA * momentumGameDecay + momentumDeltaA, -momentumCap, momentumCap) : liveMomentumBeforeA
  const updatedMomentumB = isSeriesFinal ? clamp(liveMomentumBeforeB * momentumGameDecay + momentumDeltaB, -momentumCap, momentumCap) : liveMomentumBeforeB
  state.momentums.set(match.teamA, updatedMomentumA)
  state.momentums.set(match.teamB, updatedMomentumB)
  const publishedRecordWinsA = isSeriesFinal ? currentWinsA + Number(aWon) : currentWinsA
  const publishedRecordLossesA = isSeriesFinal ? currentLossesA + Number(!aWon) : currentLossesA
  const publishedRecordWinsB = isSeriesFinal ? currentWinsB + Number(!aWon) : currentWinsB
  const publishedRecordLossesB = isSeriesFinal ? currentLossesB + Number(aWon) : currentLossesB
  const updatedRosterPriorOffsetA = publishedRosterPriorOffset(rosterPriorOffsetA, publishedRecordWinsA, publishedRecordLossesA)
  const updatedRosterPriorOffsetB = publishedRosterPriorOffset(rosterPriorOffsetB, publishedRecordWinsB, publishedRecordLossesB)
  const updatedComponentsA = ratingComponents({
    teamRating: liveRatingAfterA,
    leagueScore: updatedLeagueScoreA,
    rosterPriorOffset: updatedRosterPriorOffsetA,
    momentum: updatedMomentumA,
    contextAdjustment: 0,
    uncertainty: nextUncertaintyA,
  })
  const updatedComponentsB = ratingComponents({
    teamRating: liveRatingAfterB,
    leagueScore: updatedLeagueScoreB,
    rosterPriorOffset: updatedRosterPriorOffsetB,
    momentum: updatedMomentumB,
    contextAdjustment: 0,
    uncertainty: nextUncertaintyB,
  })
  const updatedPowerRatingA = ratingFromComponents(updatedComponentsA)
  const updatedPowerRatingB = ratingFromComponents(updatedComponentsB)
  const baseUnavailableChannels = ['draft-skill:source-missing', 'matchup-style:shadow-unavailable', 'lineup-synergy:shadow-unavailable', 'direct-region:derived-from-league-posterior']
  const unavailableChannelsA = stableTransferWeightA < 1
    ? [...baseUnavailableChannels, 'domestic-relative-strength:global-transfer-shrunk']
    : baseUnavailableChannels
  const unavailableChannelsB = stableTransferWeightB < 1
    ? [...baseUnavailableChannels, 'domestic-relative-strength:global-transfer-shrunk']
    : baseUnavailableChannels
  const updateLedgerA = roundedRatingUpdateLedger({
    teamStableDelta: deltaA,
    leagueGameDelta: leagueDelta.deltaA,
    leaguePlacementDelta: 0,
    momentumDelta: updatedMomentumA - liveMomentumBeforeA,
    rosterPriorDelta: 0,
    uncertaintyDelta: nextUncertaintyA - liveUncertaintyBeforeA,
    sideAdjustment: sideAdjustmentA,
    patchAdjustment: 0,
    ratingTarget: 'context-neutral-latent-team-strength',
    updateUnit: isSeriesFinal ? 'series-atomic' : 'series-member-no-team-update',
    eventWeight: matchEventWeight,
    resultEvidence: resultEvidenceA,
    baseTeamStableDelta: baseStableDeltaA,
    baseTeamFormDelta: baseFormDeltaA,
    baseLeagueDelta: baseLeagueDeltaA,
    uncertaintyMultiplier: uncertaintyMultiplierA,
    rosterVolatilityMultiplier: rosterMultiplierA,
    stableTransferWeight: stableTransferWeightA,
    neutralResultResidual: resultResidualA,
    seriesStrengthSignal,
    teamStableShare: ledgerTeamStableShareA,
    teamFormShare: ledgerTeamFormShare,
    playerSignalShare: latentStrengthResultBudgetShares.playerSignalShadow,
    lineupSignalShare: latentStrengthResultBudgetShares.lineupSignalShadow,
    leagueSignalShare: ledgerLeagueSignalShare,
    directRegionSignalShare: latentStrengthResultBudgetShares.directRegionShadow,
    playerSignalDelta: resultEvidenceA * latentStrengthResultBudgetShares.playerSignalShadow,
    lineupSignalDelta: resultEvidenceA * latentStrengthResultBudgetShares.lineupSignalShadow,
    directRegionSignalDelta: resultEvidenceA * latentStrengthResultBudgetShares.directRegionShadow,
    unavailableChannels: unavailableChannelsA,
  })
  const updateLedgerB = roundedRatingUpdateLedger({
    teamStableDelta: deltaB,
    leagueGameDelta: leagueDelta.deltaB,
    leaguePlacementDelta: 0,
    momentumDelta: updatedMomentumB - liveMomentumBeforeB,
    rosterPriorDelta: 0,
    uncertaintyDelta: nextUncertaintyB - liveUncertaintyBeforeB,
    sideAdjustment: sideAdjustmentB,
    patchAdjustment: 0,
    ratingTarget: 'context-neutral-latent-team-strength',
    updateUnit: isSeriesFinal ? 'series-atomic' : 'series-member-no-team-update',
    eventWeight: matchEventWeight,
    resultEvidence: resultEvidenceB,
    baseTeamStableDelta: baseStableDeltaB,
    baseTeamFormDelta: baseFormDeltaB,
    baseLeagueDelta: baseLeagueDeltaB,
    uncertaintyMultiplier: uncertaintyMultiplierB,
    rosterVolatilityMultiplier: rosterMultiplierB,
    stableTransferWeight: stableTransferWeightB,
    neutralResultResidual: resultResidualB,
    seriesStrengthSignal,
    teamStableShare: ledgerTeamStableShareB,
    teamFormShare: ledgerTeamFormShare,
    playerSignalShare: latentStrengthResultBudgetShares.playerSignalShadow,
    lineupSignalShare: latentStrengthResultBudgetShares.lineupSignalShadow,
    leagueSignalShare: ledgerLeagueSignalShare,
    directRegionSignalShare: latentStrengthResultBudgetShares.directRegionShadow,
    playerSignalDelta: resultEvidenceB * latentStrengthResultBudgetShares.playerSignalShadow,
    lineupSignalDelta: resultEvidenceB * latentStrengthResultBudgetShares.lineupSignalShadow,
    directRegionSignalDelta: resultEvidenceB * latentStrengthResultBudgetShares.directRegionShadow,
    unavailableChannels: unavailableChannelsB,
  })
  state.latestRatingUpdates.set(match.teamA, updateLedgerA)
  state.latestRatingUpdates.set(match.teamB, updateLedgerB)

  const historyDeltaA = isSeriesFinal ? updatedPowerRatingA - previousPublishedPowerRatingA : 0
  const historyDeltaB = isSeriesFinal ? updatedPowerRatingB - previousPublishedPowerRatingB : 0
  updateRecord(match.teamA, aWon, state)
  updateRecord(match.teamB, !aWon, state)
  const historyRanks = historyDisplayRankMap(state, teams)
  const factorsA = {
    context: normalize(matchEventK, 12, 34),
    recency: factorRecency,
    execution: aWon ? 1 : 0,
    opponent: normalize(effectiveRatingB, 1350, 1700),
    league: normalize(leagueScoreA + Math.max(0, leagueDelta.deltaA), 1440, 1560),
  }
  addFactors(match.teamA, factorsA, state)
  const factorsB = {
    context: normalize(matchEventK, 12, 34),
    recency: factorRecency,
    execution: aWon ? 0 : 1,
    opponent: normalize(effectiveRatingA, 1350, 1700),
    league: normalize(leagueScoreB + Math.max(0, leagueDelta.deltaB), 1440, 1560),
  }
  addFactors(match.teamB, factorsB, state)
  appendHistory(match, match.teamA, match.teamB, updatedPowerRatingA, liveRatingAfterA, updatedLeagueAdjustmentA, sideAdjustmentA, updatedComponentsA, updateLedgerA, historyDeltaA, historyRanks.get(match.teamA) ?? 1, aWon, state.histories, series)
  appendHistory(match, match.teamB, match.teamA, updatedPowerRatingB, liveRatingAfterB, updatedLeagueAdjustmentB, sideAdjustmentB, updatedComponentsB, updateLedgerB, historyDeltaB, historyRanks.get(match.teamB) ?? 1, !aWon, state.histories, series)
  const sideSampleWrites: Array<readonly [string, SeriesPassSample]> | undefined = recorder ? [] : undefined
  recordSideAdjustmentSample(match, state.sideAdjustmentSamples,
    sideSampleWrites ? (key, sample) => sideSampleWrites.push([key, sample]) : undefined)
  recordTeamContext(match, state.lastRosterByTeam, state.lastPatchByTeam, state.lastRosterFingerprintByTeam)
  trackMatchForPlacement(state.eventTrackers, match, teams)
  state.previousMatch = match
  state.processedMatchCount += 1
  recorder?.recordMember(seriesIndex, memberIndex, {
    seriesFinal: isSeriesFinal, gameK, recency: factorRecency, leagueHistoryStart,
    sideSamples: sideSampleWrites!,
    sides: [
      {
        snapshotRating: ratingA,
        localExecutionBefore: executionRatingA,
        snapshotLeagueScore: leagueScoreA,
        snapshotMomentum: momentumA,
        powerRating: powerRatingA,
        executionPowerRating: executionPowerRatingA,
        currentPowerRating: currentPowerRatingA,
        effectiveRating: effectiveRatingA,
        executionEffectiveRating: executionEffectiveRatingA,
        liveRatingBefore: liveRatingBeforeA,
        liveLeagueBefore: liveLeagueScoreBeforeA,
        liveMomentumBefore: liveMomentumBeforeA,
        liveUncertaintyBefore: liveUncertaintyBeforeA,
        previousComponents: previousComponentsA,
        executionIndex: executionIndexA,
        executionExpected: executionExpectedA,
        executionOutcome: executionOutcomeA,
        executionDelta: executionDeltaA,
        localExecutionRating: seriesExecutionRatings.get(match.teamA) ?? null,
        seriesDelta: deltaA,
        publishedRosterPriorOffset: publishedRosterPriorOffsetA,
        updatedRosterPriorOffset: updatedRosterPriorOffsetA,
        updatedLeagueScore: updatedLeagueScoreA,
        leagueDelta: leagueDelta.deltaA,
        components: updatedComponentsA,
        displayRating: updatedPowerRatingA,
        historyDelta: historyDeltaA,
        factors: factorsA,
      },
      {
        snapshotRating: ratingB,
        localExecutionBefore: executionRatingB,
        snapshotLeagueScore: leagueScoreB,
        snapshotMomentum: momentumB,
        powerRating: powerRatingB,
        executionPowerRating: executionPowerRatingB,
        currentPowerRating: currentPowerRatingB,
        effectiveRating: effectiveRatingB,
        executionEffectiveRating: executionEffectiveRatingB,
        liveRatingBefore: liveRatingBeforeB,
        liveLeagueBefore: liveLeagueScoreBeforeB,
        liveMomentumBefore: liveMomentumBeforeB,
        liveUncertaintyBefore: liveUncertaintyBeforeB,
        previousComponents: previousComponentsB,
        executionIndex: executionIndexB,
        executionExpected: executionExpectedB,
        executionOutcome: executionOutcomeB,
        executionDelta: executionDeltaB,
        localExecutionRating: seriesExecutionRatings.get(match.teamB) ?? null,
        seriesDelta: deltaB,
        publishedRosterPriorOffset: publishedRosterPriorOffsetB,
        updatedRosterPriorOffset: updatedRosterPriorOffsetB,
        updatedLeagueScore: updatedLeagueScoreB,
        leagueDelta: leagueDelta.deltaB,
        components: updatedComponentsB,
        displayRating: updatedPowerRatingB,
        historyDelta: historyDeltaB,
        factors: factorsB,
      },
    ],
  })
}

function recordLeagueStrengthHistory({
  match,
  leagueA,
  leagueB,
  regionA,
  regionB,
  scoreA,
  scoreB,
  deltaA,
  deltaB,
  state,
}: {
  match: MatchRecord
  leagueA: string
  leagueB: string
  regionA: Region
  regionB: Region
  scoreA: number
  scoreB: number
  deltaA: number
  deltaB: number
  state: RatingRunState
}) {
  if (deltaA === 0 && deltaB === 0) return
  state.leagueHistory.push(
    leagueStrengthHistoryPoint({
      match,
      league: leagueA,
      region: regionA,
      opponentLeague: leagueB,
      opponentRegion: regionB,
      result: deltaA >= deltaB ? 'W' : 'L',
      score: scoreA,
      delta: deltaA,
      state,
    }),
    leagueStrengthHistoryPoint({
      match,
      league: leagueB,
      region: regionB,
      opponentLeague: leagueA,
      opponentRegion: regionA,
      result: deltaB >= deltaA ? 'W' : 'L',
      score: scoreB,
      delta: deltaB,
      state,
    }),
  )
}

function leagueStrengthHistoryPoint({
  match,
  league,
  region,
  opponentLeague,
  opponentRegion,
  result,
  score,
  delta,
  state,
}: {
  match: MatchRecord
  league: string
  region: Region
  opponentLeague: string
  opponentRegion: Region
  result: 'W' | 'L'
  score: number
  delta: number
  state: RatingRunState
}): LeagueStrengthHistoryPoint {
  const wins = state.leagueWins.get(league) ?? 0
  const losses = state.leagueLosses.get(league) ?? 0
  const internationalMatches = state.leagueMatchCounts.get(league) ?? 0
  const expectedWins = state.leagueExpectedWins.get(league) ?? 0
  const winsOverExpected = wins - expectedWins
  const averageOpponentRating = internationalMatches > 0
    ? (state.leagueOpponentRatingSums.get(league) ?? 0) / internationalMatches
    : undefined
  const opponentAdjustedWinRate = internationalMatches > 0
    ? clamp((winsOverExpected + internationalMatches * 0.5) / internationalMatches, 0, 1)
    : undefined

  return {
    date: match.date,
    event: match.event,
    tier: match.tier,
    league,
    region,
    opponentLeague,
    opponentRegion,
    result,
    score: Number(score.toFixed(1)),
    delta: Number(delta.toFixed(1)),
    wins,
    losses,
    expectedWins: internationalMatches > 0 ? Number(expectedWins.toFixed(2)) : undefined,
    winsOverExpected: internationalMatches > 0 ? Number(winsOverExpected.toFixed(2)) : undefined,
    opponentAdjustedWinRate: opponentAdjustedWinRate === undefined ? undefined : Number(opponentAdjustedWinRate.toFixed(3)),
    averageOpponentRating: averageOpponentRating === undefined ? undefined : Number(averageOpponentRating.toFixed(1)),
    internationalMatches,
  }
}

function addRatingDelta(ratings: Map<string, number>, team: string, delta: number) {
  if (delta === 0) return
  ratings.set(team, (ratings.get(team) ?? initialTeamRating) + delta)
}

function applyLeagueDelta(
  league: string,
  delta: number,
  leagueScores: Map<string, number>,
  previousLeagueScores: Map<string, number>,
) {
  if (delta === 0) return
  const currentScore = leagueScores.get(league) ?? leaguePriorFor(league)
  previousLeagueScores.set(league, currentScore)
  leagueScores.set(league, currentScore + delta)
}

function teamRegionForMatch(match: MatchRecord, side: 'A' | 'B', teams: Record<string, TeamProfile>): Region {
  if (side === 'A') return match.teamARegion ?? teams[match.teamA]?.region ?? match.region
  return match.teamBRegion ?? teams[match.teamB]?.region ?? match.region
}

function homeLeagueForTeam(match: MatchRecord, team: string, teams: Record<string, TeamProfile>) {
  if (match.teamA === team) return homeLeagueForMatch(match, 'A', teams)
  if (match.teamB === team) return homeLeagueForMatch(match, 'B', teams)
  return teams[team]?.league ?? 'Unknown'
}

type RatingSeriesGroup = {
  recordedPrediction?: PregamePrediction
  key: string
  matches: MatchRecord[]
  finalMatch: MatchRecord
  teamA: string
  teamB: string
  winsA: number
  winsB: number
  games: number
  bestOf: CanonicalSeries['format']
  formatBasis: CanonicalSeries['formatBasis']
  formatConfidence: CanonicalSeries['formatConfidence']
  observedOutcomeA: number
  observedOutcomeB: number
  strengthSignal: number
  state: CanonicalSeries['state']
}

function ratingSeriesGroupsForDate(
  canonicalSeries: readonly CanonicalSeries[],
  predictions: PregamePrediction[],
  predictionsByMatchId?: ReadonlyMap<string, PregamePrediction>,
): RatingSeriesGroup[] {
  return canonicalSeries.map((series) => ({
    key: series.id,
    recordedPrediction: predictionsByMatchId
      ? predictionsByMatchId.get(series.games[0].id)
      : predictions.findLast((prediction) => prediction.id === series.games[0].id),
    matches: series.games,
    finalMatch: series.finalMatch,
    teamA: series.teamA,
    teamB: series.teamB,
    winsA: series.winsA,
    winsB: series.winsB,
    games: series.games.length,
    bestOf: series.format,
    formatBasis: series.formatBasis,
    formatConfidence: series.formatConfidence,
    observedOutcomeA: series.outcomeA,
    observedOutcomeB: 1 - series.outcomeA,
    strengthSignal: seriesStrengthSignal(series.games.length, series.format, series.winsA, series.winsB),
    state: series.state,
  }))
}

function updateRecord(team: string, won: boolean, state: RatingRunState) {
  if (won) state.wins.set(team, (state.wins.get(team) ?? 0) + 1)
  else state.losses.set(team, (state.losses.get(team) ?? 0) + 1)
  state.forms.set(team, [...(state.forms.get(team) ?? []), won ? 'W' : 'L'].slice(-5))
}

function addFactors(team: string, next: FactorBreakdown, state: RatingRunState) {
  const current = state.factorSums.get(team) ?? { context: 0, recency: 0, execution: 0, opponent: 0, league: 0.5 }
  state.factorSums.set(team, {
    context: current.context + next.context,
    recency: current.recency + next.recency,
    execution: current.execution + next.execution,
    opponent: current.opponent + next.opponent,
    league: current.league + next.league,
  })
  state.factorCounts.set(team, (state.factorCounts.get(team) ?? 0) + 1)
}

function appendHistory(
  match: MatchRecord,
  team: string,
  opponent: string,
  rating: number,
  baseRating: number,
  teamLeagueAdjustment: number,
  sideAdjustment: number,
  components: RatingComponents,
  update: RatingUpdateLedger,
  delta: number,
  rank: number,
  won: boolean,
  histories: Map<string, TeamHistoryPoint[]>,
  series: RatingSeriesGroup,
) {
  const prediction = series.recordedPrediction
  histories.set(team, [
    ...(histories.get(team) ?? []),
    {
      date: match.date,
      event: match.event,
      opponent,
      rating: Math.round(rating),
      baseRating: Math.round(baseRating),
      leagueAdjustment: teamLeagueAdjustment,
      sideAdjustment,
      ratingComponents: components,
      ratingUpdate: update,
      ...(prediction ? {
        recordedSeriesWinProbability: team === prediction.teamA
          ? prediction.teamASeriesWinProbability
          : prediction.teamBSeriesWinProbability,
      } : {}),
      rank,
      delta: Math.round(delta),
      tier: match.tier,
      result: won ? 'W' : 'L',
      source: {
        ...sourceTraceFor(match, {
          id: series.key,
          format: series.bestOf,
          formatBasis: series.formatBasis,
          formatConfidence: series.formatConfidence,
          state: series.state,
        }),
        ...(series.state === 'completed' ? {
          seriesOutcome: team === series.teamA
            ? series.observedOutcomeA as 0 | 0.5 | 1
            : series.observedOutcomeB as 0 | 0.5 | 1,
        } : {}),
      },
    },
  ])
}

function historyDisplayRankMap(state: RatingRunState, teams: Record<string, TeamProfile>) {
  const displayRatings = new Map<string, number>()
  for (const [team, rating] of state.ratings) {
    const profile = teams[team] ?? { name: team, code: team.slice(0, 3).toUpperCase(), region: 'International' as Region, league: 'Unknown' }
    const leagueScore = effectiveLeagueRating(profile.league, state.leagueScores.get(profile.league) ?? leaguePriorFor(profile.league), state.leagueMatchCounts.get(profile.league) ?? 0)
    const components = ratingComponents({
      teamRating: rating,
      leagueScore,
      rosterPriorOffset: publishedRosterPriorOffset(
        state.rosterPriorOffsets.get(team) ?? 0,
        state.wins.get(team) ?? 0,
        state.losses.get(team) ?? 0,
      ),
      momentum: state.momentums.get(team) ?? 0,
      contextAdjustment: 0,
      uncertainty: state.uncertainties.get(team) ?? maximumUncertainty,
    })
    displayRatings.set(team, ratingFromComponents(components))
  }
  return makeRankMap(displayRatings)
}
