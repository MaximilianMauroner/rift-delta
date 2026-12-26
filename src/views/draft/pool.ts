import { formatRiotId, type PersonalHistory, type Platform } from '../../domains/champions/personal'
import { ROLES, type Role } from '../../domains/champions/types'
import { z } from 'zod'
import type { DraftBoardState } from '../../domains/coach/types'
import { activeHistory, coachMatches, readDraft } from '../pool/storage'

const selectedIds = z.array(z.int().positive()).refine(ids => new Set(ids).size === ids.length)
const DAY_MS = 86_400_000
const RECENT_WINDOW_MS = 30 * DAY_MS

type Pool = DraftBoardState['pool']
type PoolEntry = Pool[number]

function readSavedIds(storageKey: string): number[] | undefined {
  try {
    return selectedIds.safeParse(JSON.parse(localStorage.getItem(storageKey) ?? 'null')).data
  } catch {
    return undefined
  }
}

function saveIds(storageKey: string, pool: Pool): boolean {
  try {
    localStorage.setItem(storageKey, JSON.stringify(pool.map(row => row.championId)))
    return true
  } catch {
    return false
  }
}

export function primaryRoleOf(history?: PersonalHistory): Role | undefined {
  const counts = new Map<Role, { games: number; latest: number }>()
  for (const match of history?.matches ?? []) {
    if ((match.queueId ?? 420) !== 420) continue
    const role = match.participants[match.selfIndex]?.role
    if (!role) continue
    const started = Date.parse(match.startedAt) || 0
    const row = counts.get(role) ?? { games: 0, latest: 0 }
    row.games++
    if (started > row.latest) row.latest = started
    counts.set(role, row)
  }
  let best: Role | undefined
  let bestGames = 0
  let bestLatest = -1
  for (const role of ROLES) {
    const row = counts.get(role)
    if (!row) continue
    if (row.games > bestGames || (row.games === bestGames && row.latest > bestLatest)) {
      best = role
      bestGames = row.games
      bestLatest = row.latest
    }
  }
  return best
}

function roleGameStats(history: PersonalHistory | undefined, role: Role): Map<number, PoolEntry> {
  const refMs = history ? (Date.parse(history.fetchedAt) || Date.now()) : Date.now()
  const stats = new Map<number, { games: number; wins: number; recentGames: number; recentWins: number; latestMs: number }>()
  for (const match of history?.matches ?? []) {
    if ((match.queueId ?? 420) !== 420) continue
    const self = match.participants[match.selfIndex]
    if (!self || self.role !== role) continue
    const started = Date.parse(match.startedAt) || 0
    const row = stats.get(self.championId) ?? { games: 0, wins: 0, recentGames: 0, recentWins: 0, latestMs: 0 }
    row.games++
    if (self.won) row.wins++
    if (started > 0 && refMs - started <= RECENT_WINDOW_MS) {
      row.recentGames++
      if (self.won) row.recentWins++
    }
    if (started > row.latestMs) row.latestMs = started
    stats.set(self.championId, row)
  }
  const out = new Map<number, PoolEntry>()
  for (const [championId, row] of stats) {
    const entry: PoolEntry = { championId, games: row.games, wins: row.wins }
    if (row.recentGames > 0) {
      entry.recentGames = row.recentGames
      entry.recentWins = row.recentWins
    }
    if (row.latestMs > 0) {
      entry.daysSincePlayed = Math.max(0, Math.floor((refMs - row.latestMs) / DAY_MS))
    }
    out.set(championId, entry)
  }
  return out
}

export function profilePool(history = activeHistory()) {
  const profile = readDraft()
  const account = history ? formatRiotId(history.account) : profile?.riotId
  const platform: Platform | undefined = history?.account.platform ?? profile?.platform
  const queue = history?.queue ?? profile?.queue ?? 'Solo'
  const key = JSON.stringify(['coach.pool', platform, account, queue])
  const roleKey = (role: Role) => JSON.stringify(['coach.pool', platform, account, queue, role])
  const stats = gameCounts(history)
  const ids = readSavedIds(key)
  const entry = (championId: number) => stats.get(championId) ?? { championId, games: 0, wins: 0 }
  const primaryRole = primaryRoleOf(history)
  const soloGames = (history?.matches ?? []).filter(m => (m.queueId ?? 420) === 420).length
  const roleStatsCache = new Map<Role, Map<number, PoolEntry>>()
  const getRoleStats = (role: Role) => {
    let map = roleStatsCache.get(role)
    if (!map) {
      map = roleGameStats(history, role)
      roleStatsCache.set(role, map)
    }
    return map
  }
  const roleEntry = (role: Role, championId: number): PoolEntry =>
    getRoleStats(role).get(championId) ?? { championId, games: 0, wins: 0 }
  const rolePool = (role: Role): Pool => {
    const savedRoleIds = readSavedIds(roleKey(role))
    if (savedRoleIds) return savedRoleIds.map(id => roleEntry(role, id))
    if (ids) return ids.map(id => roleEntry(role, id))
    const byRole = [...getRoleStats(role).values()].sort((a, b) => b.games - a.games || b.wins - a.wins || a.championId - b.championId)
    return byRole
  }
  const personalMatches = coachMatches(history)
  return {
    account,
    platform,
    fetchedAt: history?.fetchedAt,
    soloGames,
    primaryRole,
    entry,
    roleEntry,
    rolePool,
    personalMatches,
    // With no selection the adviser can infer a pool from history. An explicitly cleared list stays empty.
    matchesForRole(role: Role, pool: Pool) {
      const saved = readSavedIds(roleKey(role)) ?? ids
      return !pool.length && saved?.length === 0 ? undefined : personalMatches
    },
    pool: (ids ?? [...stats.keys()]).map(entry),
    save(pool: Pool) {
      return saveIds(key, pool)
    },
    saveForRole(role: Role, pool: Pool) {
      return saveIds(roleKey(role), pool)
    },
  }
}

function gameCounts(history?: PersonalHistory) {
  const stats = new Map<number, PoolEntry>()
  for (const match of history?.matches ?? []) {
    const { championId, won } = match.participants[match.selfIndex]
    const row = stats.get(championId) ?? { championId, games: 0, wins: 0 }
    row.games++
    if (won) row.wins++
    stats.set(championId, row)
  }
  return stats
}
