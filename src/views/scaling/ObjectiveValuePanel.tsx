import type { Strata } from '../../browser/game-state/strata'
import { TextSummary } from '../../components/ui/text-toggle'
import { Segmented } from '../../components/ui/segmented'
import { useStateFilter } from './StateFilter'
import { useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { Badge } from '../../components/ui/badge'
import { Panel, PanelBody, PanelHeader } from '../../components/ui/panel'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/table'
import type { ObjectiveKind, ObjectiveMeanDelta, ObjectiveStats, ObjectiveValue } from '../../domains/game-state/artifacts'
import { count, counted, interval, percent, points, share } from './format'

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

export function ObjectiveValuePanel({ objectives: base, strata }: { objectives: ObjectiveValue; strata?: Strata<ObjectiveValue> }) {
  const { data: objectives, filter } = useStateFilter(base, strata)
  const [even, setEven] = useState(true)
  const rows = objectives.rows.map(row => ({ row, stats: even ? row.even : row.allTakes }))
    .sort((a, b) => (b.stats?.meanDelta ?? -Infinity) - (a.stats?.meanDelta ?? -Infinity))
  const limit = Math.max(.16, ...objectives.rows.flatMap(row => [Math.abs(row.even?.meanDelta ?? 0), Math.abs(row.allTakes?.meanDelta ?? 0)]))
  return (
    <section>
      {filter}
      <div className="scale-heading">
        <h2>Win chance after an objective</h2>
        <Segmented ariaLabel="Fight state" fill="phone" value={even ? 'even' : 'all'} onChange={value => setEven(value === 'even')}
          options={[{ value: 'even', label: 'Equal numbers alive' }, { value: 'all', label: 'All takes' }]} />
      </div>
      <div className="scale-objective scale-labels">
        <span>Objective</span><span>Win chance</span><span>Change</span><span>95% range</span><span>Takes</span>
      </div>
      {rows.map(({ row, stats }) => (
        <details className="scale-take" key={row.kind}>
          <summary className="scale-objective">
            <b>{OBJECTIVE_LABELS[row.kind]}</b>
            <span className="scale-bar" data-loss={(stats?.meanDelta ?? 0) < 0 || undefined}><i style={{ width: Math.abs(stats?.meanDelta ?? 0) / limit * 100 + '%' }} /></span>
            <strong>{stats ? points(stats.meanDelta) : '—'}</strong>
            <span>{stats ? interval(stats.low, stats.high) : '—'}</span>
            <span>{stats ? count(stats.n) : '—'}</span>
            <ChevronDown size={16} aria-hidden="true" />
          </summary>
          <p>{stats ? <>
            {even && row.even && `${percent(row.even.meanBefore)} → ${percent(row.even.meanBefore + stats.meanDelta)} · `}
            95% range {interval(stats.low, stats.high)}. {counted(stats.n, 'take')} in {counted(stats.matches, 'match', 'matches')}.
          </> : `Fewer than ${objectives.method.minimumMatches} matches. No estimate available.`}</p>
        </details>
      ))}
      <p className="scale-hint">One-minute change, including nearby fights. Equal numbers compares teams with the same number alive before the take.</p>
      <details className="scale-more">
        <TextSummary>Objectives by minute and fight state</TextSummary>
        <ObjectiveEvidence objectives={objectives} />
      </details>
    </section>
  )
}

function ObjectiveEvidence({ objectives }: { objectives: ObjectiveValue }) {
  return (
    <Panel aria-labelledby="scaling-objectives-title" className="overflow-visible">
      <PanelHeader
        titleId="scaling-objectives-title"
        title="Win probability around objectives"
        actions={<Badge>Observed association</Badge>}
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
                <TableHead scope="row" className="font-semibold text-text">{OBJECTIVE_LABELS[row.kind]}</TableHead>
                <ObjectiveCell stats={row.even} emphasis />
                <AllTakesCell stats={row.allTakes} evenShare={row.evenShare} />
                <RealizedCell stats={row.even} />
                <SoloCell stats={row.even} />
                <TableCell className="text-right tabular-nums text-muted">{row.even ? share(row.even.gameEndedShare, 0) : '—'}</TableCell>
                {row.byMinute.map((cell) => <ObjectiveCell key={cell.bucket} stats={cell.even} />)}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </PanelBody>
    </Panel>
  )
}

/** A cell takes a side's colour only when its 95% interval excludes zero. */
function clearOf(low: number, high: number): 'up' | 'down' | undefined {
  return low > 0 ? 'up' : high < 0 ? 'down' : undefined
}

function ObjectiveCell({ stats, emphasis = false }: { stats: ObjectiveStats | null; emphasis?: boolean }) {
  if (!stats) return <TableCell className="text-right text-muted">—</TableCell>
  const clear = clearOf(stats.low, stats.high)
  const title = `${counted(stats.n, 'take')} · ${counted(stats.matches, 'match', 'matches')} · ${share(stats.contestedShare, 0)} contested`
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
    <TableCell className="scaling-objective-cell" title={`95% CI ${interval(stats.low, stats.high)} · ${counted(stats.n, 'take')} in ${counted(stats.matches, 'match', 'matches')}`}>
      <span className="scaling-objective-value">{points(stats.meanDelta)}</span>
      <span className="scaling-objective-meta">{interval(stats.low, stats.high)}</span>
      <span className="scaling-objective-meta">{share(evenShare, 0)} even · n {count(stats.n)}</span>
    </TableCell>
  )
}

function RealizedCell({ stats }: { stats: ObjectiveStats | null }) {
  if (!stats) return <TableCell className="text-right text-muted">—</TableCell>
  return (
    <TableCell className="scaling-objective-cell" data-clear={clearOf(stats.realizedExcessLow, stats.realizedExcessHigh)} title={`Win rate minus pre-take estimate · 95% CI ${interval(stats.realizedExcessLow, stats.realizedExcessHigh)}`}>
      <span className="scaling-objective-value">{points(stats.realizedExcess)}</span>
      <span className="scaling-objective-meta">{interval(stats.realizedExcessLow, stats.realizedExcessHigh)}</span>
    </TableCell>
  )
}

function SoloCell({ stats }: { stats: ObjectiveStats | null }) {
  const solo = stats?.solo
  if (!solo) return <TableCell className="text-right text-muted">—</TableCell>
  return (
    <TableCell className="scaling-objective-cell" title={`95% interval ${interval(solo.low, solo.high)} · ${counted(solo.n, 'solo take')} in ${counted(solo.matches, 'match', 'matches')}`}>
      <span className="scaling-objective-value">{points(solo.meanDelta)}</span>
      <span className="scaling-objective-meta">{interval(solo.low, solo.high)}</span>
      <span className="scaling-objective-meta">n {count(solo.n)}</span>
    </TableCell>
  )
}
