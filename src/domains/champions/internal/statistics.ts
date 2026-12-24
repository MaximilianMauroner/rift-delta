import { wilsonInterval } from '../../../shared/statistics.ts'
import type { HalfTest, Rate } from '../types.ts'
import { normalCdf, Z95 } from './inference.ts'

/** Observed rate with a Wilson interval at intervalGames (the effective sample size when games repeat players or carry unequal weights). */
export function rate(wins: number, games: number, intervalGames = games, winRate?: number | null): Rate {
  if (!games) return { distinctGames: 0, wins: 0, winRate: null, wilson95: null }
  const p = winRate ?? wins / games
  return { distinctGames: games, wins, winRate: p, wilson95: wilsonInterval(p, intervalGames, Z95) }
}

/** Benjamini-Hochberg adjusted p-values (q-values), in input order. */
export function benjaminiHochberg(pValues: readonly number[]): number[] {
  const m = pValues.length
  const order = pValues.map((p, i) => [p, i] as const).sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const q = new Array<number>(m)
  let running = 1
  for (let k = m - 1; k >= 0; k--) {
    const [p, i] = order[k]!
    running = Math.min(running, (p * m) / (k + 1))
    q[i] = running
  }
  return q
}

/**
 * Two-sided score test of a rate against 50% at its effective games (games / player design effect).
 * It is the test the Wilson interval inverts, so p < 0.05 exactly when that interval excludes 50%.
 */
export function halfPValue(winRate: number | null, effectiveGames: number): number {
  if (winRate === null || !(effectiveGames > 0)) return 1
  return 2 * normalCdf(-Math.abs(winRate - 0.5) * 2 * Math.sqrt(effectiveGames))
}

/**
 * Tests every entry against 50% and controls the false discovery rate at `fdr` over all of them
 * (Benjamini-Hochberg). A verdict needs q ≤ fdr and an eligible entry (enough games).
 */
export function halfTests(entries: ReadonlyArray<{ winRate: number | null; effectiveGames: number; eligible: boolean }>, fdr: number): HalfTest[] {
  const pValues = entries.map(e => halfPValue(e.winRate, e.effectiveGames))
  const qValues = benjaminiHochberg(pValues)
  return entries.map((e, i) => ({
    pValue: pValues[i]!,
    qValue: qValues[i]!,
    verdict: !e.eligible || e.winRate === null || e.winRate === 0.5 || qValues[i]! > fdr ? null : e.winRate > 0.5 ? 'above' : 'below',
  }))
}
