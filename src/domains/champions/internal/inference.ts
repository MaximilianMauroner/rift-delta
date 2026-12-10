import { ROLE_INDEX, ROLES, type ChampionMatch, type Role } from '../types.ts'

/**
 * Numeric inference core for champion-role rows and directed pair cells.
 *
 * One table of participant slots feeds every estimate, so the published analysis and the
 * validation runs (permuted outcomes, time halves, sensitivity subsets) share one code path.
 */

export const Z95 = 1.959963984540054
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

const logit = (p: number) => Math.log(p / (1 - p))
const sigmoid = (x: number) => 1 / (1 + Math.exp(-x))

/**
 * Side-neutral log-odds strength α of a marginal record: the value with
 * red · σ(α + δ) + (1 − red) · σ(α − δ) = p, where red is the record's share of red-side games and δ
 * the red-side log-odds. p is Jeffreys-smoothed, (wins + 0.5)/(games + 1). δ = 0 gives logit(p).
 */
function sideNeutralStrength(record: { wins: number; games: number; redGames: number }, delta: number): number {
  const p = (record.wins + 0.5) / (record.games + 1)
  const red = record.redGames / record.games
  let alpha = logit(p) - delta * (2 * red - 1)
  for (let i = 0; i < 4; i++) {
    const up = sigmoid(alpha + delta)
    const down = sigmoid(alpha - delta)
    const slope = red * up * (1 - up) + (1 - red) * down * (1 - down)
    alpha -= (red * up + (1 - red) * down - p) / slope
  }
  return alpha
}

/**
 * Odds baseline of a pair cell with a map-side term: enemy strengths subtract and ally strengths add
 * on the log-odds scale, and the cell's own side mix adds ±δ. With δ = 0 this is the plain odds
 * combination p(1−q)/(p(1−q) + (1−p)q) for enemies and pq/(pq + (1−p)(1−q)) for allies.
 */
function sideBaseline(focal: RowCount, other: RowCount, cell: CellCount, delta: number): number {
  const a = sideNeutralStrength(focal, delta)
  const b = sideNeutralStrength(other, delta)
  const x = cell.relation === 'enemy' ? a - b : a + b
  const red = cell.focalRedGames / cell.games
  return red * sigmoid(x + delta) + (1 - red) * sigmoid(x - delta)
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
  /** Sums over player clusters c of n_c², n_c³, w_c², n_c·w_c. */
  sumN2: number
  sumN3: number
  sumW2: number
  sumNW: number
  /** Games on the red side (team 200). */
  redGames: number
}

export interface CellCount {
  relation: Relation
  focal: number
  other: number
  games: number
  wins: number
  /** Sum over focal-player clusters of n_c² within this cell. */
  focalSumN2: number
  /** Games with the focal champion on the red side (team 200). */
  focalRedGames: number
  /** Index of the same games seen from the other champion. */
  reverse: number
}

export interface CountedTable {
  /** Included games and how many of them the red side (team 200) won. */
  games: number
  redWins: number
  rows: RowCount[]
  cells: CellCount[]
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

  let games = 0
  let redWins = 0
  const slotRow = new Int32Array(10)
  const slotPlayer = new Float64Array(10)
  const slotWon = new Uint8Array(10)

  for (let g = 0; g < table.games; g++) {
    if (include && !include[g]) continue
    games++
    redWins += winner[g]!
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
        rows.push({ role: ROLES[r]!, championId: table.champion[s]!, games: 0, wins: 0, clusters: 0, sumN2: 0, sumN3: 0, sumW2: 0, sumNW: 0, redGames: 0 })
      }
      const won = table.team[s] === winner[g] ? 1 : 0
      const p = table.player[s]!
      slotRow[i] = row
      slotPlayer[i] = p >= 0 ? p : table.players + s
      slotWon[i] = won
      rows[row]!.games++
      rows[row]!.wins += won
      rows[row]!.redGames += table.team[s]!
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
          cells.push({ relation: relation === ENEMY ? 'enemy' : 'ally', focal, other, games: 0, wins: 0, focalSumN2: 0, focalRedGames: 0, reverse: -1 })
        }
        const c = cells[cell]!
        c.games++
        c.wins += slotWon[i]!
        c.focalRedGames += table.team[base + i]!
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
    row.sumN3 += n * n * n
    row.sumW2 += w * w
    row.sumNW += n * w
  }

  // Focal-player cluster sizes per directed cell.
  const sortedCells = cellIncidence.sorted()
  for (let k = 0; k < sortedCells.length;) {
    const group = Math.floor(sortedCells[k]! / 2)
    let n = 0
    while (k < sortedCells.length && Math.floor(sortedCells[k]! / 2) === group) {
      n++
      k++
    }
    cells[Math.floor(group / playerSpace)]!.focalSumN2 += n * n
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

  return { games, redWins, rows, cells, playerSpace }
}

/**
 * Where every slot and every ordered slot pair of a table lands in its full count. Shuffled match
 * winners change only the wins, so `recount` reuses this layout instead of rebuilding the rows,
 * cells and player clusters on every validation run.
 */
export interface CountLayout {
  counted: CountedTable
  /** Per slot: row index, or -1 when the role is unknown. */
  slotRow: Int32Array
  /** Per slot: index of its (row, player) cluster, or -1. */
  slotCluster: Int32Array
  clusterRow: Int32Array
  clusterGames: Float64Array
  /** Per game, slot i and slot j at game * 100 + i * 10 + j: the directed cell, or -1. */
  pairCell: Int32Array
}

export function countLayout(table: MatchTable): CountLayout {
  const counted = countTable(table)
  const rowIndex = new Map(counted.rows.map((row, index) => [ROLE_INDEX[row.role] * MAX_CHAMPION_ID + row.championId, index]))
  const cellIndex = new Map(counted.cells.map((cell, index) => [((cell.relation === 'enemy' ? ENEMY : ALLY) * 1_048_576 + cell.focal) * 1_048_576 + cell.other, index]))
  const slotRow = new Int32Array(table.games * 10).fill(-1)
  const slotCluster = new Int32Array(table.games * 10).fill(-1)
  const pairCell = new Int32Array(table.games * 100).fill(-1)
  const clusterIndex = new Map<number, number>()
  const clusterRow: number[] = []
  const clusterGames: number[] = []
  for (let g = 0; g < table.games; g++) {
    const base = g * 10
    for (let i = 0; i < 10; i++) {
      const s = base + i
      const r = table.role[s]!
      if (r < 0) continue
      const row = rowIndex.get(r * MAX_CHAMPION_ID + table.champion[s]!)!
      const p = table.player[s]!
      const key = row * counted.playerSpace + (p >= 0 ? p : table.players + s)
      let cluster = clusterIndex.get(key)
      if (cluster === undefined) {
        cluster = clusterRow.length
        clusterIndex.set(key, cluster)
        clusterRow.push(row)
        clusterGames.push(0)
      }
      clusterGames[cluster]!++
      slotRow[s] = row
      slotCluster[s] = cluster
    }
    for (let i = 0; i < 10; i++) {
      const focal = slotRow[base + i]!
      if (focal < 0) continue
      for (let j = 0; j < 10; j++) {
        const other = slotRow[base + j]!
        if (i === j || other < 0) continue
        const relation = table.team[base + i] === table.team[base + j] ? ALLY : ENEMY
        pairCell[g * 100 + i * 10 + j] = cellIndex.get((relation * 1_048_576 + focal) * 1_048_576 + other)!
      }
    }
  }
  return { counted, slotRow, slotCluster, clusterRow: Int32Array.from(clusterRow), clusterGames: Float64Array.from(clusterGames), pairCell }
}

/** The full count of the layout's table with a replacement winner vector; equal to countTable(table, { winner }). */
export function recount(table: MatchTable, layout: CountLayout, winner: Uint8Array): CountedTable {
  const { counted, slotRow, slotCluster, clusterRow, clusterGames, pairCell } = layout
  const rowWins = new Float64Array(counted.rows.length)
  const clusterWins = new Float64Array(clusterRow.length)
  const cellWins = new Float64Array(counted.cells.length)
  const slotWon = new Uint8Array(10)
  let redWins = 0
  for (let g = 0; g < table.games; g++) {
    redWins += winner[g]!
    const base = g * 10
    for (let i = 0; i < 10; i++) {
      const s = base + i
      const row = slotRow[s]!
      if (row < 0) continue
      const won = table.team[s] === winner[g] ? 1 : 0
      slotWon[i] = won
      rowWins[row]! += won
      clusterWins[slotCluster[s]!]! += won
    }
    for (let k = 0; k < 100; k++) {
      const cell = pairCell[g * 100 + k]!
      if (cell >= 0) cellWins[cell]! += slotWon[Math.floor(k / 10)]!
    }
  }
  const sumW2 = new Float64Array(counted.rows.length)
  const sumNW = new Float64Array(counted.rows.length)
  for (let c = 0; c < clusterRow.length; c++) {
    const w = clusterWins[c]!
    sumW2[clusterRow[c]!]! += w * w
    sumNW[clusterRow[c]!]! += clusterGames[c]! * w
  }
  return {
    games: counted.games,
    redWins,
    rows: counted.rows.map((row, index) => ({ ...row, wins: rowWins[index]!, sumW2: sumW2[index]!, sumNW: sumNW[index]! })),
    cells: counted.cells.map((cell, index) => ({ ...cell, wins: cellWins[index]! })),
    playerSpace: counted.playerSpace,
  }
}

// ---------------------------------------------------------------------------
// Repeated players

/**
 * Pooled intra-player correlation of results on the same champion-role (moment estimator).
 * For a cluster of n_c games, Var(w_c) = n_c σ²[1 + (n_c − 1)ρ]. The centred squares
 * S_r = Σ_c (w_c − n_c p̂)² around the estimated row mean have the exact expectation
 * E[S_r] = σ²_r[(n − M/n) + ρ(M − n − 2(T − M)/n + M(M − n)/n²)], with M = Σ n_c² and T = Σ n_c³.
 * The plug-in q = p̂(1 − p̂) has E[q] = σ²[1 − (n + ρ(M − n))/n²], so σ²_r = q/(that factor);
 * because that factor depends on ρ, the pooled equation is solved by fixed-point iteration.
 */
export function pooledPlayerCorrelation(rows: readonly RowCount[]): number {
  const usable = rows.flatMap(row => {
    const n = row.games
    if (n < 2 || row.sumN2 === n) return []
    const p = row.wins / n
    const q = p * (1 - p)
    if (q === 0) return []
    const m = row.sumN2
    return [{
      n,
      m,
      q,
      centred: row.sumW2 - 2 * p * row.sumNW + p * p * m,
      a: n - m / n,
      b: m - n - 2 * (row.sumN3 - m) / n + m * (m - n) / (n * n),
    }]
  })
  let rho = 0
  for (let iteration = 0; iteration < 100; iteration++) {
    let numerator = 0
    let denominator = 0
    for (const r of usable) {
      const sigma2 = r.q / (1 - (r.n + rho * (r.m - r.n)) / (r.n * r.n))
      numerator += r.centred - sigma2 * r.a
      denominator += sigma2 * r.b
    }
    const next = denominator > 0 ? Math.min(0.5, Math.max(0, numerator / denominator)) : 0
    if (Math.abs(next - rho) < 1e-12) return next
    rho = next
  }
  return rho
}

/** Kish design effect for one clustering dimension: 1 + ρ(m − 1), m = Σ n_c² / n. */
export function kishDesignEffect(rho: number, sumN2: number, games: number): number {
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
export interface PriorSdPosterior extends PriorSdGrid {
  mean: number
  upper95: number
}

/** The τ grid and its posterior weights: all that shrinking a cell needs. */
export interface PriorSdGrid {
  tau: ArrayLike<number>
  weight: ArrayLike<number>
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
export function normalCdf(z: number): number {
  const t = 1 / (1 + 0.2316419 * Math.abs(z))
  const tail = Math.exp(-0.5 * z * z) / Math.sqrt(2 * Math.PI)
    * t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))))
  return z >= 0 ? 1 - tail : tail
}

export interface Posterior {
  mean: number
  sd: number
  /**
   * Share of the estimate that comes from the cell's own games: mean = dataWeight · y, with
   * dataWeight = Σ w_j τ_j²/(τ_j² + v). 0 means the role prior alone, 1 means no shrinkage.
   */
  dataWeight: number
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
export function shrink(observation: Observation, prior: PriorSdGrid, withInterval = true): Posterior {
  const { estimate: y, variance: v } = observation
  let mean = 0
  let dataWeight = 0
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
    dataWeight += w * factor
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
    dataWeight,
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
  prior: PriorSdGrid,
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
  /** The grid posterior of τ that shrinks this group's cells. */
  posterior: PriorSdPosterior
}

export interface InferenceOptions {
  /** Canonical cells need at least this many games to inform the prior variance. */
  priorMinGames: number
  /** Cells below this many games get no posterior interval (quantiles dominate the cost). */
  intervalMinGames: number
  /** When false, cell variances assume independent games (sensitivity runs). */
  clusterAdjust?: boolean
  /** When false, the baseline has no map-side term (sensitivity runs). */
  sideAdjust?: boolean
}

export interface SideEffect {
  /** Share of included games the red side (team 200) won, Jeffreys-smoothed. */
  redWinShare: number
  /** Red-side log-odds δ = logit(redWinShare) used in the baseline; 0 when the side term is off. */
  logOdds: number
}

export interface TableInference {
  playerCorrelation: number
  side: SideEffect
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
  const redWinShare = (counted.redWins + 0.5) / (counted.games + 1)
  const side: SideEffect = { redWinShare, logOdds: options.sideAdjust ?? true ? logit(redWinShare) : 0 }

  const base = counted.cells.map(cell => {
    const focalRow = counted.rows[cell.focal]!
    const otherRow = counted.rows[cell.other]!
    const expected = sideBaseline(focalRow, otherRow, cell, side.logOdds)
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
          roleA: ROLES[a]!,
          roleB: ROLES[b]!,
          estimationCells: members.length,
          priorSd: prior.mean,
          priorSdUpper95: prior.upper95,
          meanAssociation: weight ? members.reduce((sum, i) => sum + base[i]!.association * counted.cells[i]!.games, 0) / weight : 0,
          posterior: prior,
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
          dataWeight: posterior.dataWeight,
          interval: posterior.interval && [0 - posterior.interval[1], 0 - posterior.interval[0]],
          evidence: posterior.evidence === 'above' ? 'below' : posterior.evidence === 'below' ? 'above' : 'unclear',
        }
    cells[cell.reverse] = { ...reverse, posterior: mirrored }
  })

  return { playerCorrelation: rho, side, rows, cells, groups }
}
