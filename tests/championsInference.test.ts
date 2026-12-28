import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { analyzeChampions } from '../src/domains/champions/analyze.ts'
import {
  clusteredRate,
  countLayout,
  countTable,
  createMatchTableBuilder,
  fitPriorSd,
  inferTable,
  isCanonical,
  pooledPlayerCorrelation,
  recount,
  seededRandom,
  shrink,
  Z95,
  type RowCount,
} from '../src/domains/champions/internal/inference.ts'
import { wilsonInterval } from '../src/shared/statistics.ts'
import { fitSpreadPopulation, matchupSpreads } from '../src/domains/champions/internal/spread.ts'
import {
  SPREAD_SIGNAL_EXTENDED_RUNS,
  SPREAD_SIGNAL_RUNS,
  forecastCheck,
  spreadPairKey,
  spreadSignal,
  spreadSignalExtensions,
} from '../src/domains/champions/validation.ts'
import { buildPublishedArtifacts } from '../tools/champions/publish.ts'
import { durationContrasts, durationVerdicts } from '../src/domains/champions/internal/duration.ts'
import { benjaminiHochberg, halfPValue, halfTests } from '../src/domains/champions/internal/statistics.ts'
import { blindPickEstimate, type PublishedTierRow, type PublishedValidation } from '../src/domains/champions/published.ts'
import type { ChampionDataset, ChampionMatch, Participant, Role } from '../src/domains/champions/types.ts'
import { sortTierRows } from '../src/views/champions/ranking.ts'
import { tierVerdict } from '../src/views/champions/verdict.ts'
import { demoDataset } from '../tools/champions/demo.ts'
import { loadSamplingFrame } from '../tools/champions/sampling-frame.ts'

const ROLES: Role[] = ['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY']

function normal(random: () => number): number {
  const u = Math.max(random(), 1e-12)
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * random())
}

function binomial(n: number, p: number, random: () => number): number {
  let wins = 0
  for (let i = 0; i < n; i++) if (random() < p) wins++
  return wins
}

test('hierarchical shrinkage recovers a known prior and keeps nominal coverage on simulated cells', () => {
  const random = seededRandom(11)
  const tau = 0.04
  const cells = Array.from({ length: 3000 }, () => {
    const truth = tau * normal(random)
    const n = 20 + Math.floor(random() * 180)
    const wins = binomial(n, 0.5 + truth, random)
    return { truth, estimate: wins / n - 0.5, variance: 0.25 / n }
  })

  const prior = fitPriorSd(cells)
  assert.ok(Math.abs(prior.mean - tau) < 0.006, `fitted prior SD ${prior.mean} should be near ${tau}`)
  assert.ok(prior.upper95 >= tau, `upper bound ${prior.upper95} should cover ${tau}`)

  let covered = 0
  let rawError = 0
  let shrunkError = 0
  for (const cell of cells) {
    const posterior = shrink(cell, prior)
    const [lo, hi] = posterior.interval ?? assert.fail('interval requested')
    if (lo <= cell.truth && cell.truth <= hi) covered++
    rawError += (cell.estimate - cell.truth) ** 2
    shrunkError += (posterior.mean - cell.truth) ** 2
    assert.ok(Math.abs(posterior.mean) <= Math.abs(cell.estimate) + 1e-15, 'shrinkage never moves an estimate away from the baseline')
    assert.ok(posterior.dataWeight >= 0 && posterior.dataWeight <= 1)
    assert.ok(Math.abs(posterior.mean - posterior.dataWeight * cell.estimate) < 1e-12, 'the data weight is the share of the raw estimate the posterior keeps')
    assert.ok(lo <= posterior.mean && posterior.mean <= hi)
  }
  const coverage = covered / cells.length
  assert.ok(coverage > 0.93 && coverage < 0.97, `posterior coverage ${coverage}`)
  assert.ok(shrunkError < rawError * 0.6, `shrunken MSE ${shrunkError} should beat raw MSE ${rawError}`)
})

test('without true effects almost no cell is clear and intervals do not collapse to a point', () => {
  const random = seededRandom(12)
  const cells = Array.from({ length: 3000 }, () => {
    const n = 20 + Math.floor(random() * 180)
    return { estimate: binomial(n, 0.5, random) / n - 0.5, variance: 0.25 / n }
  })
  const prior = fitPriorSd(cells)
  assert.ok(prior.mean < 0.01, `null prior SD ${prior.mean}`)
  const clear = cells.filter(c => shrink(c, prior).evidence !== 'unclear').length
  assert.ok(clear <= 6, `${clear} clear cells under the null`)

  // A plug-in prior SD of zero would report this 3-SE outlier as exactly 0 with interval [0, 0].
  const outlier = shrink({ estimate: 0.3, variance: 0.01 }, prior)
  assert.equal(outlier.evidence, 'unclear')
  assert.ok(outlier.mean > 0 && outlier.mean < 0.3, `outlier mean ${outlier.mean}`)
  const [lo, hi] = outlier.interval ?? assert.fail('interval requested')
  assert.ok(lo < 0 && hi > outlier.mean, `outlier interval ${lo}, ${hi}`)
})

/**
 * Lane matchups with C champions per role and uniform opponents. True lane effects are an
 * antisymmetric matrix with zero row sums, so every champion's marginal rate stays at 50% and
 * the true association of a cell is exactly its matrix entry.
 */
function laneSimulation(games: number, championsPerRole: number, laneSd: number, seed: number) {
  const random = seededRandom(seed)
  const effects = ROLES.map(() => {
    const m = Array.from({ length: championsPerRole }, () => new Array<number>(championsPerRole).fill(0))
    for (let a = 0; a < championsPerRole; a++) {
      for (let b = a + 1; b < championsPerRole; b++) {
        m[a]![b] = laneSd * normal(random)
        m[b]![a] = -m[a]![b]!
      }
    }
    const rowMean = m.map(row => row.reduce((sum, x) => sum + x, 0) / championsPerRole)
    return m.map((row, a) => row.map((x, b) => a === b ? 0 : x - rowMean[a]! + rowMean[b]!))
  })
  const champion = (role: number, index: number) => (role + 1) * 100 + index
  const builder = createMatchTableBuilder()
  for (let game = 0; game < games; game++) {
    const picks = ROLES.map(() => {
      const blue = Math.floor(random() * championsPerRole)
      const red = (blue + 1 + Math.floor(random() * (championsPerRole - 1))) % championsPerRole
      return [blue, red] as const
    })
    const blueWinProbability = 0.5 + picks.reduce((sum, [blue, red], role) => sum + effects[role]![blue]![red]!, 0)
    const winnerTeamId = random() < blueWinProbability ? 100 as const : 200 as const
    builder.add({
      matchId: `lane-${game}`,
      scope: demoDataset.scope,
      startedAt: new Date(Date.parse('2026-10-01T00:00:00Z') + game * 60_000).toISOString(),
      durationSeconds: 1800,
      winnerTeamId,
      participants: Array.from({ length: 10 }, (_, slot): Participant => {
        const teamId = slot < 5 ? 100 as const : 200 as const
        const role = slot % 5
        return {
          participantId: String(slot + 1),
          teamId,
          championId: champion(role, picks[role]![slot < 5 ? 0 : 1]),
          role: ROLES[role]!,
          won: teamId === winnerTeamId,
          playerKey: `lane-${game}-${slot}`,
        }
      }),
    })
  }
  const counted = countTable(builder.finish())
  const inference = inferTable(counted, { priorMinGames: 5, intervalMinGames: 0 })
  const truth = (cellIndex: number): number | null => {
    const cell = counted.cells[cellIndex]!
    const focal = counted.rows[cell.focal]!
    const other = counted.rows[cell.other]!
    if (cell.relation !== 'enemy' || focal.role !== other.role) return null
    const role = ROLES.indexOf(focal.role)
    return effects[role]![focal.championId % 100]![other.championId % 100]!
  }
  const realizedSd = Math.sqrt(effects.reduce((sum, m) => sum + m.flat().reduce((s2, x) => s2 + x * x, 0), 0)
    / (ROLES.length * championsPerRole * (championsPerRole - 1)))
  return { counted, inference, truth, realizedSd }
}

test('baseline leverage: a small champion pool shrinks residual variance by (1 - h), and the model accounts for it', () => {
  const { counted, inference } = laneSimulation(30_000, 10, 0, 21)
  let raw = 0
  let corrected = 0
  let leverage = 0
  let k = 0
  counted.cells.forEach((cell, index) => {
    if (!isCanonical(counted, cell)) return
    const c = inference.cells[index]!
    raw += c.association ** 2 / c.rateVariance
    corrected += c.association ** 2 / c.samplingVariance
    leverage += c.leverage
    k++
  })
  assert.ok(leverage / k > 0.15, `mean leverage ${leverage / k} should be large in a 10-champion pool`)
  assert.ok(raw / k < 0.88, `uncorrected dispersion ${raw / k} is biased low`)
  assert.ok(Math.abs(corrected / k - 1) < 0.08, `leverage-corrected dispersion ${corrected / k} should be near 1`)
  const clear = inference.cells.filter((c, i) => c && isCanonical(counted, counted.cells[i]!) && c.posterior.evidence !== 'unclear').length
  assert.ok(clear <= 3, `${clear} clear cells without true effects`)

  // Two same-role champions compared against one opponent O both subtract O's noisy marginal.
  // That gives Cov(d_AO, d_BO) ≈ −σ²/n_O, which cancels the opponent side of the leverage in
  // d_AO − d_BO; the similarity weights therefore use only the focal share (profileVariance).
  const enemyCell = new Map<string, number>()
  counted.cells.forEach((cell, index) => { if (cell.relation === 'enemy') enemyCell.set(`${cell.focal}|${cell.other}`, index) })
  let observedCov = 0
  let predictedCov = 0
  let triples = 0
  counted.rows.forEach((a, ia) => counted.rows.forEach((b, ib) => {
    if (ib <= ia || a.role !== b.role) return
    counted.rows.forEach((o, io) => {
      const ca = enemyCell.get(`${ia}|${io}`)
      const cb = enemyCell.get(`${ib}|${io}`)
      if (ca === undefined || cb === undefined || o.role === a.role) return
      const x = inference.cells[ca]!
      const y = inference.cells[cb]!
      const norm = Math.sqrt(x.rateVariance * y.rateVariance)
      observedCov += x.association * y.association / norm
      predictedCov += -0.25 / o.games / norm
      triples++
    })
  }))
  assert.ok(triples > 5000)
  const [observed, predicted] = [observedCov / triples, predictedCov / triples]
  assert.ok(predicted < -0.05, `predicted shared-opponent covariance ${predicted}`)
  assert.ok(Math.abs(observed - predicted) < 0.04, `shared-opponent covariance ${observed} vs predicted ${predicted}`)
})

test('end to end: the fitted lane prior matches the simulated effect SD and intervals cover the true associations', () => {
  const { counted, inference, truth, realizedSd } = laneSimulation(40_000, 10, 0.05, 22)
  const lanes = inference.groups.filter(g => g.relation === 'enemy' && g.roleA === g.roleB)
  const fitted = lanes.reduce((sum, g) => sum + g.priorSd, 0) / lanes.length
  assert.ok(Math.abs(fitted - realizedSd) < 0.006, `fitted lane prior SD ${fitted} vs realized ${realizedSd}`)
  for (const g of inference.groups.filter(g => !(g.relation === 'enemy' && g.roleA === g.roleB))) {
    assert.ok(g.priorSd < 0.012, `${g.relation} ${g.roleA}/${g.roleB} has no true effects but prior SD ${g.priorSd}`)
  }
  let covered = 0
  let total = 0
  counted.cells.forEach((cell, index) => {
    const t = truth(index)
    if (t === null || !isCanonical(counted, cell)) return
    const [lo, hi] = inference.cells[index]!.posterior.interval ?? assert.fail('interval requested')
    if (lo <= t && t <= hi) covered++
    total++
  })
  assert.equal(total, 5 * 45)
  assert.ok(covered / total > 0.88, `lane interval coverage ${covered}/${total}`)
})

test('spread grid batches match scalar sums exactly across all tail lengths', () => {
  const moments = Array.from({ length: 9 }, (_, i) => ({
    observed: i * i * 0.00015,
    noise: 0.0003,
    quadratic: i === 0 ? 0 : 1e-10 * i,
    linear: i === 0 ? 0 : 1e-7 * i,
  }))
  for (let count = 1; count <= moments.length; count++) {
    const group = moments.slice(0, count)
    for (const needPosteriors of [true, false]) {
      assert.deepStrictEqual(
        fitSpreadPopulation(group, { needPosteriors }),
        fitSpreadPopulation(group, { needPosteriors, scalarReference: true }),
      )
    }
  }
})

test('spread fits with NaN likelihoods match the scalar sums exactly', () => {
  const overflow = { observed: 0.0001, noise: 0, quadratic: 1e-312, linear: 0 }
  const flat = { observed: 0, noise: 0, quadratic: 0, linear: 0 }
  for (const group of [[overflow], [overflow, flat, flat, flat], [flat, flat, overflow, flat, flat]]) {
    for (const needPosteriors of [true, false]) {
      assert.deepStrictEqual(
        fitSpreadPopulation(group, { needPosteriors }),
        fitSpreadPopulation(group, { needPosteriors, scalarReference: true }),
      )
    }
  }
})

test('shrunken matchup spreads stay small without lane effects and cover the simulated spread with them', () => {
  const options = { minCellGames: 20, minCells: 3, minCoverage: 0.5 }
  const lanes = (sim: ReturnType<typeof laneSimulation>) => matchupSpreads(sim.counted, sim.inference, options).spreads
    .filter(s => s.otherRole === sim.counted.rows[s.focal]!.role)

  const flat = lanes(laneSimulation(12_000, 10, 0, 23))
  assert.equal(flat.length, 50)
  assert.ok(flat.every(s => s.status === 'estimated' && s.faced && s.meta))
  const flatMean = flat.reduce((sum, s) => sum + s.faced!.posterior.mean, 0) / flat.length
  assert.ok(flatMean < 0.012, `mean shrunken spread ${flatMean} without lane effects`)
  assert.ok(flat.every(s => s.faced!.posterior.interval[0] < 0.005), 'every interval reaches near zero without lane effects')

  const sim = laneSimulation(12_000, 10, 0.05, 24)
  let covered = 0
  const spreads = lanes(sim)
  for (const s of spreads) {
    const cells = sim.counted.cells
      .map((cell, index) => ({ cell, index }))
      .filter(({ cell }) => cell.relation === 'enemy' && cell.focal === s.focal && sim.counted.rows[cell.other]!.role === s.otherRole && cell.games >= options.minCellGames)
    const total = cells.reduce((sum, { cell }) => sum + cell.games, 0)
    const mean = cells.reduce((sum, { cell, index }) => sum + cell.games * sim.truth(index)!, 0) / total
    const truth = Math.sqrt(cells.reduce((sum, { cell, index }) => sum + cell.games * (sim.truth(index)! - mean) ** 2, 0) / total)
    const [lo, hi] = s.faced!.posterior.interval
    if (lo <= truth && truth <= hi) covered++
  }
  assert.equal(spreads.length, 50)
  assert.ok(covered >= 44, `${covered} of 50 intervals cover the simulated lane spread`)
})

function rowFromClusters(clusters: Array<[number, number]>): RowCount {
  return {
    role: 'TOP',
    championId: 1,
    games: clusters.reduce((s, [n]) => s + n, 0),
    wins: clusters.reduce((s, [, w]) => s + w, 0),
    clusters: clusters.length,
    sumN2: clusters.reduce((s, [n]) => s + n * n, 0),
    sumN3: clusters.reduce((s, [n]) => s + n * n * n, 0),
    sumW2: clusters.reduce((s, [, w]) => s + w * w, 0),
    sumNW: clusters.reduce((s, [n, w]) => s + n * w, 0),
    redGames: 0,
  }
}

test('pooled intra-player correlation recovers a simulated beta-binomial correlation', () => {
  const random = seededRandom(13)
  const rho = 0.05
  // Beta(a, b) player skill with mean 0.5 and ICC rho = 1 / (a + b + 1).
  const ab = 1 / rho - 1
  const betaDraw = () => {
    // Gamma(k, 1) by summing exponentials (k is an integer here).
    const gamma = (k: number) => Array.from({ length: k }, () => -Math.log(Math.max(random(), 1e-12))).reduce((a, b) => a + b, 0)
    const x = gamma(ab / 2)
    return x / (x + gamma(ab / 2))
  }
  const rows = Array.from({ length: 60 }, () => rowFromClusters(Array.from({ length: 40 }, () => {
    const n = 1 + Math.floor(random() * 15)
    return [n, binomial(n, betaDraw(), random)] as [number, number]
  })))
  const estimate = pooledPlayerCorrelation(rows)
  assert.ok(Math.abs(estimate - rho) < 0.02, `estimated rho ${estimate}`)
})

test('pooled intra-player correlation stays unbiased when each row has only a few large clusters', () => {
  // Centring on each row's own mean removes part of the between-player variance; with four
  // 20-game players per row a plug-in estimator lands well below the truth.
  const random = seededRandom(1)
  const rho = 0.05
  const ab = 1 / rho - 1
  const gamma = (k: number) => Array.from({ length: k }, () => -Math.log(Math.max(random(), 1e-12))).reduce((a, b) => a + b, 0)
  const beta = () => {
    const x = gamma(ab / 2)
    return x / (x + gamma(ab / 2))
  }
  const rows = Array.from({ length: 500 }, () => rowFromClusters(Array.from({ length: 4 }, () => [20, binomial(20, beta(), random)] as [number, number])))
  const estimate = pooledPlayerCorrelation(rows)
  assert.ok(Math.abs(estimate - rho) < 0.008, `estimated rho ${estimate}`)
})

test('Benjamini-Hochberg q-values match a hand calculation and keep input order', () => {
  const q = benjaminiHochberg([0.04, 0.001, 0.03, 0.5])
  // Sorted p: 0.001, 0.03, 0.04, 0.5 with m = 4: 0.004, 0.06, 0.0533, 0.5, then the running minimum from the top.
  const expected = [0.04 * 4 / 3, 0.004, 0.04 * 4 / 3, 0.5]
  q.forEach((value, i) => assert.ok(Math.abs(value - expected[i]!) < 1e-12, `q[${i}] = ${value}`))
})

test('duration contrasts find a real bucket effect and stay quiet under permuted outcomes', () => {
  const random = seededRandom(31)
  const builder = createMatchTableBuilder()
  const windows = [{ label: 'short', minSeconds: 0, maxSeconds: 1500 }, { label: 'long', minSeconds: 1500, maxSeconds: null }]
  for (let game = 0; game < 4000; game++) {
    const long = random() < 0.5
    // Champion 1 (blue top) wins 60% of long games and 40% of short ones; everyone else is even.
    const blueWins = random() < (long ? 0.6 : 0.4)
    builder.add({
      matchId: `d-${game}`,
      scope: demoDataset.scope,
      startedAt: new Date(Date.parse('2026-10-01T00:00:00Z') + game * 60_000).toISOString(),
      durationSeconds: long ? 2000 : 1000,
      winnerTeamId: blueWins ? 100 : 200,
      participants: Array.from({ length: 10 }, (_, slot): Participant => ({
        participantId: String(slot + 1),
        teamId: slot < 5 ? 100 : 200,
        championId: slot === 0 ? 1 : 10 + slot * 10 + (game % 7),
        role: ROLES[slot % 5]!,
        won: (slot < 5) === blueWins,
        playerKey: `d-${game}-${slot}`,
      })),
    })
  }
  const table = builder.finish()
  const contrasts = durationContrasts(table, windows, 0)
  const { verdicts, half } = durationVerdicts(contrasts, 20)
  const top = contrasts.flatMap((c, i) => (c.role === 'TOP' && c.championId === 1 ? [{ c, verdict: verdicts[i], half: half[i]!.verdict }] : []))
  assert.deepEqual(top.map(t => t.verdict), ['below', 'above'])
  assert.deepEqual(top.map(t => t.half), ['below', 'above'], 'the bucket rates are also clear of 50%')
  const winner = table.winner.slice()
  for (let i = winner.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1))
    ;[winner[i], winner[j]] = [winner[j]!, winner[i]!]
  }
  const permuted = durationVerdicts(durationContrasts(table, windows, 0, winner), 20)
  assert.equal(permuted.verdicts.filter(v => v !== null).length, 0)
  assert.equal(permuted.half.filter(h => h.verdict !== null).length, 0)
})

test('the 50% test is the one the Wilson interval inverts, and Benjamini-Hochberg removes verdicts that only clear 50% alone', () => {
  for (const [winRate, games] of [[0.55, 400], [0.549, 400], [0.45, 300], [0.5, 100], [0.6, 30]] as const) {
    const [lo, hi] = wilsonInterval(winRate, games, Z95)
    assert.equal(halfPValue(winRate, games) < 0.05, lo > 0.5 || hi < 0.5, `${winRate} over ${games} games`)
  }
  const alone = halfTests([{ winRate: 0.55, effectiveGames: 400, eligible: true }], 0.05)
  assert.equal(alone[0]!.verdict, 'above', 'p = 0.046 passes on its own')
  const amongMany = halfTests([
    { winRate: 0.55, effectiveGames: 400, eligible: true },
    ...Array.from({ length: 19 }, () => ({ winRate: 0.5, effectiveGames: 400, eligible: true })),
  ], 0.05)
  assert.ok(amongMany[0]!.qValue > 0.05)
  assert.equal(amongMany[0]!.verdict, null, 'the same row fails among 20 tested rows')
  assert.equal(halfTests([{ winRate: 0.9, effectiveGames: 400, eligible: false }], 0.05)[0]!.verdict, null, 'a row with too few games gets no verdict')
})

test('tier rows carry a 50% verdict only when supported and only after Benjamini-Hochberg over the supported rows', () => {
  const analysis = analyzeChampions(dataset(simulatedMatches(300, g => `player-${g}`, g => g % 10 < 7)))
  const { index } = buildPublishedArtifacts({ analysis, champions: {}, caveat: '', samplingFrame: null, minRoleGames: 150, validation: null, generatedAt: '2026-12-09T00:00:00.000Z' })
  const supported = index.tierRows.filter(r => r.supported)
  assert.ok(supported.length >= 1)
  assert.ok(index.tierRows.every(r => (r.versusHalf === null) === !r.supported), 'unsupported rows are not tested')
  const top = index.tierRows.find(r => r.role === 'TOP' && r.championId === 1)!
  assert.equal(top.versusHalf!.verdict, 'above')
  assert.equal(tierVerdict(top), 'edge')
  assert.equal(tierVerdict({ ...top, versusHalf: { ...top.versusHalf!, verdict: null } }), 'close', 'a row that fails the correction reads as too close to call')
  assert.equal(tierVerdict({ ...top, supported: false, versusHalf: null }), 'thin')
  assert.match(index.meta.methods.winRate, new RegExp(`over all ${supported.length} such rows`))
  assert.doesNotMatch(index.meta.methods.winRate, /sign claim|wrong sign/)
})

test('clustered win-rate intervals widen with repeated players and match Wilson for distinct players', () => {
  const singletons = rowFromClusters(Array.from({ length: 200 }, (_, i) => [1, i % 2]))
  const single = clusteredRate(singletons, 0.02)
  assert.equal(single.designEffect, 1)
  assert.deepEqual(single.wilson95, single.naiveWilson95)

  // Same 200 games and 100 wins, but four players with 20%, 40%, 60% and 80% results.
  const repeated = rowFromClusters([[50, 10], [50, 20], [50, 30], [50, 40]])
  const clustered = clusteredRate(repeated, 0)
  assert.ok(clustered.designEffect > 5, `design effect ${clustered.designEffect}`)
  assert.ok(clustered.effectiveGames < 40)
  const width = clustered.wilson95![1] - clustered.wilson95![0]
  const naiveWidth = clustered.naiveWilson95![1] - clustered.naiveWilson95![0]
  assert.ok(width > 2 * naiveWidth, `clustered width ${width} vs naive ${naiveWidth}`)

  // A pooled correlation alone also widens a concentrated row whose players happen to agree.
  const agreeing = rowFromClusters([[50, 25], [50, 25], [50, 25], [50, 25]])
  assert.ok(clusteredRate(agreeing, 0.05).designEffect > 3)
})

function dataset(matches: ChampionMatch[]): ChampionDataset {
  const data = structuredClone(demoDataset)
  delete data.analysis.pool
  delete data.analysis.counterAvailability
  data.analysis.minCellGames = 5
  data.matches = matches
  data.window = { start: '2026-10-01T00:00:00Z', end: '2026-10-10T00:00:00Z' }
  data.source.collectedAt = '2026-10-11T00:00:00Z'
  return data
}

function simulatedMatches(games: number, topPlayer: (game: number) => string | undefined, topWins: (game: number) => boolean): ChampionMatch[] {
  return Array.from({ length: games }, (_, game) => {
    const winnerTeamId = topWins(game) ? 100 as const : 200 as const
    return {
      matchId: `sim-${game}`,
      scope: demoDataset.scope,
      startedAt: new Date(Date.parse('2026-10-01T00:00:00Z') + game * 600_000).toISOString(),
      durationSeconds: 1500,
      winnerTeamId,
      participants: Array.from({ length: 10 }, (_, index): Participant => {
        const teamId = index < 5 ? 100 as const : 200 as const
        const key = index === 0 ? topPlayer(game) : `p-${game}-${index}`
        return {
          participantId: String(index + 1),
          teamId,
          championId: index === 0 ? 1 : 10 + index + (game % 3) * 20,
          role: ROLES[index % 5]!,
          won: teamId === winnerTeamId,
          ...(key === undefined ? {} : { playerKey: key }),
        }
      }),
    }
  })
}

test('analysis applies the player design effect to champion-role intervals and never emits keys', () => {
  const skill = [0.2, 0.4, 0.6, 0.8]
  const random = seededRandom(14)
  const outcomes = Array.from({ length: 200 }, (_, g) => random() < skill[g % 4]!)
  const repeated = analyzeChampions(dataset(simulatedMatches(200, g => `one-trick-${g % 4}`, g => outcomes[g]!)))
  const distinct = analyzeChampions(dataset(simulatedMatches(200, g => `player-${g}`, g => outcomes[g]!)))
  const row = (a: typeof repeated) => a.championRoles.find(c => c.role === 'TOP' && c.championId === 1)!

  assert.equal(row(distinct).designEffect, 1)
  assert.deepEqual(row(distinct).wilson95, row(distinct).naiveWilson95)
  assert.ok(row(repeated).designEffect > 2, `design effect ${row(repeated).designEffect}`)
  assert.ok(row(repeated).wilson95![1] - row(repeated).wilson95![0] > row(distinct).wilson95![1] - row(distinct).wilson95![0])
  assert.equal(repeated.coverage.distinctPlayerKeys, 4 + 200 * 9)

  const serialized = JSON.stringify(repeated)
  assert.doesNotMatch(serialized, /one-trick-|player-\d|p-\d+-\d/)
})

function tierRow(championId: number, spread: number | null, upper: number | null, status: 'estimated' | 'unresolved'): PublishedTierRow {
  return {
    role: 'TOP', championId, distinctGames: 100, wins: 50, winRate: 0.5, wilson95: [0.4, 0.6], naiveWilson95: [0.4, 0.6],
    designEffect: 1, effectiveGames: 100, pickShare: 0.1, pickRate: 0.1, banRate: 0.05, presence: 0.15, supported: true,
    versusHalf: { pValue: 1, qValue: 1, verdict: null },
    blindPick: {
      estimand: 'lane-matchup-spread', weighting: 'faced', status, spread, spread95: spread === null ? null : [0, upper!],
      metaSpread: spread, metaSpread95: spread === null ? null : [0, upper!], dataWeight: spread === null ? null : 0.3,
      opponents: status === 'estimated' ? 5 : 1, includedGames: 50, coverage: 0.6, unresolvedReason: status === 'unresolved' ? 'too few opponents' : null,
    },
    damage: { observedDamageGames: 0, missingDamageGames: 100, physicalShare: null, magicShare: null, trueShare: null, perGameMean: null },
  }
}

test('blind-pick risk sorts by the shrunken estimate, not a bound, and keeps unresolved rows last in both directions', () => {
  const rows = [
    tierRow(1, null, null, 'unresolved'),
    tierRow(2, 0, 0.06, 'estimated'),
    tierRow(3, 0.03, 0.05, 'estimated'),
    tierRow(4, 0.01, 0.02, 'estimated'),
    tierRow(5, null, null, 'unresolved'),
  ]
  const names = { 1: 'A', 2: 'B', 3: 'C', 4: 'D', 5: 'E' } as Record<number, string>
  const ids = (dir: 'asc' | 'desc') => sortTierRows(rows, 'blindRisk', dir, id => names[id]!, false).map(r => r.championId)
  assert.deepEqual(ids('asc'), [2, 4, 3, 1, 5])
  assert.deepEqual(ids('desc'), [3, 4, 2, 1, 5])
})

test('sampling frame comes from collector metadata, not from the platform name', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'champions-frame-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const stratified = join(dir, 'stratified')
  await mkdir(stratified, { recursive: true })
  await writeFile(join(stratified, 'state.json'), JSON.stringify({ schemaVersion: 'riot-stratified-collector-state-v1', allocation: 'equal_tier_v1' }))
  const strat = await loadSamplingFrame(stratified, 'EUW1')
  assert.equal(strat.frame.design, 'rank-stratified')
  assert.doesNotMatch(strat.frame.label, /Master\+/)

  const seeded = join(dir, 'seeded')
  await mkdir(join(seeded, 'rank-polls'), { recursive: true })
  const poll = {
    regime: 'apex_full_ladder', platformRegion: 'EUW1',
    pages: [{ tier: 'MASTER', receivedAt: '2026-12-05T14:22:31.405Z', response: { entries: [{ puuid: 'ladder-player' }] } }],
  }
  await writeFile(join(seeded, 'rank-polls', 'poll.json.gz'), gzipSync(JSON.stringify(poll)))
  const apex = await loadSamplingFrame(seeded, 'EUW1')
  assert.equal(apex.frame.design, 'apex-ladder-seeded')
  assert.equal(apex.frame.label, 'Ladder-seeded from EUW1 Master+ players')
  assert.equal(apex.ladder!.onLadderAt('ladder-player', Date.parse('2026-12-06T00:00:00Z')), true)
  assert.equal(apex.ladder!.onLadderAt('someone-else', Date.parse('2026-12-06T00:00:00Z')), false)
  assert.equal(apex.ladder!.onLadderAt('ladder-player', Date.parse('2026-12-01T00:00:00Z')), null)

  const unknown = await loadSamplingFrame(join(dir, 'missing'), 'EUW1')
  assert.equal(unknown.frame.design, 'unspecified')
  assert.doesNotMatch(unknown.frame.label, /Master/)
})

test('the detailed and plain forecast checks agree when only lane pairs lack signal', () => {
  const clear = { cells: 100, slope: 1, se: 0.1 }
  const report = forecastCheck({ lane: { ...clear, slope: 0.1 }, crossRole: clear, ally: clear })
  assert.equal(report.detail, 'Lane matchups show no out-of-sample signal yet.')
  assert.match(report.plain, /not yet for lane matchups/)
})

test('the spread signal uses the exact permutation p at 5% over each family of role pairs', () => {
  const lanes = ROLES.map(role => spreadPairKey(role, role))
  const cross = ROLES.flatMap(role => ROLES.filter(other => other !== role).map(other => spreadPairKey(role, other)))
  const MID = spreadPairKey('MIDDLE', 'MIDDLE')
  const TOP_JUNGLE = spreadPairKey('TOP', 'JUNGLE')
  const BOT_TOP = spreadPairKey('BOTTOM', 'TOP')
  const observed = new Map([...lanes, ...cross].map(key => [key, 0.01]))
  observed.set(MID, 0.018)
  observed.set(TOP_JUNGLE, 0.018)
  observed.set(BOT_TOP, 0.0125)
  // Every null run sits below the real Mid and Top-vs-Jungle values; Bot vs Top is reached in the first 3 runs.
  const run = (i: number, keys: readonly string[]) => new Map(keys.map(key => [key, key === BOT_TOP && i < 3 ? 0.0125 : key === MID || key === TOP_JUNGLE ? 0.013 : 0.012]))
  const first = Array.from({ length: SPREAD_SIGNAL_RUNS }, (_, i) => run(i, [...lanes, ...cross]))
  const find = (signals: ReturnType<typeof spreadSignal>, key: string) => signals.find(s => spreadPairKey(s.role, s.otherRole) === key)!

  const stage1 = spreadSignal(observed, first)
  assert.equal(stage1.length, 25)
  assert.equal(find(stage1, MID).family, 'lane')
  assert.equal(find(stage1, MID).threshold, 0.01, '5% over five lanes')
  assert.equal(find(stage1, MID).pValue, 0.01)
  assert.equal(find(stage1, MID).separates, true, 'a lane above all 99 runs passes')
  assert.equal(find(stage1, TOP_JUNGLE).family, 'cross-role')
  assert.equal(find(stage1, TOP_JUNGLE).threshold, 0.0025, '5% over twenty cross-role pairs')
  assert.equal(find(stage1, TOP_JUNGLE).separates, false, '99 runs cannot reach p = 0.0025')
  assert.equal(find(stage1, BOT_TOP).pValue, 0.04)

  const extend = spreadSignalExtensions(stage1)
  assert.deepEqual([...extend].sort(), [MID, BOT_TOP, TOP_JUNGLE].sort(), 'both families extend at p ≤ 0.05')

  const extension = Array.from({ length: SPREAD_SIGNAL_EXTENDED_RUNS - SPREAD_SIGNAL_RUNS }, (_, i) => run(SPREAD_SIGNAL_RUNS + i, [...extend]))
  const stage2 = spreadSignal(observed, [...first, ...extension])
  assert.equal(find(stage2, TOP_JUNGLE).runs, SPREAD_SIGNAL_EXTENDED_RUNS)
  assert.equal(find(stage2, TOP_JUNGLE).pValue, 1 / 400)
  assert.equal(find(stage2, TOP_JUNGLE).separates, true, 'above every one of 399 runs passes')
  assert.equal(find(stage2, BOT_TOP).runsAtOrAbove, 3)
  assert.equal(find(stage2, BOT_TOP).separates, false)
  assert.equal(find(stage2, MID).runs, SPREAD_SIGNAL_EXTENDED_RUNS)
  assert.equal(find(stage2, MID).separates, true)
  const ties = (n: number) => spreadSignal(observed, [...first, ...extension.map((run, i) =>
    i < n ? new Map(run).set(MID, 0.018) : run)])
  assert.equal(find(ties(3), MID).separates, true, '4/400 is the five-lane boundary')
  assert.equal(find(ties(4), MID).separates, false, 'late ties can overturn a first-stage lane pass')
  assert.equal(find(stage2, lanes[0]!).runs, SPREAD_SIGNAL_RUNS, 'unselected lanes retain their original denominator')
  assert.equal(spreadSignalExtensions(stage2).size, 0, 'extended pairs are not extended again')

  const beaten = spreadSignal(observed, [...first, ...extension.slice(0, -1), new Map([[TOP_JUNGLE, 0.02]])])
  assert.equal(find(beaten, TOP_JUNGLE).separates, false, 'one shuffled run at or above the real value fails a cross-role pair')
  const few = spreadSignal(observed, first.slice(1))
  assert.equal(find(few, MID).separates, false, '98 runs cannot reach p = 0.01')
})

test('recount gives the same counts as a fresh count with the same winners', () => {
  const random = seededRandom(5)
  const builder = createMatchTableBuilder()
  for (let game = 0; game < 400; game++) {
    builder.add({
      matchId: `r-${game}`,
      scope: demoDataset.scope,
      startedAt: new Date(Date.parse('2026-10-01T00:00:00Z') + game * 60_000).toISOString(),
      durationSeconds: 1800,
      winnerTeamId: random() < 0.5 ? 100 : 200,
      participants: Array.from({ length: 10 }, (_, slot): Participant => ({
        participantId: String(slot + 1),
        teamId: slot < 5 ? 100 : 200,
        championId: (slot % 5 + 1) * 100 + Math.floor(random() * 6) + (slot < 5 ? 0 : 10),
        role: slot === 3 && game % 7 === 0 ? null : ROLES[slot % 5]!,
        won: false,
        ...(game % 3 === 0 ? {} : { playerKey: `p${slot}-${Math.floor(random() * 20)}` }),
      })),
    })
  }
  const table = builder.finish()
  const layout = countLayout(table)
  assert.deepEqual(layout.counted, countTable(table))
  const winner = table.winner.map(() => (random() < 0.5 ? 1 : 0))
  assert.deepEqual(recount(table, layout, winner), countTable(table, { winner }))
})

test('equal match weights count the same player clusters as an unweighted table', () => {
  const build = (weight: number) => {
    const random = seededRandom(7)
    const builder = createMatchTableBuilder()
    for (let game = 0; game < 400; game++) {
      builder.add({
        matchId: `w-${game}`,
        scope: demoDataset.scope,
        startedAt: new Date(Date.parse('2026-10-01T00:00:00Z') + game * 60_000).toISOString(),
        durationSeconds: 1800,
        winnerTeamId: random() < 0.5 ? 100 : 200,
        weight,
        participants: Array.from({ length: 10 }, (_, slot): Participant => ({
          participantId: String(slot + 1),
          teamId: slot < 5 ? 100 : 200,
          championId: (slot % 5 + 1) * 100 + Math.floor(random() * 3),
          role: ROLES[slot % 5]!,
          won: false,
          playerKey: `p${slot}-${Math.floor(random() * 10)}`,
        })),
      })
    }
    return countTable(builder.finish())
  }
  // Weighted tables look clusters up in maps and unweighted ones sort them, so the two check each other.
  const plain = build(1)
  const weighted = build(2)
  assert.ok(plain.cells.length > 32)
  assert.ok(plain.cells.some(cell => cell.focalSumN2 > cell.games))
  assert.deepEqual(weighted.cells.map(cell => cell.focalSumN2), plain.cells.map(cell => cell.focalSumN2))
  assert.deepEqual(weighted.cells.map(cell => cell.focalSumU2), plain.cells.map(cell => cell.focalSumU2! * 4))
})

test('published lane spreads keep per-champion values in every role, and cross-role rows only where the pair separates champions', () => {
  const random = seededRandom(31)
  const matches = Array.from({ length: 3000 }, (_, game): ChampionMatch => {
    const winnerTeamId = random() < 0.5 ? 100 as const : 200 as const
    const picks = ROLES.map(() => {
      const blue = Math.floor(random() * 6)
      return [blue, (blue + 1 + Math.floor(random() * 5)) % 6] as const
    })
    return {
      matchId: `signal-${game}`,
      scope: demoDataset.scope,
      startedAt: new Date(Date.parse('2026-10-01T00:00:00Z') + game * 60_000).toISOString(),
      durationSeconds: 1800,
      winnerTeamId,
      participants: Array.from({ length: 10 }, (_, slot): Participant => {
        const teamId = slot < 5 ? 100 as const : 200 as const
        return { participantId: String(slot + 1), teamId, championId: (slot % 5 + 1) * 100 + picks[slot % 5]![slot < 5 ? 0 : 1], role: ROLES[slot % 5]!, won: teamId === winnerTeamId }
      }),
    }
  })
  const analysis = analyzeChampions({ ...demoDataset, source: { ...demoDataset.source, collectedAt: '2026-10-05T00:00:00.000Z' }, window: { start: '2026-10-01T00:00:00.000Z', end: '2026-10-04T00:00:00.000Z' }, matches, analysis: { ...demoDataset.analysis, minCellGames: 20 } })
  const estimatedRoles = [...new Set(analysis.matchupSpread.filter(s => s.status === 'estimated' && s.otherRole === s.role).map(s => s.role))]
  assert.ok(estimatedRoles.length >= 2, 'the demo needs two roles with estimated lane spreads')
  const [passing, failing] = estimatedRoles as [Role, Role]
  // The passing role and one of its cross-role pairs pass; every other pair fails.
  const crossPassing = ROLES.find(role => role !== passing && analysis.matchupSpread.some(s => s.role === passing && s.otherRole === role && s.status === 'estimated'))!
  const passes = (role: Role, otherRole: Role) => role === passing && (otherRole === passing || otherRole === crossPassing)
  const spreadSignal = ROLES.flatMap(role => ROLES.map(otherRole => ({
    role, otherRole, family: role === otherRole ? 'lane' : 'cross-role', observedTypical: 0.01, nullTypicalMax: 0.005, nullTypicalMean: 0.004,
    runs: SPREAD_SIGNAL_RUNS, runsAtOrAbove: passes(role, otherRole) ? 0 : 50, pValue: passes(role, otherRole) ? 0.001 : 0.5, threshold: 0.01, separates: passes(role, otherRole),
  })))
  const validation = { spreadSignal } as unknown as PublishedValidation
  const { index, details } = buildPublishedArtifacts({ analysis, champions: {}, caveat: '', samplingFrame: null, minRoleGames: 1, validation, generatedAt: '2026-12-09T00:00:00.000Z' })

  for (const row of index.tierRows) {
    const lane = details.get(row.championId)!.roles.find(entry => entry.role === row.role)!
    assert.deepEqual(row.blindPick.matchups, blindPickEstimate(row, lane.enemySupported))
    assert.equal(Boolean(row.blindPick.matchups), row.supported && row.blindPick.status === 'estimated')
  }
  const lane = (role: Role) => [...details.values()].flatMap(d => d.roles.filter(r => r.role === role).flatMap(r => r.matchupSpread.filter(s => s.otherRole === role)))
  assert.ok(lane(passing).some(s => s.status === 'estimated' && s.faced !== null))
  assert.ok(lane(failing).some(s => s.status === 'estimated' && s.faced !== null && s.meta !== null), 'a failing role still publishes its per-champion lane spreads')
  assert.ok(lane(failing).every(s => (s.status === 'estimated') === (s.faced !== null)))
  const rows = (role: Role) => index.tierRows.filter(r => r.role === role)
  for (const role of [passing, failing]) {
    assert.ok(rows(role).some(r => r.blindPick.status === 'estimated' && r.blindPick.spread !== null && r.blindPick.spread95 !== null))
  }
  assert.equal(index.roles.find(r => r.role === failing)!.laneSpread!.separatesChampions, false)
  assert.equal(index.roles.find(r => r.role === passing)!.laneSpread!.separatesChampions, true)
  const crossRole = (role: Role) => [...details.values()].flatMap(d => d.roles.filter(r => r.role === role).flatMap(r => r.matchupSpread.filter(s => s.otherRole !== role)))
  assert.deepEqual(crossRole(failing), [], 'a failing pair publishes no row against another enemy role')
  assert.ok(crossRole(passing).length > 0 && crossRole(passing).every(s => s.otherRole === crossPassing), 'only the passing cross-role pair keeps its rows')
  assert.ok(crossRole(passing).some(s => s.status === 'estimated' && s.faced !== null))
})

test('blind picks weight tough lane matchups by games and split the boundary matchup', () => {
  const row = tierRow(1, .01, .02, 'estimated')
  row.blindPick.includedGames = 120
  const cells = [20, 40, 20, 20, 20].map((distinctGames, i) => ({
    otherRole: 'TOP' as const, otherChampionId: i + 2, distinctGames,
    expectedProbability: .5, shrunkAssociation: [-.05, -.02, 0, .04, .05][i],
  }))
  const estimate = blindPickEstimate(row, [
    ...cells.reverse(), { ...cells[0], otherRole: 'MIDDLE', shrunkAssociation: -.4 },
  ])
  assert.ok(estimate)
  assert.equal(estimate.hardestId, 2)
  assert.ok(Math.abs(estimate.tough - (.45 * 20 + .48 * 10) / 30) < 1e-10)
  assert.ok(Math.abs(estimate.typical - .5) < 1e-10)
  assert.equal(blindPickEstimate(row, cells.slice(1)), undefined)
  assert.equal(blindPickEstimate({ ...row, supported: false }, cells), undefined)
  assert.equal(blindPickEstimate(tierRow(1, null, null, 'unresolved'), cells), undefined)
})
