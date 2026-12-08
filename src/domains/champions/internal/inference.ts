import type { ChampionMatch, Role } from '../types.ts'

/**
 * Numeric inference core for champion-role rows and directed pair cells.
 *
 * One table of participant slots feeds every estimate, so the published analysis and the
 * validation runs (permuted outcomes, time halves, sensitivity subsets) share one code path.
 */

export const Z95 = 1.959963984540054
export const ONE_SIDED_Z95 = 1.6448536269514722
export const ROLE_ORDER: readonly Role[] = ['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY']
const ROLE_INDEX: Record<Role, number> = { TOP: 0, JUNGLE: 1, MIDDLE: 2, BOTTOM: 3, UTILITY: 4 }
const MAX_CHAMPION_ID = 1_000_000
const MAX_LEVERAGE = 0.5
const ENEMY = 0
const ALLY = 1

export type Relation = 'enemy' | 'ally'
export type Evidence = 'above' | 'below' | 'unclear'

export function wilsonInterval(p: number, n: number): [number, number] {
  const denominator = 1 + Z95 * Z95 / n
  const center = (p + Z95 * Z95 / (2 * n)) / denominator
  const radius = Z95 * Math.sqrt(p * (1 - p) / n + Z95 * Z95 / (4 * n * n)) / denominator
  return [Math.max(0, center - radius), Math.min(1, center + radius)]
}

/** Jeffreys-smoothed odds combination of two marginal records. Enemy odds divide; ally odds multiply. */
function oddsBaseline(a: { wins: number; games: number }, b: { wins: number; games: number }, relation: Relation): number {
  const p = (a.wins + 0.5) / (a.games + 1)
  const q = (b.wins + 0.5) / (b.games + 1)
  const positive = relation === 'enemy' ? p * (1 - q) : p * q
  const negative = relation === 'enemy' ? (1 - p) * q : (1 - p) * (1 - q)
  return positive / (positive + negative)
}

/** Deterministic 32-bit PRNG (mulberry32). */
export function seededRandom(seed: number): () => number {
  // A typed-array cell instead of a captured `let` keeps the call inlinable (about 4x faster).
  const state = new Uint32Array([seed >>> 0])
  return () => {
    const next = (state[0]! + 0x6D2B79F5) >>> 0
    state[0] = next
    let t = next
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function hashSeed(...parts: number[]): number {
  let h = 2166136261
  for (const part of parts) {
    h = Math.imul(h ^ (part >>> 0), 16777619)
    h = Math.imul(h ^ (Math.floor(part / 4294967296) >>> 0), 16777619)
  }
  return h >>> 0
}

// ---------------------------------------------------------------------------
// Match table

export interface MatchTable {
  games: number
  /** Distinct opaque player keys. Slots without a key are singleton clusters. */
  players: number
  /** Per slot (game * 10 + i): role index 0-4, or -1 when unknown. */
  role: Int8Array
  champion: Int32Array
  /** Per slot: 0 for team 100, 1 for team 200. */
  team: Uint8Array
  /** Per slot: player index, or -1 when the record has no player key. */
  player: Int32Array
  /** Per game: 0 when team 100 won, 1 when team 200 won. */
  winner: Uint8Array
  startMs: Float64Array
  durationSeconds: Float64Array
}

export interface MatchTableBuilder {
  add: (match: ChampionMatch) => void
  finish: () => MatchTable
}

export function createMatchTableBuilder(): MatchTableBuilder {
  let capacity = 1024
  let games = 0
  let role = new Int8Array(capacity * 10)
  let champion = new Int32Array(capacity * 10)
  let team = new Uint8Array(capacity * 10)
  let player = new Int32Array(capacity * 10)
  let winner = new Uint8Array(capacity)
  let startMs = new Float64Array(capacity)
  let durationSeconds = new Float64Array(capacity)
  const playerIndex = new Map<string, number>()

  function grow() {
    capacity *= 2
    const copy = <T extends Int8Array | Int32Array | Uint8Array | Float64Array>(source: T, length: number): T => {
      const next = new (source.constructor as new (n: number) => T)(length)
      next.set(source)
      return next
    }
    role = copy(role, capacity * 10)
    champion = copy(champion, capacity * 10)
    team = copy(team, capacity * 10)
    player = copy(player, capacity * 10)
    winner = copy(winner, capacity)
    startMs = copy(startMs, capacity)
    durationSeconds = copy(durationSeconds, capacity)
  }

  return {
    add(match) {
      if (games === capacity) grow()
      const base = games * 10
      match.participants.forEach((p, i) => {
        if (p.championId >= MAX_CHAMPION_ID) throw new Error(`Champion ID ${p.championId} exceeds the inference key range`)
        role[base + i] = p.role === null ? -1 : ROLE_INDEX[p.role]
        champion[base + i] = p.championId
        team[base + i] = p.teamId === 100 ? 0 : 1
        if (p.playerKey === undefined) {
          player[base + i] = -1
        } else {
          let index = playerIndex.get(p.playerKey)
          if (index === undefined) {
            index = playerIndex.size
            playerIndex.set(p.playerKey, index)
          }
          player[base + i] = index
        }
      })
      winner[games] = match.winnerTeamId === 100 ? 0 : 1
      startMs[games] = Date.parse(match.startedAt)
      durationSeconds[games] = match.durationSeconds
      games++
    },
    finish() {
      return {
        games,
        players: playerIndex.size,
        role: role.slice(0, games * 10),
        champion: champion.slice(0, games * 10),
        team: team.slice(0, games * 10),
        player: player.slice(0, games * 10),
        winner: winner.slice(0, games),
        startMs: startMs.slice(0, games),
        durationSeconds: durationSeconds.slice(0, games),
      }
    },
  }
}

// ---------------------------------------------------------------------------
// Counting

export interface RowCount {
  role: Role
  championId: number
  games: number
  wins: number
  /** Distinct player clusters (keyless slots count as singletons). */
  clusters: number
  /** Sums over player clusters c of n_c², w_c², n_c·w_c. */
  sumN2: number
  sumW2: number
  sumNW: number
}

export interface CellCount {
  relation: Relation
  focal: number
  other: number
  games: number
  wins: number
  /** Sum over focal-player clusters of n_c² within this cell. */
  focalSumN2: number
  /** Index of the same games seen from the other champion. */
  reverse: number
}

export interface CountedTable {
  rows: RowCount[]
  cells: CellCount[]
  /** Per enemy cell incidence, sorted by (cell, focal player): packed (cell * P + player) * 2 + won. */
  enemyIncidence: Float64Array
  /** Multiplier P used in the packed incidence keys. */
  playerSpace: number
}

export interface CountOptions {
  /** Replacement winner vector (0 = team 100 won), e.g. permuted outcomes. */
  winner?: Uint8Array
  /** Per game include flag. Omitted means every game. */
  include?: Uint8Array
}

class GrowableFloat64 {
  data = new Float64Array(1 << 16)
  length = 0
  push(value: number) {
    if (this.length === this.data.length) {
      const next = new Float64Array(this.data.length * 2)
      next.set(this.data)
      this.data = next
    }
    this.data[this.length++] = value
  }
  sorted(): Float64Array {
    return this.data.slice(0, this.length).sort()
  }
}

export function countTable(table: MatchTable, options: CountOptions = {}): CountedTable {
  const winner = options.winner ?? table.winner
  const include = options.include
  const playerSpace = table.players + table.games * 10
  const rowIndex = new Map<number, number>()
  const rows: RowCount[] = []
  const cellIndex = new Map<number, number>()
  const cells: CellCount[] = []
  const rowIncidence = new GrowableFloat64()
  const cellIncidence = new GrowableFloat64()

  const slotRow = new Int32Array(10)
  const slotPlayer = new Float64Array(10)
  const slotWon = new Uint8Array(10)

  for (let g = 0; g < table.games; g++) {
    if (include && !include[g]) continue
    const base = g * 10
    for (let i = 0; i < 10; i++) {
      const s = base + i
      const r = table.role[s]!
      if (r < 0) {
        slotRow[i] = -1
        continue
      }
      const key = r * MAX_CHAMPION_ID + table.champion[s]!
      let row = rowIndex.get(key)
      if (row === undefined) {
        row = rows.length
        rowIndex.set(key, row)
        rows.push({ role: ROLE_ORDER[r]!, championId: table.champion[s]!, games: 0, wins: 0, clusters: 0, sumN2: 0, sumW2: 0, sumNW: 0 })
      }
      const won = table.team[s] === winner[g] ? 1 : 0
      const p = table.player[s]!
      slotRow[i] = row
      slotPlayer[i] = p >= 0 ? p : table.players + s
      slotWon[i] = won
      rows[row]!.games++
      rows[row]!.wins += won
      rowIncidence.push((row * playerSpace + slotPlayer[i]!) * 2 + won)
    }
    for (let i = 0; i < 10; i++) {
      const focal = slotRow[i]!
      if (focal < 0) continue
      for (let j = 0; j < 10; j++) {
        if (i === j) continue
        const other = slotRow[j]!
        if (other < 0) continue
        const relation = table.team[base + i] === table.team[base + j] ? ALLY : ENEMY
        const key = (relation * 1_048_576 + focal) * 1_048_576 + other
        let cell = cellIndex.get(key)
        if (cell === undefined) {
          cell = cells.length
          cellIndex.set(key, cell)
          cells.push({ relation: relation === ENEMY ? 'enemy' : 'ally', focal, other, games: 0, wins: 0, focalSumN2: 0, reverse: -1 })
        }
        const c = cells[cell]!
        c.games++
        c.wins += slotWon[i]!
        cellIncidence.push((cell * playerSpace + slotPlayer[i]!) * 2 + slotWon[i]!)
      }
    }
  }

  // Player clusters per champion-role row.
  const sortedRows = rowIncidence.sorted()
  for (let k = 0; k < sortedRows.length;) {
    const group = Math.floor(sortedRows[k]! / 2)
    let n = 0
    let w = 0
    while (k < sortedRows.length && Math.floor(sortedRows[k]! / 2) === group) {
      n++
      w += sortedRows[k]! % 2
      k++
    }
    const row = rows[Math.floor(group / playerSpace)]!
    row.clusters++
    row.sumN2 += n * n
    row.sumW2 += w * w
    row.sumNW += n * w
  }

  // Focal-player cluster sizes per directed cell.
  const sortedCells = cellIncidence.sorted()
  const enemyKeys = new GrowableFloat64()
  for (let k = 0; k < sortedCells.length;) {
    const group = Math.floor(sortedCells[k]! / 2)
    let n = 0
    const start = k
    while (k < sortedCells.length && Math.floor(sortedCells[k]! / 2) === group) {
      n++
      k++
    }
    const cell = cells[Math.floor(group / playerSpace)]!
    cell.focalSumN2 += n * n
    if (cell.relation === 'enemy') {
      for (let m = start; m < k; m++) enemyKeys.push(sortedCells[m]!)
    }
  }

  for (const [key, index] of cellIndex) {
    const other = key % 1_048_576
    const rest = (key - other) / 1_048_576
    const focal = rest % 1_048_576
    const relation = (rest - focal) / 1_048_576
    const reverse = cellIndex.get((relation * 1_048_576 + other) * 1_048_576 + focal)
    if (reverse === undefined) throw new Error('Directed cell without its reverse view')
    cells[index]!.reverse = reverse
  }

  return { rows, cells, enemyIncidence: enemyKeys.data.slice(0, enemyKeys.length), playerSpace }
}

// ---------------------------------------------------------------------------
// Repeated players

/**
 * Pooled intra-player correlation of results on the same champion-role (moment estimator).
 * For a cluster of n_c games, Var(w_c) = n_c p(1-p)[1 + (n_c - 1)ρ]. Summing the centred
 * squares over clusters and correcting for the estimated row mean gives
 * E[S_r] = q_r[(n_r - 1) + ρ(M_r - n_r)(1 - 1/n_r)], with M_r = Σ n_c².
 */
export function pooledPlayerCorrelation(rows: readonly RowCount[]): number {
  let numerator = 0
  let denominator = 0
  for (const row of rows) {
    const n = row.games
    if (n < 2 || row.sumN2 === n) continue
    const p = row.wins / n
    const q = p * (1 - p)
    if (q === 0) continue
    const centred = row.sumW2 - 2 * p * row.sumNW + p * p * row.sumN2
    numerator += centred - q * (n - 1)
    denominator += q * (row.sumN2 - n) * (1 - 1 / n)
  }
  if (denominator <= 0) return 0
  return Math.min(0.5, Math.max(0, numerator / denominator))
}

/** Kish design effect for one clustering dimension: 1 + ρ(m − 1), m = Σ n_c² / n. */
function kishDesignEffect(rho: number, sumN2: number, games: number): number {
  if (games <= 0) return 1
  return 1 + rho * Math.max(0, sumN2 / games - 1)
}

/**
 * Cluster-robust (CR1) design effect for a rate: the CR1 variance over the unbiased
 * independent-games variance p(1-p)/(n-1). All-singleton clusters give exactly 1.
 */
function sandwichDesignEffect(row: Pick<RowCount, 'games' | 'wins' | 'clusters' | 'sumN2' | 'sumW2' | 'sumNW'>): number {
  const n = row.games
  const c = row.clusters
  if (n < 2 || c < 2) return 1
  const p = row.wins / n
  const q = p * (1 - p)
  if (q === 0) return 1
  const centred = row.sumW2 - 2 * p * row.sumNW + p * p * row.sumN2
  const clusterVariance = (c / (c - 1)) * centred / (n * n)
  return clusterVariance / (q / (n - 1))
}

export interface ClusteredRate {
  games: number
  wins: number
  winRate: number | null
  /** Wilson interval at the effective sample size n / designEffect. */
  wilson95: [number, number] | null
  /** Wilson interval that treats every game as independent. */
  naiveWilson95: [number, number] | null
  designEffect: number
  effectiveGames: number
}

export function clusteredRate(row: RowCount, rho: number): ClusteredRate {
  if (row.games === 0) {
    return { games: 0, wins: 0, winRate: null, wilson95: null, naiveWilson95: null, designEffect: 1, effectiveGames: 0 }
  }
  const p = row.wins / row.games
  const designEffect = Math.max(1, sandwichDesignEffect(row), kishDesignEffect(rho, row.sumN2, row.games))
  const effectiveGames = row.games / designEffect
  return {
    games: row.games,
    wins: row.wins,
    winRate: p,
    wilson95: wilsonInterval(p, effectiveGames),
    naiveWilson95: wilsonInterval(p, row.games),
    designEffect,
    effectiveGames,
  }
}

// ---------------------------------------------------------------------------
// Hierarchical shrinkage of cell associations

export interface Observation {
  estimate: number
  variance: number
}

/** Upper end of the uniform prior on the prior SD τ (probability scale). */
export const PRIOR_SD_MAX = 0.1
const PRIOR_SD_STEP = 0.001
const NEGLIGIBLE_WEIGHT = 1e-9

/**
 * Posterior of the prior SD τ on a grid, under a uniform prior on [0, PRIOR_SD_MAX] and the
 * zero-mean normal-normal marginal likelihood y_i ~ N(0, v_i + τ²). Components with negligible
 * weight are dropped.
 */
export interface PriorSdPosterior {
  tau: Float64Array
  weight: Float64Array
  mean: number
  upper95: number
}

export function fitPriorSd(observations: readonly Observation[]): PriorSdPosterior {
  const steps = Math.round(PRIOR_SD_MAX / PRIOR_SD_STEP)
  const logLikelihood = new Float64Array(steps + 1)
  let best = -Infinity
  for (let j = 0; j <= steps; j++) {
    const tau2 = (j * PRIOR_SD_STEP) ** 2
    let sum = 0
    for (const o of observations) {
      const total = o.variance + tau2
      sum -= 0.5 * (Math.log(total) + o.estimate * o.estimate / total)
    }
    logLikelihood[j] = sum
    if (sum > best) best = sum
  }
  let total = 0
  const raw = logLikelihood.map(l => {
    const w = Math.exp(l - best)
    total += w
    return w
  })
  const tau: number[] = []
  const weight: number[] = []
  raw.forEach((w, j) => {
    if (w / total < NEGLIGIBLE_WEIGHT) return
    tau.push(j * PRIOR_SD_STEP)
    weight.push(w)
  })
  const kept = weight.reduce((sum, w) => sum + w, 0)
  let mean = 0
  let cumulative = 0
  let upper95 = PRIOR_SD_MAX
  for (let j = 0; j < tau.length; j++) {
    weight[j]! /= kept
    mean += weight[j]! * tau[j]!
    cumulative += weight[j]!
    if (cumulative >= 0.95 && upper95 === PRIOR_SD_MAX) upper95 = tau[j]!
  }
  return { tau: Float64Array.from(tau), weight: Float64Array.from(weight), mean, upper95 }
}

/** Standard normal CDF (Abramowitz-Stegun 26.2.17, absolute error < 7.5e-8). */
function normalCdf(z: number): number {
  const t = 1 / (1 + 0.2316419 * Math.abs(z))
  const tail = Math.exp(-0.5 * z * z) / Math.sqrt(2 * Math.PI)
    * t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))))
  return z >= 0 ? 1 - tail : tail
}

export interface Posterior {
  mean: number
  sd: number
  /** Central 95% interval, or null when the caller skipped it (cells below the interval threshold). */
  interval: [number, number] | null
  evidence: Evidence
}

const TAIL = 0.025

/**
 * Posterior of one cell's true association θ, integrated over the prior SD posterior: a mixture
 * of N(B·y, B·v) with B = τ²/(τ²+v); the τ = 0 component is a point mass at zero. "above" and
 * "below" mean the posterior probability of the other sign (zero included) is below 2.5%, which
 * matches the central 95% interval excluding zero.
 */
export function shrink(observation: Observation, prior: PriorSdPosterior, withInterval = true): Posterior {
  const { estimate: y, variance: v } = observation
  let mean = 0
  let second = 0
  let belowZero = 0
  let aboveZero = 0
  let pointMass = 0
  for (let j = 0; j < prior.tau.length; j++) {
    const tau2 = prior.tau[j]! ** 2
    const w = prior.weight[j]!
    const factor = tau2 / (tau2 + v)
    const m = factor * y
    const s = Math.sqrt(factor * v)
    mean += w * m
    second += w * (s * s + m * m)
    if (s === 0) {
      pointMass += w
    } else {
      belowZero += w * normalCdf(-m / s)
      aboveZero += w * normalCdf(m / s)
    }
  }
  const sd = Math.sqrt(Math.max(0, second - mean * mean))
  return {
    mean,
    sd,
    interval: withInterval ? mixtureInterval(observation, prior, mean, sd, belowZero, pointMass) : null,
    evidence: belowZero + pointMass < TAIL ? 'above' : aboveZero + pointMass < TAIL ? 'below' : 'unclear',
  }
}

/**
 * Central 95% interval of the normal mixture. The CDF jumps by pointMass at zero and is smooth
 * elsewhere, so Newton steps kept inside a bisection bracket converge on each side.
 */
function mixtureInterval(
  { estimate: y, variance: v }: Observation,
  prior: PriorSdPosterior,
  mean: number,
  sd: number,
  belowZero: number,
  pointMass: number,
): [number, number] {
  const count = prior.tau.length
  const means = new Float64Array(count)
  const sds = new Float64Array(count)
  for (let j = 0; j < count; j++) {
    const tau2 = prior.tau[j]! ** 2
    const factor = tau2 / (tau2 + v)
    means[j] = factor * y
    sds[j] = Math.sqrt(factor * v)
  }
  const quantile = (alpha: number): number => {
    if (alpha > belowZero && alpha <= belowZero + pointMass) return 0
    let lo = alpha <= belowZero ? -1 : 0
    let hi = alpha <= belowZero ? 0 : 1
    let x = Math.min(hi, Math.max(lo, mean + (alpha < 0.5 ? -Z95 : Z95) * sd))
    for (let i = 0; i < 100; i++) {
      let cdf = x >= 0 ? pointMass : 0
      let density = 0
      for (let j = 0; j < count; j++) {
        const s = sds[j]!
        if (s === 0) continue
        const z = (x - means[j]!) / s
        cdf += prior.weight[j]! * normalCdf(z)
        density += prior.weight[j]! * Math.exp(-0.5 * z * z) / (s * Math.sqrt(2 * Math.PI))
      }
      const f = cdf - alpha
      if (Math.abs(f) < 1e-10) break
      if (f > 0) hi = x
      else lo = x
      let next = density > 0 ? x - f / density : Number.NaN
      if (!(next > lo && next < hi)) next = (lo + hi) / 2
      if (Math.abs(next - x) < 1e-10) return next
      x = next
    }
    return x
  }
  return [quantile(TAIL), quantile(1 - TAIL)]
}

export interface CellInference {
  expectedProbability: number
  association: number
  designEffect: number
  /** Sampling variance of the cell rate: e(1-e)/n times the two-way player design effect. */
  rateVariance: number
  /**
   * Share of the cell's games in the two marginal rows that set its baseline:
   * n/n_focal + n/n_other, capped at MAX_LEVERAGE.
   */
  leverage: number
  /**
   * Sampling variance of the association d = rate − baseline. The baseline is fitted on the same
   * games and co-varies with the cell rate, so this is (1 − leverage) · rateVariance.
   */
  samplingVariance: number
  /**
   * Variance of d when it is compared with another champion's association against the same
   * opponent. Both subtract the same noisy opponent marginal, which cancels the opponent-side
   * leverage, so only the focal share applies: (1 − n/n_focal) · rateVariance.
   */
  profileVariance: number
  posterior: Posterior
}

export interface GroupPrior {
  relation: Relation
  roleA: Role
  roleB: Role
  /** Canonical cells (one per unordered champion pair) used to fit the prior. */
  estimationCells: number
  /** Posterior mean of the prior SD τ. */
  priorSd: number
  /** One-sided 95% upper bound of τ. */
  priorSdUpper95: number
  /** Game-weighted mean raw association of the estimation cells, a check on the zero-mean prior. */
  meanAssociation: number
}

export interface InferenceOptions {
  /** Canonical cells need at least this many games to inform the prior variance. */
  priorMinGames: number
  /** Cells below this many games get no posterior interval (quantiles dominate the cost). */
  intervalMinGames: number
  /** When false, cell variances assume independent games (sensitivity runs). */
  clusterAdjust?: boolean
}

export interface TableInference {
  playerCorrelation: number
  rows: ClusteredRate[]
  cells: CellInference[]
  groups: GroupPrior[]
}

/** One directed view per unordered champion pair: the focal side sorts first by (role, championId). */
export function isCanonical(counted: CountedTable, cell: CellCount): boolean {
  const a = counted.rows[cell.focal]!
  const b = counted.rows[cell.other]!
  const ra = ROLE_INDEX[a.role]
  const rb = ROLE_INDEX[b.role]
  return ra < rb || (ra === rb && a.championId < b.championId)
}

function groupKey(counted: CountedTable, cell: CellCount): string {
  const ra = ROLE_INDEX[counted.rows[cell.focal]!.role]
  const rb = ROLE_INDEX[counted.rows[cell.other]!.role]
  return `${cell.relation}|${Math.min(ra, rb)}|${Math.max(ra, rb)}`
}

export function inferTable(counted: CountedTable, options: InferenceOptions): TableInference {
  const clusterAdjust = options.clusterAdjust ?? true
  const rho = clusterAdjust ? pooledPlayerCorrelation(counted.rows) : 0
  const rows = counted.rows.map(row => clusteredRate(clusterAdjust ? row : { ...row, clusters: row.games, sumN2: row.games, sumW2: row.wins, sumNW: row.wins }, rho))

  const base = counted.cells.map(cell => {
    const focalRow = counted.rows[cell.focal]!
    const otherRow = counted.rows[cell.other]!
    const expected = oddsBaseline(focalRow, otherRow, cell.relation)
    const association = cell.wins / cell.games - expected
    const reverse = counted.cells[cell.reverse]!
    const designEffect = clusterAdjust
      ? kishDesignEffect(rho, cell.focalSumN2, cell.games) + kishDesignEffect(rho, reverse.focalSumN2, cell.games) - 1
      : 1
    const rateVariance = expected * (1 - expected) / cell.games * designEffect
    const leverage = Math.min(MAX_LEVERAGE, cell.games / focalRow.games + cell.games / otherRow.games)
    return {
      expectedProbability: expected,
      association,
      designEffect,
      rateVariance,
      leverage,
      samplingVariance: rateVariance * (1 - leverage),
      profileVariance: rateVariance * (1 - Math.min(MAX_LEVERAGE, cell.games / focalRow.games)),
    }
  })
  const observation = (index: number): Observation => {
    const cell = base[index]!
    return { estimate: cell.association, variance: cell.samplingVariance }
  }

  const grouped = new Map<string, number[]>()
  counted.cells.forEach((cell, index) => {
    if (!isCanonical(counted, cell) || cell.games < options.priorMinGames || base[index]!.leverage >= MAX_LEVERAGE) return
    const key = groupKey(counted, cell)
    let list = grouped.get(key)
    if (!list) {
      list = []
      grouped.set(key, list)
    }
    list.push(index)
  })

  const priorByGroup = new Map<string, PriorSdPosterior>()
  const groups: GroupPrior[] = []
  for (const relation of ['enemy', 'ally'] as const) {
    for (let a = 0; a < 5; a++) {
      for (let b = a; b < 5; b++) {
        if (relation === 'ally' && a === b) continue
        const key = `${relation}|${a}|${b}`
        const members = grouped.get(key) ?? []
        const prior = fitPriorSd(members.map(observation))
        priorByGroup.set(key, prior)
        const weight = members.reduce((sum, i) => sum + counted.cells[i]!.games, 0)
        groups.push({
          relation,
          roleA: ROLE_ORDER[a]!,
          roleB: ROLE_ORDER[b]!,
          estimationCells: members.length,
          priorSd: prior.mean,
          priorSdUpper95: prior.upper95,
          meanAssociation: weight ? members.reduce((sum, i) => sum + base[i]!.association * counted.cells[i]!.games, 0) / weight : 0,
        })
      }
    }
  }

  const cells: CellInference[] = new Array(counted.cells.length)
  counted.cells.forEach((cell, index) => {
    if (!isCanonical(counted, cell)) return
    const key = groupKey(counted, cell)
    const prior = priorByGroup.get(key)
    if (!prior) throw new Error(`No prior for role group ${key}: clear duplicate team roles before inference`)
    const posterior = shrink(observation(index), prior, cell.games >= options.intervalMinGames)
    cells[index] = { ...base[index]!, posterior }
    const reverse = base[cell.reverse]!
    const mirrored: Posterior = cell.relation === 'ally'
      ? posterior
      : {
          // 0 - x keeps +0 (JSON cannot represent -0).
          mean: 0 - posterior.mean,
          sd: posterior.sd,
          interval: posterior.interval && [0 - posterior.interval[1], 0 - posterior.interval[0]],
          evidence: posterior.evidence === 'above' ? 'below' : posterior.evidence === 'below' ? 'above' : 'unclear',
        }
    cells[cell.reverse] = { ...reverse, posterior: mirrored }
  })

  return { playerCorrelation: rho, rows, cells, groups }
}

// ---------------------------------------------------------------------------
// Enemy-matchup profiles (similarity)

export interface ProfileDimension {
  association: number
  /** Focal-side profile variance (see CellInference.profileVariance). */
  variance: number
}

/** Per champion-role row index: its enemy cells with ≥ minGames games, keyed by opponent row index. */
export function enemyProfiles(counted: CountedTable, inference: TableInference, minGames: number): Map<number, Map<number, ProfileDimension>> {
  const profiles = new Map<number, Map<number, ProfileDimension>>()
  counted.cells.forEach((cell, index) => {
    if (cell.relation !== 'enemy' || cell.games < minGames) return
    let profile = profiles.get(cell.focal)
    if (!profile) {
      profile = new Map()
      profiles.set(cell.focal, profile)
    }
    const inferred = inference.cells[index]!
    profile.set(cell.other, { association: inferred.association, variance: inferred.profileVariance })
  })
  return profiles
}

export interface ProfileComparison {
  commonOpponents: number
  rmse: number | null
  correlation: number | null
  /** (Σ w d² − k) / Σ w with w = 1/(v_A + v_B): unbiased for the weighted mean squared true difference. */
  noiseCorrectedMsd: number | null
  /**
   * One-sided 95% upper bound of the true weighted mean squared difference. Each w·d² is
   * noncentral χ²₁, so Var(Σ w d²) ≈ 2k + 4·excess with excess = max(0, Σ w d² − k). The excess
   * is floored at zero (a power-constrained limit): a pair whose differences fall below the noise
   * level gets the bound its shared data can resolve, not a smaller one drawn from noise.
   */
  msdUpper95: number | null
  /** (Σ w d² − k) / √(2k): about N(0, 1) when the two true profiles are equal. */
  excessZ: number | null
}

export function compareProfiles(
  first: ReadonlyMap<number, ProfileDimension> | undefined,
  second: ReadonlyMap<number, ProfileDimension> | undefined,
): ProfileComparison {
  let common = 0
  let sumSqDiff = 0
  let sumA = 0
  let sumB = 0
  let sumAA = 0
  let sumBB = 0
  let sumAB = 0
  let weightedSq = 0
  let weightSum = 0
  if (first && second) {
    const [small, large] = first.size <= second.size ? [first, second] : [second, first]
    for (const [opponent, x] of small) {
      const y = large.get(opponent)
      if (y === undefined) continue
      common++
      const diff = x.association - y.association
      sumSqDiff += diff * diff
      sumA += x.association
      sumB += y.association
      sumAA += x.association * x.association
      sumBB += y.association * y.association
      sumAB += x.association * y.association
      const weight = 1 / (x.variance + y.variance)
      weightedSq += weight * diff * diff
      weightSum += weight
    }
  }
  if (common < 2) return { commonOpponents: common, rmse: null, correlation: null, noiseCorrectedMsd: null, msdUpper95: null, excessZ: null }
  const meanA = sumA / common
  const meanB = sumB / common
  const varA = Math.max(0, sumAA - common * meanA * meanA)
  const varB = Math.max(0, sumBB - common * meanB * meanB)
  const denominator = Math.sqrt(varA * varB)
  const finite = Number.isFinite(weightSum) && weightSum > 0
  return {
    commonOpponents: common,
    rmse: Math.sqrt(sumSqDiff / common),
    correlation: denominator > 1e-15 ? Math.max(-1, Math.min(1, (sumAB - common * meanA * meanB) / denominator)) : null,
    noiseCorrectedMsd: finite ? (weightedSq - common) / weightSum : null,
    msdUpper95: finite
      ? (Math.max(0, weightedSq - common) + ONE_SIDED_Z95 * Math.sqrt(2 * common + 4 * Math.max(0, weightedSq - common))) / weightSum
      : null,
    excessZ: finite ? (weightedSq - common) / Math.sqrt(2 * common) : null,
  }
}

// ---------------------------------------------------------------------------
// Matchup spread (blind-pick estimand)

export interface MatchupSpread {
  focal: number
  otherRole: Role
  status: 'estimated' | 'unresolved'
  /** Game-weighted SD of true matchup associations across the included opponents. */
  spread: number | null
  spread95: [number, number] | null
  includedCells: number
  includedGames: number
  candidateGames: number
  coverage: number
  unresolvedReason: string | null
}

export interface SpreadOptions {
  minCellGames: number
  minCells: number
  minCoverage: number
  replicates: number
  seed: number
}

interface SpreadCell {
  games: number
  wins: number
  expected: number
  designEffect: number
}

/**
 * Weighted variance of true associations with a_i = n_i / N over included cells:
 * Ŝ² = Σ a_i (d_i − d̄)² − Σ a_i (1 − a_i) v_i, with v_i = p_i(1 − p_i)/(n_i − 1) · deff_i.
 */
export function spreadEstimate(cells: readonly SpreadCell[]): number | null {
  return spreadOf(
    cells.map(c => c.games),
    cells.map(c => c.wins),
    cells.map(c => c.expected),
    cells.map(c => c.designEffect),
  )
}

/** spreadEstimate over parallel arrays; cells with fewer than 2 games drop out. */
function spreadOf(
  games: ArrayLike<number>,
  wins: ArrayLike<number>,
  expected: ArrayLike<number>,
  designEffect: ArrayLike<number>,
): number | null {
  let total = 0
  let usable = 0
  for (let i = 0; i < games.length; i++) {
    if (games[i]! < 2) continue
    total += games[i]!
    usable++
  }
  if (usable < 2) return null
  let mean = 0
  for (let i = 0; i < games.length; i++) {
    if (games[i]! >= 2) mean += (games[i]! / total) * (wins[i]! / games[i]! - expected[i]!)
  }
  let observed = 0
  let noise = 0
  for (let i = 0; i < games.length; i++) {
    const n = games[i]!
    if (n < 2) continue
    const a = n / total
    const p = wins[i]! / n
    observed += a * (p - expected[i]! - mean) ** 2
    noise += a * (1 - a) * p * (1 - p) / (n - 1) * designEffect[i]!
  }
  return observed - noise
}

/** One cluster-bootstrap replicate: draw clusters with replacement and tally games and wins per cell. */
function resampleClusters(offsets: Int32Array, entries: Int32Array, games: Int32Array, wins: Int32Array, random: () => number): void {
  games.fill(0)
  wins.fill(0)
  const count = offsets.length - 1
  for (let c = 0; c < count; c++) {
    const pick = Math.floor(random() * count)
    const end = offsets[pick + 1]!
    for (let e = offsets[pick]!; e < end; e++) {
      const entry = entries[e]!
      const local = entry >> 1
      games[local] = games[local]! + 1
      wins[local] = wins[local]! + (entry & 1)
    }
  }
}

function quantile(sorted: readonly number[], q: number): number {
  const position = (sorted.length - 1) * q
  const lower = Math.floor(position)
  const upper = Math.ceil(position)
  return sorted[lower]! + (sorted[upper]! - sorted[lower]!) * (position - lower)
}

/**
 * Per champion-role and enemy role: the opponent distribution is the opponents this champion
 * faced in that role, weighted by games, restricted to cells with ≥ minCellGames. Uncertainty
 * comes from a bootstrap that resamples this champion's players (clusters). In the bootstrap
 * world the true spread is the observed, uncorrected spread, so replicates sit higher by about
 * the noise term. The interval therefore shifts the percentiles of Ŝ²* by their mean minus Ŝ².
 */
export function matchupSpreads(counted: CountedTable, inference: TableInference, options: SpreadOptions): MatchupSpread[] {
  const { cells, rows } = counted
  const candidate = new Map<string, number>()
  const included = new Map<string, number[]>()
  cells.forEach((cell, index) => {
    if (cell.relation !== 'enemy') return
    const key = `${cell.focal}|${rows[cell.other]!.role}`
    candidate.set(key, (candidate.get(key) ?? 0) + cell.games)
    if (cell.games >= options.minCellGames) {
      let list = included.get(key)
      if (!list) {
        list = []
        included.set(key, list)
      }
      list.push(index)
    }
  })

  // Group the sorted enemy incidences into this champion's player clusters, per enemy role.
  const localIndex = new Map<number, number>()
  for (const list of included.values()) list.forEach((cellIndex, i) => localIndex.set(cellIndex, i))
  const clusters = new Map<string, Map<number, number[]>>()
  const incidence = counted.enemyIncidence
  for (let k = 0; k < incidence.length; k++) {
    const packed = incidence[k]!
    const won = packed % 2
    const group = (packed - won) / 2
    const player = group % counted.playerSpace
    const cellIndex = (group - player) / counted.playerSpace
    const local = localIndex.get(cellIndex)
    if (local === undefined) continue
    const cell = cells[cellIndex]!
    const key = `${cell.focal}|${rows[cell.other]!.role}`
    let byPlayer = clusters.get(key)
    if (!byPlayer) {
      byPlayer = new Map()
      clusters.set(key, byPlayer)
    }
    let games = byPlayer.get(player)
    if (!games) {
      games = []
      byPlayer.set(player, games)
    }
    games.push(local * 2 + won)
  }

  const results: MatchupSpread[] = []
  rows.forEach((row, focal) => {
    for (const otherRole of ROLE_ORDER) {
      const key = `${focal}|${otherRole}`
      const candidateGames = candidate.get(key) ?? 0
      if (candidateGames === 0) continue
      const members = included.get(key) ?? []
      const includedGames = members.reduce((sum, i) => sum + cells[i]!.games, 0)
      const coverage = includedGames / candidateGames
      const common = { focal, otherRole, includedCells: members.length, includedGames, candidateGames, coverage }
      let reason: string | null = null
      if (members.length < options.minCells) reason = `${members.length} of ${options.minCells} required opponents have ≥${options.minCellGames} games`
      else if (coverage < options.minCoverage) reason = `included opponents cover ${Math.round(coverage * 100)}% of games, below ${Math.round(options.minCoverage * 100)}%`
      if (reason !== null) {
        results.push({ ...common, status: 'unresolved', spread: null, spread95: null, unresolvedReason: reason })
        continue
      }

      const expected = Float64Array.from(members, i => inference.cells[i]!.expectedProbability)
      const designEffect = Float64Array.from(members, i => inference.cells[i]!.designEffect)
      const point = spreadOf(members.map(i => cells[i]!.games), members.map(i => cells[i]!.wins), expected, designEffect)!
      // Flatten this key's player clusters (sorted by player) into offsets + entries for the resampling loop.
      const clusterLists = [...(clusters.get(key) ?? new Map<number, number[]>()).entries()].sort(([a], [b]) => a - b)
      const clusterCount = clusterLists.length
      const offsets = new Int32Array(clusterCount + 1)
      clusterLists.forEach(([, list], c) => { offsets[c + 1] = offsets[c]! + list.length })
      const entries = new Int32Array(offsets[clusterCount]!)
      clusterLists.forEach(([, list], c) => entries.set(list, offsets[c]!))
      const random = seededRandom(hashSeed(options.seed, row.championId, ROLE_INDEX[row.role], ROLE_INDEX[otherRole]))
      const draws: number[] = []
      let drawSum = 0
      const games = new Int32Array(members.length)
      const wins = new Int32Array(members.length)
      for (let b = 0; b < options.replicates; b++) {
        resampleClusters(offsets, entries, games, wins, random)
        const replicate = spreadOf(games, wins, expected, designEffect)
        if (replicate === null) continue
        draws.push(replicate)
        drawSum += replicate
      }
      if (!draws.length) {
        results.push({ ...common, status: 'unresolved', spread: null, spread95: null, unresolvedReason: 'no bootstrap replicate kept two opponents' })
        continue
      }
      draws.sort((a, b) => a - b)
      const bias = drawSum / draws.length - point
      const bound = (q: number) => Math.sqrt(Math.max(0, quantile(draws, q) - bias))
      results.push({
        ...common,
        status: 'estimated',
        spread: Math.sqrt(Math.max(0, point)),
        spread95: [bound(0.025), bound(0.975)],
        unresolvedReason: null,
      })
    }
  })
  return results
}
