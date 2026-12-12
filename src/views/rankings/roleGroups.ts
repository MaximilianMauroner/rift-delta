import { ROLE_LEADER_MIN_GAMES } from '../../domains/rankings/field-statistics'
import { ROLES } from '../../domains/rankings/observed-rosters'
import type { CompactPlayer, PlayerPerformanceMetric, Role } from '../../domains/rankings/types'

export const priorities = {
  Top: ['csDiffAt15', 'goldDiffAt15', 'xpDiffAt15'],
  Jungle: ['killParticipation', 'wardsClearedPerMinute', 'csPerMinute'],
  Mid: ['damagePerMinute', 'goldDiffAt15', 'killParticipation'],
  Bot: ['damagePerMinute', 'csPerMinute', 'goldDiffAt15'],
  Support: ['wardsPlacedPerMinute', 'wardsClearedPerMinute', 'killParticipation'],
} as const satisfies Record<Role, readonly PlayerPerformanceMetric[]>

type Stat = typeof priorities[Role][number]
export const labels = {
  csDiffAt15: 'CS @15', goldDiffAt15: 'Gold @15', xpDiffAt15: 'XP @15',
  damagePerMinute: 'Damage/min', csPerMinute: 'CS/min', wardsPlacedPerMinute: 'Wards/min',
  wardsClearedPerMinute: 'Ward clears/min', killParticipation: 'Kill participation',
}
function leaders(players: CompactPlayer[], stat: Stat) {
  const field = players.flatMap(player => {
    const metric = player.diagnostics?.performance?.metrics[stat]
    return metric && metric.games >= ROLE_LEADER_MIN_GAMES && metric.value !== null && Number.isFinite(metric.value)
      ? [{ player, games: metric.games, value: metric.value }] : []
  }).sort((a, b) => b.value - a.value || a.player.name.localeCompare(b.player.name))
  if (!field.length) return null
  const high = field[0].value
  const low = field[field.length - 1].value
  const median = (field[Math.floor(field.length / 2)].value + field[Math.floor((field.length - 1) / 2)].value) / 2
  const x = (v: number) => high === low ? 50 : 3 + 94 * (v - low) / (high - low)
  return { stat, field, median, x }
}

export function roleGroups(players: CompactPlayer[]) {
  return ROLES.flatMap(role => {
    const pool = players.filter(p => p.role === role)
    const cards = priorities[role].map(stat => leaders(pool, stat)).filter(card => card !== null)
    return cards.length ? [{ role, cards }] : []
  })
}
