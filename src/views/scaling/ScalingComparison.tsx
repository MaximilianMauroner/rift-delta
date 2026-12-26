import { ChevronDown } from 'lucide-react'
import { TextSwitch } from '../../components/ui/text-toggle'
import { Segmented } from '../../components/ui/segmented'
import { memo, useId, useState } from 'react'
import { queryParam, useQuerySync } from '../../browser/navigation'
import { championIconUrl, championInitials } from '../../browser/branding/championIcons'
import { GAME_ROLES, ROLE_LABELS, type ChampionScalingEntry as Entry } from '../../domains/game-state/artifacts'
import { counted, percent, points } from './format'

type Sample = Pick<Entry['curve'][number], 'minute' | 'p' | 'low' | 'high'>

export function Portrait({ entry, patch }: { entry: Pick<Entry, 'championName'>; patch: string }) {
  const src = championIconUrl(entry.championName, patch)
  const [failed, setFailed] = useState<string>()
  return src && failed !== src
    ? <img src={src} className="scale-icon" loading="lazy" alt="" onError={() => setFailed(src)} />
    : <span aria-hidden="true" className="scale-icon">{championInitials(entry.championName)}</span>
}

const ChampionOptions = memo(function ChampionOptions({ entries }: { entries: Entry[] }) {
  return GAME_ROLES.map(role => (
    <optgroup key={role} label={ROLE_LABELS[role]}>
      {entries.map((entry, index) => entry.role === role
        ? <option value={index} key={index}>{entry.championName} · {ROLE_LABELS[role]}</option>
        : null)}
    </optgroup>
  ))
})

export function MiniCurve({ entry, first, scale: [low, high] }: { entry: Entry; first: number; scale: [number, number] }) {
  const y = (p: number) => 100 * (high - p) / (high - low)
  const coords = entry.curve.filter(p => p.minute <= 35).map(p => `${(p.minute - first) * 100 / (35 - first)},${y(p.p)}`)
  return (
    <svg className="mini-curve" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
      <path d={`M0 ${y(.5)}H100`} stroke="var(--muted)" strokeDasharray="3 3" vectorEffect="non-scaling-stroke" />
      <polyline points={coords.join(' ')} stroke="currentColor" fill="none" strokeWidth="2" vectorEffect="non-scaling-stroke" />
    </svg>
  )
}

interface ComparisonProps {
  band: string
  first: number
  pair: Entry[]
  entries: Entry[]
  patch: string
  reference: number
  minute: number
  onMinute: (minute: number) => void
  onPick: (slot: number, entry: Entry) => void
}

function comparisonText(names: string[], values: (number | undefined)[], relative: boolean) {
  const [a, b] = values
  if (a === undefined || b === undefined) return 'Only published minutes are shown. Check the sample sizes below.'
  const gap = Math.abs(a - b)
  if (gap < .001) return 'The estimates are within a tenth of a percentage point.'
  const leader = a > b ? names[0] : names[1]
  return `${leader} has the higher ${relative ? 'change' : 'estimated win chance'} by ${(gap * 100).toFixed(1)} percentage points.`
}

export function ScalingComparison({ band, first, pair, entries, patch, reference, minute, onMinute, onPick }: ComparisonProps) {
  const [relative, setRelative] = useState(() => queryParam('measure') === 'change')
  const [bands, setBands] = useState(() => queryParam('range') === '95')
  useQuerySync('scaling', { measure: relative ? 'change' : '', range: bands ? '95' : '' })
  const [hover, setHover] = useState<number>()
  const last = 35
  const selected = Math.max(first, Math.min(last, minute))
  const current = hover ?? selected
  const showRange = bands && !relative
  const lines = pair.map(entry => {
    const base = relative ? entry.curve.find(p => p.minute === reference)?.p : .5
    const curve = base === undefined ? [] : entry.curve.filter(p => p.minute >= first && p.minute <= last)
    const sample = curve.find(p => p.minute === current)
    return { entry, base, curve, sample, value: sample && base !== undefined ? sample.p - base : undefined }
  })
  const deviations = lines.flatMap(({ curve, base }) => curve.map(p => showRange
    ? Math.max(.5 - p.low, p.high - .5) : Math.abs(p.p - (base ?? .5))))
  const limit = Math.max(.06, Math.ceil(Math.max(...deviations) * 50) / 50)
  const reading = (value?: number) => value === undefined ? '—' : relative ? points(value) : percent(.5 + value)
  const names = pair.map(entry => pair[0]?.championId === pair[1]?.championId
    ? entry.championName + ' ' + ROLE_LABELS[entry.role] : entry.championName)
  const caption = comparisonText(names, lines.map(line => line.value), relative)

  return (
    <section className="scale-comparison">
      <div className="scale-heading">
        <h2>{band === 'even' ? 'When the game is even' : 'When your team is ' + band}</h2>
        <Segmented ariaLabel="Chart measure" fill="phone" value={relative ? 'change' : 'win'} onChange={value => setRelative(value === 'change')}
          options={[{ value: 'win', label: 'Win chance' }, { value: 'change', label: `Change since ${reference}′` }]} />
      </div>
      <div className="scale-board">
        <div className="scale-pair">
          {lines.map(({ entry, sample, value, base }, i) => (
            <div className="scale-track" key={i}>
              <label className="scale-pick">
                <Portrait entry={entry} patch={patch} />
                <span><b>{entry.championName}<ChevronDown size={15} /></b><small>{ROLE_LABELS[entry.role]}</small></span>
                <select aria-label={i ? 'Second champion' : 'First champion'} value={entries.indexOf(entry)}
                  onChange={event => onPick(i, entries[Number(event.target.value)])}>
                  <ChampionOptions entries={entries} />
                </select>
              </label>
              <div className="scale-reading">
                <strong>{reading(value)}</strong>
                <small>{!sample ? entry.fewPlayers ? 'Few players' : 'No estimate'
                  : showRange ? `${percent(sample.low)}–${percent(sample.high)}`
                    : relative && base !== undefined ? `${percent(base)} at ${reference}′` : counted(sample.running, 'game')}</small>
              </div>
            </div>
          ))}
        </div>
        <div className="scale-key">
          {relative ? <>Change in percentage points <span>Zero at {reference}′</span></> : <>Team win chance
            <TextSwitch pressed={bands} onClick={() => setBands(!bands)}>95% range</TextSwitch></>}
        </div>
        <ScalingPlot first={first} last={last} selected={selected} hover={hover} setHover={setHover} onMinute={onMinute}
          limit={limit} lines={lines} reference={relative ? reference : undefined} showRange={showRange}
          axisLabel={offset => relative ? points(offset, 0).replace(' pp', '') : percent(.5 + offset, 0)}
          valueText={`${selected} minutes, ${lines.map((l, i) => names[i] + ' ' + reading(l.value)).join(', ')}`} />
        <div className="scale-caption"><b>{current} min</b><span>{caption}</span></div>
      </div>
    </section>
  )
}

export function ScalingPlot({ first, last, selected, hover, setHover, onMinute, limit, lines, reference, showRange, axisLabel, valueText }: {
  first: number
  last: number
  selected: number
  hover?: number
  setHover: (minute?: number) => void
  onMinute: (minute: number) => void
  limit: number
  lines: { curve: Sample[]; base?: number; value?: number }[]
  reference?: number
  showRange: boolean
  axisLabel: (value: number) => string
  valueText: string
}) {
  const id = useId()
  const current = hover ?? selected
  const x = (m: number) => (m - first) * 100 / (last - first)
  const y = (value: number) => 50 - value * 50 / limit
  return (
    <div className="scale-graph">
      <div className="scale-plot">
        {[0, 25, 50, 75, 100].map(t => {
          const offset = limit * (1 - t / 50)
          return <span key={t} className="scale-gridline" style={{ top: t + '%' }}><b>{axisLabel(offset)}</b></span>
        })}
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" className="scale-lines" aria-hidden="true">
          {reference !== undefined && <path d={`M${x(reference)} 0V100`} stroke="var(--muted)" strokeDasharray="3 3" vectorEffect="non-scaling-stroke" />}
          {lines.map(({ curve, base }, i) => {
            if (!curve.length || base === undefined) return null
            const coords = (p: Sample, v: number) => `${x(p.minute)},${y(v - base)}`
            const line = curve.map(p => coords(p, p.p))
            const area = showRange ? [...curve.map(p => coords(p, p.low)), ...curve.map(p => coords(p, p.high)).reverse()]
              : [coords(curve[0], base), ...line, coords(curve[curve.length - 1], base)]
            return (
              <g key={i} className={i ? "scale-series second" : "scale-series"}>
                <defs><linearGradient id={id + i} x2="0" y2="100%">
                  <stop stopColor="currentColor" stopOpacity={i ? .02 : .26} />
                  <stop offset="1" stopColor="currentColor" stopOpacity={i ? .22 : .02} />
                </linearGradient></defs>
                <polygon points={area.join(' ')} fill={showRange ? 'currentColor' : `url(#${id}${i})`} opacity={showRange ? .14 : 1} />
                <polyline points={line.join(' ')} stroke="currentColor" strokeWidth="3" strokeDasharray={i ? '8 5' : undefined}
                  strokeLinejoin="round" fill="none" vectorEffect="non-scaling-stroke" />
              </g>
            )
          })}
        </svg>
        <span className="scale-cursor" style={{ left: x(current) + '%' }}><b>{current}′</b></span>
        {lines.map(({ value }, i) => value !== undefined && (
          <span className={i ? 'scale-dot second' : 'scale-dot'} key={i} style={{ left: x(current) + '%', top: y(value) + '%' }} />
        ))}
        <input aria-label="Game minute" type="range" min={first} max={last} value={selected}
          aria-valuetext={hover === undefined ? valueText : undefined}
          onChange={event => { setHover(undefined); onMinute(event.target.valueAsNumber) }}
          onPointerMove={event => {
            if (event.pointerType !== 'mouse' || event.buttons) return
            const { left, width } = event.currentTarget.parentElement!.getBoundingClientRect()
            setHover(Math.max(first, Math.min(last, Math.round(first + (last - first) * (event.clientX - left) / width))))
          }}
          onPointerDown={() => setHover(undefined)} onPointerLeave={() => setHover(undefined)} />
        <div className="scale-ticks">
          {[first, ...[5, 10, 15, 20, 25, 30].filter(t => t > first && t < last), last].map(t => (
            <button key={t} type="button" style={{ left: x(t) + '%' }} aria-pressed={selected === t} onClick={() => onMinute(t)}>{t}′</button>
          ))}
        </div>
      </div>
    </div>
  )
}
