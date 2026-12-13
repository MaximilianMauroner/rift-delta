import { LineChart, type ChartActiveRow, type LineChartProps } from '../../components/LineChart'
import {
  formatChartAttribution,
  formatChartInfluence,
  formatPreciseSignedDelta,
  formatProbability,
  isChartPointDetail,
  powerChangeFor,
  type ChartPointDetail,
  type PowerChange,
} from '../../shared/chartPoints'
import { formatChartTimestamp } from '../../shared/chartTime'
import { formatNumber } from '../../shared/display'

export type TeamHistoryLineChartProps = Omit<LineChartProps, 'details'>

const defaultValueFormat = (value: number) => formatNumber(Math.round(value))

export function TeamHistoryLineChart({ yFormat, ...props }: TeamHistoryLineChartProps) {
  const formatValue = yFormat ?? defaultValueFormat
  return (
    <div className="min-w-0">
      <LineChart {...props} yFormat={formatValue} details={(active) => <TeamHistoryDetails active={active} yFormat={formatValue} />} />
    </div>
  )
}

function TeamHistoryDetails({ active, yFormat }: { active: ChartActiveRow; yFormat: (value: number) => string }) {
  const rows = active.points.map(({ series, point }) => {
    const detail = isChartPointDetail(point.detail) ? point.detail : undefined
    return {
      key: series.id,
      label: series.label,
      value: point.y,
      color: series.color,
      detail,
      influence: formatChartInfluence(detail),
      result: detail ? formatChartInfluence({
        ...detail,
        delta: undefined,
        event: detail.kind && detail.kind !== 'match' ? detail.event : undefined,
      }) : undefined,
    }
  })

  if (rows.length === 0) return null
  return (
    <div className="grid min-w-0 gap-2 border-t border-line pt-3 text-sm whitespace-normal">
      <b className="mb-0.5 text-xs text-text">{formatChartTimestamp(active.t)}</b>
      <div className="flex min-h-[76px] gap-4 overflow-x-auto">
        {rows.map((row) => (
            <div className="grid min-w-0 flex-[1_0_min(100%,225px)] content-start gap-1" key={row.key}>
              <div className="grid grid-cols-[12px_minmax(0,1fr)_minmax(70px,auto)] items-center gap-2 text-muted">
                <i className="inline-block h-[3px] w-[11px] shrink-0 rounded-full" style={{ background: row.color }} aria-hidden="true" />
                <em className="min-w-0 overflow-hidden text-ellipsis not-italic">{row.label}</em>
                <div className="grid justify-items-end gap-px">
                  <strong className="text-text tabular-nums">{yFormat(row.value)}</strong>
                  <PointChange detail={row.detail} />
                </div>
              </div>
              {row.result ? <small className="ml-5 truncate text-xs text-muted" title={row.result}>{row.result}</small> : null}
            </div>
        ))}
      </div>
      {rows.some((row) => row.detail) ? (
        <details className="mt-1 text-xs text-muted">
          <summary className="w-fit cursor-pointer rounded-md py-1 hover:text-text focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-focus">Match and model details</summary>
          <div className="mt-3 grid grid-cols-[repeat(auto-fit,minmax(min(100%,260px),1fr))] gap-x-5 gap-y-3">
            {rows.filter((row) => row.detail).map((row) => (
              <div className="grid min-w-0 content-start gap-1" key={row.key}>
                <b className="text-text">{row.label}</b>
                {row.influence ? <p className="ml-5">{row.influence}</p> : null}
                <TooltipMatchList detail={row.detail} />
                <TooltipModelDetail detail={row.detail} />
              </div>
            ))}
          </div>
        </details>
      ) : null}
    </div>
  )
}

function TooltipMatchList({ detail }: { detail?: ChartPointDetail }) {
  const matches = detail?.dayMatches
  if (!matches || matches.length <= 1) return null
  return (
    <div className="ml-5 grid gap-1 text-xs leading-[1.35] text-muted [&>div]:[overflow-wrap:anywhere]">
      {matches.map((match, index) => {
        const label = formatChartInfluence(match)
        return label ? <div key={`${match.event ?? 'match'}-${match.opponent ?? index}-${index}`}>{label}</div> : null
      })}
    </div>
  )
}

function TooltipModelDetail({ detail }: { detail?: ChartPointDetail }) {
  if (!detail?.model && typeof detail?.visibleDelta !== 'number') return null
  const expected = typeof detail.model?.expectedWinProbability === 'number'
    ? formatProbability(detail.model.expectedWinProbability)
    : undefined
  const residual = typeof detail.model?.residual === 'number' && Number.isFinite(detail.model.residual)
    ? formatPreciseSignedDelta(detail.model.residual, 2)
    : undefined
  const attribution = (detail.model?.componentAttribution ?? detail.model?.attribution ?? [])
    .toSorted((left, right) => Math.abs(right.value) - Math.abs(left.value))
  const change = powerChangeFor(detail)
  const componentTotal = attribution.reduce((total, entry) => total + entry.value, 0)

  if (!expected && !residual && attribution.length === 0 && !change) return null

  return (
    <div className="ml-5 grid gap-1">
      {expected || residual ? (
        <div className="text-xs leading-[1.35] text-muted">
          {expected ? `Expected win ${expected}` : null}
          {expected && residual ? ' / ' : null}
          {residual ? `Residual ${residual}` : null}
        </div>
      ) : null}
      {change ? <div className="text-xs leading-[1.35] text-muted tabular-nums">{formatPowerChange(change)}</div> : null}
      {attribution.length > 0 ? (
        <div className="flex flex-wrap gap-1">
          {attribution.map((entry) => (
            <span className="inline-flex w-fit items-center rounded-md border border-[color-mix(in_srgb,var(--line),transparent_20%)] bg-[color-mix(in_srgb,var(--surface),transparent_55%)] px-1 py-0.5 text-xs text-muted tabular-nums" key={entry.key}>{formatChartAttribution(entry)} Power points</span>
          ))}
        </div>
      ) : null}
      {change && attribution.length > 0 && Math.abs(componentTotal - change.total) >= 0.5 ? (
        <div className="text-xs leading-[1.35] text-muted tabular-nums">Components add up to {formatPreciseSignedDelta(componentTotal)}; Power is rounded to whole points.</div>
      ) : null}
    </div>
  )
}

/** The per-series number beside the value: the match impact, which every view shows for a series, else the change since the previous point. */
function PointChange({ detail }: { detail?: ChartPointDetail }) {
  if (detail?.visibleDeltaUnit === 'rank') {
    return typeof detail.visibleDelta === 'number' && Number.isFinite(detail.visibleDelta)
      ? <span className="text-xs text-muted tabular-nums" title="Change since the previous recorded point">{formatPreciseSignedDelta(detail.visibleDelta)} rank positions</span>
      : null
  }
  const change = powerChangeFor(detail)
  if (typeof change?.match === 'number') {
    return <span className="text-xs text-muted tabular-nums" title="Recorded match impact. Match and model details show other changes since the previous point.">{formatPreciseSignedDelta(change.match)} match impact</span>
  }
  return change ? <span className="text-xs text-muted tabular-nums" title="Change since the previous recorded point">{formatPreciseSignedDelta(change.total)} Power</span> : null
}

function formatPowerChange(change: PowerChange) {
  const total = `${formatPreciseSignedDelta(change.total)} Power since the previous point`
  if (typeof change.match !== 'number') return total
  return `Match impact ${formatPreciseSignedDelta(change.match)} + other changes ${formatPreciseSignedDelta(change.other)} = ${total}`
}
