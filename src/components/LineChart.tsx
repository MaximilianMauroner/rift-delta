import { createContext, useCallback, useContext, useEffect, useId, useMemo, useState, type ReactNode } from 'react'
import {
  CartesianGrid,
  Line,
  LineChart as RechartsLineChart,
  ReferenceArea,
  Tooltip as RechartsTooltip,
  XAxis,
  YAxis,
  useActiveTooltipLabel,
  usePlotArea,
  useXAxisScale,
  type TooltipContentProps,
} from 'recharts'
import { Button } from './ui/button'
import { ChartContainer, ChartTooltipContent, type ChartConfig } from './ui/chart'
import { chartDomain, isValidChartPoint, SEGMENT_GAP_MS } from '../shared/chartPoints'
import { formatChartTimestamp, monthTicks } from '../shared/chartTime'
import { formatNumber } from '../shared/display'

export type ChartPoint = {
  t: number
  y: number
  detail?: unknown
}

export type ChartSeries = {
  id: string
  label: string
  color: string
  points: ChartPoint[]
}

/** A span of time to mark behind the lines, such as an international event. */
export type ChartEvent = {
  label: string
  start: number
  end: number
}

export type ChartActiveRow = {
  t: number
  points: { series: ChartSeries; point: ChartPoint }[]
  /** Set when the row holds each line's last point and those fall on different days. */
  mixedDays?: boolean
}

type ChartDatum = { t: number } & Record<string, unknown>

/**
 * One drawn line. A series with a long gap in its data is split into several
 * segments that share its colour and label, and a dashed connector marks the
 * gap without presenting the interval as a recorded trend.
 */
type SeriesMeta = {
  key: string
  series: ChartSeries
}

export type LineChartProps = {
  series: ChartSeries[]
  height?: number
  yLabel?: string
  yFormat?: (value: number) => string
  yTickFormat?: (value: number) => string
  yDomain?: { min: number; max: number }
  yTicks?: number[]
  yReverse?: boolean
  curve?: 'linear' | 'step' | 'monotoneX'
  interactiveLegend?: boolean
  /** Shown below the chart for the hovered row, or the latest row. */
  details?: (active: ChartActiveRow) => ReactNode
  /** Shaded behind the lines where they overlap the chart's time range. */
  events?: ChartEvent[]
}

/** Direct labels help from two lines; past six the right edge gets crowded. */
const MAX_DIRECT_LABELS = 6
const DIRECT_LABEL_WIDTH = 52
const DIRECT_LABEL_MIN_GAP_PX = 24
const CHART_VERTICAL_CHROME_PX = 92
/** Lines take their colours from the series, and the tooltip takes names from its payload. */
const CHART_CONFIG: ChartConfig = {}
/** The sizes above are for 16px text. Recharts takes px, so they grow with the reader's font size here. */
const textScale = () => typeof window === 'undefined' ? 1 : (parseFloat(getComputedStyle(document.documentElement).fontSize) || 16) / 16
const dayOf = (t: number) => Math.floor(t / 86_400_000)
const AXIS_TICK_STYLE = { fill: 'var(--muted)', fontSize: '0.75rem' }

export function LineChart({
  series,
  height = 300,
  yLabel = 'Rating',
  yFormat = (value: number) => formatNumber(Math.round(value)),
  yTickFormat,
  yDomain,
  yTicks: providedYTicks,
  yReverse = false,
  curve = 'linear',
  interactiveLegend = false,
  details,
  events = [],
}: LineChartProps) {
  const [focusedSeriesId, setFocusedSeriesId] = useState<string>()
  const scale = textScale()
  const focusedId = interactiveLegend && series.some((entry) => entry.id === focusedSeriesId) ? focusedSeriesId : undefined
  const chartId = useId().replace(/:/g, '')
  const summaryId = `${chartId}-summary`
  const domain = useMemo(() => chartDomain(series, yDomain), [series, yDomain])
  const { data, meta, gaps, activeRows } = useMemo(() => buildChartData(series), [series])
  const directLabels = useMemo(() => {
    if (!domain || data.length === 0 || series.length < 2 || series.length > MAX_DIRECT_LABELS) return undefined
    return directLabelPositions(series, data.map((row) => row.t), {
      minY: domain.minY,
      maxY: domain.maxY,
      plotHeight: height - CHART_VERTICAL_CHROME_PX,
      minGap: Math.max(DIRECT_LABEL_MIN_GAP_PX, 15 * scale),
      reversed: yReverse,
    })
  }, [series, data, domain, height, yReverse, scale])
  const lastSegmentKey = useMemo(() => new Map(meta.map(({ key, series: entry }) => [entry.id, key])), [meta])
  const yTicks = useMemo(
    () => providedYTicks ?? (domain ? niceTicks(domain.minY, domain.maxY, 4) : []),
    [providedYTicks, domain],
  )
  const { xMonthTicks, xTicks } = useMemo(() => {
    if (!domain) return { xMonthTicks: null, xTicks: [] as number[] }
    const months = monthTicks(domain.minT, domain.maxT)
    return { xMonthTicks: months, xTicks: months ?? timeTicks(domain.minT, domain.maxT, 5) }
  }, [domain])
  const shownEvents = useMemo(() => {
    if (!domain) return []
    return events.flatMap((event) =>
      event.end < domain.minT || event.start > domain.maxT ? [] : [{ ...event, start: Math.max(event.start, domain.minT), end: Math.min(event.end, domain.maxT) }],
    )
  }, [events, domain])
  const summaryText = useMemo(() => {
    const summaries = series.flatMap((entry) => {
      const summary = summarizeSeries(entry)
      return summary ? [summary] : []
    })
    const formatPoint = (point: ChartPoint) => `${yFormat(point.y)} on ${formatChartTimestamp(point.t)}`
    return `${yLabel} chart data summary. ${summaries.map((entry) =>
      `${entry.label}: latest ${formatPoint(entry.latest)}, minimum ${formatPoint(entry.min)}, maximum ${formatPoint(entry.max)}, ${entry.count} points.`,
    ).join(' ')}`
  }, [series, yLabel, yFormat])
  const renderTooltip = useCallback(({ active, label }: TooltipContentProps) => {
    const row = typeof label === 'number' ? activeRows.get(label) : undefined
    const payload = row ? row.points.map(({ series: entry, point }) => (
      { graphicalItemId: entry.id, dataKey: entry.id, name: entry.label, color: entry.color, value: yFormat(point.y) }
    )) : []
    // The live region stays mounted so screen readers hear each new row, as with the Recharts default tooltip.
    return (
      <div role="status" aria-live="polite" className={details ? 'sr-only' : undefined}>
        {row ? <ChartTooltipContent active={active} label={formatChartTimestamp(row.t)} payload={payload} /> : null}
      </div>
    )
  }, [activeRows, details, yFormat])

  if (series.length === 0 || domain === null || data.length === 0) {
    return <p className="text-muted p-5">No chart data available.</p>
  }

  const { minT, maxT, minY, maxY } = domain
  const formatYTick = yTickFormat ?? yFormat
  const lineType = curve === 'step' ? 'stepAfter' : curve

  return (
    <ChartFrame series={series} data={data} activeRows={activeRows} details={details} yFormat={yFormat}
      interactiveLegend={interactiveLegend} focusedId={focusedId} onFocusSeries={setFocusedSeriesId}>
      <ChartContainer
        id={chartId}
        config={CHART_CONFIG}
        className="chart relative min-h-[220px] w-full min-w-0 aspect-auto overflow-hidden px-4 pt-4 pb-3 [&_svg]:block [&_svg]:size-full [&_svg]:touch-pan-y [&_svg]:overflow-hidden"
        style={{ height: height + CHART_VERTICAL_CHROME_PX * (scale - 1) }}
      >
        <RechartsLineChart
          data={data}
          margin={{ top: (shownEvents.length ? 40 : 18) * scale, right: (directLabels ? DIRECT_LABEL_WIDTH : 20) * scale, bottom: 16, left: 4 }}
          aria-label={`${yLabel} over time for ${series.map((entry) => entry.label).join(', ')}`}
          aria-describedby={summaryId}
        >
          <CartesianGrid vertical={false} strokeDasharray="0" />
          <XAxis
            dataKey="t"
            type="number"
            domain={[minT, maxT]}
            ticks={xTicks}
            tickLine={false}
            axisLine={false}
            tick={{ style: AXIS_TICK_STYLE }}
            minTickGap={28 * scale}
            height={30 * scale}
            tickFormatter={(value: number, index: number) => !xMonthTicks
              ? formatChartTimestamp(value, 'month-day')
              : formatChartTimestamp(value, index === 0 || new Date(value).getUTCMonth() === 0 ? 'month-year' : 'month')}
          />
          <YAxis
            type="number"
            width={52 * scale}
            label={{ value: yLabel, position: 'top', offset: 6 * scale, style: AXIS_TICK_STYLE, textAnchor: 'start' }}
            domain={[minY, maxY]}
            ticks={yTicks}
            reversed={yReverse}
            tickLine={false}
            axisLine={false}
            tick={{ style: AXIS_TICK_STYLE }}
            tickFormatter={(value) => formatYTick(Number(value))}
          />
          {shownEvents.map((event) => (
            <ReferenceArea
              key={`${event.label}-${event.start}`}
              x1={event.start}
              x2={event.end}
              fill="var(--focus)"
              fillOpacity={0.08}
              strokeOpacity={0}
              ifOverflow="hidden"
            />
          ))}
          {shownEvents.length ? <EventLabels events={shownEvents} /> : null}
          <RechartsTooltip isAnimationActive={false} trigger="hover" cursor={{ stroke: 'var(--line)' }} content={renderTooltip} />
          {details ? <ActiveRowListener /> : null}
          {gaps.map(({ key, series: entry }) => (
            <Line key={key} dataKey={key} opacity={focusedId && focusedId !== entry.id ? 0.18 : 1} stroke={entry.color} strokeWidth={1.5} strokeDasharray="4 4" connectNulls dot={false} activeDot={false} tooltipType="none" isAnimationActive={false} />
          ))}
          {meta.map(({ key, series: entry }) => (
            <Line
              key={key}
              dataKey={key}
              name={entry.label}
              type={lineType}
              stroke={entry.color}
              opacity={focusedId && focusedId !== entry.id ? 0.18 : 1}
              strokeWidth={2}
              strokeLinejoin="round"
              strokeLinecap="round"
              connectNulls
              dot={entry.points.length <= 36 && series.length <= 2 ? { r: 3.2, strokeWidth: 2 } : false}
              activeDot={{ r: 4, stroke: 'var(--surface)', strokeWidth: 2 }}
              isAnimationActive={false}
              label={directLabels && lastSegmentKey.get(entry.id) === key
                ? (props: { x?: number | string; y?: number | string; index?: number }) => {
                    const target = directLabels.get(entry.id)
                    if (!target || props.index !== target.index || typeof props.x !== 'number') return <g />
                    return (
                      <text x={props.x + 7} y={target.y(Number(props.y))} dy="0.32em" fill="var(--text)" fontSize="0.75rem" fontWeight={700}>
                        {entry.label}
                      </text>
                    )
                  }
                : undefined}
            />
          ))}
        </RechartsLineChart>
      </ChartContainer>
      {gaps.length > 0 ? <p className="px-4 pb-2 text-xs text-muted">Dashed lines span gaps of more than 21 days.</p> : null}
      <div id={summaryId} className="sr-only">
        {summaryText}
        {shownEvents.length ? ` Marked events: ${shownEvents.map((event) => `${event.label} from ${formatChartTimestamp(event.start)} to ${formatChartTimestamp(event.end)}`).join(', ')}.` : ''}
      </div>
    </ChartFrame>
  )
}

const OnActiveRow = createContext<((t: number) => void) | null>(null)

// Keep the plot as a stable child while scrubbing updates the readout.
function ChartFrame({ children, series, data, activeRows, details, yFormat, interactiveLegend, focusedId, onFocusSeries }:
  Pick<LineChartProps, 'series' | 'details' | 'interactiveLegend'> & {
    children: ReactNode
    data: ChartDatum[]
    activeRows: ReadonlyMap<number, ChartActiveRow>
    yFormat: (value: number) => string
    focusedId?: string
    onFocusSeries: (id?: string) => void
  }) {
  const [hoveredT, setHoveredT] = useState<number>()
  const selected = (hoveredT === undefined ? undefined : activeRows.get(hoveredT)) ?? latestRow(series, data[data.length - 1].t)
  const { t } = selected
  return (
    <div className="chart-shell">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 pt-3" role={interactiveLegend ? 'group' : undefined} aria-label={interactiveLegend ? 'Highlight a team' : undefined}>
        {interactiveLegend && <Button variant="ghost" size="tab" aria-pressed={!focusedId} onClick={() => onFocusSeries()}>All teams</Button>}
        {series.map(entry => {
          const point = selected.points.find(item => item.series === entry)?.point
          const label = <>
            <i className="inline-block h-[3px] w-[11px] shrink-0 rounded-full" style={{ background: entry.color }} aria-hidden="true" />
            {entry.label}
            {details && <strong className="inline-block w-[5ch] text-right text-text tabular-nums">{point ? yFormat(point.y) : '—'}</strong>}
          </>
          return interactiveLegend ? (
            <Button key={entry.id} variant="ghost" size="tab" aria-label={entry.label} aria-pressed={focusedId === entry.id} onClick={() => onFocusSeries(entry.id)} className={focusedId && focusedId !== entry.id ? 'opacity-45' : undefined}>
              {label}
            </Button>
          ) : <span className="inline-flex items-center gap-2 text-sm text-muted" key={entry.id}>{label}</span>
        })}
        {details && <time className="ml-auto w-28 text-right text-sm text-muted tabular-nums" dateTime={new Date(t).toISOString()}>{selected.mixedDays ? 'Latest' : formatChartTimestamp(t)}</time>}
      </div>
      <OnActiveRow.Provider value={setHoveredT}>{children}</OnActiveRow.Provider>
      {details && (
        <div className="min-w-0 px-4 pb-3" role="region" aria-label="Selected chart point details">
          {details(selected)}
        </div>
      )}
    </div>
  )
}

const EVENT_LABEL_CHAR_PX = 6.6
const EVENT_LABEL_GAP_PX = 6

/**
 * Names each event band above the plot. On a narrow chart neighbouring events
 * sit closer than their names are wide, so a name that would overlap the one
 * before it is left out. The band stays, and the summary still lists it.
 */
function EventLabels({ events }: { events: ChartEvent[] }) {
  const scale = useXAxisScale()
  const text = textScale()
  const plot = usePlotArea()
  if (!scale || !plot) return null
  return (
    <g aria-hidden="true">
      {placeEventLabels(events, scale, plot, text).map(({ key, x, label }) => (
        <text key={key} x={x} y={plot.y - 20 * text} textAnchor="middle" fill="var(--muted)" fontSize="0.75rem" fontWeight={600}>{label}</text>
      ))}
    </g>
  )
}

function placeEventLabels(events: ChartEvent[], scale: (value: number) => number | undefined, plot: { x: number; width: number }, text: number) {
  const placed: { key: string; x: number; label: string }[] = []
  let previousRight = -Infinity
  for (const event of [...events].sort((a, b) => a.start - b.start)) {
    const start = scale(event.start)
    const end = scale(event.end)
    if (start === undefined || end === undefined) continue
    const half = (event.label.length * EVENT_LABEL_CHAR_PX * text) / 2
    const x = Math.min(Math.max((start + end) / 2, plot.x + half), plot.x + plot.width - half)
    if (x - half < previousRight + EVENT_LABEL_GAP_PX) continue
    previousRight = x + half
    placed.push({ key: `${event.label}-${event.start}`, x, label: event.label })
  }
  return placed
}

/** Keeps the last row that hover, touch, or the arrow keys made active. */
function ActiveRowListener() {
  const onActive = useContext(OnActiveRow)
  const label = useActiveTooltipLabel()
  useEffect(() => {
    if (typeof label === 'number') onActive?.(label)
  }, [label, onActive])
  return null
}

function summarizeSeries(series: ChartSeries) {
  const points = series.points.filter(isValidChartPoint)
  if (points.length === 0) return null
  const latest = points[points.length - 1]
  const min = points.reduce((best, point) => point.y < best.y ? point : best, points[0])
  const max = points.reduce((best, point) => point.y > best.y ? point : best, points[0])
  return {
    id: series.id,
    label: series.label,
    latest,
    min,
    max,
    count: points.length,
  }
}

/** Each line's last point, for the readout before anything is hovered. */
function latestRow(series: ChartSeries[], t: number): ChartActiveRow {
  const points = series.flatMap((entry) => {
    const point = entry.points.findLast(isValidChartPoint)
    return point ? [{ series: entry, point }] : []
  })
  return { t, points, mixedDays: points.some(({ point }) => dayOf(point.t) !== dayOf(t)) }
}

/** A gap longer than SEGMENT_GAP_MS starts a new segment, and a dashed connector spans it. */
function buildChartData(series: ChartSeries[]) {
  const dataByTime = new Map<number, ChartDatum>()
  const activeRows = new Map<number, ChartActiveRow>()
  const meta: SeriesMeta[] = []
  const gaps: SeriesMeta[] = []

  series.forEach((entry, index) => {
    const lastByTime = new Map<number, ChartPoint>()
    let segment = 0
    let previousPoint: ChartPoint | undefined
    for (const point of entry.points) {
      if (!isValidChartPoint(point)) continue
      lastByTime.set(point.t, point)
      if (previousPoint && point.t - previousPoint.t > SEGMENT_GAP_MS) {
        const gapKey = `gap${index}_${segment}`
        gaps.push({ key: gapKey, series: entry })
        const previousDatum: ChartDatum = dataByTime.get(previousPoint.t) ?? { t: previousPoint.t }
        previousDatum[gapKey] = previousPoint.y
        const nextDatum: ChartDatum = dataByTime.get(point.t) ?? { t: point.t }
        nextDatum[gapKey] = point.y
        dataByTime.set(point.t, nextDatum)
        segment += 1
      }
      previousPoint = point
      const key = `series${index}_${segment}`
      if (meta.at(-1)?.key !== key) meta.push({ key, series: entry })
      const datum: ChartDatum = dataByTime.get(point.t) ?? { t: point.t }
      datum[key] = point.y
      dataByTime.set(point.t, datum)
    }
    for (const [t, point] of lastByTime) {
      let row = activeRows.get(t)
      if (!row) {
        row = { t, points: [] }
        activeRows.set(t, row)
      }
      row.points.push({ series: entry, point })
    }
  })

  // Points of one day can sit minutes apart so that each shows. A row is named
  // by its day, so it also lists the lines whose point that day is at another minute.
  const byDay = new Map<number, ChartActiveRow[]>()
  for (const row of [...activeRows.values()].sort((left, right) => left.t - right.t)) {
    byDay.set(dayOf(row.t), [...(byDay.get(dayOf(row.t)) ?? []), row])
  }
  for (const rows of byDay.values()) {
    if (rows.length < 2) continue
    const recorded = rows.map((row) => ({ t: row.t, points: row.points }))
    for (const row of rows) {
      row.points = series.flatMap((entry) => {
        const days = recorded.flatMap(({ t, points }) => points.filter((item) => item.series === entry).map((item) => ({ t, item })))
        const shown = days.findLast(({ t }) => t <= row.t) ?? days[0]
        return shown ? [shown.item] : []
      })
    }
  }

  return {
    data: [...dataByTime.values()].sort((left, right) => left.t - right.t),
    meta,
    gaps,
    activeRows,
  }
}

/**
 * Where each series' end label goes: the data index of its last point, and a
 * pixel nudge so labels whose lines end close together do not overlap. The
 * nudge is worked out in value space, because Recharts only reveals pixel
 * positions one label at a time.
 */
function directLabelPositions(
  series: ChartSeries[],
  times: number[],
  { minY, maxY, plotHeight, minGap, reversed }: { minY: number; maxY: number; plotHeight: number; minGap: number; reversed: boolean },
) {
  const pxPerUnit = plotHeight / Math.max(1, maxY - minY)
  const ends = series.flatMap((entry) => {
    const last = entry.points.filter(isValidChartPoint).at(-1)
    if (!last) return []
    const naturalPx = (reversed ? last.y - minY : maxY - last.y) * pxPerUnit
    return [{ id: entry.id, index: times.indexOf(last.t), naturalPx, labelPx: naturalPx }]
  }).sort((left, right) => left.naturalPx - right.naturalPx)

  ends.forEach((end, position) => {
    const previous = ends[position - 1]
    if (previous && end.labelPx - previous.labelPx < minGap) end.labelPx = previous.labelPx + minGap
  })

  return new Map(ends.map((end) => [end.id, {
    index: end.index,
    y: (lineEndY: number) => lineEndY + (end.labelPx - end.naturalPx),
  }]))
}

function niceTicks(min: number, max: number, count: number) {
  if (max <= min) return [min]
  const span = max - min
  const step = niceStep(span / count)
  const start = Math.ceil(min / step) * step
  const ticks: number[] = []
  for (let value = start; value <= max; value += step) ticks.push(value)
  return ticks
}

function niceStep(rough: number) {
  const pow = Math.pow(10, Math.floor(Math.log10(rough)))
  const norm = rough / pow
  const nice = norm < 1.5 ? 1 : norm < 3 ? 2 : norm < 7 ? 5 : 10
  return nice * pow
}

function timeTicks(min: number, max: number, count: number) {
  if (max <= min) return [min]
  const step = (max - min) / (count - 1)
  return Array.from({ length: count }, (_, index) => min + step * index)
}
