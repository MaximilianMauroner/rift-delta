import { formatRiotId, type PersonalHistory } from '../../domains/champions/personal'
import { ROLES, type Role } from '../../domains/champions/types'
import type { DraftBoardState } from '../../domains/coach/types'
import { activeHistory, coachMatches, hasSavedPool, poolKey, readChampionPool, readDraft, saveChampionPool, type ChampionPool } from '../pool/storage'

const DAY_MS = 86_400_000
const RECENT_WINDOW_MS = 30 * DAY_MS

type Pool = DraftBoardState['pool']
type PoolEntry = Pool[number]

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

export function profilePool(history = activeHistory(), profile = readDraft()) {
  const account = history ? formatRiotId(history.account) : profile?.riotId
  const key = poolKey(history, profile)
  const stats = gameCounts(history)
  const entry = (championId: number) => stats.get(championId) ?? { championId, games: 0, wins: 0 }
  const primaryRole = primaryRoleOf(history)
  const soloGames = (history?.matches ?? []).filter(m => (m.queueId ?? 420) === 420).length
  const personalMatches = coachMatches(history)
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
    getRoleStats(role).get(championId) ?? entry(championId)
  const played = (role: Role) => [...getRoleStats(role).values()]
    .sort((a, b) => b.games - a.games || b.wins - a.wins || a.championId - b.championId)
  /** The whole pool, the same in My pool and in Draft. Without a saved one it is every champion played in Solo. */
  const champions = (): ChampionPool => readChampionPool(key, role => played(role).map(row => row.championId))
  return {
    key,
    account,
    soloGames,
    primaryRole,
    champions,
    /**
     * What the adviser gets for one role, each champion with its record there. A chosen pool counts in
     * every role; one that only comes from the games counts where it was played. An emptied pool sends no
     * games either, or the adviser would take its pool from them again.
     */
    forRole(role: Role, edited?: ChampionPool): Pick<DraftBoardState, 'pool' | 'personalMatches'> {
      const chosen = edited ?? (hasSavedPool(key) ? champions() : undefined)
      return {
        pool: chosen ? chosen.map(row => roleEntry(role, row.championId)) : played(role),
        personalMatches: chosen && !chosen.length ? undefined : personalMatches,
      }
    },
    save(pool: ChampionPool) {
      return saveChampionPool(key, pool)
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
