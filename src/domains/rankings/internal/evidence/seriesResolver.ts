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

  const fallbackStartDates = fallbackSeriesStartDates(matches)
  const grouped = new Map<string, MatchRecord[]>()
  for (const match of matches) {
    const sourceId = sourceMatchSeriesKey(match)
    const officialMatchId = match.officialMatchId || (sourceId && officialIdsBySourceSeries.get(sourceId))
    const id = officialMatchId ? joinKey('official-match', officialMatchId) : canonicalSeriesId(match, fallbackStartDates.get(match))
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

const MAX_FALLBACK_GAME_GAP_MS = 3 * 60 * 60_000

/** Rows without a series ID are grouped by date. Consecutive game numbers carry a late series past UTC midnight. */
function fallbackSeriesStartDates(matches: readonly MatchRecord[]) {
  const candidates = new Map<string, MatchRecord[]>()
  for (const match of matches) {
    if (match.officialMatchId || match.gameNumber === undefined || !Number.isFinite(Date.parse(match.datetimeUtc ?? ''))) continue
    const key = canonicalSeriesId(match, '')
    if (!key.startsWith('fallback\u0000')) continue
    const games = candidates.get(key)
    if (games) games.push(match)
    else candidates.set(key, [match])
  }

  const startDates = new Map<MatchRecord, string>()
  for (const games of candidates.values()) {
    games.sort(compareSeriesGames)
    for (const [index, game] of games.entries()) {
      const previous = games[index - 1]
      if (!previous || game.gameNumber !== previous.gameNumber! + 1) continue
      if (Date.parse(game.datetimeUtc!) - Date.parse(previous.datetimeUtc!) > MAX_FALLBACK_GAME_GAP_MS) continue
      const startDate = startDates.get(previous) ?? previous.date
      if (startDate < game.date) startDates.set(game, startDate)
    }
  }
  return startDates
}

function canonicalSeriesId(match: MatchRecord, date = match.date) {
  const provider = match.sourceProvider ?? 'unknown'
  const sourceMatchId = sourceMatchSeriesKey(match)
  if (sourceMatchId) return sourceMatchId
  const sourceGameSeriesId = sourceGameSeriesIdFor(match)
  if (sourceGameSeriesId) return joinKey('source-game-series', provider, sourceGameSeriesId)

  const teams = [canonicalTeamNameFor(match.teamA), canonicalTeamNameFor(match.teamB)]
    .sort((left, right) => compareCodeUnits(left, right))
  const fallbackBase = joinKey('fallback', date, provider, match.event, match.phase, ...teams)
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
