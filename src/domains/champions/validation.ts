import {
  compareProfiles,
  countTable,
  enemyProfiles,
  hashSeed,
  inferTable,
  isCanonical,
  ONE_SIDED_Z95,
  seededRandom,
  wilsonInterval,
  type CountedTable,
  type MatchTable,
  type TableInference,
} from './internal/inference.ts'
import type {
  PublishedListCheck,
  PublishedPriorSdRange,
  PublishedProfileSignal,
  PublishedStabilityCheck,
  PublishedValidation,
} from './published.ts'
import type { DurationWindow } from './types.ts'

/**
 * Reproducible checks of the inference layer: a permuted-outcome null, a time-split stability
 * check, repeated-player sensitivity and short-game sensitivity. Every run reuses the
 * production estimators on a modified copy of the same match table.
 */
export interface ValidationOptions {
  minCellGames: number
  minRoleGames: number
  minSimilarityDimensions: number
  priorMinGames: number
  permutations: number
  bootstrapReplicates: number
  listSize: number
  seed: number
  durationWindows: readonly DurationWindow[]
  shortGameSeconds: number
  archiveShortGames?: { under15Minutes: number; surrendered: number; surrenderedUnder15Minutes: number }
}

interface Fitted {
  counted: CountedTable
  inference: TableInference
}

type Direction = 1 | -1
interface Listed { cell: number; direction: Direction }

function fit(table: MatchTable, options: ValidationOptions, count: Parameters<typeof countTable>[1] = {}, clusterAdjust = true): Fitted {
  const counted = countTable(table, count)
  return { counted, inference: inferTable(counted, { priorMinGames: options.priorMinGames, intervalMinGames: Number.POSITIVE_INFINITY, clusterAdjust }) }
}

const median = (values: readonly number[]): number | null => quantile(values, 0.5)

function quantile(values: readonly number[], q: number): number | null {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const position = (sorted.length - 1) * q
  const lower = Math.floor(position)
  const upper = Math.ceil(position)
  return sorted[lower]! + (sorted[upper]! - sorted[lower]!) * (position - lower)
}

const mean = (values: readonly number[]): number | null => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : null)

/** Supported cells per list scope, as the UI shows them: enemy lane cells and all ally cells. */
function scopes(fitted: Fitted, minCellGames: number): number[][] {
  const grouped = new Map<string, number[]>()
  fitted.counted.cells.forEach((cell, index) => {
    if (cell.games < minCellGames) return
    const focal = fitted.counted.rows[cell.focal]!
    const other = fitted.counted.rows[cell.other]!
    if (cell.relation === 'enemy' && focal.role !== other.role) return
    const key = `${cell.focal}|${cell.relation}`
    let list = grouped.get(key)
    if (!list) {
      list = []
      grouped.set(key, list)
    }
    list.push(index)
  })
  return [...grouped.values()]
}

/**
 * raw: top and bottom raw associations. ranked: top and bottom shrunken values. shrunk: shrunken
 * values whose 95% interval excludes zero.
 */
function buildLists(fitted: Fitted, scopeList: number[][], method: 'raw' | 'ranked' | 'shrunk', size: number): Listed[][] {
  const { inference } = fitted
  return scopeList.map(cells => {
    if (method !== 'shrunk') {
      const value = (c: number) => (method === 'raw' ? inference.cells[c]!.association : inference.cells[c]!.posterior.mean)
      const byValue = [...cells].sort((a, b) => value(b) - value(a) || a - b)
      return [
        ...byValue.slice(0, size).map(cell => ({ cell, direction: 1 as const })),
        ...byValue.reverse().slice(0, size).map(cell => ({ cell, direction: -1 as const })),
      ]
    }
    const above = cells.filter(c => inference.cells[c]!.posterior.evidence === 'above')
      .sort((a, b) => inference.cells[b]!.posterior.mean - inference.cells[a]!.posterior.mean || a - b)
    const below = cells.filter(c => inference.cells[c]!.posterior.evidence === 'below')
      .sort((a, b) => inference.cells[a]!.posterior.mean - inference.cells[b]!.posterior.mean || a - b)
    return [
      ...above.slice(0, size).map(cell => ({ cell, direction: 1 as const })),
      ...below.slice(0, size).map(cell => ({ cell, direction: -1 as const })),
    ]
  })
}

function listCheck(fitted: Fitted, lists: Listed[][], method: 'raw' | 'shrunk'): PublishedListCheck {
  const values: number[] = []
  let scopesWithEntries = 0
  for (const list of lists) {
    if (list.length) scopesWithEntries++
    for (const entry of list) {
      const inferred = fitted.inference.cells[entry.cell]!
      values.push(Math.abs(method === 'raw' ? inferred.association : inferred.posterior.mean))
    }
  }
  return { listedEntries: values.length, scopesWithEntries, meanAbsListed: mean(values) }
}

function clearCanonicalCells(fitted: Fitted, minCellGames: number): number {
  let clear = 0
  fitted.counted.cells.forEach((cell, index) => {
    if (cell.games >= minCellGames && isCanonical(fitted.counted, cell) && fitted.inference.cells[index]!.posterior.evidence !== 'unclear') clear++
  })
  return clear
}

function priorSdRange(groups: TableInference['groups']): PublishedPriorSdRange {
  const fitted = groups.filter(g => g.estimationCells > 0)
  return {
    mean: mean(fitted.map(g => g.priorSd)) ?? 0,
    max: Math.max(0, ...fitted.map(g => g.priorSd)),
    maxUpper95: Math.max(0, ...fitted.map(g => g.priorSdUpper95)),
  }
}

/** Pairwise same-role profile comparisons, as the similarity panel ranks them. */
function profileSignal(fitted: Fitted, minCellGames: number, minDimensions: number): PublishedProfileSignal {
  const profiles = enemyProfiles(fitted.counted, fitted.inference, minCellGames)
  const byRole = new Map<string, number[]>()
  for (const row of profiles.keys()) {
    const role = fitted.counted.rows[row]!.role
    byRole.set(role, [...(byRole.get(role) ?? []), row])
  }
  const z: number[] = []
  for (const rows of byRole.values()) {
    for (let i = 0; i < rows.length; i++) {
      for (let j = i + 1; j < rows.length; j++) {
        const comparison = compareProfiles(profiles.get(rows[i]!), profiles.get(rows[j]!))
        if (comparison.commonOpponents >= minDimensions && comparison.excessZ !== null) z.push(comparison.excessZ)
      }
    }
  }
  return {
    pairs: z.length,
    meanExcessZ: mean(z),
    shareBeyondNoise: z.length ? z.filter(value => value > ONE_SIDED_Z95).length / z.length : null,
  }
}

function averageSignals(signals: PublishedProfileSignal[]): PublishedProfileSignal {
  const defined = (values: Array<number | null>) => values.filter((v): v is number => v !== null)
  return {
    pairs: mean(signals.map(s => s.pairs)) ?? 0,
    meanExcessZ: mean(defined(signals.map(s => s.meanExcessZ))),
    shareBeyondNoise: mean(defined(signals.map(s => s.shareBeyondNoise))),
  }
}

function averageChecks(checks: PublishedListCheck[]): PublishedListCheck {
  const means = checks.map(c => c.meanAbsListed).filter((v): v is number => v !== null)
  return {
    listedEntries: mean(checks.map(c => c.listedEntries)) ?? 0,
    scopesWithEntries: mean(checks.map(c => c.scopesWithEntries)) ?? 0,
    meanAbsListed: mean(means),
  }
}

function shuffled(source: Uint8Array, random: () => number): Uint8Array {
  const copy = source.slice()
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1))
    const t = copy[i]!
    copy[i] = copy[j]!
    copy[j] = t
  }
  return copy
}

function cellKey(counted: CountedTable, index: number): string {
  const cell = counted.cells[index]!
  const focal = counted.rows[cell.focal]!
  const other = counted.rows[cell.other]!
  return `${cell.relation}|${focal.role}:${focal.championId}|${other.role}:${other.championId}`
}

function stability(early: Fitted, late: Fitted, lists: Listed[][], method: 'raw' | 'ranked' | 'shrunk', minCellGames: number): PublishedStabilityCheck {
  const lateIndex = new Map<string, number>()
  late.counted.cells.forEach((_, index) => lateIndex.set(cellKey(late.counted, index), index))
  const estimate = (index: number) => {
    const inferred = early.inference.cells[index]!
    return method === 'raw' ? inferred.association : inferred.posterior.mean
  }

  let listed = 0
  let agree = 0
  const earlyValues: number[] = []
  const lateValues: number[] = []
  for (const list of lists) {
    for (const entry of list) {
      const lateCell = lateIndex.get(cellKey(early.counted, entry.cell))
      if (lateCell === undefined) continue
      listed++
      const observed = late.inference.cells[lateCell]!.association
      if (entry.direction * observed > 0) agree++
      earlyValues.push(entry.direction * estimate(entry.cell))
      lateValues.push(entry.direction * observed)
    }
  }

  let sxy = 0
  let sxx = 0
  early.counted.cells.forEach((cell, index) => {
    if (cell.games < minCellGames || !isCanonical(early.counted, cell)) return
    const lateCell = lateIndex.get(cellKey(early.counted, index))
    if (lateCell === undefined) return
    const w = late.counted.cells[lateCell]!.games
    const x = estimate(index)
    sxy += w * x * late.inference.cells[lateCell]!.association
    sxx += w * x * x
  })

  return {
    listedCells: listed,
    signAgreement: listed ? agree / listed : null,
    meanEarlyEstimate: mean(earlyValues),
    meanLateObserved: mean(lateValues),
    calibrationSlope: sxx > 0 ? sxy / sxx : null,
  }
}

type ClearStatus = 'above' | 'below' | 'neither'
const clearOf50 = (ci: [number, number] | null): ClearStatus => (ci === null ? 'neither' : ci[0] > 0.5 ? 'above' : ci[1] < 0.5 ? 'below' : 'neither')
const rowKey = (row: { role: string; championId: number }) => `${row.role}:${row.championId}`

function repeatPlayers(table: MatchTable, fitted: Fitted, options: ValidationOptions): PublishedValidation['repeatPlayers'] {
  const gamesPerPlayer = new Int32Array(table.players)
  let keyed = 0
  for (let s = 0; s < table.player.length; s++) {
    const p = table.player[s]!
    if (p >= 0) {
      gamesPerPlayer[p]!++
      keyed++
    }
  }
  let from5 = 0
  let from20 = 0
  for (const n of gamesPerPlayer) {
    if (n >= 5) from5 += n
    if (n >= 20) from20 += n
  }

  const { counted, inference } = fitted
  const supported = counted.rows.map((row, index) => ({ row, index })).filter(({ row }) => row.games >= options.minRoleGames)
  const deffs = supported.map(({ index }) => inference.rows[index]!.designEffect)
  const widthRatios = supported.map(({ index }) => {
    const r = inference.rows[index]!
    return (r.wilson95![1] - r.wilson95![0]) / (r.naiveWilson95![1] - r.naiveWilson95![0])
  })

  // Player-clustered bootstrap SE of each supported row's win rate, against the model SE.
  const supportedIndex = new Map(supported.map(({ row, index }) => [rowKey(row), index]))
  const clusters = new Map<number, Map<number, [number, number]>>()
  const roles = ['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY']
  for (let g = 0; g < table.games; g++) {
    for (let i = 0; i < 10; i++) {
      const s = g * 10 + i
      const r = table.role[s]!
      if (r < 0) continue
      const index = supportedIndex.get(`${roles[r]}:${table.champion[s]}`)
      if (index === undefined) continue
      let byPlayer = clusters.get(index)
      if (!byPlayer) {
        byPlayer = new Map()
        clusters.set(index, byPlayer)
      }
      const p = table.player[s]! >= 0 ? table.player[s]! : table.players + s
      const entry = byPlayer.get(p) ?? [0, 0]
      entry[0]++
      if (table.team[s] === table.winner[g]) entry[1]++
      byPlayer.set(p, entry)
    }
  }
  const seRatios: number[] = []
  for (const { index } of supported) {
    const list = [...(clusters.get(index) ?? new Map()).entries()].sort(([a], [b]) => a - b).map(([, v]) => v)
    const random = seededRandom(hashSeed(options.seed, 7, index))
    const draws: number[] = []
    for (let b = 0; b < options.bootstrapReplicates; b++) {
      let n = 0
      let w = 0
      for (let c = 0; c < list.length; c++) {
        const [cn, cw] = list[Math.floor(random() * list.length)]!
        n += cn
        w += cw
      }
      draws.push(w / n)
    }
    const m = mean(draws)!
    const bootSe = Math.sqrt(draws.reduce((sum, d) => sum + (d - m) ** 2, 0) / (draws.length - 1))
    const r = inference.rows[index]!
    const modelSe = Math.sqrt(r.winRate! * (1 - r.winRate!) / r.effectiveGames)
    if (modelSe > 0) seRatios.push(bootSe / modelSe)
  }

  const unclustered = { counted, inference: inferTable(counted, { priorMinGames: options.priorMinGames, intervalMinGames: Number.POSITIVE_INFINITY, clusterAdjust: false }) }
  const totalGames = supported.reduce((sum, { row }) => sum + row.games, 0)
  return {
    available: table.players > 0,
    distinctPlayers: table.players,
    participantGamesWithKey: keyed,
    shareFromPlayersWith5Plus: keyed ? from5 / keyed : null,
    shareFromPlayersWith20Plus: keyed ? from20 / keyed : null,
    playerCorrelation: inference.playerCorrelation,
    supportedRows: supported.length,
    designEffect: deffs.length ? { median: median(deffs)!, p90: quantile(deffs, 0.9)!, max: Math.max(...deffs) } : null,
    effectiveGamesShare: totalGames ? supported.reduce((sum, { index }) => sum + inference.rows[index]!.effectiveGames, 0) / totalGames : null,
    rowsClearOf50Naive: supported.filter(({ index }) => clearOf50(inference.rows[index]!.naiveWilson95) !== 'neither').length,
    rowsClearOf50Clustered: supported.filter(({ index }) => clearOf50(inference.rows[index]!.wilson95) !== 'neither').length,
    medianWidthRatio: median(widthRatios),
    bootstrap: seRatios.length
      ? { replicates: options.bootstrapReplicates, medianSeRatio: median(seRatios)!, p10SeRatio: quantile(seRatios, 0.1)!, p90SeRatio: quantile(seRatios, 0.9)! }
      : null,
    clearCellsWithoutClustering: clearCanonicalCells(unclustered, options.minCellGames),
    clearCellsWithClustering: clearCanonicalCells(fitted, options.minCellGames),
  }
}

function shortGames(table: MatchTable, fitted: Fitted, options: ValidationOptions): PublishedValidation['shortGames'] {
  const include = new Uint8Array(table.games)
  let under = 0
  for (let g = 0; g < table.games; g++) {
    const keep = table.durationSeconds[g]! >= options.shortGameSeconds
    include[g] = keep ? 1 : 0
    if (!keep) under++
  }
  const trimmed = fit(table, options, { include })
  const trimmedIndex = new Map(trimmed.counted.rows.map((row, index) => [rowKey(row), index]))
  const shifts: number[] = []
  let statusChanges = 0
  fitted.counted.rows.forEach((row, index) => {
    if (row.games < options.minRoleGames) return
    const other = trimmedIndex.get(rowKey(row))
    const full = fitted.inference.rows[index]!
    const cut = other === undefined ? null : trimmed.inference.rows[other]!
    if (cut?.winRate == null) return
    shifts.push(Math.abs(cut.winRate - full.winRate!))
    if (clearOf50(cut.wilson95) !== clearOf50(full.wilson95)) statusChanges++
  })

  const window = [...options.durationWindows].sort((a, b) => a.minSeconds - b.minSeconds)[0]
  const bucketShifts: number[] = []
  let bucketChanges = 0
  if (window) {
    const all = new Map<string, [number, number]>()
    const cut = new Map<string, [number, number]>()
    const roles = ['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY']
    for (let g = 0; g < table.games; g++) {
      const d = table.durationSeconds[g]!
      if (d < window.minSeconds || (window.maxSeconds !== null && d >= window.maxSeconds)) continue
      for (let i = 0; i < 10; i++) {
        const s = g * 10 + i
        const r = table.role[s]!
        if (r < 0) continue
        const key = `${roles[r]}:${table.champion[s]}`
        const won = table.team[s] === table.winner[g] ? 1 : 0
        for (const [map, use] of [[all, true], [cut, include[g] === 1]] as const) {
          if (!use) continue
          const entry = map.get(key) ?? [0, 0]
          entry[0]++
          entry[1] += won
          map.set(key, entry)
        }
      }
    }
    for (const [key, [n, w]] of all) {
      if (n < options.minCellGames) continue
      const [cn, cw] = cut.get(key) ?? [0, 0]
      if (cn === 0) continue
      bucketShifts.push(Math.abs(cw / cn - w / n))
      if (clearOf50(wilsonInterval(cw / cn, cn)) !== clearOf50(wilsonInterval(w / n, n))) bucketChanges++
    }
  }

  return {
    under15Minutes: options.archiveShortGames?.under15Minutes ?? under,
    surrendered: options.archiveShortGames?.surrendered ?? null,
    surrenderedUnder15Minutes: options.archiveShortGames?.surrenderedUnder15Minutes ?? null,
    supportedRows: shifts.length,
    maxWinRateShift: shifts.length ? Math.max(...shifts) : null,
    medianWinRateShift: median(shifts),
    rowsChangingClearOf50: statusChanges,
    shortestBucket: {
      label: window?.label ?? '',
      buckets: bucketShifts.length,
      maxShift: bucketShifts.length ? Math.max(...bucketShifts) : null,
      medianShift: median(bucketShifts),
      bucketsChangingClearOf50: bucketChanges,
    },
  }
}

function extremes(fitted: Fitted, minCellGames: number): PublishedValidation['extremes'] {
  const supported = fitted.counted.cells.map((cell, index) => ({ cell, index })).filter(({ cell }) => cell.games >= minCellGames)
  const top = (value: (index: number) => number) => median(
    [...supported].sort((a, b) => value(b.index) - value(a.index) || a.index - b.index).slice(0, 200).map(({ cell }) => cell.games),
  )
  return {
    supportedCells: supported.length,
    medianGamesAll: median(supported.map(({ cell }) => cell.games)),
    medianGamesTop200Raw: top(i => Math.abs(fitted.inference.cells[i]!.association)),
    medianGamesTop200Shrunk: top(i => Math.abs(fitted.inference.cells[i]!.posterior.mean)),
  }
}

const pct = (value: number | null, digits = 0) => (value === null ? 'n/a' : `${(value * 100).toFixed(digits)}%`)
const pp = (value: number | null) => {
  if (value === null) return 'n/a'
  const fixed = (value * 100).toFixed(1)
  return `${fixed === '-0.0' ? '0.0' : fixed} pp`
}

export function validateInference(table: MatchTable, options: ValidationOptions): PublishedValidation {
  const observed = fit(table, options)
  const observedScopes = scopes(observed, options.minCellGames)
  const observedBefore = listCheck(observed, buildLists(observed, observedScopes, 'raw', options.listSize), 'raw')
  const observedAfter = listCheck(observed, buildLists(observed, observedScopes, 'shrunk', options.listSize), 'shrunk')
  const observedClear = clearCanonicalCells(observed, options.minCellGames)

  const permutedBefore: PublishedListCheck[] = []
  const permutedAfter: PublishedListCheck[] = []
  const permutedClear: number[] = []
  const permutedPriors: TableInference['groups'] = []
  const permutedSignals: PublishedProfileSignal[] = []
  for (let i = 0; i < options.permutations; i++) {
    const permuted = fit(table, options, { winner: shuffled(table.winner, seededRandom(hashSeed(options.seed, 1, i))) })
    const permutedScopes = scopes(permuted, options.minCellGames)
    permutedBefore.push(listCheck(permuted, buildLists(permuted, permutedScopes, 'raw', options.listSize), 'raw'))
    permutedAfter.push(listCheck(permuted, buildLists(permuted, permutedScopes, 'shrunk', options.listSize), 'shrunk'))
    permutedClear.push(clearCanonicalCells(permuted, options.minCellGames))
    permutedPriors.push(...permuted.inference.groups)
    permutedSignals.push(profileSignal(permuted, options.minCellGames, options.minSimilarityDimensions))
  }
  const clearCellsMean = mean(permutedClear) ?? 0

  const order = Array.from({ length: table.games }, (_, g) => g).sort((a, b) => table.startMs[a]! - table.startMs[b]! || a - b)
  const splitIndex = Math.floor(table.games / 2)
  const splitAtMs = table.games ? table.startMs[order[splitIndex]!]! : 0
  const earlyMask = new Uint8Array(table.games)
  const lateMask = new Uint8Array(table.games)
  order.forEach((g, rank) => {
    if (rank < splitIndex) earlyMask[g] = 1
    else lateMask[g] = 1
  })
  const early = fit(table, options, { include: earlyMask })
  const late = fit(table, options, { include: lateMask })
  const earlyScopes = scopes(early, options.minCellGames)
  const timeBefore = stability(early, late, buildLists(early, earlyScopes, 'raw', options.listSize), 'raw', options.minCellGames)
  const timeRanked = stability(early, late, buildLists(early, earlyScopes, 'ranked', options.listSize), 'ranked', options.minCellGames)
  const timeAfter = stability(early, late, buildLists(early, earlyScopes, 'shrunk', options.listSize), 'shrunk', options.minCellGames)
  const observedPriors = priorSdRange(observed.inference.groups)
  const observedSignal = profileSignal(observed, options.minCellGames, options.minSimilarityDimensions)
  const nullSignal = averageSignals(permutedSignals)
  const nullPriors = priorSdRange(permutedPriors)

  const players = repeatPlayers(table, observed, options)
  const short = shortGames(table, observed, options)
  const extreme = extremes(observed, options.minCellGames)
  const falseShare = observedClear > 0 ? clearCellsMean / observedClear : null

  const summary = [
    `Permuted outcomes (${options.permutations} runs): the raw method still lists ${Math.round(averageChecks(permutedBefore).listedEntries)} best/worst entries (mean |association| ${pp(averageChecks(permutedBefore).meanAbsListed)}), against ${observedBefore.listedEntries} on the real data (${pp(observedBefore.meanAbsListed)}). The shrunken method lists ${averageChecks(permutedAfter).listedEntries.toFixed(1)} entries on average under the null and ${observedAfter.listedEntries} on the real data.`,
    `Clear pairs (shrunken 95% interval excludes zero, each unordered pair once): ${observedClear} on the real data, ${clearCellsMean.toFixed(1)} on average under permutation (estimated false-discovery share ${pct(falseShare, 1)}).`,
    `Prior SD of true pair associations, averaged over the relation and role-pair groups: ${pp(observedPriors.mean)} on the real data (largest ${pp(observedPriors.max)}, largest 95% upper bound ${pp(observedPriors.maxUpper95)}), against ${pp(nullPriors.mean)} under permutation (largest ${pp(nullPriors.max)}).`,
    `Time split at ${new Date(splitAtMs).toISOString().slice(0, 10)}: early-half raw extremes keep their sign in ${pct(timeBefore.signAgreement)} of late-half cells (early mean ${pp(timeBefore.meanEarlyEstimate)}, late ${pp(timeBefore.meanLateObserved)}, calibration slope ${timeBefore.calibrationSlope?.toFixed(2) ?? 'n/a'}). Top and bottom shrunken values: ${pct(timeRanked.signAgreement)} keep their sign (early ${pp(timeRanked.meanEarlyEstimate)}, late ${pp(timeRanked.meanLateObserved)}, slope ${timeRanked.calibrationSlope?.toFixed(2) ?? 'n/a'}). Clear shrunken extremes: ${timeAfter.listedCells} listed${timeAfter.listedCells ? `, ${pct(timeAfter.signAgreement)} keep their sign (early ${pp(timeAfter.meanEarlyEstimate)}, late ${pp(timeAfter.meanLateObserved)})` : ''}.`,
    `Similar champions: ${pct(observedSignal.shareBeyondNoise, 1)} of ${observedSignal.pairs.toLocaleString('en-US')} same-role profile pairs (≥${options.minSimilarityDimensions} shared opponents) differ beyond sampling noise at the 5% level, against ${pct(nullSignal.shareBeyondNoise, 1)} with permuted outcomes (mean excess z ${observedSignal.meanExcessZ?.toFixed(2) ?? 'n/a'} vs ${nullSignal.meanExcessZ?.toFixed(2) ?? 'n/a'}). When these are close, the similarity order is mostly noise.`,
    players.available
      ? `Repeated players: ${players.distinctPlayers.toLocaleString('en-US')} distinct players; ${pct(players.shareFromPlayersWith5Plus)} of participant games come from players with 5+ games. Pooled intra-player correlation ${players.playerCorrelation.toFixed(4)}; median champion-role design effect ${players.designEffect?.median.toFixed(2) ?? 'n/a'} (max ${players.designEffect?.max.toFixed(2) ?? 'n/a'}). Win-rate intervals clear of 50%: ${players.rowsClearOf50Naive} independent-games vs ${players.rowsClearOf50Clustered} clustered. Player bootstrap SE / model SE median ${players.bootstrap?.medianSeRatio.toFixed(2) ?? 'n/a'}.`
      : 'Repeated players: no player keys in this dataset, so intervals assume every game has different players.',
    `Short games: ${short.under15Minutes} games under 15 minutes${short.surrenderedUnder15Minutes !== null ? ` (${short.surrenderedUnder15Minutes} surrenders)` : ''}. Excluding them moves supported win rates by at most ${pp(short.maxWinRateShift)} (median ${pp(short.medianWinRateShift)}); ${short.rowsChangingClearOf50} rows change whether their interval clears 50%. In the ${short.shortestBucket.label} bucket the largest shift is ${pp(short.shortestBucket.maxShift)}.`,
    `The 200 most extreme raw associations have a median of ${extreme.medianGamesTop200Raw ?? 'n/a'} games against ${extreme.medianGamesAll ?? 'n/a'} for all supported cells; the 200 most extreme shrunken values have a median of ${extreme.medianGamesTop200Shrunk ?? 'n/a'} games.`,
  ]

  return {
    version: 1,
    seed: options.seed,
    nullSimulation: {
      permutations: options.permutations,
      description: 'Match winners are shuffled across games, which keeps every draft and player but removes all champion and pair effects. Each run refits baselines, the player correlation and the priors.',
      observed: { before: observedBefore, after: observedAfter, clearCells: observedClear, priorSd: observedPriors },
      permuted: {
        before: averageChecks(permutedBefore),
        after: averageChecks(permutedAfter),
        clearCellsMean,
        clearCellsMax: Math.max(0, ...permutedClear),
        priorSd: nullPriors,
      },
      estimatedFalseDiscoveryShare: falseShare,
    },
    timeSplit: {
      splitAt: new Date(splitAtMs).toISOString(),
      earlyGames: splitIndex,
      lateGames: table.games - splitIndex,
      description: 'Lists come from the earlier half of games by start time and are checked against the later half, which is fitted on its own.',
      before: timeBefore,
      ranked: timeRanked,
      after: timeAfter,
    },
    similarity: { minDimensions: options.minSimilarityDimensions, observed: observedSignal, permuted: nullSignal },
    repeatPlayers: players,
    shortGames: short,
    extremes: extreme,
    summary,
  }
}
