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
