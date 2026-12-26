import type { ChampionScalingEntry } from '../../domains/game-state/artifacts'

/** Chart series: ink for the first, grey for the second. Blue and red are kept for a side of a result.
 * The values are CSS variables from src/styles/base.css; SVG attributes resolve them. */
export const VIZ = {
  primary: 'var(--series-1)',
  secondary: 'var(--series-2)',
} as const

export const MODEL_LABELS: Record<string, string> = {
  lightgbm: 'Gradient-boosted trees',
  logistic: 'Regularized logistic',
  'gold-baseline': 'Gold difference only',
}

export function modelLabel(family: string): string {
  return MODEL_LABELS[family] ?? family
}

const RIOT_NAME_LABELS: Record<string, string> = {
  Belveth: "Bel'Veth",
  Chogath: "Cho'Gath",
  DrMundo: 'Dr. Mundo',
  FiddleSticks: 'Fiddlesticks',
  JarvanIV: 'Jarvan IV',
  Kaisa: "Kai'Sa",
  Khazix: "Kha'Zix",
  KogMaw: "Kog'Maw",
  KSante: "K'Sante",
  Leblanc: 'LeBlanc',
  MonkeyKing: 'Wukong',
  Nunu: 'Nunu & Willump',
  RekSai: "Rek'Sai",
  Renata: 'Renata Glasc',
  Velkoz: "Vel'Koz",
}

/** Display name for a Riot match-v5 championName such as `LeeSin` or `MonkeyKing`. */
export function championLabel(riotName: string): string {
  return RIOT_NAME_LABELS[riotName] ?? riotName.replace(/([a-z])([A-Z])/g, '$1 $2')
}

export function percent(value: number, digits = 1): string {
  return `${(value * 100).toFixed(digits)}%`
}

/** A share. One above zero that rounds to nothing reads "<0.1%" or "<1%", not zero. */
export function share(value: number, digits = 1): string {
  const least = 10 ** -(digits + 2)
  return value > 0 && value < least ? `<${percent(least, digits)}` : percent(value, digits)
}

/** Signed percentage points, e.g. +2.4 pp. */
export function points(value: number, digits = 1): string {
  const rounded = (value * 100).toFixed(digits)
  const signed = Number(rounded) > 0 ? `+${rounded}` : Number(rounded) === 0 ? (0).toFixed(digits) : rounded
  return `${signed.replace('-', '−')} pp`
}

export function interval(low: number, high: number, digits = 1): string {
  return `${points(low, digits).replace(' pp', '')} to ${points(high, digits)}`
}

export function decimal(value: number, digits = 3): string {
  return value.toFixed(digits).replace('-', '−')
}

/** Evenly spaced ticks on a round step that cover [low, high] with at most `most` intervals. */
export function niceTicks(low: number, high: number, most = 5): number[] {
  const raw = (high - low) / most
  const magnitude = 10 ** Math.floor(Math.log10(raw))
  const step = [1, 2, 5, 10].map((factor) => factor * magnitude).find((candidate) => candidate >= raw) ?? raw
  const ticks: number[] = []
  for (let tick = Math.floor(low / step) * step; tick < high + step / 2; tick += step) ticks.push(Number(tick.toPrecision(12)))
  return ticks
}

export function count(value: number): string {
  return value.toLocaleString('en-US')
}

/** A count with its noun: "1 game", "2,310 games". */
export function counted(value: number, one: string, many = one + 's'): string {
  return `${count(value)} ${value === 1 ? one : many}`
}

/** Pixels for `rem` at the reader's own text size: chart axes take numbers, and their labels grow with the text. */
export function remPx(rem: number): number {
  // Tests render these charts without a browser.
  if (typeof document === 'undefined') return rem * 16
  return rem * parseFloat(getComputedStyle(document.documentElement).fontSize)
}

const DATE_FORMAT = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })

export function dateSpan(first: number | null, last: number | null): string {
  if (first === null || last === null) return 'unknown dates'
  return DATE_FORMAT.formatRange(new Date(first), new Date(last))
}

export function formatDate(iso: string): string {
  return DATE_FORMAT.format(new Date(iso))
}

export function sentence(text: string): string {
  const trimmed = text.trim()
  return `${trimmed.charAt(0).toUpperCase()}${trimmed.slice(1)}${trimmed.endsWith('.') ? '' : '.'}`
}

/** The win chances every roster curve is drawn on: 37.5% to 62.5%, wider when a curve or the game state needs it. */
export function miniScale(entries: ChampionScalingEntry[]): [number, number] {
  return entries.reduce<[number, number]>(([low, high], entry) => entry.curve.reduce<[number, number]>(([a, b], p) =>
    p.minute <= 35 ? [Math.min(a, p.p), Math.max(b, p.p)] : [a, b], [low, high]), [.375, .625])
}
