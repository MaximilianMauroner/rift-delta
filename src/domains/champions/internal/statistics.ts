import type { Rate } from '../types.ts'
import { wilsonInterval } from './inference.ts'

/** Observed rate with a Wilson interval at intervalGames (the effective sample size when games repeat players). */
export function rate(wins: number, games: number, intervalGames = games): Rate {
  if (!games) return { distinctGames: 0, wins: 0, winRate: null, wilson95: null }
  const p = wins / games
  return { distinctGames: games, wins, winRate: p, wilson95: wilsonInterval(p, intervalGames) }
}
