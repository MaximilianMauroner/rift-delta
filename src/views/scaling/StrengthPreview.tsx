import { Select } from '../../components/ui/select'
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow, TableRowHead } from '../../components/ui/table'
import { TextSummary, TextSwitch } from '../../components/ui/text-toggle'
import { Segmented } from '../../components/ui/segmented'
import { ChevronDown } from 'lucide-react'
import { Fragment, useMemo, useRef, useState } from 'react'
import { queryParam, useQuerySync } from '../../browser/navigation'
import type { Band } from '../../browser/game-state/strata'
import { championOrder, strengthStatus, winChange, winChanceGap, type StrengthData } from '../../browser/game-state/strength'
import { championsHref } from '../../browser/champions/navigation'
import { GAME_ROLES, ROLE_LABELS, type GameRole } from '../../domains/game-state/artifacts'
import { championLabel, counted, percent, points } from './format'
import { Portrait, ScalingPlot } from './ScalingComparison'

type Props = {
  band: Band
  role: GameRole
  onRoleChange: (role: GameRole) => void
  minute: number
  onMinute: (minute: number) => void
}

const signed = (n: number) => Math.abs(n) < .005 ? '0.00' : (n < 0 ? '−' : '+') + Math.abs(n).toFixed(2)

export function StrengthPreview({ data, band, role, onRoleChange, minute, onMinute }: Props & { data: StrengthData }) {
  const [win, setWin] = useState(() => queryParam('metric') === 'win')
  const [change, setChange] = useState(() => win && queryParam('measure') === 'change')
  const relative = win && change
  const [range, setRange] = useState(() => queryParam('range') === '95')
  const showRange = range && !relative
  const [hover, setHover] = useState<number>()
  const [query, setQuery] = useState('')
  const [held, setHeld] = useState(0)
  const [strengthOrder, setStrengthOrder] = useState('minute')
  const [winOrder, setWinOrder] = useState('minute')
  const [ids, setIds] = useState(() => queryParam('picks')?.split(',').map(Number))
  const chart = useRef<HTMLElement>(null)
  const roster = useMemo(() => data.entries.filter(entry => entry.role === role)
    .map(entry => ({
      ...entry, status: win ? null : strengthStatus(entry), championName: championLabel(entry.championName),
      curve: relative ? winChange(entry.win) : win ? entry.win : entry.strength.map(p => ({ ...p, p: p.value, running: p.games })),
    })).sort((a, b) => a.championName.localeCompare(b.championName)), [data, role, win, relative])
  const defaults = role === 'BOTTOM' ? [222, 119] : []
  const pair = (ids ?? defaults).flatMap(id => roster.filter(row => row.championId === id))
  if (pair.length !== 2 || pair[0] === pair[1]) {
    pair.splice(0, pair.length, ...[...roster].sort((a, b) => b.matches - a.matches).slice(0, 2))
  }
  useQuerySync('scaling', { picks: ids ? pair.map(row => row.championId).join(',') : '', metric: win ? 'win' : '', measure: relative ? 'change' : '', range: range ? '95' : '' })

  const last = Math.max(2, ...roster.map(entry => entry.curve.at(-1)?.minute ?? 1))
  const selected = Math.min(last, Math.max(1, minute))
  const current = Math.min(hover ?? selected, last)
  const base = win && !relative ? .5 : 0
  const format = relative ? (value: number) => points(value, 2) : win ? percent : signed
  const lines = pair.map(entry => {
    const sample = entry.curve.find(point => point.minute === current)
    return { entry, curve: entry.curve, base, sample, value: sample && sample.p - base }
  })
  const gap = win ? winChanceGap(lines[0]?.sample?.p, lines[1]?.sample?.p) : null
  const step = win ? .02 : .25
  const max = Math.max(...lines.flatMap(({ curve }) => curve.map(p => showRange
    ? Math.max(base - p.low, p.high - base) : Math.abs(p.p - base))))
  const limit = Math.max(2, Math.ceil(max / step)) * step
  const validated = roster.filter(entry => entry.reliability?.validated === true).length
  const order = win ? winOrder : !validated && strengthOrder === 'minute' ? 'name' : strengthOrder
  const visible = roster.filter(row => row.championName.toLowerCase().includes(query.trim().toLowerCase()))
    .sort(championOrder(win, order, selected))
  const choose = (slot: number, entry: typeof roster[number]) => {
    setIds(pair.map((row, i) => (i === slot ? entry : row === entry ? pair[slot] : row).championId))
    chart.current?.scrollIntoView({ block: 'nearest' })
  }

  return <>
    <p className="scale-unit">{counted(data.games, 'game')} · pp = percentage points
      {!win && <span> · {validated ? 'Shape check only' : 'No repeatable shapes yet'}</span>}
    </p>
    <div className="scale-layout scale-discovery strength-layout">
      <section className="scale-explorer">
        <div className="scale-heading">
          <h2>Scaling by role</h2>
          <Select aria-label="Keep one champion" value={held} onChange={event => setHeld(Number(event.target.value))}>
            {pair.map((entry, i) => <option key={entry.championId} value={i}>Keep {entry.championName}</option>)}
          </Select>
        </div>
        <Segmented ariaLabel="Role" fill value={role} onChange={value => {
          onRoleChange(value); setIds(undefined); setHeld(0); setQuery('')
        }} options={GAME_ROLES.map(value => ({ value, label: ROLE_LABELS[value] }))} />
        <div className="scale-filters">
          <input type="search" aria-label="Filter champions" placeholder="Find a champion" value={query} onChange={e => setQuery(e.target.value)} />
          <Select aria-label="Sort champions" value={order} onChange={e => (win ? setWinOrder : setStrengthOrder)(e.target.value)}>
            {(win || validated > 0) && <option value="minute">{relative ? 'Top change at' : 'Best at'} {selected}′</option>}
            {!win && <option value="name">A–Z</option>}
            <option value="games">Most games</option>
          </Select>
        </div>
        <div className="scale-row scale-labels"><span>Champion</span><span>Curve</span><span>{current}′ {win && !relative ? 'win' : 'pp'}</span></div>
        <div className="scale-roster" role="group" aria-label="Champions" key={role + order + query + selected}>
          {visible.map((entry, index) => {
            const slot = pair.indexOf(entry)
            const sample = entry.curve.find(point => point.minute === current)
            const height = win ? .16 : 1.75
            return <Fragment key={entry.championId}>
              {order === 'minute' && entry.status && index > 0 && !visible[index - 1].status &&
                <div className="strength-divider">Other champions · A–Z</div>}
              <button className="scale-row" data-slot={slot} aria-pressed={slot >= 0}
                disabled={held === slot} onClick={() => choose(1 - held, entry)}>
                <span className="scale-identity"><Portrait entry={entry} patch={data.patch} />
                  <span><b>{entry.championName}</b><small>{counted(entry.matches, 'game')}</small>
                    {entry.status && <small className="strength-status">{entry.status}</small>}</span>
                </span>
                <svg className="mini-curve" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
                  <path d="M0 50H100" stroke="var(--muted)" strokeDasharray="3 3" vectorEffect="non-scaling-stroke" />
                  <polyline points={entry.curve.map(p => `${100 * (p.minute - 1) / (last - 1)},${50 - (p.p - base) * 50 / height}`).join(' ')}
                    fill="none" stroke="currentColor" strokeDasharray={slot === 1 ? '4 3' : undefined} strokeWidth="2" vectorEffect="non-scaling-stroke" />
                  <line x1={(current-1)*100/(last-1)} x2={(current-1)*100/(last-1)} y1="0" y2="100" stroke="white" opacity=".55" vectorEffect="non-scaling-stroke" />
                </svg>
                <strong>{sample ? format(sample.p) : '—'}</strong>
              </button>
            </Fragment>
          })}
          {!visible.length && <p>No champions found in {ROLE_LABELS[role]}.</p>}
        </div>
      </section>
      <section className="scale-comparison" ref={chart}>
        <div className="scale-heading">
          <h2>{(win ? 'Win chance' : 'Next-minute advantage') + ' · ' + band}</h2>
          <Segmented ariaLabel="Chart measure" fill="phone" value={win ? 'win' : 'strength'} onChange={value => setWin(value === 'win')}
            options={[{ value: 'strength', label: 'Strength' }, { value: 'win', label: 'Win chance' }]} />
        </div>
        <div className="scale-board">
          <div className="scale-pair">
            {lines.map(({ entry, sample }, i) => <div className="scale-track" key={i}>
              <label className="scale-pick">
                <Portrait entry={entry} patch={data.patch} />
                <span><b>{entry.championName}<ChevronDown size={15} /></b><small>{ROLE_LABELS[role]}</small></span>
                <select aria-label={i ? 'Second champion' : 'First champion'} value={entry.championId}
                  onChange={e => choose(i, roster.find(row => row.championId === Number(e.target.value))!)}>
                  {roster.map(row => <option key={row.championId} value={row.championId}>{row.championName}{row.status && ' · ' + row.status}</option>)}
                </select>
              </label>
              <div className="scale-reading">
                {entry.status && <small className="strength-status">{entry.status}</small>}
                <strong>{sample ? format(sample.p) : '—'}</strong>
                <small>{!sample ? 'No estimate' : relative ? percent(entry.win.find(point => point.minute === 15)!.p) + ' at 15′' : showRange ? format(sample.low) + ' to ' + format(sample.high) : counted(sample.running, 'game')}</small>
              </div>
            </div>)}
          </div>
          <div className="scale-key">
            {win ? <TextSwitch pressed={relative} onClick={() => setChange(!change)}>Change since 15′</TextSwitch>
              : 'pp · 0 = role average'}
            {relative ? <span>pp · 15′ = 0</span>
              : <TextSwitch pressed={range} onClick={() => setRange(!range)}>95% range</TextSwitch>}
          </div>
          <ScalingPlot first={1} last={last} selected={selected} hover={hover} setHover={setHover} onMinute={onMinute}
            limit={limit} lines={lines} reference={relative ? 15 : undefined} showRange={showRange}
            axisLabel={v => relative ? points(v, 0).replace(' pp', '') : win ? percent(.5 + v, 0) : v.toFixed(2).replace('-', '−')}
            valueText={`${selected} minutes, ${lines.map(({ entry, sample }) => entry.championName + ' ' + (sample ? format(sample.p) : 'unavailable')).join(', ')}`} />
          <div className="scale-caption"><b>{win ? current + ' min' : current + ' → ' + (current + 1) + ' min'}</b>
            {win ? <span className="win-gap">
              {gap === null ? 'Gap unavailable' : Math.abs(gap) < .005 ? 'Even · 0.00 pp'
                : lines[gap > 0 ? 0 : 1].entry.championName + (relative ? ' · change gap +' : ' +') + Math.abs(gap).toFixed(2) + ' pp'}
            </span> : <span>Change vs. role average</span>}
          </div>
        </div>
      </section>
    </div>
    <details className="scale-more">
      <TextSummary>Values by minute · {band}</TextSummary>
      <Table className="text-left text-sm">
        <TableCaption>{win ? 'Win chance' : 'Strength'} · {band}{relative && ' · change since 15′'}</TableCaption>
        <TableHeader><TableRow><TableHead>Minute</TableHead>{pair.map(entry => <TableHead key={entry.championId}>{entry.championName}</TableHead>)}</TableRow></TableHeader>
        <TableBody>{Array.from({ length: last }, (_, i) => <TableRow key={i}>
          <TableRowHead>{i + 1}</TableRowHead>{pair.map(entry => {
            const point = entry.curve.find(sample => sample.minute === i + 1)
            return <TableCell key={entry.championId}>{point ? format(point.p) : '—'}</TableCell>
          })}
        </TableRow>)}</TableBody>
      </Table>
    </details>
    <div className="scale-links"><span>Across all matchups</span>
      {pair.map(entry => <a key={entry.championId} href={championsHref({ role, championId: entry.championId })}>{entry.championName} stats</a>)}
    </div>
  </>
}
