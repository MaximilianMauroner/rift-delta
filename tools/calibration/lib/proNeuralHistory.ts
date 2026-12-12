import { canonicalTeamNameFor, resolveCanonicalSeries } from '../../../src/domains/rankings/evidence.ts'
import type { MatchRecord, MatchRosterSnapshot, PregamePrediction } from '../../../src/domains/rankings/types.ts'
import type { EvaluationRow } from './rankingEvaluation.ts'

const utcDay = (date: string) => Math.floor(Date.parse(date) / 86_400_000)
const decay = (age: number) => 2 ** (-age / 60)

type TeamGame = { day: number; lineup?: string[]; towers?: number; dragons?: number; barons?: number }
type PlayerGame = { day: number; win: number; xp?: number; cs?: number; damage?: number; vision?: number }

function append<T>(map: Map<string, T[]>, key: string, value: T) {
  const games = map.get(key)
  if (games) games.push(value)
  else map.set(key, [value])
}

function mean<T extends { day: number }>(games: T[], day: number, metric: (game: T) => number | undefined) {
  let total = 0
  let weight = 5 // Five neutral games shrink sparse histories.
  for (const game of games) {
    const value = metric(game)
    if (value === undefined) continue
    const w = decay(day - game.day)
    total += w * value
    weight += w
  }
  return total / weight
}

function profile(games: TeamGame[], players: Map<string, PlayerGame[]>, day: number) {
  const latest = games.findLast(game => game.lineup)
  const lineup = latest?.lineup ?? []
  const freshness = latest ? decay(day - latest.day) : 0
  let pairs = 0
  for (const game of games) {
    if (!game.lineup) continue
    const shared = game.lineup.filter(id => lineup.includes(id)).length
    pairs += decay(day - game.day) * shared * (shared - 1) / 2
  }
  const histories = lineup.map(id => players.get(id)!)
  const average = (metric: (game: PlayerGame) => number | undefined) =>
    freshness * histories.reduce((sum, history) => sum + mean(history, day, metric), 0) / 5
  const xp = histories.map(history => mean(history, day, game => game.xp))
  return {
    towerVsForecast: mean(games, day, game => game.towers),
    dragonVsForecast: mean(games, day, game => game.dragons),
    baronVsForecast: mean(games, day, game => game.barons),
    lineupFreshness: freshness,
    pairGames: Math.log1p(pairs / 10),
    lineupWins: average(game => game.win),
    lineupXp15: freshness * xp.reduce((a, b) => a + b, 0) / 5,
    lineupXp15Floor: xp.length ? freshness * Math.min(...xp) : 0,
    lineupCs15: average(game => game.cs),
    lineupDamage: average(game => game.damage),
    lineupVision: average(game => game.vision),
  }
}

function shareGap(a: number | undefined, b: number | undefined, expected: number | undefined) {
  if (a === undefined || b === undefined || expected === undefined || a + b <= 0) return undefined
  return a / (a + b) - expected
}

function observed(roster: MatchRosterSnapshot | undefined, day: number) {
  if (roster?.completeness === 'complete-five-role' && roster.players.length === 5 &&
    utcDay(roster.observedAt) <= day && (!roster.knownAt || utcDay(roster.knownAt) <= day)) return roster.players
}

function recordGame(match: MatchRecord, day: number, forecast: PregamePrediction | undefined,
  teams: Map<string, TeamGame[]>, players: Map<string, PlayerGame[]>) {
  const cutoffs = [forecast?.dataCutoff, forecast?.teamALineupObservedAt, forecast?.teamBLineupObservedAt]
  if (cutoffs.some(date => date && date >= match.date)) throw new Error(`Non-causal forecast cutoff for ${match.id}`)
  const a = observed(match.teamARoster, day)
  const b = observed(match.teamBRoster, day)
  const p = forecast?.teamAGameWinProbability
  const towers = shareGap(match.teamATowers, match.teamBTowers, p)
  const dragons = shareGap(match.teamADragons, match.teamBDragons, p)
  const barons = shareGap(match.teamABarons, match.teamBBarons, p)
  for (const first of [true, false]) {
    const team = canonicalTeamNameFor(first ? match.teamA : match.teamB)
    const win = canonicalTeamNameFor(match.winner) === team ? 1 : -1
    const lineup = (first ? a : b)?.map(player => {
      const key = `${player.role}\0${player.id}`
      const stats = player.stats
      const opponent = (first ? b : a)?.find(other => other.role === player.role)?.stats
      append(players, key, { day, win, xp: stats?.xpDiffAt15, cs: stats?.csDiffAt15,
        damage: shareGap(stats?.damagePerMinute, opponent?.damagePerMinute, 0.5),
        vision: shareGap(stats?.vspm, opponent?.vspm, 0.5) })
      return key
    })
    const orient = (value?: number) => value === undefined || first ? value : -value
    append(teams, team, { day, lineup, towers: orient(towers), dragons: orient(dragons), barons: orient(barons) })
  }
}

function completionDay(game: MatchRecord) {
  if (!game.gameCompletedAtUtc && !(game.datetimeUtc && game.gameLengthSeconds && game.gameLengthSeconds > 0)) {
    return undefined
  }
  const start = Date.parse(game.datetimeUtc ?? game.date)
  const end = game.gameCompletedAtUtc ? Date.parse(game.gameCompletedAtUtc) : start + (game.gameLengthSeconds ?? 0) * 1000
  if (!Number.isFinite(end)) throw new Error(`Invalid completion for ${game.id}`)
  return Math.max(utcDay(game.date), Math.floor(Math.max(start, end) / 86_400_000))
}

export function neuralHistory(matches: MatchRecord[], predictions: PregamePrediction[], rows: EvaluationRow[]) {
  const forecasts = new Map(predictions.map(p => [p.id, p]))
  const starts = new Map<string, number>()
  const completed = resolveCanonicalSeries(matches).flatMap(series => {
    const start = Math.min(...series.games.map(game => utcDay(game.date)))
    for (const game of series.games) starts.set(game.id, start)
    if (series.state !== 'completed') return []
    const days = series.games.map(completionDay)
    if (!days.every((day): day is number => day !== undefined)) return []
    return [{ day: Math.max(...days), games: series.games }]
  }).sort((a, b) => a.day - b.day)

  const teams = new Map<string, TeamGame[]>()
  const players = new Map<string, PlayerGame[]>()
  const columns = Object.keys(profile([], players, 0))
  const x = new Map<string, number[]>()
  const cutoff = (row: EvaluationRow) => Math.min(starts.get(row.id) ?? Infinity, utcDay(row.date))
  let next = 0
  for (const row of rows.toSorted((a, b) => cutoff(a) - cutoff(b))) {
    const day = cutoff(row)
    while (next < completed.length && completed[next].day < day) {
      const series = completed[next++]
      for (const game of series.games) recordGame(game, series.day, forecasts.get(game.id), teams, players)
    }
    const a = Object.values(profile(teams.get(row.teamA) ?? [], players, day))
    const b = Object.values(profile(teams.get(row.teamB) ?? [], players, day))
    const values = a.map((value, i) => value - b[i])
    if (values.length !== columns.length || !values.every(Number.isFinite)) throw new Error(`Invalid history for ${row.id}`)
    x.set(row.id, values)
  }
  return { columns, x }
}
