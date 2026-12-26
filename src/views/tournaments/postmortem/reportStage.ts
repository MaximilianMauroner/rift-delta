import type { TournamentReport } from '../../../domains/rankings/tournament-reports'

const slug = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, '-')

/**
 * The stage to print for a game, or null. The source only marks playoffs, and
 * calls every other game "Regular season". An international event has none, so
 * there the name says nothing: the Worlds final carries it too. No team of an
 * international event has the event as its home league.
 */
export function reportStage(report: TournamentReport, phase: string | null) {
  if (phase !== 'Regular season') return phase
  const event = report.id.split(':')[0]
  return report.teams.some((team) => slug(team.league) === event) ? phase : null
}

/** Start times by match ID. Only the player rows carry one, and a game without one keeps its calendar date. */
export function reportGameTimes(report: TournamentReport) {
  return new Map(report.teams.flatMap((team) => team.participants.flatMap((player) =>
    player.games.flatMap((game) => game.datetimeUtc ? [[game.matchId, game.datetimeUtc] as const] : []))))
}

/**
 * Longest wait between two games of one series. Published games have no series
 * ID. In the 2025 reports the next game starts within 2.8 hours, and a second
 * series of the same teams on one day starts 3 hours or more after the first.
 */
const SERIES_GAP_MS = 3 * 60 * 60 * 1000

/** `date` is the start of the last game, as in the match list. */
export type ReportSeries = { date: string; opponent: string; wins: number; losses: number; unknown: number }

/** A team's games as series, oldest first: consecutive games against one opponent with a short wait between them. */
export function reportTeamSeries(report: TournamentReport, teamId: string): ReportSeries[] {
  const times = reportGameTimes(report)
  const games = (report.games ?? []).flatMap((game) => {
    const opponent = game.sides.find((side) => side.teamId !== teamId)?.teamId
    return opponent && game.sides.some((side) => side.teamId === teamId)
      ? [{ day: game.date, time: times.get(game.matchId), opponent, winnerId: game.winnerId }] : []
  }).sort((a, b) => (a.time ?? a.day).localeCompare(b.time ?? b.day))
  const series: ReportSeries[] = []
  games.forEach((game, index) => {
    const previous = games[index - 1]
    const continues = previous?.opponent === game.opponent && (previous.time && game.time
      ? Date.parse(game.time) - Date.parse(previous.time) < SERIES_GAP_MS
      : previous.day === game.day)
    if (!continues) series.push({ date: game.time ?? game.day, opponent: game.opponent, wins: 0, losses: 0, unknown: 0 })
    const current = series.at(-1)!
    current.date = game.time ?? game.day
    if (game.winnerId === teamId) current.wins++
    else if (game.winnerId === game.opponent) current.losses++
    else current.unknown++
  })
  return series
}
