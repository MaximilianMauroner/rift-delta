import { type CSSProperties, useState } from 'react'
import type { RegionHistoryScopeState } from '../../browser/rankings/usePublicArtifacts'
import { Select } from '../../components/ui/select'
import { regionRatingHistory } from '../../domains/rankings/read'
import type { PublicTeamStanding } from '../../domains/rankings/types'
import { formatDate, formatRating, formatSigned } from '../../shared/display'
import { RegionPowerHistory } from './RegionPowerHistory'

export function RegionMovement({ state, standings, left, right, colors }: {
  state: RegionHistoryScopeState
  standings: Pick<PublicTeamStanding, 'team' | 'code'>[]
  left: string
  right: string
  colors: [string, string]
}) {
  const [month, setMonth] = useState('')
  const lines = [{ region: left, color: colors[0] }, { region: right, color: colors[1] }]
  if (state.status !== 'ready') return <RegionPowerHistory state={state} standings={standings} lines={lines} />
  const series = regionRatingHistory(state.data, [left, right])
  if (series.some(row => !row.points.length)) return <p>No shared history for this pair.</p>
  const start = series.map(row => row.points[0].date).sort().at(-1)!
  const days = series[0].points.filter(p => p.date >= start)
  const months = [...new Set(days.map(p => p.date.slice(0, 7)))]
  const selected = months.includes(month) ? month : months[0]
  const from = days.find(point => point.date.startsWith(selected))!.date
  const changes = series.map(row => {
    const first = Math.round(row.points.find(p => p.date === from)!.meanTop3)
    const last = Math.round(row.points.at(-1)!.meanTop3)
    return { region: row.region, first, last, change: last - first }
  })
  const diff = changes[0].change - changes[1].change
  return <>
    <header className="region-movement-head">
      <div>
        <h3 className="subsection-title">{diff === 0 ? 'Same Power change' : (diff > 0 ? left : right) + ' gained ' + Math.abs(diff) + ' Power on ' + (diff > 0 ? right : left)}</h3>
        <p className="text-xs text-muted">Top three ranked · {formatDate(from)} – {formatDate(days.at(-1)!.date)}</p>
      </div>
      <label className="flex items-center gap-2 text-xs text-muted">
        Since
        <Select className="max-sm:min-w-0" aria-label="Start month" value={selected} onChange={event => setMonth(event.target.value)}>
          {months.map(value => <option key={value} value={value}>{new Date(value + '-01').toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' })}</option>)}
        </Select>
      </label>
    </header>
    <dl className="region-movement-changes">
      {changes.map((row, i) => <div key={row.region} style={{ '--side': lines[i].color } as CSSProperties}>
        <dt>{row.region}</dt>
        <dd><b className={row.change > 0 ? 'text-up' : row.change < 0 ? 'text-down' : undefined}>{formatSigned(row.change)}</b> {formatRating(row.first)} → {formatRating(row.last)}</dd>
      </div>)}
    </dl>
    <RegionPowerHistory state={state} standings={standings} lines={lines} from={from} />
  </>
}
