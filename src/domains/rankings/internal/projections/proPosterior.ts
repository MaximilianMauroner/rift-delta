import type { LeagueStrength, LeagueStrengthHistoryPoint, MatchRecord, PregamePrediction, TeamHistoryPoint, TeamStanding } from '../../types.ts'
import { compareCodeUnits } from '../../../../shared/codeUnitOrder.mjs'
import { canonicalTeamNameFor } from '../evidence/teamIdentity.ts'
import { initialTeamRating, winProbabilityEloScale } from '../policy/modelConfig.ts'

export type ProPosterior = {
  predictiveRating: number
  predictiveUncertainty: number
  withinLeagueUncertainty?: number
  leagueBridgeUncertainty?: number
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
  uncertaintyLevel?: string
  priorDefault?: ProPosterior
  teams: Record<string, ProPosterior>
  history?: Record<string, Record<string, number>>
  uncertaintyHistory?: Record<string, Record<string, number>>
  withinLeagueUncertaintyHistory?: Record<string, Record<string, number>>
  leagueHistory?: Record<string, Record<string, number>>
  /** Per team and source game id: the rating just before and just after that game. */
  gameHistory?: Record<string, Record<string, [number, number]>>
  /** Per source game id: [blueTeamName, strictly pre-game blue win probability]. */
  gamePredictions?: Record<string, [string, number]>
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

function lookupPriorDateRating(series: Record<string, number> | undefined, date: string): number | undefined {
  if (!series) return undefined
  let bestDate = ''
  let bestValue: number | undefined
  for (const [d, value] of Object.entries(series)) {
    if (d < date && d > bestDate && Number.isFinite(value)) {
      bestDate = d
      bestValue = value
    }
  }
  return bestValue
}

function lookupDateRating(series: Record<string, number> | undefined, date: string): number | undefined {
  if (!series) return undefined
  const exact = series[date]
  if (typeof exact === 'number' && Number.isFinite(exact)) return exact
  let bestDate = ''
  let bestValue: number | undefined
  for (const [d, value] of Object.entries(series)) {
    if (d <= date && d > bestDate && Number.isFinite(value)) {
      bestDate = d
      bestValue = value
    }
  }
  return bestValue
}

function projectHistoryPoints(
  history: TeamHistoryPoint[],
  series: Record<string, number> | undefined,
  uncertaintySeries: Record<string, number> | undefined,
  games: Record<string, [number, number]> | undefined,
  fallbackRating: number,
  fallbackUncertainty: number,
): TeamHistoryPoint[] {
  if (!series || history.length === 0) return history
  let previous = initialTeamRating
  return history.map((point) => {
    // Prefer this game's own P1 update. A daily lookup also folds in decay,
    // roster changes, and the team's other games that day.
    const game = point.source.gameId ? games?.[point.source.gameId] : undefined
    const rating = game?.[1] ?? lookupDateRating(series, point.date) ?? fallbackRating
    const uncertainty = lookupDateRating(uncertaintySeries, point.date) ?? fallbackUncertainty
    const delta = Number((game ? game[1] - game[0] : rating - previous).toFixed(2))
    previous = rating
    return {
      ...point,
      rating,
      predictiveRating: rating,
      baseRating: rating,
      leagueAdjustment: 0,
      delta,
      ratingComponents: {
        ...point.ratingComponents,
        leagueAnchor: initialTeamRating,
        teamStableOffset: rating - initialTeamRating,
        rosterPriorOffset: 0,
        momentum: 0,
        contextAdjustment: 0,
        uncertainty,
      },
    }
  })
}

function recomputeHistoryRanks(standings: TeamStanding[]): TeamStanding[] {
  const dates = new Set<string>()
  for (const standing of standings) {
    for (const point of standing.history) dates.add(point.date)
  }
  if (dates.size === 0) return standings
  const sortedDates = [...dates].sort(compareCodeUnits)
  const latestRating = new Map<string, number>()
  const byTeamDate = new Map<string, Map<string, number>>()
  for (const standing of standings) {
    const map = new Map<string, number>()
    for (const point of standing.history) map.set(point.date, point.predictiveRating ?? point.rating)
    byTeamDate.set(standing.team, map)
  }
  const rankAtDate = new Map<string, Map<string, number>>()
  for (const date of sortedDates) {
    for (const [team, map] of byTeamDate) {
      const value = map.get(date)
      if (value !== undefined) latestRating.set(team, value)
    }
    const ranked = [...latestRating.entries()]
      .sort(([leftTeam, left], [rightTeam, right]) => right - left || compareCodeUnits(leftTeam, rightTeam))
    const map = new Map<string, number>()
    ranked.forEach(([team], index) => map.set(team, index + 1))
    rankAtDate.set(date, map)
  }
  return standings.map((standing) => ({
    ...standing,
    history: standing.history.map((point) => ({
      ...point,
      rank: rankAtDate.get(point.date)?.get(standing.team) ?? point.rank,
    })),
  }))
}

export function posteriorStandings(
  standings: TeamStanding[],
  pro: ProPublication,
  generatedAt: string,
  options?: { asOfDate?: string },
) {
  if (pro.modelVersion !== 'p1-state-space-v1' || !(pro.throughMs <= pro.asOfMs && pro.asOfMs <= Date.parse(generatedAt))
    || pro.meta.length !== 3 || !pro.meta.every(Number.isFinite) || !Number.isFinite(pro.edge)
    || !pro.quadrature.length || !pro.quadrature.every(([shock, weight]) => Number.isFinite(shock) && weight > 0)
    || Math.abs(pro.quadrature.reduce((sum, [, w]) => sum + w, 0) - 1) > 1e-8) throw new Error('Invalid Pro snapshot')
  const asOfDate = options?.asOfDate
  const mapped = standings.map(standing => {
    const row = pro.teams[standing.team] ?? (pro.priorDefault ? { ...pro.priorDefault, league: standing.league } : undefined)
    if (!row || ![row.predictiveRating, row.predictiveUncertainty, row.leagueVariance, row.rawLogit].every(Number.isFinite)
      || row.predictiveUncertainty < 0 || row.leagueVariance < 0) throw new Error(`Missing Pro posterior for ${standing.team}`)
    const series = pro.history?.[standing.team]
    const uncertaintySeries = pro.uncertaintyHistory?.[standing.team]
    const rating = asOfDate
      ? (lookupDateRating(series, asOfDate) ?? row.predictiveRating)
      : row.predictiveRating
    const uncertainty = asOfDate
      ? (lookupDateRating(uncertaintySeries, asOfDate) ?? row.predictiveUncertainty)
      : row.predictiveUncertainty
    const history = pro.history
      ? projectHistoryPoints(standing.history, series, uncertaintySeries, pro.gameHistory?.[standing.team], rating, uncertainty)
      : standing.history
    const priorPoint = history.length >= 2 ? history[history.length - 2] : undefined
    const previousRating = pro.history ? (priorPoint?.rating ?? initialTeamRating) : standing.previousRating
    return { ...standing, rating, previousRating, uncertainty, predictiveRating: rating, predictiveUncertainty: uncertainty,
      delta: Number((rating - previousRating).toFixed(2)), baseRating: rating, leagueAdjustment: 0,
      history,
      ratingComponents: { leagueAnchor: initialTeamRating, teamStableOffset: rating - initialTeamRating,
        rosterPriorOffset: 0, momentum: 0, contextAdjustment: 0, uncertainty } }
  })
  return pro.history ? recomputeHistoryRanks(mapped) : mapped
}

export function posteriorLeagues(
  leagues: LeagueStrength[],
  leagueHistory: LeagueStrengthHistoryPoint[],
  pro: ProPublication,
  asOfDate?: string,
): { leagues: LeagueStrength[]; leagueHistory: LeagueStrengthHistoryPoint[] } {
  const seriesMap = pro.leagueHistory
  if (!seriesMap) return { leagues, leagueHistory }
  const updatedLeagues = leagues.map((entry) => {
    const series = seriesMap[entry.league]
    const latest = asOfDate
      ? lookupDateRating(series, asOfDate)
      : lookupDateRating(series, '9999-12-31')
    if (latest === undefined) return entry
    return { ...entry, score: latest }
  })
  const lastByLeague = new Map<string, number>()
  const updatedHistory = leagueHistory.map((point) => {
    const score = lookupDateRating(seriesMap[point.league], point.date)
    if (score === undefined) return point
    const prev = lastByLeague.get(point.league) ?? initialTeamRating
    lastByLeague.set(point.league, score)
    return { ...point, score, delta: Number((score - prev).toFixed(2)) }
  })
  return { leagues: updatedLeagues, leagueHistory: updatedHistory }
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
  const seriesAt = (logitCenter: number) => model.quadrature.reduce((sum, [shock, weight]) => {
    const x = logitCenter + shock
    const next = (wins: number, losses: number, p: number): number => {
      if (wins === target) return 1
      if (losses === target) return 0
      return p * next(wins + 1, losses, sigmoid(x - Math.abs(model.edge)))
        + (1 - p) * next(wins, losses + 1, sigmoid(x + Math.abs(model.edge)))
    }
    return sum + weight * next(0, 0, game(x))
  }, 0)
  const contrastSd = Math.sqrt(Math.max(0, variance))
  const slope = (1 + attenuated) * penalty + raw
  const logitBand = Math.abs(slope) * contrastSd
  const lowGame = game(z - logitBand)
  const highGame = game(z + logitBand)
  const lowSeries = seriesAt(z - logitBand)
  const highSeries = seriesAt(z + logitBand)
  const gameEst = game(z)
  const seriesEst = seriesAt(z)
  const gameLow = Math.min(lowGame, highGame)
  const gameHigh = Math.max(lowGame, highGame)
  const seriesLow = Math.min(lowSeries, highSeries)
  const seriesHigh = Math.max(lowSeries, highSeries)
  return {
    game: gameEst,
    series: seriesEst,
    penalty,
    uncertaintyBand: {
      teamAGameWinProbability: { lower: gameLow, estimate: gameEst, upper: gameHigh, sigma: 1 },
      teamBGameWinProbability: { lower: 1 - gameHigh, estimate: 1 - gameEst, upper: 1 - gameLow, sigma: 1 },
      teamASeriesWinProbability: { lower: seriesLow, estimate: seriesEst, upper: seriesHigh, sigma: 1 },
      teamBSeriesWinProbability: { lower: 1 - seriesHigh, estimate: 1 - seriesEst, upper: 1 - seriesLow, sigma: 1 },
    },
  }
}

export function projectWalkForwardPredictions(
  predictions: PregamePrediction[],
  matches: MatchRecord[],
  pro: ProPublication,
): PregamePrediction[] {
  const gamePredictions = pro.gamePredictions
  if (!gamePredictions || predictions.length === 0) return predictions
  const sourceGameIdByMatchId = new Map<string, string>()
  for (const match of matches) {
    if (match.sourceGameId) sourceGameIdByMatchId.set(match.id, match.sourceGameId)
  }
  const priorPosterior = (team: string, date: string): ProPosterior => {
    const base = pro.teams[team] ?? pro.priorDefault
    const rating = lookupPriorDateRating(pro.history?.[team], date) ?? initialTeamRating
    const uncertainty = lookupPriorDateRating(pro.uncertaintyHistory?.[team], date)
      ?? pro.priorDefault?.predictiveUncertainty
      ?? base?.predictiveUncertainty
      ?? 80
    return {
      predictiveRating: rating,
      predictiveUncertainty: uncertainty,
      league: base?.league ?? 'unknown',
      leagueVariance: base?.leagueVariance ?? pro.priorDefault?.leagueVariance ?? 2.0,
      rawLogit: 0,
    }
  }
  return predictions.map((prediction) => {
    const sourceGameId = sourceGameIdByMatchId.get(prediction.id)
    const entry = sourceGameId ? gamePredictions[sourceGameId] : undefined
    let pA: number | undefined
    if (entry) {
      const [rawBlueTeam, rawBlueProb] = entry
      if (typeof rawBlueProb === 'number' && Number.isFinite(rawBlueProb)) {
        const blueTeam = canonicalTeamNameFor(rawBlueTeam)
        const teamA = canonicalTeamNameFor(prediction.teamA)
        const teamB = canonicalTeamNameFor(prediction.teamB)
        if (blueTeam === teamA) pA = rawBlueProb
        else if (blueTeam === teamB) pA = 1 - rawBlueProb
      }
    }
    if (pA === undefined) {
      // Match not in Oracle's Elixir (e.g. Leaguepedia-only): score with strictly prior-date P1 state.
      const a = priorPosterior(prediction.teamA, prediction.date)
      const b = priorPosterior(prediction.teamB, prediction.date)
      pA = posteriorOdds(a, b, pro, 1, 0).game
    }
    const clampedA = Math.min(1 - 1e-6, Math.max(1e-6, pA))
    const roundedA = Number(clampedA.toFixed(6))
    const roundedB = Number((1 - roundedA).toFixed(6))
    const variants = prediction.variants
      ? {
          ...prediction.variants,
          ...(prediction.variants.published
            ? {
                published: {
                  ...prediction.variants.published,
                  teamAGameWinProbability: roundedA,
                  teamBGameWinProbability: roundedB,
                },
              }
            : {}),
        }
      : prediction.variants
    return {
      ...prediction,
      teamAGameWinProbability: roundedA,
      teamBGameWinProbability: roundedB,
      predictedWinner: roundedA >= 0.5 ? prediction.teamA : prediction.teamB,
      modelVersion: pro.modelVersion,
      modelConfigHash: pro.modelConfigHash,
      ...(variants ? { variants } : {}),
    }
  })
}
