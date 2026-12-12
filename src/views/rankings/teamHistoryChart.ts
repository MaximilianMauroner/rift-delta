import { groupBy } from '../../shared/groupBy'
import type { PublicTeamHistoryAttributionKey } from '../../domains/rankings/types'
import type { PublicTournamentMovementIndexEntry, TeamHistorySeries } from '../../domains/rankings/types'
import type { ChartEvent } from '../../components/LineChart'
import { SEGMENT_GAP_MS, finiteNumber, isMatchChartPointDetail, roundOne, type ChartAttributionEntry, type ChartModelDetail, type ChartPoint, type ChartPointDetail } from '../../shared/chartPoints'
import { groupEntriesByDate } from '../../domains/rankings/read'
import { POWER_COMPONENT_LABELS } from '../../domains/rankings/read'

type TeamHistoryPoint = TeamHistorySeries['points'][number]

/** The international events worth marking on a season chart. */
const MARKED_EVENTS: Partial<Record<PublicTournamentMovementIndexEntry['family'], string>> = {
  'first-stand': 'First Stand',
  msi: 'MSI',
  worlds: 'Worlds',
}

/** First Stand, MSI and Worlds as chart spans, from their first day to the later of their last scheduled and last played day. */
export function internationalChartEvents(entries: readonly PublicTournamentMovementIndexEntry[]): ChartEvent[] {
  return entries.flatMap((entry) => {
    const label = MARKED_EVENTS[entry.family]
    if (!label) return []
    const start = Date.parse(`${entry.startDate}T00:00:00Z`)
    const last = entry.scheduledEndDate && entry.scheduledEndDate > entry.boundaryDate ? entry.scheduledEndDate : entry.boundaryDate
    const end = Date.parse(`${last}T23:59:59Z`)
    return Number.isFinite(start) && Number.isFinite(end) && end > start ? [{ label, start, end }] : []
  })
}
type TeamHistoryContext = NonNullable<TeamHistoryPoint[3]>
type TeamHistoryModelContext = NonNullable<TeamHistoryContext['model']>

const ATTRIBUTION_LABELS: Record<PublicTeamHistoryAttributionKey, Pick<ChartAttributionEntry, 'key' | 'label'>> = {
  s: { key: 'stable', label: POWER_COMPONENT_LABELS.stable },
  l: { key: 'league', label: POWER_COMPONENT_LABELS.league },
  p: { key: 'placement', label: 'Placement' },
  f: { key: 'form', label: POWER_COMPONENT_LABELS.form },
  r: { key: 'roster', label: POWER_COMPONENT_LABELS.roster },
  u: { key: 'uncertainty', label: 'Confidence' },
}
const COMPONENT_LABELS: Pick<ChartAttributionEntry, 'key' | 'label'>[] = [
  { key: 'league', label: POWER_COMPONENT_LABELS.league },
  { key: 'stable', label: POWER_COMPONENT_LABELS.stable },
  { key: 'roster', label: POWER_COMPONENT_LABELS.roster },
  { key: 'form', label: POWER_COMPONENT_LABELS.form },
  { key: 'context', label: POWER_COMPONENT_LABELS.context },
]

export function chartPointFromHistoryPoint(point: TeamHistoryPoint): ChartPoint {
  return {
    t: Date.parse(point[0]),
    y: point[1],
    detail: chartPointDetailFromHistoryPoint(point),
  }
}

export function chartPointDetailFromHistoryPoint(point: TeamHistoryPoint): ChartPointDetail | undefined {
  const context = point[3]
  if (!context) return undefined
  const model = chartModelDetailFromHistoryPoint(context.model, context.result)
  return {
    kind: context.kind ?? 'match',
    event: context.event,
    opponent: context.opponent,
    result: context.result,
    wins: context.wins,
    losses: context.losses,
    games: context.games,
    bestOf: context.bestOf,
    delta: context.delta,
    ...(model ? { model } : {}),
    sourceProvider: context.sourceProvider,
  }
}

type TeamPowerHistory = Pick<TeamHistorySeries, 'points' | 'currentStanding'>

export function teamPowerPoints(series: TeamHistorySeries, tournament: boolean): ChartPoint[] {
  return tournament ? tournamentChartPoints(series.points, 'rating') : dailyChartPointsFromHistory(series)
}

/** Summarize nearby observations for the row, preserving each run's endpoints and breaks. */
export function powerWaveSegments(points: ChartPoint[]) {
  const segments: ChartPoint[][] = []
  for (const point of points) {
    const last = segments.at(-1)?.at(-1)
    if (!last || point.t - last.t > SEGMENT_GAP_MS) segments.push([point])
    else segments.at(-1)!.push(point)
  }
  if (points.length <= 12) return segments
  const start = points[0].t
  const width = (points.at(-1)!.t - start) / 10
  return segments.map(segment => {
    if (segment.length <= 2) return segment
    const windows = groupBy(segment.slice(1, -1), point => Math.floor((point.t - start) / width))
    const averages = [...windows.values()].map(group => ({
      t: group.reduce((sum, point) => sum + point.t, 0) / group.length,
      y: group.reduce((sum, point) => sum + point.y, 0) / group.length,
    }))
    return [segment[0], ...averages, segment.at(-1)!]
  })
}

/** Power at the close of each match day, ending on the published current standing that the board and team header show. */
export function dailyChartPointsFromHistory(series: TeamPowerHistory): ChartPoint[] {
  const daily = dailyHistoryGroups(series.points).map((group) => ({
    t: Date.parse(group.date),
    y: group.points.at(-1)![1],
    detail: chartPointDetailFromHistoryGroup(group.points),
  }))
  return withVisibleDeltas(endOnCurrentStanding(daily, series.currentStanding, 'rating'))
}

export function withVisibleDeltas(points: ChartPoint[]): ChartPoint[] {
  let previous: ChartPoint | undefined
  return points.map((point) => {
    const previousPoint = previous
    const visibleDelta = previousPoint ? roundOne(point.y - previousPoint.y) : undefined
    previous = point
    if (typeof visibleDelta !== 'number') return point
    return {
      ...point,
      detail: detailWithVisibleDelta(point.detail, previousPoint?.detail, visibleDelta),
    }
  })
}

/** Use the published rank at each recorded day, independent of loaded team shards, ending on the current rank. */
export function deriveDailyRankSeries(history: Record<string, TeamPowerHistory>) {
  return new Map(Object.entries(history).map(([key, series]) => {
    const points = dailyHistoryGroups(series.points).flatMap((group) => {
      const latest = group.points.at(-1)!
      if (!Number.isInteger(latest[2]) || latest[2] < 1) return []
      return [{
        t: Date.parse(group.date),
        y: latest[2],
        detail: chartPointDetailFromHistoryGroup(group.points),
      }]
    })
    return [key, withRankVisibleDeltas(endOnCurrentStanding(points, series.currentStanding, 'rank'))]
  }))
}

/**
 * Match points stop at the last match, but the published standing can move
 * after it (for example its context edge) and is dated through the scope's
 * last result. Close the line there so the chart ends on the header value.
 */
function endOnCurrentStanding(points: ChartPoint[], standing: TeamHistorySeries['currentStanding'], metric: 'rating' | 'rank'): ChartPoint[] {
  const last = points.at(-1)
  if (!last) return points
  const y = metric === 'rating' ? standing.rating : standing.rank
  const date = Date.parse(standing.asOf.slice(0, 10))
  if ((metric === 'rank' && y < 1) || !Number.isFinite(date) || date < last.t) return points
  if (date === last.t && y === last.y) return points
  const components = metric === 'rating' ? chartComponentsFromHistoryPoint(standing.model?.c) : undefined
  return [...points, {
    // A same-day standing sits one minute after the day's last match, as tournament boundaries do.
    t: Math.max(date, last.t + 60_000),
    y,
    detail: { kind: 'current-standing', ...(components ? { model: { components } } : {}) },
  }]
}

function dailyHistoryGroups(points: TeamHistoryPoint[]) {
  return groupEntriesByDate(
    points.filter((point) => Number.isFinite(point[1])),
    (point) => point[0],
  ).map(({ date, entries }) => ({ date, points: entries }))
}

function chartPointDetailFromHistoryGroup(points: TeamHistoryPoint[]): ChartPointDetail | undefined {
  const details = points
    .map((point) => chartPointDetailFromHistoryPoint(point))
    .filter((detail): detail is ChartPointDetail => Boolean(detail))
  const latest = details.at(-1)
  if (!latest) return undefined
  if (details.length <= 1) return latest

  const matchDetails = details.filter(isMatchChartPointDetail)
  const matchCount = matchDetails.length
  const ledgerDelta = roundOne(matchDetails.reduce((total, detail) => total + (finiteNumber(detail.delta) ?? 0), 0))
  const model = aggregateChartModelDetails(details)
  return {
    ...latest,
    delta: matchCount > 1 ? ledgerDelta : latest.delta,
    dayMatchCount: matchCount,
    dayMatches: details,
    ...(model ? { model } : {}),
  }
}

function chartModelDetailFromHistoryPoint(
  model: TeamHistoryContext['model'],
  result?: 'W' | 'L' | 'T',
): ChartModelDetail | undefined {
  if (!model) return undefined
  const attribution = model.a
    ?.map(([key, value]) => {
      const label = ATTRIBUTION_LABELS[key]
      return label && Number.isFinite(value) ? { ...label, value } : undefined
    })
    .filter((entry): entry is ChartAttributionEntry => Boolean(entry))
  const residual = typeof model.r === 'number'
    ? model.r
    : typeof model.e === 'number'
      ? residualFromExpected(model.e, result)
      : undefined
  const detail: ChartModelDetail = {
    expectedWinProbability: model.e,
    residual,
    evidence: model.v,
    strengthSignal: model.s,
    components: chartComponentsFromHistoryPoint(model.c),
    ...(attribution?.length ? { attribution } : {}),
  }
  return omitUndefined(detail)
}

function chartComponentsFromHistoryPoint(components: TeamHistoryModelContext['c']): ChartAttributionEntry[] | undefined {
  if (!components) return undefined
  const entries = components
    .map((value, index) => {
      const label = COMPONENT_LABELS[index]
      return label && Number.isFinite(value) ? { ...label, value } : undefined
    })
    .filter((entry): entry is ChartAttributionEntry => Boolean(entry))
  return entries.length > 0 ? entries : undefined
}

function residualFromExpected(expected: number, result?: 'W' | 'L' | 'T') {
  if (!Number.isFinite(expected) || !result) return undefined
  const observed = result === 'W' ? 1 : result === 'T' ? 0.5 : 0
  return roundOptional(observed - expected, 3)
}

function aggregateChartModelDetails(details: ChartPointDetail[]): ChartModelDetail | undefined {
  const models = details.map((detail) => detail.model).filter((model): model is ChartModelDetail => Boolean(model))
  if (models.length === 0) return undefined
  const matchExpected = details
    .filter(isMatchChartPointDetail)
    .map((detail) => detail.model?.expectedWinProbability)
    .filter((value): value is number => typeof value === 'number' && Number.isFinite(value))

  const attributionByKey = new Map<ChartAttributionEntry['key'], ChartAttributionEntry>()
  for (const model of models) {
    for (const entry of model.attribution ?? []) {
      const current = attributionByKey.get(entry.key)
      attributionByKey.set(entry.key, {
        ...entry,
        value: roundOne((current?.value ?? 0) + entry.value),
      })
    }
  }
  const attribution = [...attributionByKey.values()].filter((entry) => Math.abs(entry.value) >= 0.05)
  const detail: ChartModelDetail = {
    residual: roundOptional(sumModel(models, 'residual'), 3),
    evidence: roundOptional(sumModel(models, 'evidence'), 1),
    strengthSignal: roundOptional(sumModel(models, 'strengthSignal'), 2),
    components: models.at(-1)?.components,
    expectedWinProbability: matchExpected.length === 1 ? matchExpected[0] : undefined,
    ...(attribution.length > 0 ? { attribution } : {}),
  }
  return omitUndefined(detail)
}

function sumModel(models: ChartModelDetail[], key: keyof ChartModelDetail) {
  let total = 0
  let seen = false
  for (const model of models) {
    const value = finiteNumber(model[key])
    if (typeof value !== 'number') continue
    total += value
    seen = true
  }
  return seen ? total : undefined
}

function withRankVisibleDeltas(points: ChartPoint[]): ChartPoint[] {
  let previous: ChartPoint | undefined
  return points.map((point) => {
    const previousPoint = previous
    const visibleDelta = previousPoint ? roundOne(point.y - previousPoint.y) : undefined
    previous = point
    if (typeof visibleDelta !== 'number') return point
    if (point.detail) {
      return { ...point, detail: { ...detailWithVisibleDelta(point.detail, previousPoint?.detail, visibleDelta), visibleDeltaUnit: 'rank' } }
    }
    return visibleDelta === 0 ? point : { ...point, detail: { passive: true, visibleDelta, visibleDeltaUnit: 'rank' } }
  })
}

function detailWithVisibleDelta(
  detail: ChartPointDetail | undefined,
  previousDetail: ChartPointDetail | undefined,
  visibleDelta: number,
): ChartPointDetail {
  const componentAttribution = componentAttributionFrom(previousDetail?.model?.components, detail?.model?.components)
  return {
    ...(detail ?? {}),
    visibleDelta,
    ...(componentAttribution ? {
      model: {
        ...(detail?.model ?? {}),
        componentAttribution,
      },
    } : {}),
  }
}

function componentAttributionFrom(
  previous: ChartAttributionEntry[] | undefined,
  current: ChartAttributionEntry[] | undefined,
) {
  if (!previous || !current) return undefined
  const previousByKey = new Map(previous.map((entry) => [entry.key, entry.value]))
  const attribution = current
    .map((entry): ChartAttributionEntry | undefined => {
      const previousValue = previousByKey.get(entry.key)
      if (typeof previousValue !== 'number') return undefined
      const value = roundOne(entry.value - previousValue)
      return Math.abs(value) >= 0.05 ? { ...entry, value } : undefined
    })
    .filter((entry): entry is ChartAttributionEntry => Boolean(entry))
  return attribution.length > 0 ? attribution : undefined
}

function roundOptional(value: number | undefined, decimals: number) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  const factor = 10 ** decimals
  const rounded = Math.round(value * factor) / factor
  const normalized = Object.is(rounded, -0) ? 0 : rounded
  return Math.abs(normalized) < 0.05 ? undefined : normalized
}

function omitUndefined<T extends Record<string, unknown>>(value: T): T | undefined {
  const entries = Object.entries(value).filter(([, entry]) => entry !== undefined)
  return entries.length > 0 ? Object.fromEntries(entries) as T : undefined
}

export function tournamentChartPoints(
  points: TeamHistoryPoint[],
  metric: 'rating' | 'rank',
): ChartPoint[] {
  const offsetsByDate = new Map<string, number>()
  return withVisibleDeltas(points.map((point) => {
    const offset = offsetsByDate.get(point[0]) ?? 0
    offsetsByDate.set(point[0], offset + 1)
    return {
      t: Date.parse(point[0]) + offset * 60_000,
      y: metric === 'rank' ? point[2] : point[1],
      detail: { ...chartPointDetailFromHistoryPoint(point), visibleDeltaUnit: metric === 'rank' ? 'rank' as const : 'power' as const },
    }
  }))
}
