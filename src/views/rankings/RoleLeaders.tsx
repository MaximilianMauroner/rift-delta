import { PeerDensity } from '../../components/PeerDensity'
import { ROLE_LEADER_MIN_GAMES } from '../../domains/rankings/field-statistics'
import type { Role } from '../../domains/rankings/types'
import { TeamMark } from '../../components/TeamMark'
import { labels, priorities, type roleGroups } from './roleGroups'
import { formatMetric } from './playerMetricFormat'

const icons = {
  Top: 'M4 20V4h16l-4 4H8v8zM14 14h6v6h-6z',
  Jungle: 'M12 21C9 10 5 7 3 6l3 10zM12 21c-1-8 0-15 3-19l1 9 5-5-3 10z',
  Mid: 'M3 17 17 3h4v4L7 21H3zM4 10V4h6M14 20h6v-6',
  Bot: 'M4 20h16V4l-4 4v8H8zM4 4h6v6H4z',
  Support: 'M2 6h7l3 4 3-4h7l-4 5h-3l1 5-4 5-4-5 1-5H6zM12 3v2',
}

export function RoleIcon({ role }: { role: Role }) {
  return <svg width="23" height="23" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinejoin="round" strokeLinecap="round" aria-hidden="true"><path d={icons[role]} /></svg>
}

/** Lets the narrow column heads break the one long word at a syllable. */
const hyphenated = (label: string) => label.replace('participation', 'partici\u00ADpation')

export function RoleLeaders({ groups, active, onChange, onSelect }: {
  groups: ReturnType<typeof roleGroups>
  active: string
  onChange: (selection: string) => void
  onSelect: (id: string, opener: HTMLButtonElement) => void
}) {
  if (!groups.length) return null
  return <section className="role-leaders" aria-label="Leaders by role">
    <h2>Leaders by role <small>{ROLE_LEADER_MIN_GAMES}+ games</small></h2>
    {groups.map(({ role, cards }) => {
      const current = cards.find(card => active === role + card.stat)
      return <section className="role-leader" data-first-answer="players" key={role} aria-label={role}>
        <h3><RoleIcon role={role} />{role === 'Bot' ? 'Bot / ADC' : role}</h3>
        <div className="leader-stats">{cards.map(({ stat, field, median, x }) => {
          const { player, value, games } = field[0]
          const ties = field.filter(row => row.value === value).length - 1
          const expanded = current?.stat === stat
          return <button key={stat} type="button" aria-expanded={expanded} onClick={() => onChange(expanded ? '' : role + stat)}>
            <span>{labels[stat]}</span>
            <b><TeamMark team={player.team} code={player.teamCode} className="size-6 border-0 bg-ground" imageClassName="p-0.5" />{player.name}{ties > 0 && ' +' + ties}</b>
            <strong>{formatMetric(stat, value)}</strong>
            {/* The metric counts every team this season, and the list below only the current one. */}
            <small>{player.teamCode ?? player.team} · {games} games{(player.teamGames ?? player.games) < player.games ? ', all teams' : ''}</small>
            <span className="leader-field">
              <PeerDensity positions={field.map(row => x(row.value))} center={x(median)} subject={x(value)} />
              <small>Median {formatMetric(stat, median)}</small>
            </span>
          </button>
        })}</div>
        {current && <div className="leader-ranking">
          {/* Each row names its own values for screen readers, so the headings are for the eye. */}
          <div className="leader-columns" aria-hidden="true">
            <span>#</span><span>Player</span>
            <span>{hyphenated(labels[current.stat])}</span>
            {priorities[role].filter(key => key !== current.stat).map(key => <span key={key}>{hyphenated(labels[key])}</span>)}
          </div>
          <ol aria-label={role + ' ' + labels[current.stat]}>
            {current.field.map(({ player, games, value }, _, rows) =>
              <li key={player.id}><button type="button" onClick={event => onSelect(player.id, event.currentTarget)}>
                <span>#{rows.findIndex(row => row.value === value) + 1}</span>
                <b>{player.name}</b>
                <span><span className="sr-only">, {labels[current.stat]} </span><strong>{formatMetric(current.stat, value)}</strong> <small>{games} games</small></span>
                {priorities[role].filter(key => key !== current.stat).map(key => {
                  const metric = player.diagnostics?.performance?.metrics[key]
                  return <span key={key}><span className="sr-only">, {labels[key]} </span>{metric?.value != null ? formatMetric(key, metric.value) : '—'}{' '}
                    <small>{metric?.games ?? 0} {metric?.games === 1 ? 'game' : 'games'}</small>
                  </span>
                })}
              </button></li>)}
          </ol>
        </div>}
      </section>
    })}
  </section>
}
