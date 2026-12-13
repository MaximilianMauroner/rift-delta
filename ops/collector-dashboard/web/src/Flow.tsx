import { useEffect, useRef, useState } from 'react'
import { Pause, Play } from 'lucide-react'
import { regionalFlow, num, type Period, type Rift, regionColors } from './model'
import { Bars, Count, Health } from './ui'

const tierColors = [
  'var(--yellow)',
  'var(--red)',
  'var(--purple)',
  'var(--blue)',
  'var(--mint)',
  'var(--teal)',
  'var(--yellow)',
  '#a4b7ce',
  'var(--peach)',
  '#ada2a2',
  'var(--dim)',
]

function Orbit() {
  return (
    <svg viewBox="-25 -25 50 50" fill="none" stroke="currentColor" strokeWidth=".7" aria-hidden>
      {Array.from({ length: 24 }, (_, i) => (
        <ellipse key={i} rx="22" ry="15" transform={'rotate(' + i * 7.5 + ')'} />
      ))}
    </svg>
  )
}

function Crest({ index }: { index: number }) {
  const sides = [8, 6, 5, 4, 6, 4, 8, 6, 5, 4][index] ?? 4
  const points = Array.from({ length: sides * 2 }, (_, i) => {
    const a = (i * Math.PI) / sides,
      r = i % 2 ? 6 + index * 0.55 : 13
    return [Math.sin(a) * r, -Math.cos(a) * r].join(',')
  }).join(' ')
  return (
    <svg viewBox="-23 -18 46 36" fill="none" stroke="currentColor" aria-hidden>
      {[2.2, 1.9, 1.6, 1.3].map((scale) => (
        <polygon
          key={scale}
          points={points}
          transform={'scale(' + scale + ')'}
          opacity=".24"
          strokeWidth=".5"
        />
      ))}
      <polygon points={points} strokeWidth="2" />
      <path fill="currentColor" d="M0 -5 4 0 0 5 -4 0Z" />
    </svg>
  )
}

function Ribbon({
  incoming,
  y,
  width,
  height,
  color,
  volume,
  index,
}: {
  incoming: boolean
  y: number
  width: number
  height: number
  color: string
  volume: number
  index: number
}) {
  const x = width * 0.46,
    center = height / 2
  const [start, a, end, b] = incoming ? [0, y, x, center] : [x, center, width, y]
  const bend = (end - start) * 0.46,
    strands = incoming ? 6 : 3
  const path = (offset: number) =>
    `M${start} ${a} C${start + bend} ${a + offset} ${end - bend} ${b - offset} ${end} ${b}`
  return (
    <g stroke={color} fill="none" opacity={volume ? 1 : 0.17}>
      {Array.from({ length: 2 * strands + 1 }, (_, i) => (
        <path key={i} d={path((i - strands) * (incoming ? 6 : 5))} strokeWidth=".85" opacity=".69" />
      ))}
      <circle cx={incoming ? start : end} cy={y} r="2.7" fill={color} />
      {volume > 0 && (
        <circle r="2.6" fill="white">
          <animateMotion
            path={path(0)}
            dur={1 + 5 / (1 + volume / 10) + 's'}
            begin={-(index + 0.5) * 0.37 + 's'}
            repeatCount="indefinite"
          />
        </circle>
      )}
    </g>
  )
}

function Paths({ flow, paused }: { flow: ReturnType<typeof regionalFlow>; paused: boolean }) {
  const ref = useRef<SVGSVGElement>(null)
  const [{ width, height }, resize] = useState({ width: 0, height: 0 })
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => resize(entry.contentRect))
    observer.observe(ref.current!)
    return () => observer.disconnect()
  }, [])
  useEffect(() => {
    const svg = ref.current!
    if (paused) svg.pauseAnimations()
    else svg.unpauseAnimations()
  }, [paused])
  return (
    <svg ref={ref} className="paths" aria-hidden>
      {flow.sources.map((s, i) => (
        <Ribbon
          key={s.platform}
          incoming
          index={i}
          width={width}
          height={height}
          y={((i + 0.5) * height) / flow.sources.length}
          color={s.platform === 'Backfill' ? 'var(--dim)' : regionColors[i % 4]}
          volume={!flow.selected || flow.selected === s.platform ? s.recent : 0}
        />
      ))}
      {flow.tiers.map((t, i) => (
        <Ribbon
          key={t.name}
          incoming={false}
          index={i}
          width={width}
          height={height}
          y={((i + 0.5) * height) / flow.tiers.length}
          color={tierColors[i]}
          volume={t.recent}
        />
      ))}
      <g
        transform={`translate(${width * 0.46} ${height / 2}) scale(${Math.min(1, width / 225)})`}
        stroke="var(--dim)"
        fill="var(--bg)"
      >
        {[40, 33, 26, 19].map((r, i) => (
          <path key={r} d={`M0 -${r} ${r} 0 0 ${r} -${r} 0Z`} opacity={0.2 + i * 0.26} />
        ))}
        <path d="M-10 7 0 -10 10 7H-3L0 2H2L0 -1 -5 7Z" fill="var(--ink)" stroke="none" />
      </g>
    </svg>
  )
}

export function Flow({ data }: { data: Rift }) {
  const [period, setPeriod] = useState<Period>('all')
  const [region, setRegion] = useState<string | null>(null)
  const [paused, setPaused] = useState(() => matchMedia('(prefers-reduced-motion: reduce)').matches)
  const flow = regionalFlow(data, period, region)
  const breakdown = Object.entries(data.totals.backfillOnly ?? {})
    .sort((a, b) => b[1] - a[1])
    .map(([platform, games]) => num(games) + ' ' + platform)
    .join(' · ')
  return (
    <section className="flow">
      <div className="toolbar">
        <div>
          <h2>Regional flow</h2>
          <small>{num(flow.recent)} games in 5 min</small>
        </div>
        {flow.selected && <button onClick={() => setRegion(null)}>All regions</button>}
        <button className="motion" onClick={() => setPaused(!paused)}>
          {paused ? <Play /> : <Pause />}
          {paused ? 'Play' : 'Pause'}
        </button>
        <div className="switch">
          {(['1h', '24h', 'all'] as const).map((p) => (
            <button
              key={p}
              aria-pressed={p === period}
              onClick={() => {
                if (p !== 'all' && region === 'Backfill') setRegion(null)
                setPeriod(p)
              }}
            >
              {p === 'all' ? 'All' : p}
            </button>
          ))}
        </div>
      </div>
      <div className="flow-labels">
        <h3>
          {period === 'all' ? 'Sources' : 'Collectors'} <small>{flow.sources.length}</small>
        </h3>
        <h3>
          Games by tier <small>{num(flow.total)}</small>
        </h3>
      </div>
      <div className="map" style={{ minHeight: Math.max(420, flow.sources.length * 104) }}>
        <div className="sources">
          {flow.sources.map((s, i) => (
            <div key={s.platform}>
              <button
                style={{ color: s.platform === 'Backfill' ? 'var(--dim)' : regionColors[i % 4] }}
                aria-pressed={s.platform === flow.selected}
                title={
                  s.platform === 'Backfill'
                    ? 'Historical games absent from regional samples'
                    : num(s.recent) + ' games in the last 5 minutes'
                }
                onClick={() => setRegion(s.platform === flow.selected ? null : s.platform)}
              >
                <Orbit />
                <Health level={s.level}>{s.platform}</Health>
                <strong>
                  <Count value={s.gamesInPeriod} />
                </strong>
                <small>{s.platform === 'Backfill' ? 'Archive only' : num(s.pending) + ' queued'}</small>
                <small>games</small>
                {!!s.hourly.length && <Bars values={s.hourly} />}
              </button>
            </div>
          ))}
        </div>
        <Paths flow={flow} paused={paused} />
        <div className="tiers">
          {flow.tiers.map((t, i) => (
            <div
              key={t.name}
              style={{ color: tierColors[i] }}
              title={num(t.recent) + ' games in the last 5 minutes'}
            >
              <Crest index={i} />
              <b>{t.name[0] + t.name.slice(1).toLowerCase()}</b>
              <strong>
                <Count value={t.count} />
              </strong>
              <small>{num((t.count * 100) / (flow.total || 1), 1)}%</small>
            </div>
          ))}
        </div>
      </div>
      <p className="caption">
        Select a source to isolate it. Dot speed follows game volume over the last five minutes.
        {period === 'all' && data.totals.backfillGames > 0 && (
          <>
            {' '}
            {breakdown && <strong>Backfill only · {breakdown}. </strong>}Backfill games have no recorded seed
            tier. The {num(data.totals.duplicates)} overlapping games count once under their regional tiers.
          </>
        )}
      </p>
    </section>
  )
}
