import { TeamMark } from '../../components/TeamMark'
import { ROLES } from '../../domains/rankings/observed-rosters'
import type { CompactPlayer, PlayerPerformanceMetric, Role } from '../../domains/rankings/types'
import { formatMetric } from './playerMetricFormat'

const priorities = {
  Top: ['csDiffAt15', 'goldDiffAt15', 'xpDiffAt15'],
  Jungle: ['killParticipation', 'wardsClearedPerMinute', 'csPerMinute'],
  Mid: ['damagePerMinute', 'goldDiffAt15', 'killParticipation'],
  Bot: ['damagePerMinute', 'csPerMinute', 'goldDiffAt15'],
  Support: ['wardsPlacedPerMinute', 'wardsClearedPerMinute', 'killParticipation'],
} as const satisfies Record<Role, readonly PlayerPerformanceMetric[]>

type Stat = typeof priorities[Role][number]
const labels = {
  csDiffAt15: 'CS @15', goldDiffAt15: 'Gold @15', xpDiffAt15: 'XP @15',
  damagePerMinute: 'Damage/min', csPerMinute: 'CS/min', wardsPlacedPerMinute: 'Wards/min',
  wardsClearedPerMinute: 'Ward clears/min', killParticipation: 'Kill participation',
}
const icons = {
  Top: 'M4 20V4h16l-4 4H8v8zM14 14h6v6h-6z',
  Jungle: 'M12 21C9 10 5 7 3 6l3 10zM12 21c-1-8 0-15 3-19l1 9 5-5-3 10z',
  Mid: 'M3 17 17 3h4v4L7 21H3zM4 10V4h6M14 20h6v-6',
  Bot: 'M4 20h16V4l-4 4v8H8zM4 4h6v6H4z',
  Support: 'M2 6h7l3 4 3-4h7l-4 5h-3l1 5-4 5-4-5 1-5H6zM12 3v2',
}

function leaders(players: CompactPlayer[], stat: Stat) {
  const field = players.flatMap(player => {
    const metric = player.diagnostics?.performance?.metrics[stat]
    return metric && metric.games >= 20 && metric.value !== null && Number.isFinite(metric.value)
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

export function RoleLeaders({ groups, active, onChange, onSelect }: {
  groups: ReturnType<typeof roleGroups>
  active: string
  onChange: (selection: string) => void
  onSelect: (id: string, opener: HTMLButtonElement) => void
}) {
  if (!groups.length) return null
  return <section className="role-leaders" aria-label="Leaders by role">
    <h2>Leaders by role <small>20+ games</small></h2>
    {groups.map(({ role, cards }) => {
      const current = cards.find(card => active === role + card.stat)
      return <section className="role-leader" data-first-answer="players" key={role} aria-label={role}>
        <h3><svg width="23" height="23" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinejoin="round" strokeLinecap="round" aria-hidden="true"><path d={icons[role]} /></svg>{role}</h3>
        <div className="leader-stats">{cards.map(({ stat, field, median, x }) => {
          const { player, value, games } = field[0]
          const ties = field.filter(row => row.value === value).length - 1
          const expanded = current?.stat === stat
          return <button key={stat} type="button" aria-expanded={expanded} onClick={() => onChange(expanded ? '' : role + stat)}>
            <span>{labels[stat]}</span>
            <b><TeamMark team={player.team} code={player.teamCode} className="size-5" />{player.name}{ties > 0 && ' +' + ties}</b>
            <strong>{formatMetric(stat, value)}</strong>
            <small>{player.teamCode ?? player.team} · {games} games</small>
            <span className="leader-field">
              <svg viewBox="0 0 100 20" aria-hidden="true">
                <path d={field.map(row => 'M' + x(row.value) + ' 5v10').join('')} stroke="currentColor" opacity=".65" />
                <path d={'M' + x(median) + ' 1v18'} stroke="var(--text)" strokeWidth="1.8" />
                <circle cx={x(value)} cy="10" r="3" fill="currentColor" />
              </svg>
              <small>Median {formatMetric(stat, median)}</small>
            </span>
          </button>
        })}</div>
        {current && <div className="leader-ranking">
          <div className="leader-columns">
            <span>#</span><span>Player</span>
            <span>{labels[current.stat]}</span>
            {priorities[role].filter(key => key !== current.stat).map(key => <span key={key}>{labels[key]}</span>)}
          </div>
          <ol aria-label={role + ' ' + labels[current.stat]}>
            {current.field.map(({ player, games, value }, _, rows) =>
              <li key={player.id}><button type="button" onClick={event => onSelect(player.id, event.currentTarget)}>
                <span>#{rows.findIndex(row => row.value === value) + 1}</span>
                <b>{player.name}</b>
                <span><strong>{formatMetric(current.stat, value)}</strong><small>{games} games</small></span>
                {priorities[role].filter(key => key !== current.stat).map(key => {
                  const metric = player.diagnostics?.performance?.metrics[key]
                  return <span key={key}>{metric?.value != null ? formatMetric(key, metric.value) : '—'}
                    <small>{metric?.games ?? 0} games</small>
                  </span>
                })}
              </button></li>)}
          </ol>
        </div>}
      </section>
    })}
  </section>
}
