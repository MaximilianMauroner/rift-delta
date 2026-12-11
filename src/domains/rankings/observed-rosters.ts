import type { MatchRecord, MatchRosterSnapshot, PlayerGameStats, Role, RosterPlayerAppearance } from './types.ts'

export const ROLES = ['Top', 'Jungle', 'Mid', 'Bot', 'Support'] as const satisfies readonly Role[]

export type ObservedPlayer = RosterPlayerAppearance & { stats: PlayerGameStats }

type ObservedRoster = Omit<MatchRosterSnapshot, 'players'> & {
  players: ObservedPlayer[]
}

function complete(roster: MatchRosterSnapshot | undefined): roster is ObservedRoster {
  return roster?.sourceProvider === 'oracles-elixir' && roster.completeness === 'complete-five-role'
    && roster.players.length === ROLES.length
    && ROLES.every(role => roster.players.some(player => player.role === role))
    && roster.players.every(player => player.id?.trim() && player.name?.trim() && player.stats)
}

export function observedRosters(match: MatchRecord) {
  if (match.sourceProvider !== 'oracles-elixir') return 'other-provider'
  const { teamARoster: a, teamBRoster: b } = match
  if (!complete(a) || !complete(b)) return 'incomplete-pair'
  const ids = new Set([...a.players, ...b.players].map(player => player.id))
  if (ids.size !== 2 * ROLES.length) return 'incomplete-pair'
  if (!a.teamId?.trim() || !b.teamId?.trim() || a.teamId === b.teamId) return 'missing-team-id'
  return {
    A: { teamId: a.teamId, players: a.players },
    B: { teamId: b.teamId, players: b.players },
  }
}
