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
const MEANS = Float64Array.from({ length: 80 }, (_, k) => (k + 1) * 0.001)
const SHAPES = [0.5, 1, 2, 4, 8, 16, 64]
const NEGLIGIBLE = 1e-12
/** Cells with more than this share of the opponent's games are left out: that opponent's baseline absorbs most of their association. */
const MAX_OPPONENT_SHARE = 0.5

/** One gamma prior per (mean, shape) grid point, as normalized log masses on GRID. */
const PRIORS = (() => {
  const out: Array<{ mean: number; logMass: Float64Array }> = []
  for (const shape of SHAPES) {
    for (const mean of MEANS) {
      const logMass = GRID.map(s => (shape - 1) * Math.log(s) - shape * s / mean)
      let max = -Infinity
      for (const value of logMass) if (value > max) max = value
      let total = 0
      for (const value of logMass) total += Math.exp(value - max)
      const norm = max + Math.log(total)
      for (let j = 0; j < GRID_SIZE; j++) logMass[j]! -= norm
      out.push({ mean, logMass })
    }
  }
  return out
})()

/** Lanczos log-gamma (g = 7), relative error below 1e-13 for x > 0. */
function logGamma(x: number): number {
  const c = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7]
  if (x < 0.5) return Math.log(Math.PI / Math.abs(Math.sin(Math.PI * x))) - logGamma(1 - x)
  const z = x - 1
  let a = c[0]!
  const t = z + 7.5
  for (let i = 1; i < 9; i++) a += c[i]! / (z + i)
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(a)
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
 * Log likelihood of Q on GRID: a scaled chi-square with the mean and variance of Q given S. Without
 * any sampling variance the likelihood carries no information and is flat.
 */
function logLikelihood(moments: SpreadMoments): Float64Array {
  const q = Math.max(moments.observed, 1e-14)
  return GRID.map(s => {
    const mean = s * s + moments.noise
    const variance = 2 * moments.quadratic + 4 * s * s * moments.linear
    if (!(variance > 0) || !(mean > 0)) return 0
    const scale = variance / (2 * mean)
    const half = mean * mean / variance
    const x = q / scale
    return (half - 1) * Math.log(x) - x / 2 - half * Math.LN2 - logGamma(half) - Math.log(scale)
  })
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
    mean += mass[j]! * GRID[j]!
    second += mass[j]! * GRID[j]! * GRID[j]!
  }
  return [mean, Math.max(0, second - mean * mean)]
}

/**
 * Fits the role-pair distribution of true spreads and returns each champion's posterior, in input
 * order, plus the posterior of the mean spread m.
 */
export function fitSpreadPopulation(observations: readonly SpreadMoments[]): { posteriors: SpreadPosterior[]; typical: number; typical95: [number, number] } {
  const count = observations.length
  const likelihood = observations.map(moments => {
    const log = logLikelihood(moments)
    let max = -Infinity
    for (const value of log) if (value > max) max = value
    return log.map(value => Math.exp(value - max))
  })
  const priorMass = PRIORS.map(prior => prior.logMass.map(Math.exp))
  // Marginal likelihood of every champion under every prior, and the prior's posterior weight.
  const marginal = priorMass.map(mass => likelihood.map(l => {
    let sum = 0
    for (let j = 0; j < GRID_SIZE; j++) sum += mass[j]! * l[j]!
    return Math.max(sum, 1e-300)
  }))
  const logWeight = marginal.map(row => row.reduce((sum, m) => sum + Math.log(m), 0))
  let best = -Infinity
  for (const value of logWeight) if (value > best) best = value
  const raw = logWeight.map(value => Math.exp(value - best))
  const total = raw.reduce((sum, w) => sum + w, 0)
  const weight = raw.map(w => w / total)
  const kept = weight.flatMap((w, h) => (w > NEGLIGIBLE ? [h] : []))

  const predictive = new Float64Array(GRID_SIZE)
  for (const h of kept) for (let j = 0; j < GRID_SIZE; j++) predictive[j]! += weight[h]! * priorMass[h]![j]!
  const priorVariance = meanAndVariance(predictive)[1]

  const posteriors = Array.from({ length: count }, (_, i): SpreadPosterior => {
    const mass = new Float64Array(GRID_SIZE)
    for (const h of kept) {
      const factor = weight[h]! / marginal[h]![i]!
      const prior = priorMass[h]!
      for (let j = 0; j < GRID_SIZE; j++) mass[j]! += factor * prior[j]! * likelihood[i]![j]!
    }
    const sum = mass.reduce((a, b) => a + b, 0)
    for (let j = 0; j < GRID_SIZE; j++) mass[j]! /= sum
    const [mean, variance] = meanAndVariance(mass)
    return {
      mean,
      interval: [quantile(mass, 0.025), quantile(mass, 0.975)],
      dataWeight: priorVariance > 0 ? Math.max(0, 1 - variance / priorVariance) : 0,
    }
  })

  // Posterior of the mean spread m, marginal over the shape.
  const byMean = new Map<number, number>()
  for (const h of kept) byMean.set(PRIORS[h]!.mean, (byMean.get(PRIORS[h]!.mean) ?? 0) + weight[h]!)
  const means = [...byMean].sort(([a], [b]) => a - b)
  const typical = means.reduce((sum, [m, w]) => sum + m * w, 0)
  const point = (q: number) => {
    let cumulative = 0
    for (const [m, w] of means) {
      cumulative += w
      if (cumulative >= q) return m
    }
    return means.at(-1)![0]
  }
  return { posteriors, typical, typical95: [point(0.025), point(0.975)] }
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
  const included = new Map<string, number[]>()
  cells.forEach((cell, index) => {
    if (cell.relation !== 'enemy') return
    const otherRole = rows[cell.other]!.role
    const key = `${cell.focal}|${otherRole}`
    candidate.set(key, (candidate.get(key) ?? 0) + cell.games)
    if (cell.games >= options.minCellGames && cell.games / rows[cell.other]!.games <= MAX_OPPONENT_SHARE) {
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
      const members = included.get(key) ?? []
      const includedGames = members.reduce((sum, i) => sum + cells[i]!.games, 0)
      const coverage = includedGames / candidateGames
      let reason: string | null = null
      if (members.length < options.minCells) reason = `${members.length} of ${options.minCells} required opponents usable (≥${options.minCellGames} games, at most half of that opponent's games)`
      else if (coverage < options.minCoverage) reason = `included opponents cover ${Math.round(coverage * 100)}% of games, below ${Math.round(options.minCoverage * 100)}%`
      spreads.push({
        focal, otherRole, status: reason === null ? 'estimated' : 'unresolved',
        includedCells: members.length, includedGames, candidateGames, coverage, unresolvedReason: reason, faced: null, meta: null,
      })
      if (reason !== null) continue
      const association = members.map(i => inference.cells[i]!.association)
      const variance = members.map(i => inference.cells[i]!.rateVariance * (1 - cells[i]!.games / rows[cells[i]!.other]!.games))
      const opponentGames = members.reduce((sum, i) => sum + rows[cells[i]!.other]!.games, 0)
      moments.set(key, {
        faced: spreadMoments(association, variance, members.map(i => cells[i]!.games / includedGames)),
        meta: spreadMoments(association, variance, members.map(i => rows[cells[i]!.other]!.games / opponentGames)),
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
