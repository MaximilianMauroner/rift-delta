import { compareCodeUnits } from '../../../shared/codeUnitOrder.mjs'
import type { ChampionExposure, Concentration, PlayerHistory, Role } from '../types.ts'
import { rate } from './statistics.ts'

export function exposureConcentration(champions: ReadonlyArray<Pick<ChampionExposure, 'role' | 'championId' | 'appearances'>>, role: Role, threshold: number): Concentration {
  const counts = champions.filter(c => c.role === role).sort((a, b) => b.appearances - a.appearances || a.championId - b.championId)
  const total = counts.reduce((sum, c) => sum + c.appearances, 0)
  let cumulative = 0
  let size = 0
  for (const count of counts) {
    if (cumulative / total >= threshold) break
    cumulative += count.appearances
    size++
  }
  return { role, appearances: total, threshold, poolSize: total ? size : null, cumulativeShare: total ? cumulative / total : null }
}

/** One player's games in one role: per-champion rates and the concentration of the pool. */
export function playerHistory(entries: ReadonlyArray<PlayerHistory['matches'][number]>, role: Role, concentrationThreshold: number): PlayerHistory {
  const matches = [...entries].sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt) || a.championId - b.championId || compareCodeUnits(a.startedAt, b.startedAt))
  let wins = 0
  const counts = new Map<number, { wins: number; games: number }>()
  for (const match of matches) {
    let count = counts.get(match.championId)
    if (!count) {
      count = { wins: 0, games: 0 }
      counts.set(match.championId, count)
    }
    count.games++
    if (match.won) {
      count.wins++
      wins++
    }
  }
  const championResults = [...counts].sort(([a], [b]) => a - b).map(([championId, count]) => ({
    role, championId, appearances: count.games, ...rate(count.wins, count.games),
  }))
  return {
    role,
    status: matches.length ? 'observed' : 'unavailable',
    ...rate(wins, matches.length),
    championResults,
    concentration: exposureConcentration(championResults, role, concentrationThreshold),
    matches,
  }
}
