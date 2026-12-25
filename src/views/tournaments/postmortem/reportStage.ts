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
