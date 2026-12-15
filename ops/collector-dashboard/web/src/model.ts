export type Level = 'ok' | 'warn' | 'bad' | 'unknown'
export type Period = '1h' | '24h' | 'all'
export type Collector = {
  platform: string
  routingHost: string
  level: Level
  reasons: string[]
  unit: string
  status: string
  stopReason?: string
  keyCurrent: boolean
  games: number
  accounts: number
  seedsEnrolled: number
  forwardShare: number | null
  lobbyRankShare: number | null
  requests: number
  rateLimited: number
  rates: { requestsPerMinute: number; budgetShare: number; rateLimited: number; windowMinutes: number } | null
  seeds: number
  seedCap: number
  pending: number
  nextCheck: string | null
  lastArchive: string | null
  offloadedBytes: number
  localBytes: number
  hourly: number[]
  tiers: Record<Period | '5m', Partial<Record<string, number>>>
}

export type Rift = {
  healthy: number
  key: { savedAt: string | null; expiresAt: string | null; expired?: boolean }
  tiers: string[]
  budgetPerMinute: number
  platforms: Collector[]
  totals: {
    uniqueGames: number
    backfillGames: number
    backfillOnly?: Record<string, number>
    regionalGames: number
    duplicates: number
    accounts: number
    lastHour: number
    last24h: number
    last5m: number
    seedsEnrolled: number
    offloadedBytes: number
  }
}

export const num = (n: number, digits = 0) =>
  n.toLocaleString('en-US', { maximumFractionDigits: digits, minimumFractionDigits: digits })
export function bytes(n: number) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB']
  const i = Math.min(units.length - 1, Math.floor(Math.log2(Math.max(n, 1)) / 10))
  const size = n / 1024 ** i
  return num(size, size < 10 && i > 0 ? 1 : 0) + ' ' + units[i]
}

export function duration(seconds: number) {
  if (seconds < 60) return Math.max(0, Math.floor(seconds)) + 's'
  const m = Math.floor(seconds / 60),
    h = Math.floor(m / 60)
  if (h === 0) return m + 'm'
  return h < 24 ? h + 'h ' + (m % 60) + 'm' : Math.floor(h / 24) + 'd ' + (h % 24) + 'h'
}

export function stamp(value?: string | null) {
  return value
    ? new Date(value).toLocaleString('en-GB', {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      })
    : '—'
}

export const sum = (values: number[]) => values.reduce((a, b) => a + b, 0)
export function regionalFlow(
  data: Pick<Rift, 'platforms' | 'tiers' | 'totals'>,
  period: Period,
  region: string | null,
) {
  // Regional samples supply the tier for games found in both archives.
  const backfill = period === 'all' ? Math.max(0, data.totals.uniqueGames - data.totals.regionalGames) : 0
  const archiveOnly = backfill > 0 && region === 'Backfill'
  const selected = data.platforms.find((p) => p.platform === region)
  const included = archiveOnly ? [] : selected ? [selected] : data.platforms
  const sources = data.platforms.map((p) => ({
    platform: p.platform,
    level: p.level,
    pending: p.pending,
    hourly: p.hourly,
    gamesInPeriod: sum(data.tiers.map((t) => p.tiers[period][t] ?? 0)),
    recent: sum(data.tiers.map((t) => p.tiers['5m'][t] ?? 0)),
  }))
  if (backfill) {
    sources.push({
      platform: 'Backfill',
      level: 'unknown',
      pending: 0,
      hourly: [],
      gamesInPeriod: backfill,
      recent: 0,
    })
  }
  const tiers = data.tiers.map((name) => ({
    name,
    count: sum(included.map((p) => p.tiers[period][name] ?? 0)),
    recent: sum(included.map((p) => p.tiers['5m'][name] ?? 0)),
  }))
  if (backfill && !selected) tiers.push({ name: 'UNKNOWN', count: backfill, recent: 0 })
  return {
    sources,
    tiers,
    total: sum(tiers.map((t) => t.count)),
    recent: sum(tiers.map((t) => t.recent)),
    selected: archiveOnly ? region : selected?.platform,
  }
}

export const regionColors = ['var(--blue)', 'var(--purple)', 'var(--teal)', 'var(--mint)']
