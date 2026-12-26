import type { PublishedCohortMeta } from '../../domains/champions/published'

export function formatPct(value: number | null, digits = 1): string {
  if (value === null || !Number.isFinite(value)) return '—'
  return `${(value * 100).toFixed(digits)}%`
}

/** A share of games. One that happened but rounds to nothing reads "<0.1%", not zero. */
export function formatShare(value: number | null, digits = 1): string {
  const least = 10 ** -(digits + 2)
  return value !== null && value > 0 && value < least ? `<${formatPct(least, digits)}` : formatPct(value, digits)
}

/** A value that rounds to zero carries no sign. */
function signedPoints(value: number, digits: number): string {
  const text = Math.abs(value * 100).toFixed(digits)
  return Number(text) === 0 ? text : (value > 0 ? '+' : '−') + text
}

export function formatSignedPp(value: number | null, digits = 1): string {
  if (value === null || !Number.isFinite(value)) return '—'
  return `${signedPoints(value, digits)} pp`
}

/** Signed percentage-point interval, e.g. "+1.2 to +6.3 pp". */
export function formatSignedPpInterval(interval: [number, number] | null, digits = 1): string {
  if (!interval) return '—'
  return `${signedPoints(interval[0], digits)} to ${signedPoints(interval[1], digits)} pp`
}

export function formatPp(value: number | null, digits = 1): string {
  if (value === null || !Number.isFinite(value)) return '—'
  return `${(value * 100).toFixed(digits)} pp`
}

/** Unsigned percentage-point range, e.g. "1.2–6.3 pp". */
export function formatPpRange(interval: [number, number] | null, digits = 1): string {
  if (!interval) return '—'
  return `${(interval[0] * 100).toFixed(digits)}–${(interval[1] * 100).toFixed(digits)} pp`
}

export function formatInterval(ci: [number, number] | null, digits = 1): string {
  if (!ci) return '—'
  return `${(ci[0] * 100).toFixed(digits)}–${(ci[1] * 100).toFixed(digits)}%`
}

export function formatInt(value: number): string {
  return value.toLocaleString('en-US')
}

/** A count with its noun: "1 game", "2,310 games". */
export function formatCount(value: number, noun: string): string {
  return `${formatInt(value)} ${noun}${value === 1 ? '' : 's'}`
}

export function formatDateRange(window: PublishedCohortMeta['window']): string {
  const fmt = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
  const start = Date.parse(window.start)
  const end = Date.parse(window.end)
  if (!Number.isFinite(start) || !Number.isFinite(end)) return `${window.start} to ${window.end}`
  const startText = fmt.format(start)
  const endText = fmt.format(end)
  return startText === endText ? `${startText} UTC` : `${startText} – ${endText} UTC`
}

/** The zoomed win-rate axis every champion bar shares. */
export const RATE_AXIS = { min: 0.35, max: 0.65 } as const
