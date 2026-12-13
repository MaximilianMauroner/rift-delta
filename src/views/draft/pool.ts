import { formatRiotId, type PersonalHistory } from '../../domains/champions/personal'
import { z } from 'zod'
import type { DraftBoardState } from '../../domains/coach/types'
import { activeHistory, coachMatches, readDraft } from '../pool/storage'

const selectedIds = z.array(z.int().positive()).refine(ids => new Set(ids).size === ids.length)

type Pool = DraftBoardState['pool']

export function profilePool(history = activeHistory()) {
  const profile = readDraft()
  const account = history ? formatRiotId(history.account) : profile?.riotId
  const platform = history?.account.platform ?? profile?.platform
  const queue = history?.queue ?? profile?.queue ?? 'Solo'
  const key = JSON.stringify(['coach.pool', platform, account, queue])
  const stats = gameCounts(history)
  let ids: number[] | undefined
  try {
    ids = selectedIds.safeParse(JSON.parse(localStorage.getItem(key) ?? 'null')).data
  } catch {
    // The profile remains usable with storage blocked.
  }
  const entry = (championId: number) => stats.get(championId) ?? { championId, games: 0, wins: 0 }
  return {
    account, entry, personalMatches: coachMatches(history), pool: (ids ?? [...stats.keys()]).map(entry),
    save(pool: Pool) {
      try {
        localStorage.setItem(key, JSON.stringify(pool.map(row => row.championId)))
        return true
      } catch {
        return false
      }
    },
  }
}

function gameCounts(history?: PersonalHistory) {
  const stats = new Map<number, Pool[number]>()
  for (const match of history?.matches ?? []) {
    const { championId, won } = match.participants[match.selfIndex]
    const row = stats.get(championId) ?? { championId, games: 0, wins: 0 }
    row.games++
    if (won) row.wins++
    stats.set(championId, row)
  }
  return stats
}
