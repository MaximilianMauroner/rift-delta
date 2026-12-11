import type { MatchRecord, MatchRosterSnapshot, PlayerGameStats, Role, RosterPlayerAppearance } from './types.ts'

export const ROLES = ['Top', 'Jungle', 'Mid', 'Bot', 'Support'] as const satisfies readonly Role[]

export type ObservedPlayer = RosterPlayerAppearance & { stats: PlayerGameStats }

type ObservedRoster = Omit<MatchRosterSnapshot, 'players'> & {
  players: ObservedPlayer[]
}

function collectPlayers(roster: MatchRosterSnapshot | undefined, ids: Set<string>): roster is ObservedRoster {
  if (roster?.sourceProvider !== 'oracles-elixir' || roster.completeness !== 'complete-five-role'
    || !Array.isArray(roster.players) || roster.players.length !== ROLES.length) return false
  for (const player of roster.players) {
    if (!player?.id?.trim() || !player.name?.trim() || !player.stats || ids.has(player.id)) return false
    ids.add(player.id)
  }
  return ROLES.every(role => roster.players.some(player => player.role === role))
}

export function observedRosters(match: MatchRecord) {
  if (match.sourceProvider !== 'oracles-elixir') return 'other-provider'
  const { teamARoster: a, teamBRoster: b } = match
  const ids = new Set<string>()
  if (!collectPlayers(a, ids) || !collectPlayers(b, ids)) return 'incomplete-pair'
  if (!a.teamId?.trim() || !b.teamId?.trim() || a.teamId === b.teamId) return 'missing-team-id'
  return {
    A: { teamId: a.teamId, players: a.players },
    B: { teamId: b.teamId, players: b.players },
  }
}
