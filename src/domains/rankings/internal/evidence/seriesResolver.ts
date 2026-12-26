import { canonicalTeamNameFor } from './teamIdentity.ts'
import type {
  MatchRecord,
  SeriesFormat,
  SeriesFormatBasis,
  SeriesFormatConfidence,
  SeriesState,
} from '../../types.ts'
import { normalizedBestOf } from './matchFormat.ts'
import { compareCodeUnits } from '../../../../shared/codeUnitOrder.mjs'

export type CanonicalSeries = {
  id: string
  date: string
  startTime?: string
  teamA: string
  teamB: string
  games: MatchRecord[]
  finalMatch: MatchRecord
  format: SeriesFormat
  formatBasis: SeriesFormatBasis
  formatConfidence: SeriesFormatConfidence
  winsA: number
  winsB: number
  outcomeA: 0 | 0.5 | 1
  state: SeriesState
}

export function resolveCanonicalSeries(matches: readonly MatchRecord[]): CanonicalSeries[] {
  const officialIdsBySourceSeries = new Map<string, string | null>()
  for (const match of matches) {
    const sourceId = sourceMatchSeriesKey(match)
    if (!sourceId || !match.officialMatchId) continue
    const previous = officialIdsBySourceSeries.get(sourceId)
    officialIdsBySourceSeries.set(sourceId,
      previous === undefined || previous === match.officialMatchId ? match.officialMatchId : null)
  }

  const seriesIds = new Map<MatchRecord, string>()
  for (const match of matches) {
    const sourceId = sourceMatchSeriesKey(match)
    const officialMatchId = match.officialMatchId || (sourceId && officialIdsBySourceSeries.get(sourceId))
    seriesIds.set(match, officialMatchId ? joinKey('official-match', officialMatchId) : canonicalSeriesId(match))
  }
  joinConsecutiveGames(seriesIds)

  const grouped = new Map<string, MatchRecord[]>()
  for (const [match, id] of seriesIds) {
    const games = grouped.get(id)
    if (games) games.push(match)
    else grouped.set(id, [match])
  }

  return [...grouped.entries()]
    .map(([id, games]) => buildCanonicalSeries(id, games))
    .sort(compareCanonicalSeries)
}

export function withSeriesStartDates(matches: readonly MatchRecord[]): MatchRecord[] {
  const normalized = new Map<MatchRecord, MatchRecord>()
  for (const series of resolveCanonicalSeries(matches)) {
    const date = series.games.map((game) => game.date).sort(compareCodeUnits)[0]!
    const calendarAligned = series.games.every((game) => game.season === Number(game.date.slice(0, 4)))
    for (const game of series.games) {
      const season = calendarAligned ? Number(date.slice(0, 4)) : game.season
      normalized.set(game, date === game.date && season === game.season ? game : { ...game, date, season })
    }
  }
  return matches.map((match) => normalized.get(match)!)
}

export function canonicalSeriesForMatches(matches: readonly MatchRecord[]) {
  const byMatchId = new Map<string, CanonicalSeries>()
  for (const series of resolveCanonicalSeries(matches)) {
    for (const match of series.games) byMatchId.set(match.id, series)
  }
  return byMatchId
}

export function canonicalSeriesOutcomeForTeam(series: CanonicalSeries, team: string) {
  const canonicalTeam = canonicalTeamNameFor(team)
  if (canonicalTeam === series.teamA) return series.outcomeA
  if (canonicalTeam === series.teamB) return (1 - series.outcomeA) as 0 | 0.5 | 1
  return undefined
}

export function compareCanonicalSeries(left: CanonicalSeries, right: CanonicalSeries) {
  return compareCodeUnits(left.date, right.date)
    || compareCodeUnits(left.startTime ?? '', right.startTime ?? '')
    || compareCodeUnits(left.id, right.id)
}

function buildCanonicalSeries(id: string, inputGames: MatchRecord[]): CanonicalSeries {
  const games = inputGames.toSorted(compareSeriesGames)
  const firstMatch = games[0]
  const finalMatch = games.at(-1)
  if (!firstMatch || !finalMatch) throw new Error('Cannot resolve an empty canonical series')

  const teams = [...new Set(games.flatMap((match) => [
    canonicalTeamNameFor(match.teamA),
    canonicalTeamNameFor(match.teamB),
  ]))].sort((left, right) => compareCodeUnits(left, right))
  const [teamA, teamB] = teams
  if (!teamA || !teamB || teams.length !== 2) {
    throw new Error(`Canonical series ${id} must contain exactly two teams`)
  }

  let winsA = 0
  let winsB = 0
  for (const game of games) {
    const winner = canonicalTeamNameFor(game.winner)
    if (winner === teamA) winsA++
    if (winner === teamB) winsB++
  }
  const startTime = earliestStartTime(games)
  const resolvedFormat = resolveSeriesFormat(games, winsA, winsB)
  const state = seriesState(resolvedFormat.format, winsA, winsB, games.length)
  const outcomeA = winsA === winsB ? 0.5 : winsA > winsB ? 1 : 0

  return {
    id,
    date: firstMatch.date,
    ...(startTime ? { startTime } : {}),
    teamA,
    teamB,
    games,
    finalMatch,
    ...resolvedFormat,
    winsA,
    winsB,
    outcomeA,
    state,
  }
}

const MAX_CONSECUTIVE_GAME_GAP_MS = 3 * 60 * 60_000

/**
 * A game without a series ID is grouped by its UTC date. Join it to the series its game number directly
 * continues, so a late series survives midnight and one unlinked game stays with its linked neighbours.
 */
function joinConsecutiveGames(seriesIds: Map<MatchRecord, string>) {
  const gamesByPairing = new Map<string, MatchRecord[]>()
  for (const match of seriesIds.keys()) {
    const statedBo1 = normalizedBestOf(match.bestOf) === 1 && match.bestOfBasis !== 'fallback'
    if (statedBo1 || match.gameNumber === undefined || !Number.isFinite(Date.parse(match.datetimeUtc ?? ''))) continue
    const teams = [canonicalTeamNameFor(match.teamA), canonicalTeamNameFor(match.teamB)].sort(compareCodeUnits)
    const key = joinKey(match.sourceProvider ?? 'unknown', match.event, ...teams)
    const games = gamesByPairing.get(key)
    if (games) games.push(match)
    else gamesByPairing.set(key, [match])
  }

  const unlinked = (match: MatchRecord) => seriesIds.get(match)!.startsWith('fallback\u0000')
  for (const games of gamesByPairing.values()) {
    if (!games.some(unlinked)) continue
    const runs: MatchRecord[][] = []
    for (const game of games.sort(compareSeriesGames)) {
      const run = runs.at(-1)
      if (run && directlyContinues(run, game)) run.push(game)
      else runs.push([game])
    }
    for (const run of runs) {
      const linkedIds = new Set(run.filter((game) => !unlinked(game)).map((game) => seriesIds.get(game)!))
      // Between two different series nothing says which one an unlinked game belongs to.
      if (linkedIds.size > 1) continue
      const id = [...linkedIds][0] ?? seriesIds.get(run[0]!)!
      for (const game of run) seriesIds.set(game, id)
    }
  }
}

function directlyContinues(run: MatchRecord[], game: MatchRecord) {
  const previous = run.at(-1)!
  return game.gameNumber === previous.gameNumber! + 1
    && Date.parse(game.datetimeUtc!) - Date.parse(previous.datetimeUtc!) <= MAX_CONSECUTIVE_GAME_GAP_MS
    && run.every((earlier) => phasesCompatible(earlier.phase, game.phase))
    && !hasEnded(run, game)
}

/** Whether the stated format, if any source gives one, leaves no room for another game. */
function hasEnded(run: MatchRecord[], next: MatchRecord) {
  const stated = [...run, next].filter((game) => game.bestOfBasis !== 'fallback').map((game) => normalizedBestOf(game.bestOf))
  if (stated.length === 0) return false
  const wins = new Map<string, number>()
  for (const game of run) {
    const winner = canonicalTeamNameFor(game.winner)
    wins.set(winner, (wins.get(winner) ?? 0) + 1)
  }
  const [winsA = 0, winsB = 0] = wins.values()
  return seriesState(Math.max(...stated) as SeriesFormat, winsA, winsB, run.length) !== 'ongoing'
}

/** Oracle only flags playoffs, sometimes for group games too, so its two values fit most detailed phases. */
function phasesCompatible(left: string, right: string) {
  const [a, b] = [left, right].map((phase) => phase.trim().toLowerCase()) as [string, string]
  if (a === b || !a || !b) return true
  const flags = [a, b].filter((phase) => phase === 'playoffs' || phase === 'regular season')
  if (flags.length !== 1) return false
  return flags[0] === 'playoffs' || !/final|knockout|bracket/.test(a + b)
}

function canonicalSeriesId(match: MatchRecord) {
  const provider = match.sourceProvider ?? 'unknown'
  const sourceMatchId = sourceMatchSeriesKey(match)
  if (sourceMatchId) return sourceMatchId
  const sourceGameSeriesId = sourceGameSeriesIdFor(match)
  if (sourceGameSeriesId) return joinKey('source-game-series', provider, sourceGameSeriesId)

  const teams = [canonicalTeamNameFor(match.teamA), canonicalTeamNameFor(match.teamB)]
    .sort((left, right) => compareCodeUnits(left, right))
  const fallbackBase = joinKey('fallback', match.date, provider, match.event, match.phase, ...teams)
  if (normalizedBestOf(match.bestOf) === 1 && match.bestOfBasis !== 'fallback') {
    return joinKey(fallbackBase, match.id)
  }
  return fallbackBase
}

export function sourceMatchSeriesKey(match: MatchRecord) {
  const sourceMatchId = match.sourceMatchId ?? leaguepediaGameId(match)
  if (!sourceMatchId) return undefined
  const teams = [canonicalTeamNameFor(match.teamA), canonicalTeamNameFor(match.teamB)]
    .sort((left, right) => compareCodeUnits(left, right))
  const sourceId = sourceMatchSeriesId(sourceMatchId)
  return joinKey('source-match', sourceId, ...teams)
}

/** Leaguepedia game IDs name the stage, match and game, so they identify a series without its date. */
function leaguepediaGameId(match: MatchRecord) {
  if (match.sourceProvider !== 'leaguepedia-cargo' || !match.sourceGameId) return undefined
  return sourceMatchSeriesId(match.sourceGameId) === match.sourceGameId ? undefined : match.sourceGameId
}

export function sourceMatchSeriesId(value: string) {
  const gameAlias = /^(?:.+[_-]game[_-]?[1-5]|.+_.+_\d+_[1-5])$/i.test(value)
  return gameAlias ? sourceSeriesId(value) : value
}

function sourceSeriesId(value: string) {
  return value.replace(/(?:[_-](?:game[_-]?)?[1-5])$/i, '')
}

function sourceGameSeriesIdFor(match: MatchRecord) {
  if (!match.sourceGameId) return undefined
  if (/(?:[_-]game[_-]?[1-5])$/i.test(match.sourceGameId)) {
    return sourceSeriesId(match.sourceGameId)
  }
  if (normalizedBestOf(match.bestOf) > 1 && /[_-][1-5]$/.test(match.sourceGameId)) {
    return sourceSeriesId(match.sourceGameId)
  }
  return undefined
}

function resolveSeriesFormat(games: MatchRecord[], winsA: number, winsB: number): {
  format: SeriesFormat
  formatBasis: SeriesFormatBasis
  formatConfidence: SeriesFormatConfidence
} {
  const official = strongestExplicitFormat(games, 'official')
  if (official) return { format: official, formatBasis: 'official', formatConfidence: 'high' }

  const provider = strongestExplicitFormat(games, 'provider', true)
  if (provider) return { format: provider, formatBasis: 'provider', formatConfidence: 'high' }

  const proven = scoreProvenFormat(winsA, winsB)
  if (proven > 1) return { format: proven, formatBasis: 'score-inferred', formatConfidence: 'medium' }

  const fallback = Math.max(...games.map((match) => normalizedBestOf(match.bestOf))) as SeriesFormat
  return { format: fallback, formatBasis: 'fallback', formatConfidence: 'low' }
}

function strongestExplicitFormat(
  games: MatchRecord[],
  basis: MatchRecord['bestOfBasis'],
  includeUnlabelled = false,
) {
  const formats = games
    .filter((match) => match.bestOfBasis === basis || (includeUnlabelled && match.bestOfBasis === undefined))
    .map((match) => normalizedBestOf(match.bestOf))
  return formats.length > 0 ? Math.max(...formats) as SeriesFormat : undefined
}

function scoreProvenFormat(winsA: number, winsB: number): SeriesFormat {
  const maximumWins = Math.max(winsA, winsB)
  if (maximumWins >= 3 || winsA + winsB > 3) return 5
  if (maximumWins >= 2) return 3
  return 1
}

function seriesState(format: SeriesFormat, winsA: number, winsB: number, games: number): SeriesState {
  if (games === 0) return 'scheduled'
  if (games > format) return 'unknown'
  if (format === 2) return games === 2 ? 'completed' : 'ongoing'
  const winsNeeded = Math.floor(format / 2) + 1
  if (winsA > winsNeeded || winsB > winsNeeded) return 'unknown'
  if (Math.max(winsA, winsB) >= winsNeeded) return 'completed'
  return 'ongoing'
}

function compareSeriesGames(left: MatchRecord, right: MatchRecord) {
  return compareCodeUnits(left.datetimeUtc ?? '9999', right.datetimeUtc ?? '9999')
    || gameNumberFor(left) - gameNumberFor(right)
    || compareCodeUnits(left.officialGameId ?? '', right.officialGameId ?? '')
    || compareCodeUnits(left.sourceGameId ?? '', right.sourceGameId ?? '')
    || compareCodeUnits(left.id, right.id)
}

function earliestStartTime(games: MatchRecord[]) {
  return games
    .map((match) => match.datetimeUtc)
    .filter((value): value is string => Boolean(value))
    .sort()[0]
}

export function gameNumberFor(match: MatchRecord) {
  if (match.gameNumber !== undefined) return match.gameNumber
  for (const value of [match.officialGameId, match.sourceGameId, match.sourceMatchId, match.id]) {
    const parsed = value?.match(/(?:game[_-]?|[_-])([1-5])$/i)?.[1]
    if (parsed) return Number(parsed)
  }
  return Number.MAX_SAFE_INTEGER
}

function joinKey(...parts: string[]) {
  return parts.join('\u0000')
}
