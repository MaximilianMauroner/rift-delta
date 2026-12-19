import { sortedQuantile } from '../../shared/statistics.ts'
import {
  countLayout,
  countTable,
  hashSeed,
  inferTable,
  isCanonical,
  recount,
  seededRandom,
  type CountedTable,
  type MatchTable,
  type TableInference,
} from './internal/inference.ts'
import { durationContrasts, durationVerdicts } from './internal/duration.ts'
import { matchupSpreads, spreadPairKey, SPREAD_MIN_CELLS, SPREAD_MIN_COVERAGE } from './internal/spread.ts'
import {
  PUBLISHED_CHAMPIONS_VERSION,
  ROLE_LABELS,
  type PublishedListCheck,
  type PublishedPriorSdRange,
  type PublishedSlope,
  type PublishedSpreadCheck,
  type PublishedSpreadSignal,
  type PublishedStabilityCheck,
  type PublishedValidation,
  slopeHalfWidth,
  slopeShowsSignal,
} from './published.ts'
import { ROLES, type DurationWindow } from './types.ts'

export { spreadPairKey }

/**
 * The spread-signal rule. The lanes and the cross-role pairs are two families. Each holds this
 * familywise error rate: a pair passes when its exact permutation p, (k + 1)/(runs + 1), is at most
 * this rate over the number of tested pairs in its family (Bonferroni).
 */
export const SPREAD_SIGNAL_FWER = 0.05
/** Shuffled runs for every pair. A lane needs all 99 to reach p = 0.01, its share of 5% over five lanes. */
export const SPREAD_SIGNAL_RUNS = 99
/** A lane or cross-role pair at or below this p after the first runs... */
export const SPREAD_SIGNAL_EXTEND_AT = 0.05
/** ...gets this many runs in total, so it can reach p = 1/400 = 0.0025, its share of 5% over 20 pairs. */
export const SPREAD_SIGNAL_EXTENDED_RUNS = 399

/**
 * Reproducible checks of the inference layer: a permuted-outcome null, a time-split stability
 * check, the map-side term, repeated-player sensitivity and short-game sensitivity. Every run
 * reuses the production estimators on a modified copy of the same match table.
 */
export interface ValidationOptions {
  minCellGames: number
  minRoleGames: number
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

function fit(table: MatchTable, options: ValidationOptions, count: Parameters<typeof countTable>[1] = {}): Fitted {
  return fitCounted(countTable(table, count), options)
}

function fitCounted(counted: CountedTable, options: ValidationOptions): Fitted {
  return { counted, inference: inferTable(counted, { priorMinGames: options.priorMinGames, intervalMinGames: Number.POSITIVE_INFINITY }) }
}

const canonicalIndex = (counted: CountedTable, index: number) => (isCanonical(counted, counted.cells[index]!) ? index : counted.cells[index]!.reverse)

/**
 * Every scope lists a pair from its own side, so an enemy lane pair or an ally pair can appear in two
 * scopes. Keep the first entry of each unordered pair.
 */
function uniquePairs(fitted: Fitted, lists: Listed[][]): Listed[] {
  const seen = new Set<number>()
  const out: Listed[] = []
  for (const list of lists) {
    for (const entry of list) {
      const key = canonicalIndex(fitted.counted, entry.cell)
      if (seen.has(key)) continue
      seen.add(key)
      out.push(entry)
    }
  }
  return out
}

const median = (values: readonly number[]): number | null => quantile(values, 0.5)

function quantile(values: readonly number[], q: number): number | null {
  if (!values.length) return null
  return sortedQuantile(values.toSorted((a, b) => a - b), q)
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
  const values = uniquePairs(fitted, lists).map(entry => {
    const inferred = fitted.inference.cells[entry.cell]!
    return Math.abs(method === 'raw' ? inferred.association : inferred.posterior.mean)
  })
  return { listedPairs: values.length, scopesWithEntries: lists.filter(list => list.length).length, meanAbsListed: mean(values) }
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

function averageChecks(checks: PublishedListCheck[]): PublishedListCheck {
  const means = checks.map(c => c.meanAbsListed).filter((v): v is number => v !== null)
  return {
    listedPairs: mean(checks.map(c => c.listedPairs)) ?? 0,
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
  const entries = uniquePairs(early, lists)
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
  for (const entry of entries) {
    const lateCell = lateIndex.get(cellKey(early.counted, entry.cell))
    if (lateCell === undefined) continue
    listed++
    const observed = late.inference.cells[lateCell]!.association
    if (entry.direction * observed > 0) agree++
    earlyValues.push(entry.direction * estimate(entry.cell))
    lateValues.push(entry.direction * observed)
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

/**
 * Late raw association on the early shrunken estimate per kind of pair, each unordered pair once,
 * through the origin and weighted by late games, with a sandwich standard error.
 */
function slopes(early: Fitted, late: Fitted, minCellGames: number): PublishedValidation['timeSplit']['slopes'] {
  const lateIndex = new Map<string, number>()
  late.counted.cells.forEach((_, index) => lateIndex.set(cellKey(late.counted, index), index))
  const sums = { lane: [] as Array<[number, number, number]>, crossRole: [] as Array<[number, number, number]>, ally: [] as Array<[number, number, number]> }
  early.counted.cells.forEach((cell, index) => {
    if (cell.games < minCellGames || !isCanonical(early.counted, cell)) return
    const lateCell = lateIndex.get(cellKey(early.counted, index))
    if (lateCell === undefined) return
    const kind = cell.relation === 'ally' ? 'ally' : early.counted.rows[cell.focal]!.role === early.counted.rows[cell.other]!.role ? 'lane' : 'crossRole'
    sums[kind].push([late.counted.cells[lateCell]!.games, early.inference.cells[index]!.posterior.mean, late.inference.cells[lateCell]!.association])
  })
  const slope = (points: Array<[number, number, number]>): PublishedSlope => {
    let sxx = 0
    let sxy = 0
    for (const [w, x, y] of points) {
      sxx += w * x * x
      sxy += w * x * y
    }
    if (!(sxx > 0)) return { cells: points.length, slope: null, se: null }
    const b = sxy / sxx
    let meat = 0
    for (const [w, x, y] of points) meat += (w * x * (y - b * x)) ** 2
    return { cells: points.length, slope: b, se: Math.sqrt(meat) / sxx }
  }
  return { lane: slope(sums.lane), crossRole: slope(sums.crossRole), ally: slope(sums.ally) }
}

/** Fitted typical spread (faced mix) per role pair with estimated champions, keyed by spreadPairKey. */
export type TypicalSpreads = ReadonlyMap<string, number>

interface SpreadRun {
  /** Lane spreads only, as earlier versions reported them. */
  check: PublishedSpreadCheck
  typical: TypicalSpreads
}

function spreadRun(fitted: Fitted, minCellGames: number): SpreadRun {
  const fitResult = matchupSpreads(fitted.counted, fitted.inference, { minCellGames, minCells: SPREAD_MIN_CELLS, minCoverage: SPREAD_MIN_COVERAGE, weightings: ['faced'] })
  const lane = fitResult.spreads.flatMap(s => (s.faced && s.otherRole === fitted.counted.rows[s.focal]!.role ? [s.faced.posterior] : []))
  const faced = fitResult.groups.filter(g => g.weighting === 'faced')
  const laneFaced = faced.filter(g => g.role === g.otherRole)
  return {
    check: {
      champions: lane.length,
      meanSpread: mean(lane.map(p => p.mean)),
      meanTypical: mean(laneFaced.map(g => g.typical)),
      meanDataWeight: mean(lane.map(p => p.dataWeight)),
    },
    typical: new Map(faced.map(g => [spreadPairKey(g.role, g.otherRole), g.typical])),
  }
}

/**
 * Applies the spread-signal rule (SPREAD_SIGNAL_FWER) to every role pair fitted on the real data. A run
 * counts for a pair only when it fitted that pair, so pairs can have different numbers of runs.
 */
export function spreadSignal(observed: TypicalSpreads, permuted: ReadonlyArray<TypicalSpreads>): PublishedSpreadSignal[] {
  const familyOf = (key: string) => {
    const [role, otherRole] = key.split('|')
    return role === otherRole ? 'lane' as const : 'cross-role' as const
  }
  const familySize = { lane: 0, 'cross-role': 0 }
  for (const key of observed.keys()) familySize[familyOf(key)]++
  return ROLES.flatMap(role => ROLES.flatMap((otherRole): PublishedSpreadSignal[] => {
    const key = spreadPairKey(role, otherRole)
    const real = observed.get(key)
    if (real === undefined) return []
    const family = familyOf(key)
    const nulls = permuted.flatMap(run => (run.has(key) ? [run.get(key)!] : []))
    const runsAtOrAbove = nulls.filter(value => value >= real).length
    const pValue = (runsAtOrAbove + 1) / (nulls.length + 1)
    const threshold = SPREAD_SIGNAL_FWER / familySize[family]
    return [{
      role,
      otherRole,
      family,
      observedTypical: real,
      nullTypicalMax: nulls.length ? Math.max(...nulls) : null,
      nullTypicalMean: mean(nulls),
      runs: nulls.length,
      runsAtOrAbove,
      pValue,
      threshold,
      separates: pValue <= threshold,
    }]
  }))
}

/** Role pairs that get extra shuffled runs: p ≤ SPREAD_SIGNAL_EXTEND_AT with fewer than SPREAD_SIGNAL_EXTENDED_RUNS runs. */
export function spreadSignalExtensions(signal: readonly PublishedSpreadSignal[]): Set<string> {
  return new Set(signal
    .filter(s => s.pValue <= SPREAD_SIGNAL_EXTEND_AT && s.runs < SPREAD_SIGNAL_EXTENDED_RUNS)
    .map(s => spreadPairKey(s.role, s.otherRole)))
}

function averageSpreadChecks(checks: PublishedSpreadCheck[]): PublishedSpreadCheck {
  const defined = (values: Array<number | null>) => values.filter((v): v is number => v !== null)
  return {
    champions: mean(checks.map(c => c.champions)) ?? 0,
    meanSpread: mean(defined(checks.map(c => c.meanSpread))),
    meanTypical: mean(defined(checks.map(c => c.meanTypical))),
    meanDataWeight: mean(defined(checks.map(c => c.meanDataWeight))),
  }
}

/** Game-length verdicts against the champion's own rate and against 50%. */
function durationVerdictCount(table: MatchTable, options: ValidationOptions, rho: number, winner?: Uint8Array): { own: number; half: number } {
  const { verdicts, half } = durationVerdicts(durationContrasts(table, options.durationWindows, rho, winner), options.minCellGames)
  return { own: verdicts.filter(v => v !== null).length, half: half.filter(h => h.verdict !== null).length }
}

/** The map-side term: how far it moves the expected rate of supported cells and which verdicts it changes. */
function sideCheck(fitted: Fitted, options: ValidationOptions): PublishedValidation['side'] {
  const { counted, inference } = fitted
  const without = inferTable(counted, { priorMinGames: options.priorMinGames, intervalMinGames: Number.POSITIVE_INFINITY, sideAdjust: false })
  const shifts: number[] = []
  let verdictChanges = 0
  counted.cells.forEach((cell, index) => {
    if (cell.games < options.minCellGames) return
    shifts.push(Math.abs(inference.cells[index]!.expectedProbability - without.cells[index]!.expectedProbability))
    if (isCanonical(counted, cell) && inference.cells[index]!.posterior.evidence !== without.cells[index]!.posterior.evidence) verdictChanges++
  })
  const share = counted.redWins / counted.games
  return {
    redWinShare: share,
    games: counted.games,
    z: (share - 0.5) / Math.sqrt(0.25 / counted.games),
    supportedCells: shifts.length,
    meanExpectedShift: mean(shifts) ?? 0,
    maxExpectedShift: Math.max(0, ...shifts),
    verdictChanges,
    clearPairsWithoutSide: clearCanonicalCells({ counted, inference: without }, options.minCellGames),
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
  for (let g = 0; g < table.games; g++) {
    for (let i = 0; i < 10; i++) {
      const s = g * 10 + i
      const r = table.role[s]!
      if (r < 0) continue
      const index = supportedIndex.get(`${ROLES[r]}:${table.champion[s]}`)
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
  if (window) {
    const all = new Map<string, [number, number]>()
    const cut = new Map<string, [number, number]>()
    for (let g = 0; g < table.games; g++) {
      const d = table.durationSeconds[g]!
      if (d < window.minSeconds || (window.maxSeconds !== null && d >= window.maxSeconds)) continue
      for (let i = 0; i < 10; i++) {
        const s = g * 10 + i
        const r = table.role[s]!
        if (r < 0) continue
        const key = `${ROLES[r]}:${table.champion[s]}`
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

const smallP = (p: number) => (p >= 0.01 ? p.toFixed(2) : p.toFixed(4))
const signedSlope = (s: PublishedSlope) => (s.slope === null ? 'n/a' : `${s.slope.toFixed(2)} ± ${slopeHalfWidth(s.se!).toFixed(2)}`)

export function spreadShuffleRule(runs: number) {
  if (!runs) return 'No shuffle check was run.'
  if (runs >= SPREAD_SIGNAL_EXTENDED_RUNS) return `Each pair gets ${runs} shuffles.`
  return `Each pair starts with ${runs} shuffles. Those with p ≤ ${SPREAD_SIGNAL_EXTEND_AT} continue to ${SPREAD_SIGNAL_EXTENDED_RUNS} in total before the verdict.`
}

export function forecastCheck(slopes: PublishedValidation['timeSplit']['slopes']) {
  const kinds = ['lane', 'crossRole', 'ally'] as const
  const labels = { lane: 'lane matchups', crossRole: 'matchups against other roles', ally: 'ally pairs' }
  const predict = kinds.filter(kind => slopeShowsSignal(slopes[kind])).map(kind => labels[kind])
  const unclear = kinds.filter(kind => !slopeShowsSignal(slopes[kind])).map(kind => labels[kind])
  const detail = unclear.length
    ? `${unclear.join(' and ').replace(/^./, c => c.toUpperCase())} show no out-of-sample signal yet.`
    : 'Every kind of pair shows some out-of-sample signal.'
  const plain = predict.length
    ? `Forecast check: estimates from the first half of the games predict the second half for ${predict.join(' and ')}${unclear.length ? `, but not yet for ${unclear.join(' or ')}` : ''}.`
    : 'Forecast check: estimates from the first half of the games do not yet predict the second half for any kind of pair.'
  return { detail, plain }
}

export function validateInference(table: MatchTable, options: ValidationOptions): PublishedValidation {
  const layout = countLayout(table)
  const observed = fitCounted(layout.counted, options)
  const observedScopes = scopes(observed, options.minCellGames)
  const observedBefore = listCheck(observed, buildLists(observed, observedScopes, 'raw', options.listSize), 'raw')
  const observedAfter = listCheck(observed, buildLists(observed, observedScopes, 'shrunk', options.listSize), 'shrunk')
  const observedClear = clearCanonicalCells(observed, options.minCellGames)
  const observedSpread = spreadRun(observed, options.minCellGames)
  const observedDurations = durationVerdictCount(table, options, observed.inference.playerCorrelation)

  const permutedBefore: PublishedListCheck[] = []
  const permutedAfter: PublishedListCheck[] = []
  const permutedClear: number[] = []
  const permutedPriors: TableInference['groups'] = []
  const permutedSpreads: SpreadRun[] = []
  const permutedDurations: Array<{ own: number; half: number }> = []
  const shuffledWinner = (run: number) => shuffled(table.winner, seededRandom(hashSeed(options.seed, 1, run)))
  for (let i = 0; i < options.permutations; i++) {
    const winner = shuffledWinner(i)
    const permuted = fitCounted(recount(table, layout, winner), options)
    const permutedScopes = scopes(permuted, options.minCellGames)
    permutedBefore.push(listCheck(permuted, buildLists(permuted, permutedScopes, 'raw', options.listSize), 'raw'))
    permutedAfter.push(listCheck(permuted, buildLists(permuted, permutedScopes, 'shrunk', options.listSize), 'shrunk'))
    permutedClear.push(clearCanonicalCells(permuted, options.minCellGames))
    permutedPriors.push(...permuted.inference.groups)
    permutedSpreads.push(spreadRun(permuted, options.minCellGames))
    permutedDurations.push(durationVerdictCount(table, options, permuted.inference.playerCorrelation, winner))
  }
  const clearCellsMean = mean(permutedClear) ?? 0
  const clearCellsSe = permutedClear.length > 1
    ? Math.sqrt(permutedClear.reduce((sum, c) => sum + (c - clearCellsMean) ** 2, 0) / (permutedClear.length - 1) / permutedClear.length)
    : 0
  const nullSpread = averageSpreadChecks(permutedSpreads.map(run => run.check))
  // Both families continue near the threshold on the same seed sequence, fitting only those pairs.
  const nullTypicals: TypicalSpreads[] = permutedSpreads.map(run => run.typical)
  const extended = spreadSignalExtensions(spreadSignal(observedSpread.typical, nullTypicals))
  for (let i = options.permutations; extended.size > 0 && i < SPREAD_SIGNAL_EXTENDED_RUNS; i++) {
    const permuted = fitCounted(recount(table, layout, shuffledWinner(i)), options)
    const groups = matchupSpreads(permuted.counted, permuted.inference, {
      minCellGames: options.minCellGames, minCells: SPREAD_MIN_CELLS, minCoverage: SPREAD_MIN_COVERAGE, pairs: extended, weightings: ['faced'],
    }).groups
    nullTypicals.push(new Map(groups.map(g => [spreadPairKey(g.role, g.otherRole), g.typical])))
  }
  const signal = spreadSignal(observedSpread.typical, nullTypicals)
  const laneSignal = signal.filter(s => s.family === 'lane')
  const crossSignal = signal.filter(s => s.family === 'cross-role')
  const nullDurations = mean(permutedDurations.map(d => d.own)) ?? 0
  const nullHalfDurations = mean(permutedDurations.map(d => d.half)) ?? 0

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
  const timeSlopes = slopes(early, late, options.minCellGames)
  const observedPriors = priorSdRange(observed.inference.groups)
  const nullPriors = priorSdRange(permutedPriors)

  const side = sideCheck(observed, options)
  const players = repeatPlayers(table, observed, options)
  const short = shortGames(table, observed, options)
  const extreme = extremes(observed, options.minCellGames)
  const nullBefore = averageChecks(permutedBefore)
  const nullAfter = averageChecks(permutedAfter)
  const forecast = forecastCheck(timeSlopes)

  const summary = [
    `Permuted outcomes (${options.permutations} runs): the raw method still lists ${Math.round(nullBefore.listedPairs)} best/worst pairs (mean |association| ${pp(nullBefore.meanAbsListed)}), against ${observedBefore.listedPairs} on the real data (${pp(observedBefore.meanAbsListed)}). The shrunken method lists ${nullAfter.listedPairs.toFixed(2)} pairs on average under the null and ${observedAfter.listedPairs} on the real data. Each unordered pair counts once.`,
    `Clear pairs (shrunken 95% interval excludes zero, each unordered pair once): ${observedClear} on the real data, against ${clearCellsMean.toFixed(2)} ± ${clearCellsSe.toFixed(2)} (Monte Carlo SE) per run under permutation, at most ${Math.max(0, ...permutedClear)} in one run.`,
    `Prior SD of true pair associations, averaged over the relation and role-pair groups: ${pp(observedPriors.mean)} on the real data (largest ${pp(observedPriors.max)}, largest 95% upper bound ${pp(observedPriors.maxUpper95)}), against ${pp(nullPriors.mean)} under permutation (largest ${pp(nullPriors.max)}).`,
    `Time split at ${new Date(splitAtMs).toISOString().slice(0, 10)}, each unordered pair once: early-half raw extremes keep their sign in ${pct(timeBefore.signAgreement)} of late-half pairs (early mean ${pp(timeBefore.meanEarlyEstimate)}, late ${pp(timeBefore.meanLateObserved)}). Top and bottom shrunken values: ${pct(timeRanked.signAgreement)} keep their sign (early ${pp(timeRanked.meanEarlyEstimate)}, late ${pp(timeRanked.meanLateObserved)}). Clear shrunken extremes: ${timeAfter.listedCells} listed${timeAfter.listedCells ? `, ${pct(timeAfter.signAgreement)} keep their sign (early ${pp(timeAfter.meanEarlyEstimate)}, late ${pp(timeAfter.meanLateObserved)})` : ''}.`,
    `Out-of-sample calibration slope of the shrunken estimates (1 = calibrated, 0 = no signal; ±95%): lane ${signedSlope(timeSlopes.lane)} over ${timeSlopes.lane.cells.toLocaleString('en-US')} pairs, cross-role ${signedSlope(timeSlopes.crossRole)} over ${timeSlopes.crossRole.cells.toLocaleString('en-US')}, ally ${signedSlope(timeSlopes.ally)} over ${timeSlopes.ally.cells.toLocaleString('en-US')}. ${forecast.detail}`,
    `Lane blind-pick spread: mean shrunken spread ${pp(observedSpread.check.meanSpread)} over ${observedSpread.check.champions} champion-roles on the real data (role typical ${pp(observedSpread.check.meanTypical)}), against ${pp(nullSpread.meanSpread)} under permuted outcomes (typical ${pp(nullSpread.meanTypical)}). Mean data weight ${observedSpread.check.meanDataWeight?.toFixed(2) ?? 'n/a'}: the rest comes from the role average.`,
    `Lane blind-pick signal by role. ${spreadShuffleRule(options.permutations)} A role ranks and colours champions by blind-pick value only when the exact permutation p of its typical lane spread, (k + 1)/(runs + 1) with k the shuffled runs at or above it, is at most ${smallP(laneSignal[0]?.threshold ?? SPREAD_SIGNAL_FWER)} (${Math.round(SPREAD_SIGNAL_FWER * 100)}% over ${laneSignal.length} roles): ${laneSignal.map(s => `${ROLE_LABELS[s.role]} ${pp(s.observedTypical)} against at most ${pp(s.nullTypicalMax)}, ${s.runsAtOrAbove} of ${s.runs} runs at or above it (p = ${smallP(s.pValue)}), ${s.separates ? 'separates champions' : 'cannot separate champions yet'}`).join('; ')}.`,
    `Cross-role spread signal. A champion page shows its row against another enemy role only for pairs that pass. A pair passes at p ≤ ${smallP(crossSignal[0]?.threshold ?? SPREAD_SIGNAL_FWER)} (${Math.round(SPREAD_SIGNAL_FWER * 100)}% over ${crossSignal.length} pairs). ${crossSignal.filter(s => s.separates).length} pass, ${crossSignal.filter(s => s.runs > options.permutations).length} extended. ${crossSignal.map(s => `${ROLE_LABELS[s.role]} vs ${ROLE_LABELS[s.otherRole]} ${pp(s.observedTypical)}, ${s.runsAtOrAbove} of ${s.runs} runs (p = ${smallP(s.pValue)})${s.separates ? ', passes' : ''}`).join('; ')}.`,
    `Game-length verdicts after Benjamini-Hochberg control: against the champion's own rate ${observedDurations.own} on the real data, against ${nullDurations.toFixed(2)} per run under permutation (at most ${Math.max(0, ...permutedDurations.map(d => d.own))}); against 50% ${observedDurations.half} on the real data, against ${nullHalfDurations.toFixed(2)} per run (at most ${Math.max(0, ...permutedDurations.map(d => d.half))}).`,
    `Map side: red won ${pct(side.redWinShare, 1)} of ${side.games.toLocaleString('en-US')} games (z = ${side.z.toFixed(1)}). The side term moves the expected rate of ${side.supportedCells.toLocaleString('en-US')} published pairs by ${pp(side.meanExpectedShift)} on average and at most ${pp(side.maxExpectedShift)}; ${side.verdictChanges} clear/unclear verdicts change (clear pairs: ${side.clearPairsWithoutSide} without it, ${observedClear} with it).`,
    players.available
      ? `Repeated players: ${players.distinctPlayers.toLocaleString('en-US')} distinct players; ${pct(players.shareFromPlayersWith5Plus)} of participant games come from players with 5+ games. Pooled intra-player correlation ${players.playerCorrelation.toFixed(4)}; median champion-role design effect ${players.designEffect?.median.toFixed(2) ?? 'n/a'} (max ${players.designEffect?.max.toFixed(2) ?? 'n/a'}). Win-rate intervals clear of 50%: ${players.rowsClearOf50Naive} independent-games vs ${players.rowsClearOf50Clustered} clustered. Player bootstrap SE / model SE median ${players.bootstrap?.medianSeRatio.toFixed(2) ?? 'n/a'}.`
      : 'Repeated players: no player keys in this dataset, so intervals assume every game has different players.',
    `Short games: ${short.under15Minutes} games under 15 minutes${short.surrenderedUnder15Minutes !== null ? ` (${short.surrenderedUnder15Minutes} surrenders)` : ''}. Excluding them moves supported win rates by at most ${pp(short.maxWinRateShift)} (median ${pp(short.medianWinRateShift)}); ${short.rowsChangingClearOf50} rows change whether their interval clears 50%. In the ${short.shortestBucket.label} bucket the largest shift is ${pp(short.shortestBucket.maxShift)}.`,
    `The 200 most extreme raw associations have a median of ${extreme.medianGamesTop200Raw ?? 'n/a'} games against ${extreme.medianGamesAll ?? 'n/a'} for all supported cells; the 200 most extreme shrunken values have a median of ${extreme.medianGamesTop200Shrunk ?? 'n/a'} games.`,
  ]

  const separatingLanes = laneSignal.filter(s => s.separates).length
  const separatingPairs = crossSignal.filter(s => s.separates).length
  const plain = [
    `Chance check: with the match winners shuffled at random, the method calls ${clearCellsMean.toFixed(2)} pairs clear per run on average, and at most ${Math.max(0, ...permutedClear)}. On the real games it calls ${observedClear}.`,
    `Blind-pick spread separates champions in ${separatingLanes} of ${laneSignal.length} roles, and spread against other roles in ${separatingPairs} of ${crossSignal.length} role pairs. A pass means the real spread beats runs with shuffled match winners; in each of the two groups, the chance that any pass is luck is at most ${Math.round(SPREAD_SIGNAL_FWER * 100)}%.`,
    forecast.plain,
  ]

  return {
    version: PUBLISHED_CHAMPIONS_VERSION,
    seed: options.seed,
    nullSimulation: {
      permutations: options.permutations,
      description: 'Match winners are shuffled across games, which keeps every draft and player but removes all champion and pair effects. Each run refits baselines, the player correlation, the priors and the spread distributions.',
      observed: { before: observedBefore, after: observedAfter, clearPairs: observedClear, priorSd: observedPriors, durationVerdicts: observedDurations.own, durationHalfVerdicts: observedDurations.half, laneSpread: observedSpread.check },
      permuted: {
        before: nullBefore,
        after: nullAfter,
        clearPairsMean: clearCellsMean,
        clearPairsSe: clearCellsSe,
        clearPairsMax: Math.max(0, ...permutedClear),
        priorSd: nullPriors,
        durationVerdictsMean: nullDurations,
        durationVerdictsMax: Math.max(0, ...permutedDurations.map(d => d.own)),
        durationHalfVerdictsMean: nullHalfDurations,
        durationHalfVerdictsMax: Math.max(0, ...permutedDurations.map(d => d.half)),
        laneSpread: nullSpread,
      },
    },
    spreadSignal: signal,
    spreadSignalRule: { familywiseErrorRate: SPREAD_SIGNAL_FWER, extendAtP: SPREAD_SIGNAL_EXTEND_AT, extendedRuns: SPREAD_SIGNAL_EXTENDED_RUNS },
    timeSplit: {
      splitAt: new Date(splitAtMs).toISOString(),
      earlyGames: splitIndex,
      lateGames: table.games - splitIndex,
      description: 'Lists come from the earlier half of games by start time and are checked against the later half, which is fitted on its own.',
      before: timeBefore,
      ranked: timeRanked,
      after: timeAfter,
      slopes: timeSlopes,
    },
    side,
    repeatPlayers: players,
    shortGames: short,
    extremes: extreme,
    plain,
    summary,
  }
}
