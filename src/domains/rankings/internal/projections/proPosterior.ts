import type { TeamStanding } from '../../types.ts'
import { initialTeamRating, winProbabilityEloScale } from '../policy/modelConfig.ts'

export type ProPosterior = {
  predictiveRating: number
  predictiveUncertainty: number
  league: string
  leagueVariance: number
  rawLogit: number
}

type StyleLoss = { games: number; baselineLogLoss: number; styleLogLoss: number }
export type ProPublication = {
  modelVersion: 'p1-state-space-v1'
  modelConfigHash: string
  throughMs: number
  asOfMs: number
  teams: Record<string, ProPosterior>
  meta: number[]
  edge: number
  quadrature: [number, number][]
  styleMatchups?: {
    sourceSha256: string
    modelVersion: string
    heldOut: StyleLoss
    rows: { scope: string; teamId: string; style: string; games: number; wins: number; expectedWins: number; heldOut: StyleLoss }[]
  }
}

export function posteriorStandings(standings: TeamStanding[], pro: ProPublication, generatedAt: string) {
  if (pro.modelVersion !== 'p1-state-space-v1' || !(pro.throughMs <= pro.asOfMs && pro.asOfMs <= Date.parse(generatedAt))
    || pro.meta.length !== 3 || !pro.meta.every(Number.isFinite) || !Number.isFinite(pro.edge)
    || !pro.quadrature.length || !pro.quadrature.every(([shock, weight]) => Number.isFinite(shock) && weight > 0)
    || Math.abs(pro.quadrature.reduce((sum, [, w]) => sum + w, 0) - 1) > 1e-8) throw new Error('Invalid Pro snapshot')
  return standings.map(standing => {
    const row = pro.teams[standing.team]
    if (!row || ![row.predictiveRating, row.predictiveUncertainty, row.leagueVariance, row.rawLogit].every(Number.isFinite)
      || row.predictiveUncertainty < 0 || row.leagueVariance < 0) throw new Error(`Missing Pro posterior for ${standing.team}`)
    const { predictiveRating: rating, predictiveUncertainty: uncertainty } = row
    return { ...standing, rating, uncertainty, predictiveRating: rating, predictiveUncertainty: uncertainty,
      delta: rating - standing.previousRating, baseRating: rating, leagueAdjustment: 0,
      ratingComponents: { leagueAnchor: initialTeamRating, teamStableOffset: rating - initialTeamRating,
        rosterPriorOffset: 0, momentum: 0, contextAdjustment: 0, uncertainty } }
  })
}

export function posteriorOdds(a: ProPosterior, b: ProPosterior, model: Pick<ProPublication, 'meta' | 'edge' | 'quadrature'>,
  bestOf: number, knownSide: number) {
  const scale = Math.LN10 / winProbabilityEloScale
  const gap = (a.predictiveRating - b.predictiveRating) * scale
  const variance = (a.predictiveUncertainty ** 2 + b.predictiveUncertainty ** 2) * scale ** 2
    - (a.league === b.league ? 2 * a.leagueVariance : 0)
  const penalty = 1 / Math.sqrt(1 + Math.PI * Math.max(0, variance) / 8)
  const [attenuated, record, raw] = model.meta
  const z = gap * ((1 + attenuated) * penalty + raw) + (a.rawLogit - b.rawLogit) * record
  const sigmoid = (x: number) => 1 / (1 + Math.exp(-x))
  const game = (x: number) => knownSide ? sigmoid(x + knownSide * model.edge)
    : (sigmoid(x + model.edge) + sigmoid(x - model.edge)) / 2
  const target = Math.ceil(bestOf / 2)
  const series = model.quadrature.reduce((sum, [shock, weight]) => {
    const x = z + shock
    const next = (wins: number, losses: number, p: number): number => {
      if (wins === target) return 1
      if (losses === target) return 0
      return p * next(wins + 1, losses, sigmoid(x - Math.abs(model.edge)))
        + (1 - p) * next(wins, losses + 1, sigmoid(x + Math.abs(model.edge)))
    }
    return sum + weight * next(0, 0, game(x))
  }, 0)
  return { game: game(z), series, penalty }
}
