import { useId, useRef, useState, type ReactNode } from 'react'
import { queryParam, useQuerySync } from '../../browser/navigation'
import { loadEarlyOrLate } from '../../browser/champions/championData'
import { useResource } from '../../browser/useResource'
import { Button } from '../../components/ui/button'
import { TextSummary } from '../../components/ui/text-toggle'
import { CURVE_MINUTES, TIMING_GROUPS, type EarlyOrLateData, type TimedChampion } from '../../domains/champions/earlyOrLate'
import { championCatalogEntry, ROLE_LABELS, type PublishedChampionsIndex } from '../../domains/champions/published'
import type { Role } from '../../domains/champions/types'
import { championFocusKey, focusIfLost, headingIn } from './useChampionFocus'
import { ChampionAvatar } from './ChampionAvatar'
import { formatCount } from './format'
import { tierLists } from './ranking'
import './earlyOrLate.css'

const SHAPES: Record<TimedChampion['group'], string> = {
  'Early bully': 'M1 2 19 12',
  'Mid-game peak': 'M1 12Q10-8 19 12',
  'Late-game monster': 'M1 12 19 2',
  Comeback: 'M1 2Q10 22 19 2',
}
const AXIS_MINUTES = [1, 5, 10, 15, 20, 25, 30, CURVE_MINUTES]

const signed = (value: number, digits = 2) => {
  const text = Math.abs(value).toFixed(digits)
  return Number(text) === 0 ? text : (value > 0 ? '+' : '−') + text
}

type Props = {
  search: string
  index: PublishedChampionsIndex
  role: Role
  onSelectChampion: (role: Role, id: number) => void
}

export function EarlyOrLate(props: Props) {
  const { state, retry } = useResource(loadEarlyOrLate, 'Could not load the curves.')
  return <div className="ch-body ch-timing">
    <h2>{tierLists.timing}</h2>
    {state.status === 'loading' ? <p role="status">Loading the curves…</p>
      : state.status === 'missing' ? <p role="status">These curves are not published yet.</p>
      : state.status === 'error' ? <div role="alert">Could not load the curves. <Button variant="outline" onClick={() => {
        retry()
        focusIfLost(() => headingIn(document.querySelector('.ch-timing')))
      }}>Try again</Button></div>
      : <Board {...props} data={state.data} />}
  </div>
}

function Board({ search, index, role, onSelectChampion, data }: Props & { data: EarlyOrLateData }) {
  // In the address, so the way back from the champion's page shows the same curve.
  const [picked, setPicked] = useState(() => Number(queryParam('curve')) || undefined)
  useQuerySync('champions', { curve: picked?.toString() })
  const card = useRef<HTMLDivElement>(null)
  const { champions, unclear } = data.roles[role]
  const name = (id: number) => championCatalogEntry(index.champions, id).name
  const query = search.trim().toLowerCase()
  const matches = (id: number) => name(id).toLowerCase().includes(query)
  const shown = champions.filter(row => matches(row.id))
  const noPattern = unclear.filter(matches)
  const current = shown.find(row => row.id === picked)
    ?? shown.find(row => row.group === 'Late-game monster' && row.games > 3000) ?? shown[0]
  const patches = data.patches.length > 1 ? `patches ${data.patches[0]} to ${data.patches.at(-1)}` : `patch ${data.patches[0]}`

  return <>
    <p>When each champion is stronger than the average {ROLE_LABELS[role].toLowerCase()} pick. From {formatCount(data.games, 'ranked game')} on {patches}, all regions and ranks together, so the rank, period and region above don&rsquo;t change it.</p>
    {current && <div className="ch-timing-current" ref={card}><CurveCard key={current.id} row={current} name={name(current.id)}
      avatar={<ChampionAvatar champion={championCatalogEntry(index.champions, current.id)} patch={index.meta.scope.patch} eager />}
      onOpen={() => onSelectChampion(role, current.id)} /></div>}
    {shown.length > 0 && <div className="ch-timing-groups">
      {TIMING_GROUPS.map(group => {
        const rows = shown.filter(row => row.group === group)
        return <section key={group} aria-label={group}>
          <h3><svg viewBox="0 0 20 14" aria-hidden="true"><path d={SHAPES[group]} /></svg>{group}<span>{rows.length}</span></h3>
          {rows.length ? <ul>{rows.map(({ id }) => <li key={id}>
            <button type="button" data-champion={championFocusKey(role, id)} aria-label={name(id)} title={name(id)} aria-pressed={id === current?.id} onClick={() => {
              setPicked(id)
              // On a phone the chart is above the groups, so bring it back into view.
              card.current?.scrollIntoView({ block: 'nearest' })
            }}>
              <ChampionAvatar champion={championCatalogEntry(index.champions, id)} patch={index.meta.scope.patch} />
            </button>
          </li>)}</ul> : <p>None</p>}
        </section>
      })}
    </div>}
    <p role="status">{query
      ? noPattern.length ? `No clear pattern yet: ${noPattern.map(name).join(', ')}.` : !shown.length && `No ${ROLE_LABELS[role].toLowerCase()} pick matches your search.`
      : `Strongest pattern first. ${unclear.length} more ${ROLE_LABELS[role].toLowerCase()} ${unclear.length === 1 ? 'pick has' : 'picks have'} no clear pattern yet.`}</p>
    <details>
      <TextSummary help>How to read this</TextSummary>
      <p>The line shows how many points of win chance a champion gains or loses each minute compared with the average pick in the role, whatever the score is at that moment. The pale band is the 90% range.</p>
      <p>We name a pattern only when it shows up again in separate groups of players. The pattern is more certain than its size. We can&rsquo;t separate a champion from the people who play it, so one with many dedicated mains can look stronger. The curves are updated once per patch, not every night.</p>
    </details>
  </>
}

function CurveCard({ row, name, avatar, onOpen }: { row: TimedChampion; name: string; avatar: ReactNode; onOpen: () => void }) {
  const clip = useId()
  const [minute, setMinute] = useState<number>()
  const { points, margin } = row
  const limit = Math.max(1, ...points.map((value, i) => Math.abs(value) + margin[i]!)) * 1.05
  const step = limit > 2.4 ? 1 : .5
  const ticks = Array.from({ length: Math.floor(limit / step) }, (_, i) => (i + 1) * step).flatMap(value => [value, -value])
  const x = (i: number) => i * 100 / (CURVE_MINUTES - 1)
  const y = (value: number) => 50 - value / limit * 50
  const at = (value: number, i: number) => `${x(i).toFixed(2)},${y(value).toFixed(2)}`
  const line = points.map(at).join(' ')
  const area = `0,50 ${line} 100,50`
  const band = [...points.map((value, i) => at(value + margin[i]!, i)), ...points.map((value, i) => at(value - margin[i]!, i)).reverse()].join(' ')
  const reading = (i: number) => `Minute ${i + 1}: ${signed(points[i]!)} points`

  return <section className="ch-timing-card" aria-label={`${name}, strength by minute`}>
    <header>
      {avatar}
      <div><h3>{name}</h3><span>{row.group}</span></div>
      <output>{minute === undefined ? formatCount(row.games, 'game') : reading(minute)}</output>
    </header>
    <div className="ch-timing-plot" onPointerLeave={() => setMinute(undefined)}>
      <span className="ch-timing-tick" data-average style={{ top: '50%' }}>avg</span>
      {ticks.map(value => <span className="ch-timing-tick" key={value} style={{ top: y(value) + '%' }}>{signed(value, step < 1 ? 1 : 0)}</span>)}
      <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
        <clipPath id={clip + 'up'}><rect width="100" height="50" /></clipPath>
        <clipPath id={clip + 'down'}><rect y="50" width="100" height="50" /></clipPath>
        <polygon points={area} fill="var(--own)" opacity=".3" clipPath={`url(#${clip}up)`} />
        <polygon points={area} fill="var(--other)" opacity=".3" clipPath={`url(#${clip}down)`} />
        <polygon points={band} fill="var(--text)" opacity=".1" />
        <polyline points={line} />
        {minute !== undefined && <line x1={x(minute)} x2={x(minute)} y2="100" />}
      </svg>
      {/* Pointer, touch and arrow keys all read the curve through one slider. */}
      <input type="range" min={0} max={CURVE_MINUTES - 1} value={minute ?? 0} aria-label={`Minute to read for ${name}`}
        aria-valuetext={reading(minute ?? 0)} onChange={event => setMinute(Number(event.target.value))}
        onFocus={() => setMinute(value => value ?? 0)} onBlur={() => setMinute(undefined)}
        onPointerMove={event => {
          const box = event.currentTarget.getBoundingClientRect()
          const share = (event.clientX - box.left) / box.width
          setMinute(Math.round(Math.min(1, Math.max(0, share)) * (CURVE_MINUTES - 1)))
        }} />
      {AXIS_MINUTES.map(value => <span className="ch-timing-minute" key={value} style={{ left: x(value - 1) + '%' }}>{value}</span>)}
    </div>
    <p className="ch-timing-axis">Minute of the game. Points of win chance a minute, compared with the average pick.</p>
    <footer>
      <details>
        <TextSummary>Show numbers</TextSummary>
        <div className="ch-timing-numbers"><table>
          <thead><tr><th scope="col">Minute</th><th scope="col">Points</th><th scope="col">90% range</th></tr></thead>
          <tbody>{points.map((value, i) => <tr key={i}><th scope="row">{i + 1}</th><td>{signed(value)}</td>
            <td>{signed(value - margin[i]!)} to {signed(value + margin[i]!)}</td></tr>)}</tbody>
        </table></div>
      </details>
      <Button type="button" variant="outline" onClick={onOpen}>Open {name}</Button>
    </footer>
  </section>
}
