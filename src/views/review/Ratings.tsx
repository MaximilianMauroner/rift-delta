import { Fragment, useState } from 'react'
import { Button } from '../../components/ui/button'
import { Panel, PanelHeader } from '../../components/ui/panel'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow, TableRowHead } from '../../components/ui/table'
import { championName, roleNames } from '../../domains/coach/catalog'
import { pillars, sides, type MatchReviewResponse, type ReviewPlayer } from '../../domains/coach/types'
import { percent, share, signed } from '../draft/useCoach'
import { counted } from '../pool/count'
import { eventWords, playerName } from './words'

function Player({ player }: { player: ReviewPlayer }) {
  const [open, setOpen] = useState(false)
  const { championId, role, performance, impact } = player
  const name = playerName(player), champion = championName(championId)
  return <Fragment>
    <TableRow>
      <TableRowHead>
        <Button className="h-auto flex-col items-start gap-0 px-1 text-left" variant="ghost" aria-expanded={open} onClick={() => setOpen(!open)}>
          <span className="font-semibold text-text">{open ? '−' : '+'} {name}</span>
          <span className="text-xs">{name !== champion && `${champion} · `}{roleNames[role]}</span>
        </Button>
      </TableRowHead>
      <TableCell className="coach-num text-base font-semibold">{+performance.score.toFixed(1)}</TableCell><TableCell className="coach-num text-base font-semibold">{+impact.score.toFixed(1)}</TableCell>
    </TableRow>
    {open && <TableRow><TableCell colSpan={3} className="bg-raised whitespace-normal">
      <p className="font-semibold">Performance · {counted(performance.peerGames, 'peer game')} · {share(performance.fallbackRate)} fallback</p>
      <dl className="my-2 grid gap-2">{pillars.map(name => <div key={name}>
        <dt>{name} · {+performance.pillars[name].score.toFixed(1)}</dt>
        <dd className="text-muted">{performance.pillars[name].evidence}</dd>
      </div>)}</dl>
      <p className="font-semibold">Individual impact · economy {signed(impact.economyPp)} pp</p>
      {impact.events.map(c => <p key={c.eventId}>{eventWords(c.evidence)} · {signed(c.deltaPp)} pp</p>)}
    </TableCell></TableRow>}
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
        <div className="overflow-auto"><Table aria-label={side + ' player ratings'}>
          <TableHeader><TableRow><TableHead>Player</TableHead><TableHead className="coach-num">Performance</TableHead><TableHead className="coach-num">Impact</TableHead></TableRow></TableHeader>
          <TableBody>{review.players.filter(p => p.side === side).map(p => <Player key={p.playerId} player={p} />)}</TableBody>
        </Table></div>
      </Panel>)}</div>
    </section>
    <Panel className="coach-block">
      <PanelHeader title="Shared team impact" description="These plays stay with the team. Individual scores exclude them." />
      <div className="coach-triple">{review.sharedTeamImpact.map(c => <div key={c.eventId}>
        <strong>{c.side} · {signed(c.deltaPp)} pp</strong><p className="text-muted">{eventWords(c.evidence)}</p>
      </div>)}</div>
      {!review.sharedTeamImpact.length && 'No shared events recorded.'}
    </Panel>
    <Panel className="coach-block">
      <PanelHeader title={c.bySide ? 'Team conversion' : 'Blue team conversion'} />
      <div className="coach-pair">
        {(c.bySide ? sides : ['Blue'] as const).map(side => {
          const team = c.bySide?.[side] ?? c
          return <div key={side}><p>{side} gold leads converted into objectives</p>
            <strong className="coach-value">{team.leads ? percent(team.objectives / team.leads) : 'No leads'}</strong> · {team.objectives} of {counted(team.leads, 'lead')}</div>
        })}
        {/* Without a chosen duo the service also reports 0 duo kills. */}
        {c.followUpGold !== null && <div><p>Average change in gold lead after duo kills</p>
          <strong className="coach-value">{signed(c.followUpGold)} gold</strong> · {counted(c.duoKills, 'duo kill')}</div>}
      </div>
    </Panel>
  </>
}
