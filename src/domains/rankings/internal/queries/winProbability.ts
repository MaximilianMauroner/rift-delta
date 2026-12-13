import type { TeamStanding } from '../../types.ts'
import { normalizedBestOf } from '../evidence/matchFormat.ts'
import {
  winProbabilityEloScale,
  winProbabilityUncertaintyFloor,
  winProbabilityUncertaintyScale,
} from '../policy/modelConfig.ts'

export type ProbabilityTeam = Pick<TeamStanding, 'team' | 'rating' | 'uncertainty'>

export type ProbabilityCalibration = {
  eloScale: number
  uncertaintyScale: number
  uncertaintyFloor: number
}

export const defaultProbabilityCalibration: ProbabilityCalibration = {
  eloScale: winProbabilityEloScale,
  uncertaintyScale: winProbabilityUncertaintyScale,
  uncertaintyFloor: winProbabilityUncertaintyFloor,
}

export type NeutralWinProbability = {
  teamA: string
  teamB: string
  bestOf: number
  teamAGameWinProbability: number
  teamBGameWinProbability: number
  teamASeriesWinProbability: number
  teamBSeriesWinProbability: number
  teamAExpectedSeriesPoints: number
  teamBExpectedSeriesPoints: number
  uncertaintyPenalty: number
}

export function calibratedGameWinProbability(
  teamA: Pick<ProbabilityTeam, 'rating' | 'uncertainty'>,
  teamB: Pick<ProbabilityTeam, 'rating' | 'uncertainty'>,
  calibration: ProbabilityCalibration = defaultProbabilityCalibration,
) {
  const uncertaintyPenalty = uncertaintyPenaltyFor(teamA.uncertainty, teamB.uncertainty, calibration)
  const rawLogit = (Math.LN10 / calibration.eloScale) * (teamA.rating - teamB.rating)
  const gameProbability = 1 / (1 + Math.exp(-(rawLogit * uncertaintyPenalty)))
  return {
    gameProbability,
    uncertaintyPenalty,
  }
}

export function neutralWinProbability(teamA: ProbabilityTeam, teamB: ProbabilityTeam, bestOf = 1, calibration: ProbabilityCalibration = defaultProbabilityCalibration): NeutralWinProbability {
  const { gameProbability, uncertaintyPenalty } = calibratedGameWinProbability(teamA, teamB, calibration)
  const normalizedFormat = normalizedBestOf(bestOf)
  const teamASeriesWinProbability = seriesWinProbability(gameProbability, normalizedFormat)
  const teamBSeriesWinProbability = seriesWinProbability(1 - gameProbability, normalizedFormat)
  const teamAExpectedSeriesPoints = expectedSeriesPoints(gameProbability, normalizedFormat)

  return {
    teamA: teamA.team,
    teamB: teamB.team,
    bestOf: normalizedFormat,
    teamAGameWinProbability: roundProbability(gameProbability),
    teamBGameWinProbability: roundProbability(1 - gameProbability),
    teamASeriesWinProbability: roundProbability(teamASeriesWinProbability),
    teamBSeriesWinProbability: roundProbability(teamBSeriesWinProbability),
    teamAExpectedSeriesPoints: roundProbability(teamAExpectedSeriesPoints),
    teamBExpectedSeriesPoints: roundProbability(1 - teamAExpectedSeriesPoints),
    uncertaintyPenalty: roundProbability(uncertaintyPenalty),
  }
}

export function seriesWinProbability(gameWinProbability: number, bestOf = 1) {
  const games = normalizedBestOf(bestOf)
  const winsNeeded = Math.floor(games / 2) + 1
  let probability = 0

  for (let wins = winsNeeded; wins <= games; wins += 1) {
    probability += binomial(games, wins) * gameWinProbability ** wins * (1 - gameWinProbability) ** (games - wins)
  }

  return probability
}

export function expectedSeriesPoints(gameWinProbability: number, bestOf = 1) {
  const games = normalizedBestOf(bestOf)
  if (games === 2) return gameWinProbability
  return seriesWinProbability(gameWinProbability, games)
}

function uncertaintyPenaltyFor(uncertaintyA: number, uncertaintyB: number, calibration: ProbabilityCalibration) {
  const combinedVariance = uncertaintyA ** 2 + uncertaintyB ** 2
  const scaleVariance = (calibration.uncertaintyScale / Math.LN10) ** 2
  const attenuation = 1 / Math.sqrt(1 + (Math.PI / 8) * (combinedVariance / scaleVariance))
  return clamp(attenuation, calibration.uncertaintyFloor, 1)
}

function binomial(n: number, k: number) {
  let coefficient = 1
  for (let index = 1; index <= k; index += 1) {
    coefficient = (coefficient * (n + 1 - index)) / index
  }
  return coefficient
}

function roundProbability(value: number) {
  return Number(clamp(value, 0, 1).toFixed(4))
}

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value))
}
