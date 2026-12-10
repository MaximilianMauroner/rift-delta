import type { ChampionExposure, Concentration, Role } from '../types.ts'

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
