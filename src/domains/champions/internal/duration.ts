import type { DurationWindow, Role } from '../types.ts'
import { clusteredRate, kishDesignEffect, normalCdf, Z95, type ClusteredRate, type MatchTable } from './inference.ts'
import { ROLES } from '../types.ts'

/**
 * Completed-duration buckets against the champion-role's own overall win rate.
 *
 * For bucket b with n_b games and the rest r of the champion-role's n games, the published difference
 * is D = p_b − p = (n_r/n)(p_b − p_r). Its variance is (n_r/n)² · Var(p_b − p_r), where Var is the
 * larger of the player-clustered (CR1) sandwich and the Kish-inflated independent variance
 * p(1 − p)(deff_b/n_b + deff_r/n_r). The sandwich also counts players who appear in both parts.
 */
export interface DurationContrast {
  role: Role
  championId: number
  window: number
  /** The bucket's rate with its player-clustered Wilson interval. */
  bucket: ClusteredRate
  overallGames: number
  overallWins: number
  difference: number | null
  differenceSd: number | null
  /** Two-sided p-value of D = 0; 1 when untestable (empty part or a rate of 0 or 1). */
  pValue: number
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

export function differenceInterval(contrast: Pick<DurationContrast, 'difference' | 'differenceSd'>): [number, number] | null {
  if (contrast.difference === null || contrast.differenceSd === null) return null
  return [contrast.difference - Z95 * contrast.differenceSd, contrast.difference + Z95 * contrast.differenceSd]
}

const MAX_CHAMPION_ID = 1_000_000

export const DURATION_FDR = 0.05

/**
 * BH q-values over every contrast, and a verdict where q ≤ DURATION_FDR, the bucket has at least
 * minCellGames games and the difference is non-zero.
 */
export function durationVerdicts(contrasts: readonly DurationContrast[], minCellGames: number): { qValues: number[]; verdicts: Array<'above' | 'below' | null> } {
  const qValues = benjaminiHochberg(contrasts.map(c => c.pValue))
  const verdicts = contrasts.map((c, i) => {
    if (qValues[i]! > DURATION_FDR || c.bucket.games < minCellGames || !c.difference) return null
    return c.difference > 0 ? 'above' as const : 'below' as const
  })
  return { qValues, verdicts }
}

/** One entry per champion-role and window, ordered by (role, championId, window). Pass `winner` to use permuted outcomes. */
export function durationContrasts(table: MatchTable, windows: readonly DurationWindow[], rho: number, winner: Uint8Array = table.winner): DurationContrast[] {
  const width = windows.length + 1
  const gameWindow = new Int8Array(table.games)
  for (let g = 0; g < table.games; g++) {
    const d = table.durationSeconds[g]!
    const w = windows.findIndex(window => d >= window.minSeconds && (window.maxSeconds === null || d < window.maxSeconds))
    gameWindow[g] = w < 0 ? windows.length : w
  }

  // Per (champion-role, player) cluster: games and wins per window, the last slot for games outside every window.
  const playerSpace = table.players + table.games * 10
  const clusters = new Map<number, Float64Array>()
  const rowOf = new Map<number, Float64Array>()
  for (let g = 0; g < table.games; g++) {
    const w = gameWindow[g]!
    for (let i = 0; i < 10; i++) {
      const s = g * 10 + i
      const r = table.role[s]!
      if (r < 0) continue
      const row = r * MAX_CHAMPION_ID + table.champion[s]!
      const player = table.player[s]! >= 0 ? table.player[s]! : table.players + s
      const key = row * playerSpace + player
      let counts = clusters.get(key)
      if (!counts) {
        counts = new Float64Array(2 * width)
        clusters.set(key, counts)
      }
      const won = table.team[s] === winner[g] ? 1 : 0
      counts[2 * w]!++
      counts[2 * w + 1]! += won
      let total = rowOf.get(row)
      if (!total) {
        total = new Float64Array(2 * width)
        rowOf.set(row, total)
      }
      total[2 * w]!++
      total[2 * w + 1]! += won
    }
  }

  const byRow = new Map<number, Float64Array[]>()
  for (const [key, counts] of clusters) {
    const row = Math.floor(key / playerSpace)
    let list = byRow.get(row)
    if (!list) {
      list = []
      byRow.set(row, list)
    }
    list.push(counts)
  }

  const out: DurationContrast[] = []
  for (const row of [...rowOf.keys()].sort((a, b) => a - b)) {
    const total = rowOf.get(row)!
    const members = byRow.get(row)!
    const role = ROLES[Math.floor(row / MAX_CHAMPION_ID)]!
    const championId = row % MAX_CHAMPION_ID
    let n = 0
    let wins = 0
    for (let w = 0; w < width; w++) {
      n += total[2 * w]!
      wins += total[2 * w + 1]!
    }
    const p = wins / n
    for (let w = 0; w < windows.length; w++) {
      const nb = total[2 * w]!
      const wb = total[2 * w + 1]!
      const nr = n - nb
      let bucketClusters = 0
      let sumN2 = 0
      let sumW2 = 0
      let sumNW = 0
      let restSumN2 = 0
      for (const counts of members) {
        const cn = counts[2 * w]!
        const cw = counts[2 * w + 1]!
        if (cn > 0) {
          bucketClusters++
          sumN2 += cn * cn
          sumW2 += cw * cw
          sumNW += cn * cw
        }
        let rest = 0
        for (let v = 0; v < width; v++) if (v !== w) rest += counts[2 * v]!
        restSumN2 += rest * rest
      }
      const bucket = clusteredRate({ role, championId, games: nb, wins: wb, clusters: bucketClusters, sumN2, sumN3: 0, sumW2, sumNW, redGames: 0 }, rho)
      if (nb === 0 || nr === 0 || p === 0 || p === 1) {
        out.push({ role, championId, window: w, bucket, overallGames: n, overallWins: wins, difference: nb && nr ? wb / nb - p : null, differenceSd: null, pValue: 1 })
        continue
      }
      const pb = wb / nb
      const pr = (wins - wb) / nr
      let sandwich = 0
      for (const counts of members) {
        const cn = counts[2 * w]!
        const cw = counts[2 * w + 1]!
        let restN = 0
        let restW = 0
        for (let v = 0; v < width; v++) {
          if (v === w) continue
          restN += counts[2 * v]!
          restW += counts[2 * v + 1]!
        }
        const u = (cw - pb * cn) / nb - (restW - pr * restN) / nr
        sandwich += u * u
      }
      const g = members.length
      sandwich *= g > 1 ? g / (g - 1) : 1
      const independent = p * (1 - p) * (kishDesignEffect(rho, sumN2, nb) / nb + kishDesignEffect(rho, restSumN2, nr) / nr)
      const factor = nr / n
      const sd = factor * Math.sqrt(Math.max(sandwich, independent))
      const difference = factor * (pb - pr)
      out.push({
        role, championId, window: w, bucket, overallGames: n, overallWins: wins,
        difference, differenceSd: sd, pValue: 2 * normalCdf(-Math.abs(difference / sd)),
      })
    }
  }
  return out
}
