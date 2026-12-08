import type { PublishedCohortMeta } from '../../domains/champions/published'

export function formatPct(value: number | null, digits = 1): string {
  if (value === null || !Number.isFinite(value)) return '—'
  return `${(value * 100).toFixed(digits)}%`
}

export function formatSignedPp(value: number | null, digits = 1): string {
  if (value === null || !Number.isFinite(value)) return '—'
  const pp = value * 100
  return `${pp >= 0 ? '+' : ''}${pp.toFixed(digits)} pp`
}

/** Signed percentage-point interval, e.g. "+1.2 to +6.3 pp". */
export function formatSignedPpInterval(interval: [number, number] | null, digits = 1): string {
  if (!interval) return '—'
  const signed = (v: number) => {
    const pp = v * 100
    return `${pp >= 0 ? '+' : ''}${pp.toFixed(digits)}`
  }
  return `${signed(interval[0])} to ${signed(interval[1])} pp`
}

export function formatPp(value: number | null, digits = 1): string {
  if (value === null || !Number.isFinite(value)) return '—'
  return `${(value * 100).toFixed(digits)} pp`
}

export function formatInterval(ci: [number, number] | null, digits = 1): string {
  if (!ci) return '—'
  return `${(ci[0] * 100).toFixed(digits)}–${(ci[1] * 100).toFixed(digits)}%`
}

export function formatInt(value: number): string {
  return value.toLocaleString('en-US')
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

export function winTone(ci: [number, number] | null): 'up' | 'down' | 'neutral' {
  if (!ci) return 'neutral'
  if (ci[0] > 0.5) return 'up'
  if (ci[1] < 0.5) return 'down'
  return 'neutral'
}

export function associationTone(value: number | null): 'up' | 'down' | 'neutral' {
  if (value === null || !Number.isFinite(value)) return 'neutral'
  if (value >= 0.015) return 'up'
  if (value <= -0.015) return 'down'
  return 'neutral'
}
