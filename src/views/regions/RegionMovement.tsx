import { useState } from 'react'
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
    <header className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="text-xl font-semibold">{diff === 0 ? 'Same Power change' : (diff > 0 ? left : right) + ' gained ' + Math.abs(diff) + ' Power on ' + (diff > 0 ? right : left)}</h2>
      <Select className="max-sm:min-w-0 max-sm:w-full" aria-label="Start month" value={selected} onChange={event => setMonth(event.target.value)}>
        {months.map(value => <option key={value} value={value}>{new Date(value + '-01').toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' })}</option>)}
      </Select>
    </header>
    <p className="text-xs text-muted">Top three · {formatDate(from)} – {formatDate(days.at(-1)!.date)}</p>
    <div className="grid grid-cols-2 gap-2">
      {changes.map((row, i) => <div key={row.region} className="rounded-[var(--panel-radius)] bg-raised p-3" style={{ color: lines[i].color }}>
        <strong>{row.region} {formatSigned(row.change)}</strong>
        <p className="text-sm">{formatRating(row.first)} → {formatRating(row.last)}</p>
      </div>)}
    </div>
    <RegionPowerHistory state={state} standings={standings} lines={lines} from={from} />
  </>
}
