import type { DurationWindow, HalfTest, Role } from '../types.ts'
import { clusteredRate, kishDesignEffect, normalCdf, Z95, type ClusteredRate, type MatchTable } from './inference.ts'
import { benjaminiHochberg, halfTests } from './statistics.ts'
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
  overallWinRate: number
  difference: number | null
  differenceSd: number | null
  /** Two-sided p-value of D = 0; 1 when untestable (empty part or a rate of 0 or 1). */
  pValue: number
}

export function differenceInterval(contrast: Pick<DurationContrast, 'difference' | 'differenceSd'>): [number, number] | null {
  if (contrast.difference === null || contrast.differenceSd === null) return null
  return [contrast.difference - Z95 * contrast.differenceSd, contrast.difference + Z95 * contrast.differenceSd]
}

const MAX_CHAMPION_ID = 1_000_000

export const DURATION_FDR = 0.05

/**
 * Two verdicts per bucket, each under Benjamini-Hochberg control at DURATION_FDR over every contrast.
 * `verdicts` compares the bucket with the champion-role's own rate; `half` compares the bucket's rate
 * with 50% at its player-clustered effective games. Either needs at least minCellGames games and a
 * non-zero difference.
 */
export function durationVerdicts(contrasts: readonly DurationContrast[], minCellGames: number): {
  qValues: number[]
  verdicts: Array<'above' | 'below' | null>
  half: HalfTest[]
} {
  const qValues = benjaminiHochberg(contrasts.map(c => c.pValue))
  const verdicts = contrasts.map((c, i) => {
    if (qValues[i]! > DURATION_FDR || c.bucket.games < minCellGames || !c.difference) return null
    return c.difference > 0 ? 'above' as const : 'below' as const
  })
  const half = halfTests(contrasts.map(c => ({ winRate: c.bucket.winRate, effectiveGames: c.bucket.effectiveGames, eligible: c.bucket.games >= minCellGames })), DURATION_FDR)
  return { qValues, verdicts, half }
}

/** Precomputed geometry for repeated duration contrast evaluations over the same match table. */
export interface DurationLayout {
  games: number
  weighted: boolean
  matchWeight: Float64Array
  windowCount: number
  width: number
  rowCount: number
  roles: Role[]
  championIds: Int32Array
  rowTotalGames: Float64Array
  rowTotalWeight: Float64Array
  rowClusterCount: Int32Array
  rowWindowGames: Float64Array
  rowWindowWeight: Float64Array
  bucketClusters: Int32Array
  sumN2: Float64Array
  restSumN2: Float64Array
  bucketSumW2: Float64Array
  bucketSumU2: Float64Array
  restSumW2: Float64Array
  restSumU2: Float64Array
  singletonRowGames: Int32Array
  singletonWindowGames: Int32Array
  singletonRowSumW2: Float64Array
  singletonWindowSumW2: Float64Array
  /** Multi-game clusters (games >= 2 on a champion-role), grouped contiguously by row. */
  rowMultiOffset: Int32Array
  multiCount: number
  multiTotalGames: Float64Array
  multiTotalWeight: Float64Array
  multiWindowGames: Float64Array
  multiWindowWeight: Float64Array
  team0Offset: Int32Array
  team0Row: Int32Array
  team0Window: Int8Array
  team0Multi: Int32Array
  team1Offset: Int32Array
  team1Row: Int32Array
  team1Window: Int8Array
  team1Multi: Int32Array
}

export function createDurationLayout(table: MatchTable, windows: readonly DurationWindow[]): DurationLayout {
  const windowCount = windows.length
  const width = windowCount + 1
  const weighted = table.weighted
  const matchWeight = table.weight
  const gameWindow = new Int8Array(table.games)
  for (let g = 0; g < table.games; g++) {
    const d = table.durationSeconds[g]!
    let w = -1
    for (let i = 0; i < windowCount; i++) {
      const win = windows[i]!
      if (d >= win.minSeconds && (win.maxSeconds === null || d < win.maxSeconds)) {
        w = i
        break
      }
    }
    gameWindow[g] = w < 0 ? windowCount : w
  }

  const rowKeyMap = new Map<number, number>()
  const rowKeysUnsorted: number[] = []
  for (let s = 0; s < table.games * 10; s++) {
    const r = table.role[s]!
    if (r < 0) continue
    const key = r * MAX_CHAMPION_ID + table.champion[s]!
    if (!rowKeyMap.has(key)) {
      rowKeyMap.set(key, rowKeysUnsorted.length)
      rowKeysUnsorted.push(key)
    }
  }
  const sortedKeys = rowKeysUnsorted.sort((a, b) => a - b)
  const rowCount = sortedKeys.length
  const sortedRowIndex = new Map<number, number>()
  const roles = new Array<Role>(rowCount)
  const championIds = new Int32Array(rowCount)
  for (let i = 0; i < rowCount; i++) {
    const key = sortedKeys[i]!
    sortedRowIndex.set(key, i)
    roles[i] = ROLES[Math.floor(key / MAX_CHAMPION_ID)]!
    championIds[i] = key % MAX_CHAMPION_ID
  }

  // First pass: assign (row, player) cluster IDs and count cluster sizes.
  const playerSpace = table.players + table.games * 10
  const clusterIndex = new Map<number, number>()
  const clusterRow: number[] = []
  const clusterGames: number[] = []
  const clusterWeight: number[] = []
  const slotRow = new Int32Array(table.games * 10).fill(-1)
  const slotCluster = new Int32Array(table.games * 10).fill(-1)
  let t0Count = 0
  let t1Count = 0
  for (let g = 0; g < table.games; g++) {
    const wg = weighted ? matchWeight[g]! : 1
    const base = g * 10
    for (let i = 0; i < 10; i++) {
      const s = base + i
      const r = table.role[s]!
      if (r < 0) continue
      const row = sortedRowIndex.get(r * MAX_CHAMPION_ID + table.champion[s]!)!
      const player = table.player[s]! >= 0 ? table.player[s]! : table.players + s
      const key = row * playerSpace + player
      let c = clusterIndex.get(key)
      if (c === undefined) {
        c = clusterRow.length
        clusterIndex.set(key, c)
        clusterRow.push(row)
        clusterGames.push(0)
        clusterWeight.push(0)
      }
      clusterGames[c]!++
      clusterWeight[c]! += wg
      slotRow[s] = row
      slotCluster[s] = c
      if (table.team[s] === 0) t0Count++
      else t1Count++
    }
  }

  // Count multi-game clusters per row so they can be laid out contiguously by row.
  const rowMultiCount = new Int32Array(rowCount)
  const rowClusterCount = new Int32Array(rowCount)
  for (let c = 0; c < clusterRow.length; c++) {
    const r = clusterRow[c]!
    rowClusterCount[r]!++
    if (clusterGames[c]! >= 2) rowMultiCount[r]!++
  }
  const rowMultiOffset = new Int32Array(rowCount + 1)
  for (let r = 0; r < rowCount; r++) rowMultiOffset[r + 1] = rowMultiOffset[r]! + rowMultiCount[r]!
  const multiCount = rowMultiOffset[rowCount]!

  const nextMulti = rowMultiOffset.slice(0, rowCount)
  const clusterToMulti = new Int32Array(clusterRow.length).fill(-1)
  const multiTotalGames = new Float64Array(multiCount)
  const multiTotalWeight = new Float64Array(multiCount)
  for (let c = 0; c < clusterRow.length; c++) {
    if (clusterGames[c]! >= 2) {
      const r = clusterRow[c]!
      const m = nextMulti[r]!
      nextMulti[r] = m + 1
      clusterToMulti[c] = m
      multiTotalGames[m] = clusterGames[c]!
      multiTotalWeight[m] = clusterWeight[c]!
    }
  }

  const rowTotalGames = new Float64Array(rowCount)
  const rowTotalWeight = new Float64Array(rowCount)
  const rowWindowGames = new Float64Array(rowCount * width)
  const rowWindowWeight = new Float64Array(rowCount * width)
  const rowWindowSumW2 = new Float64Array(rowCount * width)
  const rowTotalSumW2 = new Float64Array(rowCount)
  const singletonRowGames = new Int32Array(rowCount)
  const singletonWindowGames = new Int32Array(rowCount * width)
  const singletonRowSumW2 = new Float64Array(rowCount)
  const singletonWindowSumW2 = new Float64Array(rowCount * width)
  const multiWindowGames = new Float64Array(multiCount * width)
  const multiWindowWeight = new Float64Array(multiCount * width)

  const team0Offset = new Int32Array(table.games + 1)
  const team0Row = new Int32Array(t0Count)
  const team0Window = new Int8Array(t0Count)
  const team0Multi = new Int32Array(t0Count)
  const team1Offset = new Int32Array(table.games + 1)
  const team1Row = new Int32Array(t1Count)
  const team1Window = new Int8Array(t1Count)
  const team1Multi = new Int32Array(t1Count)
  let t0 = 0
  let t1 = 0

  for (let g = 0; g < table.games; g++) {
    const w = gameWindow[g]!
    const wg = weighted ? matchWeight[g]! : 1
    const wg2 = wg * wg
    const base = g * 10
    for (let i = 0; i < 10; i++) {
      const s = base + i
      const row = slotRow[s]!
      if (row < 0) continue
      const multi = clusterToMulti[slotCluster[s]!]!
      rowTotalGames[row]!++
      rowTotalWeight[row]! += wg
      rowTotalSumW2[row]! += wg2
      rowWindowGames[row * width + w]!++
      rowWindowWeight[row * width + w]! += wg
      rowWindowSumW2[row * width + w]! += wg2
      if (multi >= 0) {
        multiWindowGames[multi * width + w]!++
        multiWindowWeight[multi * width + w]! += wg
      } else {
        singletonRowGames[row]!++
        singletonWindowGames[row * width + w]!++
        singletonRowSumW2[row]! += wg2
        singletonWindowSumW2[row * width + w]! += wg2
      }
      if (table.team[s] === 0) {
        team0Row[t0] = row
        team0Window[t0] = w
        team0Multi[t0] = multi
        t0++
      } else {
        team1Row[t1] = row
        team1Window[t1] = w
        team1Multi[t1] = multi
        t1++
      }
    }
    team0Offset[g + 1] = t0
    team1Offset[g + 1] = t1
  }

  // Precompute constant bucket cluster counts, sumN2, restSumN2, and weighted equivalents.
  const bucketClusters = new Int32Array(rowCount * windowCount)
  const sumN2 = new Float64Array(rowCount * windowCount)
  const restSumN2 = new Float64Array(rowCount * windowCount)
  const bucketSumW2 = new Float64Array(rowCount * windowCount)
  const bucketSumU2 = new Float64Array(rowCount * windowCount)
  const restSumW2 = new Float64Array(rowCount * windowCount)
  const restSumU2 = new Float64Array(rowCount * windowCount)
  for (let r = 0; r < rowCount; r++) {
    const rWinOff = r * width
    const rOutOff = r * windowCount
    const sgTotal = singletonRowGames[r]!
    const sgW2Total = singletonRowSumW2[r]!
    const totW2 = rowTotalSumW2[r]!
    const mStart = rowMultiOffset[r]!
    const mEnd = rowMultiOffset[r + 1]!
    for (let w = 0; w < windowCount; w++) {
      const sgW = singletonWindowGames[rWinOff + w]!
      const sgW2 = singletonWindowSumW2[rWinOff + w]!
      let clusters = sgW
      let n2 = sgW
      let rn2 = sgTotal - sgW
      let u2 = sgW2
      let ru2 = sgW2Total - sgW2
      for (let m = mStart; m < mEnd; m++) {
        const cn = multiWindowGames[m * width + w]!
        const cu = multiWindowWeight[m * width + w]!
        if (cn > 0) {
          clusters++
          n2 += cn * cn
          u2 += cu * cu
        }
        const rest = multiTotalGames[m]! - cn
        rn2 += rest * rest
        const restU = multiTotalWeight[m]! - cu
        ru2 += restU * restU
      }
      bucketClusters[rOutOff + w] = clusters
      sumN2[rOutOff + w] = n2
      restSumN2[rOutOff + w] = rn2
      const bw2 = rowWindowSumW2[rWinOff + w]!
      bucketSumW2[rOutOff + w] = bw2
      bucketSumU2[rOutOff + w] = u2
      restSumW2[rOutOff + w] = Math.max(0, totW2 - bw2)
      restSumU2[rOutOff + w] = ru2
    }
  }

  return {
    games: table.games,
    weighted,
    matchWeight,
    windowCount,
    width,
    rowCount,
    roles,
    championIds,
    rowTotalGames,
    rowTotalWeight,
    rowClusterCount,
    rowWindowGames,
    rowWindowWeight,
    bucketClusters,
    sumN2,
    restSumN2,
    bucketSumW2,
    bucketSumU2,
    restSumW2,
    restSumU2,
    singletonRowGames,
    singletonWindowGames,
    singletonRowSumW2,
    singletonWindowSumW2,
    rowMultiOffset,
    multiCount,
    multiTotalGames,
    multiTotalWeight,
    multiWindowGames,
    multiWindowWeight,
    team0Offset,
    team0Row,
    team0Window,
    team0Multi,
    team1Offset,
    team1Row,
    team1Window,
    team1Multi,
  }
}

export function durationContrastsWithLayout(layout: DurationLayout, rho: number, winner: Uint8Array): DurationContrast[] {
  const {
    games, weighted, matchWeight, windowCount, width, rowCount, roles, championIds,
    rowTotalGames, rowTotalWeight, rowClusterCount, rowWindowGames, rowWindowWeight,
    bucketClusters, sumN2, restSumN2, bucketSumW2, bucketSumU2, restSumW2, restSumU2,
    singletonRowSumW2, singletonWindowSumW2,
    rowMultiOffset, multiCount, multiTotalGames, multiTotalWeight, multiWindowGames, multiWindowWeight,
    team0Offset, team0Row, team0Window, team0Multi, team1Offset, team1Row, team1Window, team1Multi,
  } = layout

  const rowWindowWins = new Int32Array(rowCount * width)
  const singletonWindowWins = new Int32Array(rowCount * width)
  const multiWindowWins = new Int32Array(multiCount * width)
  const rowWindowWeightedWins = weighted ? new Float64Array(rowCount * width) : null
  const singletonWindowWinW2 = weighted ? new Float64Array(rowCount * width) : null
  const multiWindowWeightedWins = weighted ? new Float64Array(multiCount * width) : null

  if (!weighted) {
    for (let g = 0; g < games; g++) {
      if (winner[g] === 0) {
        for (let p = team0Offset[g]!, end = team0Offset[g + 1]!; p < end; p++) {
          const row = team0Row[p]!
          const w = team0Window[p]!
          const idx = row * width + w
          rowWindowWins[idx]!++
          const m = team0Multi[p]!
          if (m >= 0) multiWindowWins[m * width + w]!++
          else singletonWindowWins[idx]!++
        }
      } else {
        for (let p = team1Offset[g]!, end = team1Offset[g + 1]!; p < end; p++) {
          const row = team1Row[p]!
          const w = team1Window[p]!
          const idx = row * width + w
          rowWindowWins[idx]!++
          const m = team1Multi[p]!
          if (m >= 0) multiWindowWins[m * width + w]!++
          else singletonWindowWins[idx]!++
        }
      }
    }
  } else {
    for (let g = 0; g < games; g++) {
      const wg = matchWeight[g]!
      const wg2 = wg * wg
      if (winner[g] === 0) {
        for (let p = team0Offset[g]!, end = team0Offset[g + 1]!; p < end; p++) {
          const row = team0Row[p]!
          const w = team0Window[p]!
          const idx = row * width + w
          rowWindowWins[idx]!++
          rowWindowWeightedWins![idx]! += wg
          const m = team0Multi[p]!
          if (m >= 0) {
            multiWindowWins[m * width + w]!++
            multiWindowWeightedWins![m * width + w]! += wg
          } else {
            singletonWindowWins[idx]!++
            singletonWindowWinW2![idx]! += wg2
          }
        }
      } else {
        for (let p = team1Offset[g]!, end = team1Offset[g + 1]!; p < end; p++) {
          const row = team1Row[p]!
          const w = team1Window[p]!
          const idx = row * width + w
          rowWindowWins[idx]!++
          rowWindowWeightedWins![idx]! += wg
          const m = team1Multi[p]!
          if (m >= 0) {
            multiWindowWins[m * width + w]!++
            multiWindowWeightedWins![m * width + w]! += wg
          } else {
            singletonWindowWins[idx]!++
            singletonWindowWinW2![idx]! += wg2
          }
        }
      }
    }
  }

  const multiTotalWins = new Int32Array(multiCount)
  const multiTotalWeightedWins = weighted ? new Float64Array(multiCount) : null
  for (let m = 0; m < multiCount; m++) {
    let tw = 0
    let tww = 0
    const off = m * width
    for (let v = 0; v < width; v++) {
      tw += multiWindowWins[off + v]!
      if (weighted) tww += multiWindowWeightedWins![off + v]!
    }
    multiTotalWins[m] = tw
    if (weighted) multiTotalWeightedWins![m] = tww
  }

  const out: DurationContrast[] = new Array(rowCount * windowCount)
  let outIdx = 0
  for (let r = 0; r < rowCount; r++) {
    const role = roles[r]!
    const championId = championIds[r]!
    const n = rowTotalGames[r]!
    const totalW = rowTotalWeight[r]!
    const rWinOff = r * width
    const rOutOff = r * windowCount
    let wins = 0
    let weightedWins = 0
    let singletonRowW = 0
    let singletonRowWinW2 = 0
    for (let v = 0; v < width; v++) {
      wins += rowWindowWins[rWinOff + v]!
      singletonRowW += singletonWindowWins[rWinOff + v]!
      if (weighted) {
        weightedWins += rowWindowWeightedWins![rWinOff + v]!
        singletonRowWinW2 += singletonWindowWinW2![rWinOff + v]!
      }
    }
    if (!weighted) {
      weightedWins = wins
      singletonRowWinW2 = singletonRowW
    }
    const p = weightedWins / totalW
    const sgW2Total = singletonRowSumW2[r]!
    const mStart = rowMultiOffset[r]!
    const mEnd = rowMultiOffset[r + 1]!
    const g = rowClusterCount[r]!
    const gScale = g > 1 ? g / (g - 1) : 1

    for (let w = 0; w < windowCount; w++) {
      const nb = rowWindowGames[rWinOff + w]!
      const wb = rowWindowWins[rWinOff + w]!
      const nr = n - nb
      const Wb = rowWindowWeight[rWinOff + w]!
      const Wwb = weighted ? rowWindowWeightedWins![rWinOff + w]! : wb
      const Wr = totalW - Wb
      const sw = singletonWindowWins[rWinOff + w]!
      const swW2 = weighted ? singletonWindowWinW2![rWinOff + w]! : sw
      const sgW2 = singletonWindowSumW2[rWinOff + w]!
      let sumW2 = sw
      let sumNW = sw
      let clusterV2 = swW2
      let clusterUV = swW2
      for (let m = mStart; m < mEnd; m++) {
        const cw = multiWindowWins[m * width + w]!
        if (cw === 0) continue
        sumW2 += cw * cw
        sumNW += multiWindowGames[m * width + w]! * cw
        if (weighted) {
          const cv = multiWindowWeightedWins![m * width + w]!
          clusterV2 += cv * cv
          clusterUV += multiWindowWeight[m * width + w]! * cv
        }
      }
      if (!weighted) {
        clusterV2 = sumW2
        clusterUV = sumNW
      }
      const bSumN2 = sumN2[rOutOff + w]!
      const bRestSumN2 = restSumN2[rOutOff + w]!
      const bSumW2 = bucketSumW2[rOutOff + w]!
      const bSumU2 = bucketSumU2[rOutOff + w]!
      const rSumW2 = restSumW2[rOutOff + w]!
      const rSumU2 = restSumU2[rOutOff + w]!
      const bucket = clusteredRate({
        role, championId, games: nb, wins: wb, clusters: bucketClusters[rOutOff + w]!,
        sumN2: bSumN2, sumN3: 0, sumW2, sumNW, redGames: 0,
        ...(weighted ? {
          weight: Wb, weightedWins: Wwb, sumWeight2: bSumW2,
          clusterSumU2: bSumU2, clusterSumV2: clusterV2, clusterSumUV: clusterUV,
        } : {}),
      }, rho)
      if (nb === 0 || nr === 0 || !(Wb > 0) || !(Wr > 0) || p === 0 || p === 1) {
        out[outIdx++] = { role, championId, window: w, bucket, overallGames: n, overallWins: wins, overallWinRate: p, difference: nb && nr && Wb > 0 && Wr > 0 ? Wwb / Wb - p : null, differenceSd: null, pValue: 1 }
        continue
      }
      const pb = Wwb / Wb
      const pr = (weightedWins - Wwb) / Wr
      // Fold all singleton clusters in O(1), then sum multi-game clusters.
      const invWb = 1 / Wb
      const invWr = 1 / Wr
      const slW2 = Math.max(0, sgW2 - swW2)
      const rswW2 = Math.max(0, singletonRowWinW2 - swW2)
      const rslW2 = Math.max(0, (sgW2Total - sgW2) - rswW2)
      const uWinB = (1 - pb) * invWb
      const uLossB = -pb * invWb
      const uWinR = -(1 - pr) * invWr
      const uLossR = pr * invWr
      let sandwich = swW2 * uWinB * uWinB + slW2 * uLossB * uLossB + rswW2 * uWinR * uWinR + rslW2 * uLossR * uLossR
      for (let m = mStart; m < mEnd; m++) {
        const cu = weighted ? multiWindowWeight[m * width + w]! : multiWindowGames[m * width + w]!
        const cv = weighted ? multiWindowWeightedWins![m * width + w]! : multiWindowWins[m * width + w]!
        const restU = (weighted ? multiTotalWeight[m]! : multiTotalGames[m]!) - cu
        const restV = (weighted ? multiTotalWeightedWins![m]! : multiTotalWins[m]!) - cv
        const u = (cv - pb * cu) * invWb - (restV - pr * restU) * invWr
        sandwich += u * u
      }
      sandwich *= gScale
      const independent = weighted
        ? p * (1 - p) * (
            (bSumW2 + rho * Math.max(0, bSumU2 - bSumW2)) / (Wb * Wb)
            + (rSumW2 + rho * Math.max(0, rSumU2 - rSumW2)) / (Wr * Wr)
          )
        : p * (1 - p) * (kishDesignEffect(rho, bSumN2, nb) / nb + kishDesignEffect(rho, bRestSumN2, nr) / nr)
      const factor = Wr / totalW
      const sd = factor * Math.sqrt(Math.max(sandwich, independent))
      const difference = factor * (pb - pr)
      out[outIdx++] = {
        role, championId, window: w, bucket, overallGames: n, overallWins: wins, overallWinRate: p,
        difference, differenceSd: sd, pValue: 2 * normalCdf(-Math.abs(difference / sd)),
      }
    }
  }
  return out
}

/** One entry per champion-role and window, ordered by (role, championId, window). Pass `winner` to use permuted outcomes. */
export function durationContrasts(table: MatchTable, windows: readonly DurationWindow[], rho: number, winner: Uint8Array = table.winner): DurationContrast[] {
  return durationContrastsWithLayout(createDurationLayout(table, windows), rho, winner)
}
