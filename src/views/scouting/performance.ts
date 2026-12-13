import { SCOUTING_RULES, type GameRow } from '../../domains/scouting/report'

export function targetedBanDepletion(games: readonly GameRow[], through: string) {
  const cutoff = Date.parse(through) - SCOUTING_RULES.windowDays * 86_400_000
  const pool = new Map<string, { champion: string; games: number; wins: number }>()
  for (const game of games) {
    if (Date.parse(game.date) <= cutoff || game.date > through) continue
    const row = pool.get(game.champion) ?? { champion: game.champion, games: 0, wins: 0 }
    row.games++
    if (game.won) row.wins++
    pool.set(game.champion, row)
  }
  const demonstrated = [...pool.values()].filter(row => row.games >= 2)
    .sort((a, b) => b.games - a.games || b.wins - a.wins || a.champion.localeCompare(b.champion))
  return demonstrated.slice(0, 3).map((_, i) => ({
    banned: demonstrated.slice(0, i + 1),
    remaining: demonstrated.slice(i + 1),
  }))
}

export function laneVariation(games: readonly GameRow[]) {
  const values = games.flatMap(game => game.values.gd15 ?? []).sort((a, b) => a - b)
  const n = values.length
  if (!n) return null
  const mean = values.reduce((sum, value) => sum + value, 0) / n
  const peak = values.at(-1)!
  return {
    games: n, peak, median: (values[Math.floor((n - 1) / 2)] + values[Math.floor(n / 2)]) / 2,
    deviation: n > 1 ? Math.sqrt(values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / n) : null,
    nearPeak: values.filter(value => peak - value <= SCOUTING_RULES.laneBin).length,
  }
}
