import { useState } from 'react'
import { SectionHead } from '../../components/matchday'
import type { DurationResult } from '../../domains/champions/types'
import { formatCount, formatInterval, formatPct } from './format'

export function GameLengthChart({ buckets, minimum }: { buckets: DurationResult[]; minimum: number }) {
  const [selected, setSelected] = useState<number>()
  const [hover, setHover] = useState<number>()
  const active = hover ?? selected ?? buckets.reduce((best, row, i) => row.distinctGames > buckets[best].distinctGames ? i : best, 0)
  const current = buckets[active]
  if (!current) return null

  const average = current.overallWinRate
  const rates = buckets.flatMap(row => row.winRate === null ? [] : [row.winRate, ...(row.wilson95 ?? [])])
  const min = Math.floor(Math.min(.45, average, ...rates) * 20) / 20
  const max = Math.ceil(Math.max(.55, average, ...rates) * 20) / 20
  const x = (i: number) => (i + .5) * 100 / buckets.length
  const y = (value: number) => 100 * (max - value) / (max - min)

  return (
    <section className="ch-length" aria-label="Results by completed game length">
      <SectionHead level={2} title="Win rate by game length" />
      <div className="ch-length-card">
        <div className="ch-length-key"><span>Overall {formatPct(average)}</span><span>95% range</span></div>
        <div className="ch-length-plot" onPointerLeave={() => setHover(undefined)}>
          {[max, (max + min) / 2, min].map(tick => (
            <span className="ch-length-grid" key={tick} style={{ top: y(tick) + '%' }}>{formatPct(tick, Math.round(tick * 1000) % 10 ? 1 : 0)}</span>
          ))}
          <svg aria-hidden="true" viewBox="0 0 100 100" preserveAspectRatio="none">
            <line x2="100" y1={y(average)} y2={y(average)} stroke="var(--muted)" strokeDasharray="4 5" />
            {buckets.map((row, i) => {
              const next = buckets[i + 1]
              if (row.winRate === null || !next || next.winRate === null) return null
              return <g key={row.window}>
                {row.wilson95 && next.wilson95 && <polygon fill="currentColor" opacity=".16" points={[
                  [x(i), y(row.wilson95[0])], [x(i + 1), y(next.wilson95[0])],
                  [x(i + 1), y(next.wilson95[1])], [x(i), y(row.wilson95[1])],
                ].join(' ')} />}
                <line x1={x(i)} x2={x(i + 1)} y1={y(row.winRate)} y2={y(next.winRate)} stroke="currentColor"
                  strokeWidth="2.5" strokeLinecap="round" strokeDasharray={Math.min(row.distinctGames, next.distinctGames) < minimum ? '4 5' : undefined} />
              </g>
            })}
          </svg>
          {buckets.map((row, i) => (
            <button type="button" key={row.window} aria-pressed={i === active}
              aria-label={`${row.window}, ${formatPct(row.winRate)}, ${formatCount(row.distinctGames, 'game')}`}
              onPointerEnter={() => setHover(i)} onClick={() => setSelected(i)}
              onFocus={() => { setSelected(i); setHover(undefined) }}>
              {row.winRate !== null && <b style={{ top: y(row.winRate) + '%' }}>{formatPct(row.winRate)}</b>}
              <span>{row.window}</span>
            </button>
          ))}
        </div>
        <div className="ch-length-readout" aria-live="polite">
          <strong>{current.window} · {formatPct(current.winRate)}</strong>
          <span>{formatCount(current.distinctGames, 'game')}</span>
          {current.distinctGames < minimum ? <span>{current.distinctGames ? 'Low sample' : 'No games'}</span> : <>
            <span>95% CI {formatInterval(current.wilson95)}</span>
            {current.versusHalf?.verdict && <span>{current.versusHalf.verdict === 'above' ? 'Above' : 'Below'} 50%</span>}
          </>}
        </div>
      </div>
    </section>
  )
}
