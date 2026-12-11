import { Badge } from '../../components/ui/badge'
import { Panel, PanelBody, PanelFooter, PanelHeader } from '../../components/ui/panel'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/table'
import type { ObjectiveKind, ObjectiveMeanDelta, ObjectiveStats, ObjectiveValue } from '../../domains/game-state/artifacts'
import { count, interval, percent, points, sentence } from './format'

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
  return (
    <Panel aria-labelledby="scaling-objectives-title">
      <PanelHeader
        titleId="scaling-objectives-title"
        title="Win probability around objectives"
        description="How much the taking team's win probability moved across the minute that contains the objective, for takes that start with the same number of players dead on each side. The move can include a fight inside that minute, so it is not the value of choosing the objective."
        actions={<Badge variant="secondary">Observed association</Badge>}
      />
      <PanelBody className="px-0 py-0">
        <Table aria-label="Change in win probability for the taking team, by objective and minute" containerClassName="scaling-objective-table">
          <TableHeader>
            <TableRow>
              <TableHead scope="col">Objective</TableHead>
              <TableHead scope="col" className="text-right">Even takes</TableHead>
              <TableHead scope="col" className="text-right">All takes</TableHead>
              <TableHead scope="col" className="text-right">Realized</TableHead>
              <TableHead scope="col" className="text-right">Solo takes</TableHead>
              <TableHead scope="col" className="text-right">Game ended before next frame</TableHead>
              {objectives.minuteBuckets.map((bucket) => <TableHead key={bucket} scope="col" className="text-right">{bucket} min</TableHead>)}
            </TableRow>
          </TableHeader>
          <TableBody>
            {objectives.rows.map((row) => (
              <TableRow key={row.kind}>
                <TableHead scope="row" className="font-medium text-text">{OBJECTIVE_LABELS[row.kind]}</TableHead>
                <ObjectiveCell stats={row.even} allTakes={row.allTakes} emphasis />
                <AllTakesCell stats={row.allTakes} evenShare={row.evenShare} />
                <RealizedCell stats={row.even} />
                <SoloCell stats={row.even} />
                <TableCell className="text-right tabular-nums text-muted">{row.even ? percent(row.even.gameEndedShare, 0) : '—'}</TableCell>
                {row.byMinute.map((cell) => <ObjectiveCell key={cell.bucket} stats={cell.even} allTakes={cell.allTakes} />)}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </PanelBody>
      <PanelFooter className="scaling-footnotes">
        <p><strong>{objectives.method.comparability}</strong></p>
        <p>{objectives.method.even} {objectives.method.allTakes} Realized, solo, ended and minute cells count even takes.</p>
        <p><strong>What V knows.</strong> {objectives.method.buffNote}</p>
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

/** A cell takes a side's colour only when its 95% interval excludes zero. */
function clearOf(low: number, high: number): 'up' | 'down' | undefined {
  return low > 0 ? 'up' : high < 0 ? 'down' : undefined
}

function ObjectiveCell({ stats, allTakes, emphasis = false }: { stats: ObjectiveStats | null; allTakes: ObjectiveMeanDelta | null; emphasis?: boolean }) {
  if (!stats) return <TableCell className="text-right text-muted">—</TableCell>
  const clear = clearOf(stats.low, stats.high)
  const title = [
    `Even takes: 95% interval ${interval(stats.low, stats.high)}`,
    `${count(stats.n)} even takes in ${count(stats.matches)} matches`,
    allTakes ? `all takes ${points(allTakes.meanDelta)} (n ${count(allTakes.n)})` : 'too few takes in all',
    `${percent(stats.contestedShare, 0)} shared the minute with another objective`,
    `${percent(stats.tradedShare, 0)} were traded (the other team took the same kind that minute)`,
    `game ended before the next frame in ${percent(stats.gameEndedShare, 0)}`,
    stats.solo ? `solo takes ${points(stats.solo.meanDelta)} (n ${count(stats.solo.n)})` : 'too few solo takes',
  ].join('; ')
  return (
    <TableCell className="scaling-objective-cell" data-clear={clear} title={title}>
      <span className={emphasis ? 'scaling-objective-value font-semibold' : 'scaling-objective-value'}>{points(stats.meanDelta)}</span>
      <span className="scaling-objective-meta">{interval(stats.low, stats.high)}</span>
      <span className="scaling-objective-meta">before {percent(stats.meanBefore, 0)} · n {count(stats.n)}</span>
    </TableCell>
  )
}

function AllTakesCell({ stats, evenShare }: { stats: ObjectiveMeanDelta | null; evenShare: number }) {
  if (!stats) return <TableCell className="text-right text-muted">—</TableCell>
  return (
    <TableCell className="scaling-objective-cell" title={`All takes, whatever the numbers dead before; 95% interval ${interval(stats.low, stats.high)}; ${count(stats.n)} takes in ${count(stats.matches)} matches`}>
      <span className="scaling-objective-value">{points(stats.meanDelta)}</span>
      <span className="scaling-objective-meta">{interval(stats.low, stats.high)}</span>
      <span className="scaling-objective-meta">{percent(evenShare, 0)} even · n {count(stats.n)}</span>
    </TableCell>
  )
}

function RealizedCell({ stats }: { stats: ObjectiveStats | null }) {
  if (!stats) return <TableCell className="text-right text-muted">—</TableCell>
  return (
    <TableCell className="scaling-objective-cell" data-clear={clearOf(stats.realizedExcessLow, stats.realizedExcessHigh)} title={`Taking team's win rate minus win probability before the take; 95% interval ${interval(stats.realizedExcessLow, stats.realizedExcessHigh)}`}>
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
