import { useState } from 'react'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { Panel, PanelHeader } from '../../components/ui/panel'
import { Select } from '../../components/ui/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow, TableRowHead } from '../../components/ui/table'
import { sides, type MatchReviewResponse, type Side } from '../../domains/coach/types'
import { percent, signed } from '../draft/useCoach'
import { eventWords, playerName } from './words'

function clock(second: number) {
  return Math.floor(second / 60) + ':' + String(second % 60).padStart(2, '0')
}

export function Timeline({ review }: { review: MatchReviewResponse }) {
  const { timelineCurve: points, simulation } = review
  const [side, setSide] = useState<Side>('Blue')
  const [index, setIndex] = useState(points.length - 1)
  const [table, showTable] = useState(false)
  const probability = (p: number) => side === 'Blue' ? p : 1 - p
  const selected = Math.min(points.length - 1, index)
  const current = points[selected]
  const alternative = simulation?.timelineCurve[selected]
  const end = points[points.length - 1].second
  const x = (second: number) => 1000 * second / end
  const y = (p: number) => 240 * (1 - probability(p))
  const line = (curve: typeof points) => curve.map(p => x(p.second) + ',' + y(p.blueProb)).join(' ')
  const missing = review.players.filter(p => p.missingHistory).map(playerName)
  /** The slider runs in seconds like the axis, and always rests on a recorded point. */
  const inspect = (time: number) => {
    const next = points.reduce((best, p, i) => Math.abs(p.second - time) < Math.abs(points[best].second - time) ? i : best, 0)
    setIndex(next)
  }
  return <Panel className="coach-block">
    <PanelHeader title="Win probability" actions={<>
      <Select aria-label="Win probability perspective" value={side} onChange={e => setSide(e.target.value as Side)}>
        {sides.map(s => <option key={s}>{s}</option>)}
      </Select>
      <Button variant="outline" aria-expanded={table} onClick={() => showTable(!table)}>{table ? 'Hide table' : 'Show table'}</Button>
    </>} />
    <div className="coach-triple mb-3">
      <div><h3 className="text-muted">Pregame · 10 champions</h3>
        <strong className="coach-value">{percent(probability(review.championOnlyProb))}</strong></div>
      <div><h3 className="text-muted">Pregame + player history</h3>
        <strong className="coach-value">{review.pregameWithHistoryProb === null ? 'Unavailable' : percent(probability(review.pregameWithHistoryProb))}</strong>
        <p className="text-xs text-muted">{missing.length ? 'Missing history for ' + missing.join(', ') : 'All 10 histories available'}</p>
      </div>
      <div><h3 className="text-muted">{side} timeline · {clock(current.second)}</h3>
        <strong className="coach-value">{percent(probability(current.blueProb))}</strong>
        {alternative && <span className="ml-3 text-base" style={{ color: 'var(--second)' }}>{percent(probability(alternative.blueProb))} simulated</span>}
        <p className="text-xs text-muted">{current.event ? eventWords(current.event) : 'Minute snapshot'}</p>
      </div>
    </div>
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <span className="w-7 border-t-2 border-focus" />{side} win chance · observed match, reconstructed
      {points.some(point => point.event) && <><span className="ml-2 size-2.5 rotate-45 border-2 bg-text" aria-hidden="true" />Key moment: select to read it</>}
      {simulation && <><span className="w-7 border-t-2 border-dashed border-[var(--second)]" />
        <Badge variant="preview">{simulation.label}</Badge>Simulated counterfactual — not match history</>}
    </div>
    <div className="relative mt-5 mb-2 ml-11 mr-4">
      {[100, 75, 50, 25, 0].map(p => <span key={p} className="absolute -left-11 -translate-y-1/2 text-xs text-muted"
        style={{ top: (100 - p) + '%' }}>{p}%</span>)}
      <svg viewBox="0 0 1000 240" preserveAspectRatio="none" className="block h-[clamp(170px,22vw,280px)] w-full overflow-visible"
        role="img" aria-label={side + ' reconstructed win probability by time. Use the slider or table to inspect values.'}
        onPointerMove={event => {
          const bounds = event.currentTarget.getBoundingClientRect()
          inspect((event.clientX - bounds.left) / bounds.width * end)
        }}>
        {[0, 60, 120, 180, 240].map(h => <line key={h} x2="1000" y1={h} y2={h} stroke={h === 120 ? 'var(--muted)' : 'var(--line)'} />)}
        <polyline points={line(points)} fill="none" stroke="var(--focus)" strokeWidth="3" vectorEffect="non-scaling-stroke" />
        {simulation && <polyline points={line(simulation.timelineCurve)} fill="none" stroke="var(--second)" strokeDasharray="7 5" strokeWidth="2.5" vectorEffect="non-scaling-stroke" />}
        <line x1={x(current.second)} x2={x(current.second)} y2="240" stroke="currentColor" vectorEffect="non-scaling-stroke" />
      </svg>
      {points.map((point, i) => point.event && <button key={point.second} /* height-ok: a hit area on the chart curve */ className="absolute grid size-8 -translate-1/2 place-items-center"
        style={{ left: x(point.second) / 10 + '%', top: y(point.blueProb) / 2.4 + '%' }}
        aria-label={clock(point.second) + ' ' + eventWords(point.event)} onClick={() => setIndex(i)} onFocus={() => setIndex(i)}
        onPointerEnter={() => setIndex(i)}><span className="size-3 rotate-45 border-2 bg-text" /></button>)}
    </div>
    <div className="review-axis ml-11 mr-4 flex justify-between text-xs text-muted">
      {[0, 0.25, 0.5, 0.75, 1].map(f => <span key={f}>{clock(Math.round(end * f))}</span>)}
    </div>
    <div className="ml-11 mr-4"><input className="review-slider" type="range" min={0} max={end} value={current.second}
      aria-label="Inspect timeline" aria-valuetext={clock(current.second) + ' ' + percent(probability(current.blueProb))}
      onChange={e => inspect(+e.target.value)}
      onKeyDown={event => {
        const step = event.key === 'ArrowRight' || event.key === 'ArrowUp' ? 1 : event.key === 'ArrowLeft' || event.key === 'ArrowDown' ? -1 : 0
        if (!step || event.metaKey || event.ctrlKey || event.altKey) return
        event.preventDefault()
        setIndex(Math.min(points.length - 1, Math.max(0, selected + step)))
      }} /></div>
    {alternative && <p className="text-sm">Simulation difference at {clock(current.second)} · {signed(100 * (probability(alternative.blueProb) - probability(current.blueProb)))} pp</p>}
    {table && <div className="max-h-80 overflow-auto">
      <Table aria-label={side + ' win probability timeline'}>
        <TableHeader><TableRow><TableHead>Time</TableHead><TableHead className="coach-num">Observed</TableHead>{simulation && <TableHead className="coach-num">Simulation</TableHead>}<TableHead>Event</TableHead></TableRow></TableHeader>
        <TableBody>{points.map((p, i) => <TableRow key={p.second}>
          <TableRowHead>{clock(p.second)}</TableRowHead><TableCell className="coach-num">{percent(probability(p.blueProb))}</TableCell>
          {simulation && <TableCell className="coach-num">{percent(probability(simulation.timelineCurve[i].blueProb))}</TableCell>}
          <TableCell>{p.event ? eventWords(p.event) : 'Minute'}</TableCell>
        </TableRow>)}</TableBody>
      </Table>
    </div>}
  </Panel>
}

export function Moments({ review }: { review: MatchReviewResponse }) {
  return <section>
    <h2 className="md-panel-title mb-3">Three decisive moments</h2>
    <ol className="coach-triple">
      {review.decisiveMoments.map((moment, i) => <li key={moment.second}>
        <Panel className="coach-block">
          <div className="flex items-center justify-between text-muted">
            <span>#{i + 1} · {clock(moment.second)}</span><strong className="text-base text-text">Blue ΔV {signed(moment.deltaPp)} pp</strong>
          </div>
          <h3 className="subsection-title my-1">{eventWords(moment.title)}</h3>
          {/* 0 means no champion died. */}
          {moment.deathCostPp > 0 && <p>Death cost · {+moment.deathCostPp.toFixed(1)} pp</p>}
          <p className="text-muted">{eventWords(moment.crossMap)}</p>
        </Panel>
      </li>)}
    </ol>
  </section>
}
