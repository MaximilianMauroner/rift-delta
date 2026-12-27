import { posteriorOdds, type ProPublication } from '../projections/proPosterior.ts'
import { defaultProbabilityCalibration, type ProbabilityCalibration } from './winProbability.ts'
import type { ModelInfo, RankingSummaryStanding } from '../../types.ts'
import { publishedRatingScale, winProbabilityEloScale } from '../policy/modelConfig.ts'
import {
  estimateMatchupProbability,
  type MatchupSideAssumption,
  type MatchupUncertaintyBand,
  type ProbabilityBand,
} from '../projections/matchupMath.ts'
import {
  ratingScaleFromUnknown,
  toInternalRating,
  toInternalRatingDelta,
  toPublishedRatingDelta,
} from '../replay/ratingCalculations.ts'

export type PublicMatchupSideAssumption = 'neutral' | 'home-blue' | 'home-red'

export type PublicMatchupOptions = {
  bestOf?: 1 | 3 | 5 | number
  sideAssumption?: PublicMatchupSideAssumption
  blueSideRatingEdge?: number
  uncertaintyBands?: boolean | { sigma?: number }
}

export type PublicMatchupUncertaintyBand = {
  homeGameWinProbability: ProbabilityBand
  awayGameWinProbability: ProbabilityBand
  homeSeriesWinProbability: ProbabilityBand
  awaySeriesWinProbability: ProbabilityBand
}

export type PublicMatchupEstimate = {
  home: RankingSummaryStanding
  away: RankingSummaryStanding
  ratingEdge: number
  sideRatingEdge: number
  adjustedRatingEdge: number
  bestOf: 1 | 3 | 5
  sideAssumption: PublicMatchupSideAssumption
  homeSide?: 'blue' | 'red'
  awaySide?: 'blue' | 'red'
  homeGameWinProbability: number
  awayGameWinProbability: number
  homeSeriesWinProbability: number
  awaySeriesWinProbability: number
  uncertaintyPenalty: number
  uncertaintyBand?: PublicMatchupUncertaintyBand
  homeWinProbability: number
  modelVersion: string
  modelConfigHash: string
}

export type PublicMatchupModel = Pick<ModelInfo, 'version' | 'configHash'> & Partial<Pick<ModelInfo, 'parameters' | 'ratingScale'>>

export function estimatePublicMatchup(
  home: RankingSummaryStanding,
  away: RankingSummaryStanding,
  model?: PublicMatchupModel,
  options?: PublicMatchupOptions,
): PublicMatchupEstimate
export function estimatePublicMatchup(
  home: RankingSummaryStanding,
  away: RankingSummaryStanding,
  options?: PublicMatchupOptions,
): PublicMatchupEstimate
export function estimatePublicMatchup(
  home: RankingSummaryStanding,
  away: RankingSummaryStanding,
  modelOrOptions?: PublicMatchupModel | PublicMatchupOptions,
  maybeOptions: PublicMatchupOptions = {},
): PublicMatchupEstimate {
  const current = isPublicMatchupModel(modelOrOptions) ? modelOrOptions : undefined
  if (home.replayModel?.configHash !== away.replayModel?.configHash || home.replayModel?.version !== away.replayModel?.version) {
    throw new Error('Cannot compare different model snapshots')
  }
  const model: PublicMatchupModel | undefined = home.replayModel ? { ...home.replayModel, ratingScale: current?.ratingScale } : current
  const options = isPublicMatchupModel(modelOrOptions) ? maybeOptions : modelOrOptions ?? {}
  const ratingScale = ratingScaleForPublicMatchup(model)
  const homePublishedRating = home.rating ?? ratingScale.publishedAnchor
  const awayPublishedRating = away.rating ?? ratingScale.publishedAnchor
  const homeRating = finiteNumber(home.predictiveRating)
    ? home.predictiveRating
    : toInternalRating(homePublishedRating, ratingScale)
  const awayRating = finiteNumber(away.predictiveRating)
    ? away.predictiveRating
    : toInternalRating(awayPublishedRating, ratingScale)
  const homeUncertainty = finiteNumber(home.predictiveUncertainty) && home.predictiveUncertainty >= 0
    ? home.predictiveUncertainty
    : toInternalRatingDelta(home.uncertainty ?? toPublishedRatingDelta(100, ratingScale), ratingScale)
  const awayUncertainty = finiteNumber(away.predictiveUncertainty) && away.predictiveUncertainty >= 0
    ? away.predictiveUncertainty
    : toInternalRatingDelta(away.uncertainty ?? toPublishedRatingDelta(100, ratingScale), ratingScale)
  const prediction = estimateMatchupProbability(
    {
      team: home.team,
      rating: homeRating,
      uncertainty: homeUncertainty,
    },
    {
      team: away.team,
      rating: awayRating,
      uncertainty: awayUncertainty,
    },
    {
      ...options,
      calibration: calibrationForPublicMatchup(model),
      sideAssumption: toMatchupSideAssumption(options.sideAssumption),
    },
  )

  if (model?.version === 'p1-state-space-v1') {
    const params = model.parameters as Pick<ProPublication, 'teams' | 'meta' | 'edge' | 'quadrature'>
    const a = checkedPosterior(params, home.team, homeRating, homeUncertainty)
    const b = checkedPosterior(params, away.team, awayRating, awayUncertainty)
    const side = options.sideAssumption === 'home-blue' ? 1 : options.sideAssumption === 'home-red' ? -1 : 0
    const odds = posteriorOdds(a, b, params, prediction.bestOf, side)
    prediction.teamAGameWinProbability = odds.game
    prediction.teamBGameWinProbability = 1 - odds.game
    prediction.teamASeriesWinProbability = odds.series
    prediction.teamBSeriesWinProbability = 1 - odds.series
    prediction.uncertaintyPenalty = odds.penalty
    prediction.uncertaintyBand = options.uncertaintyBands ? odds.uncertaintyBand : undefined
    prediction.sideRatingEdge = side * params.edge * winProbabilityEloScale / Math.LN10
    prediction.adjustedRatingEdge = homeRating - awayRating + prediction.sideRatingEdge
  }
  return {
    home,
    away,
    ratingEdge: homePublishedRating - awayPublishedRating,
    sideRatingEdge: toPublishedRatingDelta(prediction.sideRatingEdge, ratingScale),
    adjustedRatingEdge: toPublishedRatingDelta(prediction.adjustedRatingEdge, ratingScale),
    bestOf: prediction.bestOf,
    sideAssumption: toPublicSideAssumption(prediction.sideAssumption),
    homeSide: prediction.teamASide,
    awaySide: prediction.teamBSide,
    homeGameWinProbability: prediction.teamAGameWinProbability,
    awayGameWinProbability: prediction.teamBGameWinProbability,
    homeSeriesWinProbability: prediction.teamASeriesWinProbability,
    awaySeriesWinProbability: prediction.teamBSeriesWinProbability,
    uncertaintyPenalty: prediction.uncertaintyPenalty,
    uncertaintyBand: toPublicUncertaintyBand(prediction.uncertaintyBand),
    homeWinProbability: prediction.teamAGameWinProbability,
    modelVersion: model?.version ?? 'unknown-model',
    modelConfigHash: model?.configHash ?? 'unknown-config',
  }
}

/** Chance of beating a neutral team with the field's mean predictive inputs. */
export function fieldReferenceMatchup(field: RankingSummaryStanding[], model: PublicMatchupModel) {
  const scale = ratingScaleForPublicMatchup(model)
  const rating = (row: RankingSummaryStanding) => row.predictiveRating ?? toInternalRating(row.rating, scale)
  const uncertainty = (row: RankingSummaryStanding) => row.predictiveUncertainty ?? toInternalRatingDelta(row.uncertainty, scale)
  const average = (value: (row: RankingSummaryStanding) => number) => field.reduce((total, row) => total + value(row), 0) / field.length
  const reference = { team: 'Field average', rating: average(rating), uncertainty: average(uncertainty) }
  const calibration = calibrationForPublicMatchup(model)
  return (opponent: RankingSummaryStanding, bestOf: number) => {
    const team = { team: opponent.team, rating: rating(opponent), uncertainty: uncertainty(opponent) }
    if (model.version !== 'p1-state-space-v1') {
      return estimateMatchupProbability(team, reference, { bestOf, calibration }).teamASeriesWinProbability
    }
    const params = model.parameters as Pick<ProPublication, 'teams' | 'meta' | 'edge' | 'quadrature'>
    const posterior = checkedPosterior(params, team.team, team.rating, team.uncertainty)
    return posteriorOdds(posterior, {
      predictiveRating: reference.rating, predictiveUncertainty: reference.uncertainty,
      league: '__field_average__', leagueVariance: 0, rawLogit: 0,
    }, params, bestOf, 0).series
  }
}

function checkedPosterior(params: Pick<ProPublication, 'teams'>, team: string, rating: number, uncertainty: number) {
  const row = params.teams[team]
  if (row?.predictiveRating !== rating || row.predictiveUncertainty !== uncertainty) {
    throw new Error('Pro snapshot and model disagree')
  }
  return row
}

function finiteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isPublicMatchupModel(input: PublicMatchupModel | PublicMatchupOptions | undefined): input is PublicMatchupModel {
  return Boolean(input && ('version' in input || 'configHash' in input))
}

function ratingScaleForPublicMatchup(model: PublicMatchupModel | undefined) {
  const fromModel = ratingScaleFromUnknown(model?.ratingScale)
  if (fromModel) return fromModel
  if (model?.parameters && typeof model.parameters === 'object' && !Array.isArray(model.parameters)) {
    const fromParameters = ratingScaleFromUnknown((model.parameters as Record<string, unknown>).publishedRatingScale)
    if (fromParameters) return fromParameters
  }
  return publishedRatingScale
}

function toMatchupSideAssumption(sideAssumption: PublicMatchupSideAssumption | undefined): MatchupSideAssumption {
  if (sideAssumption === 'home-blue') return 'team-a-blue'
  if (sideAssumption === 'home-red') return 'team-a-red'
  return 'neutral'
}

function toPublicSideAssumption(sideAssumption: MatchupSideAssumption): PublicMatchupSideAssumption {
  if (sideAssumption === 'team-a-blue') return 'home-blue'
  if (sideAssumption === 'team-a-red') return 'home-red'
  return 'neutral'
}

function toPublicUncertaintyBand(band: MatchupUncertaintyBand | undefined): PublicMatchupUncertaintyBand | undefined {
  if (!band) return undefined
  return {
    homeGameWinProbability: band.teamAGameWinProbability,
    awayGameWinProbability: band.teamBGameWinProbability,
    homeSeriesWinProbability: band.teamASeriesWinProbability,
    awaySeriesWinProbability: band.teamBSeriesWinProbability,
  }
}

/**
 * Neutral single-game win chance, in whole percent, for the higher of two
 * teams `gap` published points apart, before team uncertainty. The same scale
 * and forecast engine as comparisons, so the legend's "100 points is about N%"
 * always matches the model that produced the board.
 */
export function gameWinChanceForGap(model?: PublicMatchupModel, gap = 100) {
  const scale = ratingScaleForPublicMatchup(model)
  const estimate = estimateMatchupProbability(
    { team: 'Higher', rating: scale.internalAnchor + toInternalRatingDelta(gap, scale), uncertainty: 0 },
    { team: 'Lower', rating: scale.internalAnchor, uncertainty: 0 },
    { bestOf: 1, sideAssumption: 'neutral', calibration: calibrationForPublicMatchup(model) },
  )
  return Math.round(estimate.teamAGameWinProbability * 100)
}

function calibrationForPublicMatchup(model?: PublicMatchupModel): ProbabilityCalibration {
  const parameters = model?.parameters as Record<string, unknown> | undefined
  const positive = (value: unknown, fallback: number) => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
  const floor = parameters?.winProbabilityUncertaintyFloor
  return {
    eloScale: positive(parameters?.winProbabilityEloScale, defaultProbabilityCalibration.eloScale),
    uncertaintyScale: positive(parameters?.winProbabilityUncertaintyScale, defaultProbabilityCalibration.uncertaintyScale),
    uncertaintyFloor: typeof floor === 'number' && Number.isFinite(floor) && floor >= 0 && floor <= 1 ? floor : defaultProbabilityCalibration.uncertaintyFloor,
  }
}
