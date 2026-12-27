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
  /** See proRulesVersion. Files before version 2 have none. */
  rulesVersion?: number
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
  /** Optional. Per game 1 source id of a confirmed Bo1/Bo3/Bo5: [blueTeamName, bestOf, pre-match blue series win probability]. */
  seriesPredictions?: Record<string, [string, number, number]>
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

/** Same number as RULES_VERSION in tools/ml/rift_ml/lake/pro.py. */
export const proRulesVersion = 2

/** Reads pro.json. A file built under other rules would mix old and new scores, so it is refused. */
export function parseProPublication(text: string): ProPublication {
  const pro = JSON.parse(text) as ProPublication
  if (pro.rulesVersion !== proRulesVersion) {
    throw new Error(`This Pro file was built with rules ${pro.rulesVersion ?? 'none'}, this code needs ${proRulesVersion}. Rebuild it with \`pipeline --pro\`.`)
  }
  return pro
}

/** Throws unless the file can rate every page, archived seasons included. */
export function assertProPublication(pro: ProPublication, at: number) {
  const rows = Object.values(pro.teams ?? {})
  if (!usableProHeader(pro, at) || !pro.modelConfigHash || !pro.history || !rows.length
    || ![...rows, ...(pro.priorDefault ? [pro.priorDefault] : [])].every(usableProRow)) throw new Error('Invalid Pro snapshot')
}

function usableProHeader(pro: ProPublication, at: number) {
  return pro.modelVersion === 'p1-state-space-v1' && pro.throughMs <= pro.asOfMs && pro.asOfMs <= at
    && pro.meta?.length === 3 && pro.meta.every(Number.isFinite) && Number.isFinite(pro.edge)
    && pro.quadrature?.length > 0 && pro.quadrature.every(([shock, weight]) => Number.isFinite(shock) && weight > 0)
    && Math.abs(pro.quadrature.reduce((sum, [, weight]) => sum + weight, 0) - 1) <= 1e-8
}

function usableProRow(row: ProPosterior) {
  return [row.predictiveRating, row.predictiveUncertainty, row.leagueVariance, row.rawLogit].every(Number.isFinite)
    && row.predictiveUncertainty >= 0 && row.leagueVariance >= 0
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

function orientBlueChance(blueTeamName: string, blueChance: number, team: string, opponent: string): number | undefined {
  if (!Number.isFinite(blueChance) || blueChance < 0 || blueChance > 1) return undefined
  const blue = canonicalTeamNameFor(blueTeamName)
  if (blue === canonicalTeamNameFor(team)) return blueChance
  if (blue === canonicalTeamNameFor(opponent)) return Number((1 - blueChance).toFixed(6))
  return undefined
}

function preSeriesChance(
  points: TeamHistoryPoint[],
  team: string,
  pro: ProPublication,
): { chance: number; source: 'p1-pregame' | 'p1-pregame-series' } | undefined {
  const finalPoint = points.at(-1)
  if (!finalPoint || finalPoint.source.seriesState !== 'completed') return undefined
  const bestOf = finalPoint.source.bestOf
  if (bestOf !== 1 && bestOf !== 3 && bestOf !== 5) return undefined
  const formatBasis = finalPoint.source.formatBasis
  // Never use a guessed format.
  if (formatBasis === 'score-inferred' || formatBasis === 'fallback') return undefined

  if (bestOf === 1) {
    if (points.length !== 1 || finalPoint.source.gameNumber !== 1 || !finalPoint.source.gameId) return undefined
    if (finalPoint.source.seriesOutcome !== (finalPoint.result === 'W' ? 1 : 0)) return undefined
    const seriesEntry = pro.seriesPredictions?.[finalPoint.source.gameId]
    if (seriesEntry && seriesEntry[1] === 1) {
      const chance = orientBlueChance(seriesEntry[0], seriesEntry[2], team, finalPoint.opponent)
      if (chance !== undefined) return { chance, source: 'p1-pregame' }
    }
    const gameEntry = pro.gamePredictions?.[finalPoint.source.gameId]
    if (!gameEntry) return undefined
    const chance = orientBlueChance(gameEntry[0], gameEntry[1], team, finalPoint.opponent)
    return chance === undefined ? undefined : { chance, source: 'p1-pregame' }
  }

  // Bo3/Bo5 require an explicitly confirmed format and a pre-match series prediction on game 1.
  if (formatBasis !== 'official' && formatBasis !== 'provider') return undefined
  const game1 = points.find((point) => point.source.gameNumber === 1)
  if (!game1?.source.gameId) return undefined
  const target = Math.ceil(bestOf / 2)
  const wins = points.filter((point) => point.result === 'W').length
  const losses = points.length - wins
  if (points.length > bestOf || Math.max(wins, losses) !== target || wins === losses) return undefined
  if (finalPoint.source.seriesOutcome !== (wins > losses ? 1 : 0)) return undefined
  const seriesEntry = pro.seriesPredictions?.[game1.source.gameId]
  if (!seriesEntry || seriesEntry[1] !== bestOf) return undefined
  const chance = orientBlueChance(seriesEntry[0], seriesEntry[2], team, game1.opponent)
  return chance === undefined ? undefined : { chance, source: 'p1-pregame-series' }
}

function projectHistoryPoints(
  history: TeamHistoryPoint[],
  team: string,
  pro: ProPublication,
  series: Record<string, number> | undefined,
  uncertaintySeries: Record<string, number> | undefined,
  games: Record<string, [number, number]> | undefined,
  fallbackRating: number,
  fallbackUncertainty: number,
): TeamHistoryPoint[] {
  if (history.length === 0) return history
  const bySeries = new Map<string, { points: TeamHistoryPoint[]; lastIndex: number }>()
  history.forEach((point, index) => {
    const seriesId = point.source.seriesId
    if (!seriesId) return
    const existing = bySeries.get(seriesId)
    if (existing) {
      existing.points.push(point)
      existing.lastIndex = index
    } else {
      bySeries.set(seriesId, { points: [point], lastIndex: index })
    }
  })
  const chanceAtIndex = new Map<number, { chance: number; source: 'p1-pregame' | 'p1-pregame-series' }>()
  for (const group of bySeries.values()) {
    const resolved = preSeriesChance(group.points, team, pro)
    if (resolved) chanceAtIndex.set(group.lastIndex, resolved)
  }
  let previous = initialTeamRating
  return history.map((point, index) => {
    const resolved = chanceAtIndex.get(index)
    const projected = {
      ...point,
      recordedSeriesWinProbability: resolved?.chance,
      recordedChanceSource: resolved?.source,
      ratingUpdate: { ...point.ratingUpdate, eventWeight: undefined, neutralResultResidual: undefined },
    }
    if (!series) return projected
    // Prefer this game's own P1 update. A daily lookup also folds in decay,
    // roster changes, and the team's other games that day.
    const game = point.source.gameId ? games?.[point.source.gameId] : undefined
    const rating = game?.[1] ?? lookupDateRating(series, point.date) ?? fallbackRating
    const uncertainty = lookupDateRating(uncertaintySeries, point.date) ?? fallbackUncertainty
    const delta = Number((game ? game[1] - game[0] : rating - previous).toFixed(2))
    previous = rating
    return {
      ...projected,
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

export function canonicalRecordLookup<T>(record: Record<string, T> | undefined) {
  const byCanonical = new Map<string, T>()
  if (!record) return byCanonical
  for (const [key, value] of Object.entries(record)) {
    const canonical = canonicalTeamNameFor(key)
    if (!byCanonical.has(canonical) || key === canonical) byCanonical.set(canonical, value)
  }
  return byCanonical
}

export function resolveProTeam(pro: Pick<ProPublication, 'teams'>, teamName: string): ProPosterior | undefined {
  if (Object.hasOwn(pro.teams, teamName)) return pro.teams[teamName]
  const canonical = canonicalTeamNameFor(teamName)
  if (Object.hasOwn(pro.teams, canonical)) return pro.teams[canonical]
  for (const [key, value] of Object.entries(pro.teams)) {
    if (canonicalTeamNameFor(key) === canonical) return value
  }
  return undefined
}

export function hasProPosterior(pro: Pick<ProPublication, 'teams'>, teamName: string): boolean {
  return resolveProTeam(pro, teamName) !== undefined
}

function unratedProEligibility(eligibility: TeamStanding['eligibility']): TeamStanding['eligibility'] {
  return {
    ...eligibility,
    eligible: false,
    reasons: eligibility.reasons.includes('high-uncertainty')
      ? eligibility.reasons
      : [...eligibility.reasons, 'high-uncertainty'],
  }
}

function recomputeHistoryRanks(standings: TeamStanding[], pro: ProPublication): TeamStanding[] {
  const dates = new Set<string>()
  for (const standing of standings) {
    for (const point of standing.history) dates.add(point.date)
  }
  if (dates.size === 0) return standings
  const sortedDates = [...dates].sort(compareCodeUnits)
  const latestRating = new Map<string, number>()
  // Current eligibility must not rewrite past ranks. Only teams P1 cannot rate sort last.
  const rated = new Set(standings.filter(({ team }) => hasProPosterior(pro, team)).map(({ team }) => team))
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
      .sort(([leftTeam, left], [rightTeam, right]) =>
        Number(rated.has(rightTeam)) - Number(rated.has(leftTeam))
        || right - left
        || compareCodeUnits(leftTeam, rightTeam))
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
  if (!usableProHeader(pro, Date.parse(generatedAt))) throw new Error('Invalid Pro snapshot')
  const asOfDate = options?.asOfDate
  const teamMap = canonicalRecordLookup(pro.teams)
  const historyMap = canonicalRecordLookup(pro.history)
  const uncertaintyMap = canonicalRecordLookup(pro.uncertaintyHistory)
  const gameHistoryMap = canonicalRecordLookup(pro.gameHistory)
  const mapped = standings.map(standing => {
    const canonical = canonicalTeamNameFor(standing.team)
    const knownRow = Object.hasOwn(pro.teams, standing.team) ? pro.teams[standing.team] : teamMap.get(canonical)
    const known = knownRow !== undefined
    const row = knownRow ?? (pro.priorDefault ? { ...pro.priorDefault, league: standing.league } : undefined)
    if (!row || !usableProRow(row)) throw new Error(`Missing Pro posterior for ${standing.team}`)
    const series = (pro.history && Object.hasOwn(pro.history, standing.team) ? pro.history[standing.team] : undefined) ?? historyMap.get(canonical)
    const uncertaintySeries = (pro.uncertaintyHistory && Object.hasOwn(pro.uncertaintyHistory, standing.team) ? pro.uncertaintyHistory[standing.team] : undefined) ?? uncertaintyMap.get(canonical)
    const gameSeries = (pro.gameHistory && Object.hasOwn(pro.gameHistory, standing.team) ? pro.gameHistory[standing.team] : undefined) ?? gameHistoryMap.get(canonical)
    const rating = asOfDate
      ? (lookupDateRating(series, asOfDate) ?? row.predictiveRating)
      : row.predictiveRating
    const uncertainty = asOfDate
      ? (lookupDateRating(uncertaintySeries, asOfDate) ?? row.predictiveUncertainty)
      : row.predictiveUncertainty
    const history = projectHistoryPoints(standing.history, standing.team, pro, series, uncertaintySeries,
      gameSeries, rating, uncertainty)
    const priorPoint = history.length >= 2 ? history[history.length - 2] : undefined
    const previousRating = pro.history ? (priorPoint?.rating ?? initialTeamRating) : standing.previousRating
    const eligibility = known ? standing.eligibility : unratedProEligibility(standing.eligibility)
    return { ...standing, rating, previousRating, uncertainty, predictiveRating: rating, predictiveUncertainty: uncertainty,
      delta: Number((rating - previousRating).toFixed(2)), baseRating: rating, leagueAdjustment: 0,
      eligibility,
      history,
      ratingComponents: { leagueAnchor: initialTeamRating, teamStableOffset: rating - initialTeamRating,
        rosterPriorOffset: 0, momentum: 0, contextAdjustment: 0, uncertainty } }
  })
  return pro.history ? recomputeHistoryRanks(mapped, pro) : mapped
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

export function matchedGameProbabilities(matches: MatchRecord[], pro: ProPublication) {
  const probabilities = new Map<string, number>()
  for (const match of matches) {
    const entry = match.sourceGameId ? pro.gamePredictions?.[match.sourceGameId] : undefined
    if (!entry || !Number.isFinite(entry[1])) continue
    const blue = canonicalTeamNameFor(entry[0])
    if (blue === canonicalTeamNameFor(match.teamA)) probabilities.set(match.id, entry[1])
    else if (blue === canonicalTeamNameFor(match.teamB)) probabilities.set(match.id, 1 - entry[1])
  }
  return probabilities
}

export function projectWalkForwardPredictions(
  predictions: PregamePrediction[],
  matches: MatchRecord[],
  pro: ProPublication,
  probabilities = matchedGameProbabilities(matches, pro),
): PregamePrediction[] {
  if (!pro.gamePredictions) return predictions
  return predictions.flatMap((prediction) => {
    const pA = probabilities.get(prediction.id)
    // Final calibration and league state are unavailable at historical cutoffs.
    if (pA === undefined) return []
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
