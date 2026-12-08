import type { CSSProperties } from 'react'
import { Badge } from '../../components/ui/badge'
import { Panel, PanelBody, PanelFooter, PanelHeader } from '../../components/ui/panel'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/table'
import type { ObjectiveKind, ObjectiveStats, ObjectiveValue } from '../../domains/game-state/artifacts'
import { count, interval, percent, points, sentence, VIZ } from './format'

const OBJECTIVE_LABELS: Record<ObjectiveKind, string> = {
  voidgrub: 'Voidgrubs (camp)',
  herald: 'Rift Herald',
  dragon: 'Dragon (1st–3rd)',
  dragon_soul: 'Dragon soul (4th)',
  baron: 'Baron Nashor',
  elder: 'Elder Dragon',
  outer_turret: 'Outer turret',
  inner_turret: 'Inner turret',
  base_turret: 'Inhibitor turret',
  inhibitor: 'Inhibitor',
  nexus_turret: 'Nexus turret',
}

export function ObjectiveValuePanel({ objectives }: { objectives: ObjectiveValue }) {
  const largest = Math.max(0.01, ...objectives.rows.flatMap((row) => [row.all, ...row.byMinute.map((cell) => cell.stats)])
    .filter((stats): stats is ObjectiveStats => stats !== null)
    .map((stats) => Math.abs(stats.meanDelta)))
  return (
    <Panel aria-labelledby="scaling-objectives-title">
      <PanelHeader
        titleId="scaling-objectives-title"
        title="Win probability around objectives"
        description="How much the taking team's win probability moved across the minute that contains the objective. This includes the fight or pressure that opened it, so it is not the value of choosing the objective."
        actions={<Badge variant="secondary">Observed association</Badge>}
      />
      <PanelBody className="px-0 py-0">
        <Table aria-label="Change in win probability for the taking team, by objective and minute" containerClassName="scaling-objective-table">
          <TableHeader>
            <TableRow>
              <TableHead scope="col">Objective</TableHead>
              <TableHead scope="col" className="text-right">All minutes</TableHead>
              <TableHead scope="col" className="text-right">Realized</TableHead>
              <TableHead scope="col" className="text-right">Solo takes</TableHead>
              <TableHead scope="col" className="text-right">Ended the game</TableHead>
              {objectives.minuteBuckets.map((bucket) => <TableHead key={bucket} scope="col" className="text-right">{bucket} min</TableHead>)}
            </TableRow>
          </TableHeader>
          <TableBody>
            {objectives.rows.map((row) => (
              <TableRow key={row.kind}>
                <TableHead scope="row" className="font-medium text-text">{OBJECTIVE_LABELS[row.kind]}</TableHead>
                <ObjectiveCell stats={row.all} largest={largest} emphasis />
                <RealizedCell stats={row.all} />
                <SoloCell stats={row.all} />
                <TableCell className="text-right tabular-nums text-muted">{row.all ? percent(row.all.gameEndedShare, 0) : '—'}</TableCell>
                {row.byMinute.map((cell) => <ObjectiveCell key={cell.bucket} stats={cell.stats} largest={largest} />)}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </PanelBody>
      <PanelFooter className="scaling-footnotes">
        <p><strong>Active buffs are not in V.</strong> {objectives.method.buffNote}</p>
        <p>{objectives.method.realizedExcess}</p>
        <p>
          Each cell: mean change in the cross-fitted win probability of the taking team, its 95% interval ({objectives.method.interval}), the taking team's average win probability just before (“before”), and the number of takes. Most objectives fall to the team that is already ahead, and a team near 100% has little left to gain. Cells with fewer than {objectives.method.minimumMatches} distinct matches stay empty. {sentence(objectives.method.estimand)} {sentence(objectives.method.grouping)}
        </p>
        <p>
          {sentence(objectives.method.solo)} {sentence(objectives.method.traded)} {sentence(objectives.method.caveat)}
        </p>
      </PanelFooter>
    </Panel>
  )
}

function ObjectiveCell({ stats, largest, emphasis = false }: { stats: ObjectiveStats | null; largest: number; emphasis?: boolean }) {
  if (!stats) return <TableCell className="text-right text-muted">—</TableCell>
  const strength = Math.min(1, Math.abs(stats.meanDelta) / largest)
  const tint = stats.meanDelta >= 0 ? VIZ.primary : VIZ.secondary
  const style = { '--cell-tint': `color-mix(in srgb, ${tint} ${Math.round(strength * 28)}%, transparent)` } as CSSProperties
  const title = [
    `95% interval ${interval(stats.low, stats.high)}`,
    `${count(stats.n)} takes in ${count(stats.matches)} matches`,
    `${percent(stats.contestedShare, 0)} shared the minute with another objective`,
    `${percent(stats.tradedShare, 0)} were traded (the other team took the same kind that minute)`,
    `${percent(stats.gameEndedShare, 0)} ended the game`,
    stats.solo ? `solo takes ${points(stats.solo.meanDelta)} (n ${count(stats.solo.n)})` : 'too few solo takes',
  ].join('; ')
  return (
    <TableCell className="scaling-objective-cell" style={style} title={title}>
      <span className={emphasis ? 'scaling-objective-value font-semibold' : 'scaling-objective-value'}>{points(stats.meanDelta)}</span>
      <span className="scaling-objective-meta">{interval(stats.low, stats.high)}</span>
      <span className="scaling-objective-meta">before {percent(stats.meanBefore, 0)} · n {count(stats.n)}</span>
    </TableCell>
  )
}

function RealizedCell({ stats }: { stats: ObjectiveStats | null }) {
  if (!stats) return <TableCell className="text-right text-muted">—</TableCell>
  return (
    <TableCell className="scaling-objective-cell" title={`Taking team's win rate minus win probability before the take; 95% interval ${interval(stats.realizedExcessLow, stats.realizedExcessHigh)}`}>
      <span className="scaling-objective-value">{points(stats.realizedExcess)}</span>
      <span className="scaling-objective-meta">{interval(stats.realizedExcessLow, stats.realizedExcessHigh)}</span>
    </TableCell>
  )
}

function SoloCell({ stats }: { stats: ObjectiveStats | null }) {
  const solo = stats?.solo
  if (!solo) return <TableCell className="text-right text-muted">—</TableCell>
  return (
    <TableCell className="scaling-objective-cell" title={`95% interval ${interval(solo.low, solo.high)}; ${count(solo.n)} solo takes in ${count(solo.matches)} matches`}>
      <span className="scaling-objective-value">{points(solo.meanDelta)}</span>
      <span className="scaling-objective-meta">{interval(solo.low, solo.high)}</span>
      <span className="scaling-objective-meta">n {count(solo.n)}</span>
    </TableCell>
  )
}
