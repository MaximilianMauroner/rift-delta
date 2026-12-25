import { formatEventName } from './display.ts'

export type ChartAttributionEntry = {
  key: 'stable' | 'league' | 'placement' | 'form' | 'roster' | 'uncertainty' | 'context'
  label: string
  value: number
}

export type ChartModelDetail = {
  expectedWinProbability?: number
  residual?: number
  evidence?: number
  strengthSignal?: number
  attribution?: ChartAttributionEntry[]
  components?: ChartAttributionEntry[]
  componentAttribution?: ChartAttributionEntry[]
}

export type ChartPointDetail = {
  kind?: 'match' | 'tournament-start' | 'tournament-end' | 'tournament-today' | 'tournament-latest-data' | 'current-standing'
  event?: string
  opponent?: string
  result?: 'W' | 'L' | 'T'
  wins?: number
  losses?: number
  games?: number
  bestOf?: number
  delta?: number
  visibleDelta?: number
  visibleDeltaUnit?: 'power' | 'rank'
  passive?: boolean
  dayMatchCount?: number
  dayMatches?: ChartPointDetail[]
  model?: ChartModelDetail
  sourceProvider?: string
}

export type ChartPoint = {
  t: number
  y: number
  detail?: ChartPointDetail
}

type Coordinates = Pick<ChartPoint, 't' | 'y'>
export const SEGMENT_GAP_MS = 21 * 86_400_000

export function chartDomain(series: readonly { points: readonly Coordinates[] }[], yDomain?: { min: number; max: number }) {
  let minT = Infinity
  let maxT = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  for (const entry of series) {
    for (const point of entry.points) {
      if (!isValidChartPoint(point)) continue
      if (point.t < minT) minT = point.t
      if (point.t > maxT) maxT = point.t
      if (point.y < minY) minY = point.y
      if (point.y > maxY) maxY = point.y
    }
  }
  if (!Number.isFinite(minT) || !Number.isFinite(minY)) return null
  if (yDomain && Number.isFinite(yDomain.min) && Number.isFinite(yDomain.max)) {
    return { minT, maxT, minY: yDomain.min, maxY: yDomain.max }
  }
  const padY = Math.max(8, (maxY - minY) * 0.08)
  return { minT, maxT, minY: minY - padY, maxY: maxY + padY }
}

export function isValidChartPoint(point: Coordinates) {
  return Number.isFinite(point.t) && Number.isFinite(point.y)
}

export function isChartPointDetail(value: unknown): value is ChartPointDetail {
  return Boolean(value && typeof value === 'object')
}

export function formatChartInfluence(detail?: ChartPointDetail) {
  if (!detail) return undefined

  if (detail.dayMatchCount && detail.dayMatchCount > 1) {
    const parts = [
      `Day close · ${detail.dayMatchCount} matches`,
      typeof detail.delta === 'number' && Number.isFinite(detail.delta) ? `match impact ${formatSignedDelta(detail.delta)} Power` : undefined,
    ].filter((part): part is string => Boolean(part))
    return parts.join(' · ')
  }

  if (detail.passive) return 'Passive rank movement'
  if (detail.kind === 'current-standing') return `Current ${detail.visibleDeltaUnit === 'rank' ? 'rank' : 'Power'}, as the rankings show it`
  if (detail.kind && isTournamentBoundaryKind(detail.kind)) return detail.event ? formatEventName(detail.event) : tournamentBoundaryKindLabel(detail.kind)
  const result = formatResult(detail)
  const parts = [
    detail.opponent ? [result, `vs ${detail.opponent}`].filter(Boolean).join(' ') : result,
    detail.event ? formatEventName(detail.event) : undefined,
    typeof detail.delta === 'number' && Number.isFinite(detail.delta) ? `match impact ${formatSignedDelta(detail.delta)} Power` : undefined,
  ].filter((part): part is string => Boolean(part))

  return parts.length > 0 ? parts.join(' · ') : undefined
}

export function isMatchChartPointDetail(detail: ChartPointDetail) {
  return detail.kind === undefined || detail.kind === 'match'
}

function isTournamentBoundaryKind(kind: NonNullable<ChartPointDetail['kind']>) {
  return kind === 'tournament-start'
    || kind === 'tournament-end'
    || kind === 'tournament-today'
    || kind === 'tournament-latest-data'
}

function tournamentBoundaryKindLabel(kind: NonNullable<ChartPointDetail['kind']>) {
  if (kind === 'tournament-start') return 'Tournament start'
  if (kind === 'tournament-end') return 'Tournament final'
  if (kind === 'tournament-today') return 'Tournament today boundary'
  return 'Tournament latest-data boundary'
}

export function formatSignedDelta(value: number) {
  const rounded = Math.round(value)
  if (rounded === 0) return '0'
  return rounded > 0 ? `+${rounded}` : `−${-rounded}`
}

export function formatPreciseSignedDelta(value: number, decimals = 1) {
  const factor = 10 ** decimals
  const rounded = Math.round(value * factor) / factor
  if (Object.is(rounded, -0) || rounded === 0) return '0'
  return rounded > 0 ? `+${rounded}` : `−${-rounded}`
}

export function formatProbability(value: number) {
  if (!Number.isFinite(value)) return undefined
  return `${Math.round(value * 100)}%`
}

export function formatChartAttribution(entry: ChartAttributionEntry) {
  return `${entry.label} ${formatPreciseSignedDelta(entry.value)}`
}

export type PowerChange = {
  /** Change since the previous chart point. */
  total: number
  /** Recorded impact of the point's series, or of all series that day. */
  match?: number
  /** Everything else since the previous point, such as form decay or a standing adjustment. */
  other: number
}

/**
 * Splits a point's Power change so that `match + other === total`. The match
 * impact is the one per-series value that match lists, region rows and charts
 * all show; it always has the sign of the result, while the total may not.
 */
export function powerChangeFor(detail?: ChartPointDetail): PowerChange | undefined {
  if (!detail || detail.visibleDeltaUnit === 'rank') return undefined
  const total = finiteNumber(detail.visibleDelta)
  if (typeof total !== 'number') return undefined
  const match = matchImpactFor(detail)
  return { total, ...(typeof match === 'number' ? { match } : {}), other: roundOne(total - (match ?? 0)) }
}

export function matchImpactFor(detail?: ChartPointDetail) {
  if (!detail) return undefined
  const matches = (detail.dayMatches ?? [detail]).filter(isMatchChartPointDetail)
  const impacts = matches.map((match) => finiteNumber(match.delta)).filter((delta): delta is number => typeof delta === 'number')
  return impacts.length > 0 ? roundOne(impacts.reduce((total, delta) => total + delta, 0)) : undefined
}

export function finiteNumber(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export function roundOne(value: number) {
  const rounded = Math.round(value * 10) / 10
  return Object.is(rounded, -0) ? 0 : rounded
}

function formatResult(detail: ChartPointDetail) {
  const score = typeof detail.wins === 'number' && typeof detail.losses === 'number'
    ? `${detail.wins}-${detail.losses}`
    : undefined
  return [detail.result, score].filter(Boolean).join(' ') || undefined
}
