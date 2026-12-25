import { TextSummary } from '../../components/ui/text-toggle'
import { ordinal } from '../../components/fieldFormat'
import { TeamMark } from '../../components/TeamMark'
import { TeamLink } from '../../components/TeamLink'
import { Badge } from '../../components/ui/badge'
import { Panel } from '../../components/ui/panel'
import { SCOUTING_RULES, STALE_DAYS, staleDays, type Measure, type PlayerReport, type RoleBaseline } from '../../domains/scouting/report'
import type { Role } from '../../domains/rankings/types'
import { gameCount, percent, poolSegments, readingSentence, signed, winLoss } from './presentation'
import { formatDate } from '../../shared/display'

export function PoolStrip({ player }: { player: PlayerReport }) {
  const segments = poolSegments(player)
  if (!segments.length) return null
  const summary = segments.map(segment => `${segment.name} ${segment.games}`).join(', ')
  return <div className="sc-poolblock">
    <div className="sc-pooltop"><span>Last {SCOUTING_RULES.windowDays} days, by champion</span><span className="sc-num">{gameCount(player.recent.games)}</span></div>
    <div role="img" aria-label={`Games by champion in the last ${SCOUTING_RULES.windowDays} days: ${summary}`}>
      <ul className="sc-strip" aria-hidden="true">
        {segments.map(segment => <li key={segment.name} data-size={segment.size} data-other={segment.other || undefined}
          style={{ flex: segment.games }}
          title={`${segment.name}: ${segment.games} of ${gameCount(player.recent.games)}`}>
          <b>{segment.name}</b><span className="sc-num">{segment.games}</span>
        </li>)}
      </ul>
      {/* Names the blocks in the same order, because a narrow block cannot hold its label. */}
      <ul className="sc-strip-key" aria-hidden="true">
        {segments.map(segment => <li key={segment.name} data-size={segment.size}>{segment.name} <b className="sc-num">{segment.games}</b></li>)}
      </ul>
    </div>
  </div>
}

export function ScoutingHero({ player, roles, through, since, measures }: { player: PlayerReport; roles: Record<Role, RoleBaseline>; through: string | null; since: string | null; measures: Measure[] }) {
  const lead = measures.find(measure => measure.metric.key === 'gd15')
  const stale = through ? staleDays(player, through) : 0
  const form = player.form
  const formWins = form.filter(game => game.won).length
  return <Panel className="sc-hero" aria-labelledby="sc-player-name">
    <div className="sc-hero-top">
      <TeamMark team={player.team} className="sc-hero-mark" />
      <div className="sc-hero-id">
        <h1 id="sc-player-name" className="page-title">{player.name}</h1>
        <p className="sc-chips"><Badge>{player.role}</Badge><TeamLink team={player.team}>{player.team}</TeamLink></p>
      </div>
      <details className="sc-reading"><TextSummary>Recent form</TextSummary>{readingSentence(player, roles)}</details>
    </div>
    {stale > STALE_DAYS ? <p className="sc-alert" role="status"><b>Last game {formatDate(player.last)}.</b> {stale} days before the newest record, so recent numbers may be old.</p> : null}
    <dl className="sc-ribbon">
      {/* The report counts every season in the scouting data, so its game count can exceed the one-season count on the list. */}
      <div><dt>Win rate</dt><dd className="sc-fig">{percent(player.wins / player.games)}</dd><small>{gameCount(player.games)}{since ? ` since ${since.slice(0, 4)}` : ''}</small></div>
      <div><dt>Gold lead at 15</dt>
        <dd className="sc-fig">{lead?.value == null ? '–' : signed(lead.value)}</dd>
        <small>{lead?.rank ? `${ordinal(lead.rank)} of ${lead.of}` : lead?.value == null ? 'No lane data' : 'Not ranked'}</small></div>
      <div><dt>{form.length === 1 ? 'Last game' : `Last ${form.length} games`}</dt><dd className="sc-fig">{winLoss(formWins, form.length)}</dd>
        <small>{player.before.games ? `${winLoss(player.before.wins, player.before.games)} the ${player.before.games} before` : 'No earlier games'}</small></div>
    </dl>
  </Panel>
}
