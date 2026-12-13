import { Fragment, useState } from 'react'
import { Button } from '../../components/ui/button'
import { Panel, PanelHeader } from '../../components/ui/panel'
import { championName, roleNames } from '../../domains/coach/catalog'
import { pillars, sides, type MatchReviewResponse, type ReviewPlayer } from '../../domains/coach/types'
import { percent, signed } from '../draft/useCoach'

function Player({ player }: { player: ReviewPlayer }) {
  const [open, setOpen] = useState(false)
  const { playerId, championId, role, performance, impact } = player
  return <Fragment>
    <tr>
      <th scope="row">
        <Button className="h-auto flex-col items-start gap-0 px-1 text-left" variant="ghost" aria-expanded={open} onClick={() => setOpen(!open)}>
          <span className="font-semibold text-text">{open ? '−' : '+'} {playerId}</span>
          <span className="text-xs">{championName(championId)} · {roleNames[role]}</span>
        </Button>
      </th>
      <td className="text-base font-semibold">{performance.score}</td><td className="text-base font-semibold">{impact.score}</td>
    </tr>
    {open && <tr><td colSpan={3} className="bg-raised whitespace-normal">
      <p className="font-semibold">Performance · {performance.peerGames} peer games · {percent(performance.fallbackRate)} fallback</p>
      <dl className="my-2 grid gap-2">{pillars.map(name => <div key={name}>
        <dt>{name} · {performance.pillars[name].score}</dt>
        <dd className="text-muted">{performance.pillars[name].evidence}</dd>
      </div>)}</dl>
      <p className="font-semibold">Individual impact · economy {signed(impact.economyPp)} pp</p>
      {impact.events.map(c => <p key={c.eventId}>{c.evidence} · {signed(c.deltaPp)} pp</p>)}
    </td></tr>}
  </Fragment>
}

export function Ratings({ review }: { review: MatchReviewResponse }) {
  const c = review.conversion
  return <>
    <section>
      <h2 className="md-panel-title">Player ratings</h2>
      <p className="my-2 max-w-[80ch] text-muted">Performance compares play with peers on the same champion and role at similar rank, matchup and duration. Impact measures individual changes in team win probability. Both scores run from 0 to 100. Select a player for evidence.</p>
      <div className="coach-pair">{sides.map(side => <Panel key={side} className="coach-block">
        <PanelHeader title={side + ' team'} />
        <div className="overflow-auto"><table aria-label={side + ' player ratings'}>
          <thead><tr><th>Player</th><th>Performance</th><th>Impact</th></tr></thead>
          <tbody>{review.players.filter(p => p.side === side).map(p => <Player key={p.playerId} player={p} />)}</tbody>
        </table></div>
      </Panel>)}</div>
    </section>
    <Panel className="coach-block">
      <PanelHeader title="Shared team impact" description="These plays stay with the team. Individual scores exclude them." />
      <div className="coach-triple">{review.sharedTeamImpact.map(c => <div key={c.eventId}>
        <strong>{c.side} · {signed(c.deltaPp)} pp</strong><p className="text-muted">{c.evidence}</p>
      </div>)}</div>
      {!review.sharedTeamImpact.length && 'No shared events recorded.'}
    </Panel>
    <Panel className="coach-block">
      <PanelHeader title={c.bySide ? 'Team conversion' : 'Blue team conversion'} />
      <div className="coach-pair">
        {(c.bySide ? sides : ['Blue'] as const).map(side => {
          const team = c.bySide?.[side] ?? c
          return <div key={side}><p>{side} gold leads converted into objectives</p>
            <strong className="coach-value">{team.leads ? percent(team.objectives / team.leads) : 'No leads'}</strong> · {team.objectives} of {team.leads} leads</div>
        })}
        <div><p>Average change in gold lead after duo kills</p>
          <strong className="coach-value">{c.followUpGold === null ? 'No duo kills' : signed(c.followUpGold) + ' gold'}</strong> · {c.duoKills} duo kills</div>
      </div>
    </Panel>
  </>
}
