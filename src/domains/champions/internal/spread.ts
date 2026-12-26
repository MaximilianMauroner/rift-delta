import type { Role } from '../types.ts'
import { type CountedTable, type TableInference } from './inference.ts'
import { ROLES } from '../types.ts'

/**
 * Matchup spread (the blind-pick estimand) with hierarchical shrinkage across champions.
 *
 * For one champion and one enemy role, the true spread is S = √(Σ w_i (θ_i − θ̄)²) over the
 * opponents i it met at least minCellGames times. θ_i is the true association against opponent i
 * and θ̄ = Σ w_i θ_i. Two weightings exist: `faced` weighs each opponent by the games this champion
 * played against it (the mix it really met); `meta` weighs each opponent by its pick share in its
 * role (the mix a blind pick meets on average).
 *
 * Per champion, Ŝ² = Q − N is unbiased for S², with Q = Σ w_i (d_i − d̄)² and noise N = Σ w_i(1 − w_i)v_i.
 * d_i is the observed association and v_i its sampling variance, e(1 − e)/n · design effect ·
 * (1 − n/n_opponent): the opponent's marginal rate is fitted on the same games (its leverage). The
 * focal marginal is common to every cell, so the centring by d̄ removes it. Given S², Q has
 * mean S² + N and variance 2·Tq + 4·S²·Tl (normal theory for a quadratic form), and the likelihood
 * treats Q as a scaled chi-square with that mean and variance.
 *
 * Across the champions of one (role, enemy role) pair, true spreads follow a gamma distribution on S
 * with mean m and shape κ. (m, κ) get a flat prior on a grid, and every champion's posterior averages
 * over their posterior, so uncertainty about the role-level distribution widens the intervals.
 */

export type SpreadWeighting = 'faced' | 'meta'

/** A spread needs at least this many opponents with minCellGames games... */
export const SPREAD_MIN_CELLS = 3
/** ...and those opponents must cover at least this share of the champion's games against the role. */
export const SPREAD_MIN_COVERAGE = 0.5

export interface SpreadOptions {
  minCellGames: number
  minCells: number
  minCoverage: number
  /** Fit only these role pairs (keys from spreadPairKey); every pair when omitted. */
  pairs?: ReadonlySet<string>
  /** Fit only these weightings; both when omitted. */
  weightings?: readonly SpreadWeighting[]
}

export const spreadPairKey = (role: Role, otherRole: Role) => `${role}|${otherRole}`

/** Moments of the weighted spread statistic for one champion, one enemy role and one weighting. */
export interface SpreadMoments {
  /** Q = Σ w (d − d̄)². */
  observed: number
  /** N = Σ w(1 − w)v, so Ŝ² = Q − N is unbiased for S². */
  noise: number
  /** Var(Q | S²) = 2·quadratic + 4·S²·linear. */
  quadratic: number
  linear: number
}

export interface SpreadPosterior {
  /** Posterior mean of the true spread S (an SD on the probability scale). */
  mean: number
  /** Central 95% posterior interval: 2.5% and 97.5% points. */
  interval: [number, number]
  /** 1 − posterior variance / role prior variance: 0 means the role average alone, 1 means the champion's own games alone. */
  dataWeight: number
}

export interface SpreadEstimate {
  /** Unbiased Ŝ² = Q − N; negative when the cells vary less than sampling noise. */
  rawVariance: number
  posterior: SpreadPosterior
}

export interface ChampionSpread {
  focal: number
  otherRole: Role
  status: 'estimated' | 'unresolved'
  includedCells: number
  includedGames: number
  candidateGames: number
  coverage: number
  unresolvedReason: string | null
  faced: SpreadEstimate | null
  meta: SpreadEstimate | null
}

/** The fitted distribution of true spreads across the champions of one role pair. */
export interface SpreadGroup {
  role: Role
  otherRole: Role
  weighting: SpreadWeighting
  champions: number
  /** Posterior mean and central 95% interval of the mean true spread m. */
  typical: number
  typical95: [number, number]
}

export interface SpreadFit {
  spreads: ChampionSpread[]
  groups: SpreadGroup[]
}

const GRID_STEP = 0.001
const GRID_SIZE = 150
/** Bin midpoints 0.05 pp to 14.95 pp. */
const GRID = Float64Array.from({ length: GRID_SIZE }, (_, j) => (j + 0.5) * GRID_STEP)
const GRID_SQ = Float64Array.from({ length: GRID_SIZE }, (_, j) => GRID[j]! * GRID[j]!)
const MEANS = Float64Array.from({ length: 80 }, (_, k) => (k + 1) * 0.001)
const SHAPES = [0.5, 1, 2, 4, 8, 16, 64]
const NEGLIGIBLE = 1e-12
/** Flush values below 1e-150 to 0 so products never underflow into x86 subnormal traps (still 1e-300+ exact). */
const SUBNORMAL_FLOOR = 1e-150
/** Cells with more than this share of the opponent's games are left out: that opponent's baseline absorbs most of their association. */
const MAX_OPPONENT_SHARE = 0.5

/** One gamma prior per (mean, shape) grid point, pre-exponentiated into a flat table with nonzero bounds. */
const PRIOR_COUNT = SHAPES.length * MEANS.length
const PRIOR_MEANS = new Float64Array(PRIOR_COUNT)
const PRIOR_MASS = new Float64Array(PRIOR_COUNT * GRID_SIZE)
const PRIOR_START = new Int32Array(PRIOR_COUNT)
const PRIOR_END = new Int32Array(PRIOR_COUNT)

;(() => {
  let h = 0
  const logMass = new Float64Array(GRID_SIZE)
  for (const shape of SHAPES) {
    for (const mean of MEANS) {
      let max = -Infinity
      for (let j = 0; j < GRID_SIZE; j++) {
        const v = (shape - 1) * Math.log(GRID[j]!) - shape * GRID[j]! / mean
        logMass[j] = v
        if (v > max) max = v
      }
      let total = 0
      for (let j = 0; j < GRID_SIZE; j++) total += Math.exp(logMass[j]! - max)
      const norm = max + Math.log(total)
      const off = h * GRID_SIZE
      let start = GRID_SIZE
      let end = 0
      for (let j = 0; j < GRID_SIZE; j++) {
        const raw = Math.exp(logMass[j]! - norm)
        const m = raw < SUBNORMAL_FLOOR ? 0 : raw
        PRIOR_MASS[off + j] = m
        if (m > 0) {
          if (j < start) start = j
          end = j + 1
        }
      }
      PRIOR_MEANS[h] = mean
      PRIOR_START[h] = start
      PRIOR_END[h] = end
      h++
    }
  }
})()

const LANCZOS_C = Float64Array.from([
  0.99999999999980993,
  676.5203681218851,
  -1259.1392167224028,
  771.32342877765313,
  -176.61502916214059,
  12.507343278686905,
  -0.13857109526572012,
  9.9843695780195716e-6,
  1.5056327351493116e-7,
])
const HALF_LOG_2PI = 0.5 * Math.log(2 * Math.PI)

/** Lanczos log-gamma (g = 7), relative error below 1e-13 for x > 0. */
function logGamma(x: number): number {
  if (x < 0.5) return Math.log(Math.PI / Math.abs(Math.sin(Math.PI * x))) - logGamma(1 - x)
  const z = x - 1
  const t = z + 7.5
  const a = LANCZOS_C[0]!
    + LANCZOS_C[1]! / (z + 1)
    + LANCZOS_C[2]! / (z + 2)
    + LANCZOS_C[3]! / (z + 3)
    + LANCZOS_C[4]! / (z + 4)
    + LANCZOS_C[5]! / (z + 5)
    + LANCZOS_C[6]! / (z + 6)
    + LANCZOS_C[7]! / (z + 7)
    + LANCZOS_C[8]! / (z + 8)
  return HALF_LOG_2PI + (z + 0.5) * Math.log(t) - t + Math.log(a)
}

/** Weighted spread moments. Weights must sum to 1. */
export function spreadMoments(association: ArrayLike<number>, variance: ArrayLike<number>, weight: ArrayLike<number>): SpreadMoments {
  let mean = 0
  for (let i = 0; i < weight.length; i++) mean += weight[i]! * association[i]!
  let observed = 0
  let noise = 0
  let squares = 0
  let cubes = 0
  let linear = 0
  for (let i = 0; i < weight.length; i++) {
    const w = weight[i]!
    const v = variance[i]!
    observed += w * (association[i]! - mean) ** 2
    noise += w * (1 - w) * v
    squares += w * w * v * v
    cubes += w * w * w * v * v
    linear += w * w * v
  }
  return { observed, noise, quadratic: squares - 2 * cubes + linear * linear, linear }
}

/**
 * Writes normalized likelihood of Q on GRID into `out[offset .. offset + GRID_SIZE - 1]`.
 * Without any sampling variance the likelihood carries no information and is flat.
 */
function likelihoodInto(moments: SpreadMoments, out: Float64Array, offset: number): void {
  const q = Math.max(moments.observed, 1e-14)
  const noise = moments.noise
  const twoQuad = 2 * moments.quadratic
  const fourLin = 4 * moments.linear
  let max = -Infinity
  for (let j = 0; j < GRID_SIZE; j++) {
    const s2 = GRID_SQ[j]!
    const mean = s2 + noise
    const variance = twoQuad + fourLin * s2
    let ll = 0
    if (variance > 0 && mean > 0) {
      const scale = variance / (2 * mean)
      const half = mean * mean / variance
      const x = q / scale
      ll = (half - 1) * Math.log(x) - x / 2 - half * Math.LN2 - logGamma(half) - Math.log(scale)
    }
    out[offset + j] = ll
    if (ll > max) max = ll
  }
  for (let j = 0; j < GRID_SIZE; j++) {
    const v = Math.exp(out[offset + j]! - max)
    out[offset + j] = v < SUBNORMAL_FLOOR ? 0 : v
  }
}

function quantile(mass: Float64Array, q: number): number {
  let cumulative = 0
  for (let j = 0; j < GRID_SIZE; j++) {
    const next = cumulative + mass[j]!
    if (next >= q) return (j + (mass[j]! > 0 ? (q - cumulative) / mass[j]! : 0)) * GRID_STEP
    cumulative = next
  }
  return GRID_SIZE * GRID_STEP
}

function meanAndVariance(mass: ArrayLike<number>): [number, number] {
  let mean = 0
  let second = 0
  for (let j = 0; j < GRID_SIZE; j++) {
    const m = mass[j]!
    const g = GRID[j]!
    mean += m * g
    second += m * g * g
  }
  return [mean, Math.max(0, second - mean * mean)]
}

/**
 * Fits the role-pair distribution of true spreads and returns each champion's posterior, in input
 * order, plus the posterior of the mean spread m.
 */
export function fitSpreadPopulation(
  observations: readonly SpreadMoments[],
  options: { needPosteriors?: boolean; scalarReference?: boolean } = {},
): { posteriors: SpreadPosterior[]; typical: number; typical95: [number, number] } {
  const needPosteriors = options.needPosteriors ?? true
  const count = observations.length
  const likelihood = new Float64Array(count * GRID_SIZE)
  const lStart = new Int32Array(count)
  const lEnd = new Int32Array(count)
  // The scalar loops also serve as the reference implementation in exact parity tests.
  let scalar = options.scalarReference ?? false
  for (let i = 0; i < count; i++) {
    const off = i * GRID_SIZE
    likelihoodInto(observations[i]!, likelihood, off)
    let s = GRID_SIZE
    let e = 0
    for (let j = 0; j < GRID_SIZE; j++) {
      if (likelihood[off + j]! > 0) {
        if (j < s) s = j
        e = j + 1
      } else if (likelihood[off + j] !== 0) {
        // Extreme moments can overflow to NaN. The shortcuts below need exact zeros here.
        scalar = true
      }
    }
    lStart[i] = s
    lEnd[i] = e
  }
  const grouped = scalar ? 0 : count - count % 4

  // Marginal likelihood of every champion under every prior, and the prior's posterior weight.
  const marginal = needPosteriors ? new Float64Array(PRIOR_COUNT * count) : null
  const logWeight = new Float64Array(PRIOR_COUNT)
  let best = -Infinity
  for (let h = 0; h < PRIOR_COUNT; h++) {
    const pOff = h * GRID_SIZE
    const pStart = PRIOR_START[h]!
    const pEnd = PRIOR_END[h]!
    const mOff = h * count
    let lw = 0
    let i = 0
    for (; i < grouped; i += 4) {
      // Share prior loads over the union of four supports. Outside each
      // champion's support the likelihood is exactly zero. Keep sum order.
      const start = Math.max(pStart, Math.min(lStart[i]!, lStart[i + 1]!, lStart[i + 2]!, lStart[i + 3]!))
      const end = Math.min(pEnd, Math.max(lEnd[i]!, lEnd[i + 1]!, lEnd[i + 2]!, lEnd[i + 3]!))
      const off = i * GRID_SIZE
      let a = 0
      let b = 0
      let c = 0
      let d = 0
      for (let j = start; j < end; j++) {
        const prior = PRIOR_MASS[pOff + j]!
        a += prior * likelihood[off + j]!
        b += prior * likelihood[off + GRID_SIZE + j]!
        c += prior * likelihood[off + 2 * GRID_SIZE + j]!
        d += prior * likelihood[off + 3 * GRID_SIZE + j]!
      }
      a = a > 1e-300 ? a : 1e-300
      b = b > 1e-300 ? b : 1e-300
      c = c > 1e-300 ? c : 1e-300
      d = d > 1e-300 ? d : 1e-300
      if (marginal) {
        marginal[mOff + i] = a
        marginal[mOff + i + 1] = b
        marginal[mOff + i + 2] = c
        marginal[mOff + i + 3] = d
      }
      lw += Math.log(a)
      lw += Math.log(b)
      lw += Math.log(c)
      lw += Math.log(d)
    }
    for (; i < count; i++) {
      const lOff = i * GRID_SIZE
      const jStart = pStart > lStart[i]! ? pStart : lStart[i]!
      const jEnd = pEnd < lEnd[i]! ? pEnd : lEnd[i]!
      let sum = 0
      for (let j = jStart; j < jEnd; j++) sum += PRIOR_MASS[pOff + j]! * likelihood[lOff + j]!
      const m = sum > 1e-300 ? sum : 1e-300
      if (marginal) marginal[mOff + i] = m
      lw += Math.log(m)
    }
    logWeight[h] = lw
    if (lw > best) best = lw
  }

  const raw = new Float64Array(PRIOR_COUNT)
  let total = 0
  for (let h = 0; h < PRIOR_COUNT; h++) {
    const w = Math.exp(logWeight[h]! - best)
    raw[h] = w
    total += w
  }
  const weight = new Float64Array(PRIOR_COUNT)
  const kept: number[] = []
  for (let h = 0; h < PRIOR_COUNT; h++) {
    const w = raw[h]! / total
    weight[h] = w
    if (w > NEGLIGIBLE) kept.push(h)
  }

  let posteriors: SpreadPosterior[] = []
  if (needPosteriors) {
    const predictive = new Float64Array(GRID_SIZE)
    for (let k = 0; k < kept.length; k++) {
      const h = kept[k]!
      const wh = weight[h]!
      const pOff = h * GRID_SIZE
      const jEnd = PRIOR_END[h]!
      for (let j = PRIOR_START[h]!; j < jEnd; j++) predictive[j]! += wh * PRIOR_MASS[pOff + j]!
    }
    const priorVariance = meanAndVariance(predictive)[1]

    const mass = new Float64Array(GRID_SIZE)
    posteriors = new Array<SpreadPosterior>(count)
    for (let i = 0; i < count; i++) {
      mass.fill(0)
      const lOff = i * GRID_SIZE
      for (let k = 0; k < kept.length; k++) {
        const h = kept[k]!
        const factor = weight[h]! / marginal![h * count + i]!
        const pOff = h * GRID_SIZE
        const jStart = scalar ? PRIOR_START[h]! : Math.max(PRIOR_START[h]!, lStart[i]!)
        const jEnd = scalar ? PRIOR_END[h]! : Math.min(PRIOR_END[h]!, lEnd[i]!)
        for (let j = jStart; j < jEnd; j++) mass[j]! += factor * PRIOR_MASS[pOff + j]! * likelihood[lOff + j]!
      }
      let sum = 0
      for (let j = 0; j < GRID_SIZE; j++) sum += mass[j]!
      for (let j = 0; j < GRID_SIZE; j++) mass[j]! /= sum
      const [mean, variance] = meanAndVariance(mass)
      posteriors[i] = {
        mean,
        interval: [quantile(mass, 0.025), quantile(mass, 0.975)],
        dataWeight: priorVariance > 0 ? Math.max(0, 1 - variance / priorVariance) : 0,
      }
    }
  }

  // Posterior of the mean spread m, marginal over the shape.
  const meanWeights = new Float64Array(MEANS.length)
  for (let k = 0; k < kept.length; k++) {
    const h = kept[k]!
    meanWeights[h % MEANS.length]! += weight[h]!
  }
  let typical = 0
  for (let m = 0; m < MEANS.length; m++) typical += MEANS[m]! * meanWeights[m]!
  const point = (q: number) => {
    let cumulative = 0
    let last = MEANS[0]!
    for (let m = 0; m < MEANS.length; m++) {
      const w = meanWeights[m]!
      if (w === 0) continue
      last = MEANS[m]!
      cumulative += w
      if (cumulative >= q) return last
    }
    return last
  }
  return { posteriors, typical, typical95: [point(0.025), point(0.975)] }
}

/** Precomputed geometry of estimated champions per (role, otherRole) pair for fast repeated shuffles. */
export interface SpreadChampionLayout {
  focal: number
  /** Position in focal-sorted lane order (-1 for cross-role groups), matching matchupSpreads(). */
  laneOrder: number
  cells: Int32Array
  facedWeights: Float64Array
  opponentLeverage: Float64Array
}

export interface SpreadGroupLayout {
  role: Role
  otherRole: Role
  key: string
  champions: SpreadChampionLayout[]
}

export interface SpreadLayout {
  groups: SpreadGroupLayout[]
  laneChampionCount: number
}

export function createSpreadLayout(counted: CountedTable, options: Pick<SpreadOptions, 'minCellGames' | 'minCells' | 'minCoverage'>): SpreadLayout {
  const { cells, rows } = counted
  const candidate = new Map<string, number>()
  const included = new Map<string, number[]>()
  for (let index = 0; index < cells.length; index++) {
    const cell = cells[index]!
    if (cell.relation !== 'enemy') continue
    const otherRole = rows[cell.other]!.role
    const key = `${cell.focal}|${otherRole}`
    const cellW = cell.weight ?? cell.games
    const otherW = rows[cell.other]!.weight ?? rows[cell.other]!.games
    candidate.set(key, (candidate.get(key) ?? 0) + cellW)
    if (cell.games >= options.minCellGames && cellW / otherW <= MAX_OPPONENT_SHARE) {
      let list = included.get(key)
      if (!list) {
        list = []
        included.set(key, list)
      }
      list.push(index)
    }
  }
  const byGroup = new Map<string, SpreadChampionLayout[]>()
  let laneChampionCount = 0
  for (let focal = 0; focal < rows.length; focal++) {
    const role = rows[focal]!.role
    for (const otherRole of ROLES) {
      const key = `${focal}|${otherRole}`
      const candidateWeight = candidate.get(key) ?? 0
      if (candidateWeight === 0) continue
      const members = included.get(key) ?? []
      if (members.length < options.minCells) continue
      let includedWeight = 0
      for (let i = 0; i < members.length; i++) {
        const c = cells[members[i]!]!
        includedWeight += c.weight ?? c.games
      }
      if (includedWeight / candidateWeight < options.minCoverage) continue
      const gKey = spreadPairKey(role, otherRole)
      let list = byGroup.get(gKey)
      if (!list) {
        list = []
        byGroup.set(gKey, list)
      }
      const cellArr = Int32Array.from(members)
      const facedWeights = new Float64Array(members.length)
      const opponentLeverage = new Float64Array(members.length)
      for (let i = 0; i < members.length; i++) {
        const c = cells[members[i]!]!
        const cW = c.weight ?? c.games
        const oW = rows[c.other]!.weight ?? rows[c.other]!.games
        facedWeights[i] = cW / includedWeight
        opponentLeverage[i] = 1 - cW / oW
      }
      const laneOrder = role === otherRole ? laneChampionCount++ : -1
      list.push({ focal, laneOrder, cells: cellArr, facedWeights, opponentLeverage })
    }
  }
  const groups: SpreadGroupLayout[] = []
  for (const role of ROLES) {
    for (const otherRole of ROLES) {
      const key = spreadPairKey(role, otherRole)
      const champions = byGroup.get(key)
      if (champions?.length) groups.push({ role, otherRole, key, champions })
    }
  }
  return { groups, laneChampionCount }
}

/** Fast faced-only spread evaluation over a precomputed layout (for permuted-outcome validation runs). */
export function facedSpreadsWithLayout(
  layout: SpreadLayout,
  getAssoc: (cellIndex: number) => number,
  getRateVar: (cellIndex: number) => number,
  options: { pairs?: ReadonlySet<string>; needPosteriors?: boolean } = {},
): { lanePosteriors: SpreadPosterior[]; typical: Map<string, number>; laneTypicals: number[] } {
  const needPosteriors = options.needPosteriors ?? true
  const lanePosteriors: SpreadPosterior[] = needPosteriors && !options.pairs ? new Array<SpreadPosterior>(layout.laneChampionCount) : []
  const typical = new Map<string, number>()
  const laneTypicals: number[] = []
  for (let g = 0; g < layout.groups.length; g++) {
    const group = layout.groups[g]!
    if (options.pairs && !options.pairs.has(group.key)) continue
    const isLane = group.role === group.otherRole
    const champs = group.champions
    const observations = new Array<SpreadMoments>(champs.length)
    for (let c = 0; c < champs.length; c++) {
      const ch = champs[c]!
      const n = ch.cells.length
      const assoc = new Float64Array(n)
      const variance = new Float64Array(n)
      for (let i = 0; i < n; i++) {
        const idx = ch.cells[i]!
        assoc[i] = getAssoc(idx)
        variance[i] = getRateVar(idx) * ch.opponentLeverage[i]!
      }
      observations[c] = spreadMoments(assoc, variance, ch.facedWeights)
    }
    const fit = fitSpreadPopulation(observations, { needPosteriors: needPosteriors && isLane })
    typical.set(group.key, fit.typical)
    if (isLane) {
      laneTypicals.push(fit.typical)
      if (needPosteriors) {
        if (!options.pairs) {
          for (let i = 0; i < fit.posteriors.length; i++) lanePosteriors[champs[i]!.laneOrder] = fit.posteriors[i]!
        } else {
          for (let i = 0; i < fit.posteriors.length; i++) lanePosteriors.push(fit.posteriors[i]!)
        }
      }
    }
  }
  return { lanePosteriors, typical, laneTypicals }
}

/**
 * Spread per champion-role and enemy role over the opponents it met with at least minCellGames
 * games, in both weightings, shrunk across the champions of each role pair. A cell that makes up
 * more than MAX_OPPONENT_SHARE of the opponent's games is left out: the opponent's baseline absorbs
 * most of its association. Rows with fewer than minCells included opponents, or whose included
 * opponents cover less than minCoverage of its games against that role, stay unresolved.
 */
export function matchupSpreads(counted: CountedTable, inference: TableInference, options: SpreadOptions): SpreadFit {
  const { cells, rows } = counted
  const candidate = new Map<string, number>()
  const candidateWeight = new Map<string, number>()
  const included = new Map<string, number[]>()
  cells.forEach((cell, index) => {
    if (cell.relation !== 'enemy') return
    const otherRole = rows[cell.other]!.role
    const key = `${cell.focal}|${otherRole}`
    const cellW = cell.weight ?? cell.games
    const otherW = rows[cell.other]!.weight ?? rows[cell.other]!.games
    candidate.set(key, (candidate.get(key) ?? 0) + cell.games)
    candidateWeight.set(key, (candidateWeight.get(key) ?? 0) + cellW)
    if (cell.games >= options.minCellGames && cellW / otherW <= MAX_OPPONENT_SHARE) {
      let list = included.get(key)
      if (!list) {
        list = []
        included.set(key, list)
      }
      list.push(index)
    }
  })

  const spreads: ChampionSpread[] = []
  const moments = new Map<string, { faced: SpreadMoments; meta: SpreadMoments }>()
  rows.forEach((_, focal) => {
    for (const otherRole of ROLES) {
      const key = `${focal}|${otherRole}`
      const candidateGames = candidate.get(key) ?? 0
      if (candidateGames === 0) continue
      const candW = candidateWeight.get(key) ?? candidateGames
      const members = included.get(key) ?? []
      const includedGames = members.reduce((sum, i) => sum + cells[i]!.games, 0)
      const includedW = members.reduce((sum, i) => sum + (cells[i]!.weight ?? cells[i]!.games), 0)
      const coverage = candW > 0 ? includedW / candW : 0
      let reason: string | null = null
      if (members.length < options.minCells) reason = `${members.length} of ${options.minCells} required opponents usable (≥${options.minCellGames} games, at most half of that opponent's games)`
      else if (coverage < options.minCoverage) reason = `included opponents cover ${Math.round(coverage * 100)}% of games, below ${Math.round(options.minCoverage * 100)}%`
      spreads.push({
        focal, otherRole, status: reason === null ? 'estimated' : 'unresolved',
        includedCells: members.length, includedGames, candidateGames, coverage, unresolvedReason: reason, faced: null, meta: null,
      })
      if (reason !== null) continue
      const association = members.map(i => inference.cells[i]!.association)
      const variance = members.map(i => {
        const c = cells[i]!
        const cW = c.weight ?? c.games
        const oW = rows[c.other]!.weight ?? rows[c.other]!.games
        return inference.cells[i]!.rateVariance * (1 - cW / oW)
      })
      const opponentWeight = members.reduce((sum, i) => sum + (rows[cells[i]!.other]!.weight ?? rows[cells[i]!.other]!.games), 0)
      moments.set(key, {
        faced: spreadMoments(association, variance, members.map(i => (cells[i]!.weight ?? cells[i]!.games) / includedW)),
        meta: spreadMoments(association, variance, members.map(i => (rows[cells[i]!.other]!.weight ?? rows[cells[i]!.other]!.games) / opponentWeight)),
      })
    }
  })

  const groups: SpreadGroup[] = []
  for (const role of ROLES) {
    for (const otherRole of ROLES) {
      if (options.pairs && !options.pairs.has(spreadPairKey(role, otherRole))) continue
      const members = spreads.filter(s => s.status === 'estimated' && rows[s.focal]!.role === role && s.otherRole === otherRole)
      if (!members.length) continue
      for (const weighting of options.weightings ?? ['faced', 'meta'] as const) {
        const observations = members.map(s => moments.get(`${s.focal}|${s.otherRole}`)![weighting])
        const fit = fitSpreadPopulation(observations)
        members.forEach((s, i) => {
          s[weighting] = { rawVariance: observations[i]!.observed - observations[i]!.noise, posterior: fit.posteriors[i]! }
        })
        groups.push({ role, otherRole, weighting, champions: members.length, typical: fit.typical, typical95: fit.typical95 })
      }
    }
  }
  return { spreads, groups }
}
