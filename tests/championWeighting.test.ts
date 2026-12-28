import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { analyzeChampions, createChampionAccumulator } from '../src/domains/champions/analyze.ts'
import { ROLES, type ChampionDataset, type ChampionMatch, type Role } from '../src/domains/champions/types.ts'
import { buildBlindPicks, type PublishedChampionsIndex } from '../src/domains/champions/published.ts'
import { validateInference } from '../src/domains/champions/validation.ts'
import { mergeIndexes } from '../src/browser/champions/mergeIndexes.ts'
import type { ChampionSet } from '../src/browser/champions/windows.ts'
import { buildPublishedArtifacts } from '../tools/champions/publish.ts'
import { demoDataset } from '../tools/champions/demo.ts'
import {
  APEX_TIERS,
  POSTSTRAT_STRATA,
  STRATA,
  computeAllRanksSince,
  computePeriodWeights,
  freezeLadderPopulation,
  latestLadderPopulation,
  loadLadderPopulation,
  loadMatchRankSources,
  toPoststratStratum,
  type LadderPopulation,
  type MatchRankSources,
} from '../tools/champions/weighting.ts'
import { buildSet, computeReuseKey, isFinishedPatch, pruneCachedSets, scopes, type Game, type Input } from '../tools/champions/windows.ts'
import type { StoredGame } from '../tools/champions/games.ts'

function mulberry32(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const SIM_SCOPE = {
  platform: 'EUW1',
  patch: '16.24',
  queueId: 420,
  population: 'solo-queue' as const,
  rankSnapshotLabel: 'All ranks',
}

function makeWeightedDataset(matches: ChampionMatch[], minCellGames = 20): ChampionDataset {
  return {
    version: 1,
    source: {
      kind: 'synthetic',
      id: 'weighting-sim',
      collectedAt: '2026-12-20T00:00:00Z',
      selectionDescription: 'Simulated equal-tier stratified sample.',
    },
    scope: SIM_SCOPE,
    window: {
      start: '2026-12-01T00:00:00Z',
      end: '2026-12-19T00:00:00Z',
    },
    analysis: {
      minCellGames,
      concentrationThreshold: 0.8,
      durationWindows: [
        { label: '<25m', minSeconds: 0, maxSeconds: 1500 },
        { label: '25-30m', minSeconds: 1500, maxSeconds: 1800 },
        { label: '30m+', minSeconds: 1800, maxSeconds: null },
      ],
    },
    matches,
  }
}

test('equal weights (weight = 1) reproduce unweighted analysis, validation, and published artifacts identically', () => {
  const unweightedAcc = createChampionAccumulator(demoDataset.analysis)
  const unitWeightAcc = createChampionAccumulator(demoDataset.analysis)
  for (const match of demoDataset.matches) {
    unweightedAcc.addMatch(match)
    unitWeightAcc.addMatch({ ...match, weight: 1 })
  }
  const header = {
    version: demoDataset.version,
    source: demoDataset.source,
    scope: demoDataset.scope,
    window: demoDataset.window,
  }
  const unweighted = unweightedAcc.finalize(header)
  const unitWeighted = unitWeightAcc.finalize(header)

  assert.deepEqual(unitWeighted.championRoles, unweighted.championRoles)
  assert.deepEqual(unitWeighted.enemyMatchups, unweighted.enemyMatchups)
  assert.deepEqual(unitWeighted.allySynergies, unweighted.allySynergies)
  assert.deepEqual(unitWeighted.durationResults, unweighted.durationResults)
  assert.deepEqual(unitWeighted.damageComposition, unweighted.damageComposition)
  assert.deepEqual(unitWeighted.championPresence, unweighted.championPresence)
  assert.deepEqual(unitWeighted.matchupSpread, unweighted.matchupSpread)
  assert.deepEqual(unitWeighted.side, unweighted.side)
  assert.equal(unitWeighted.weighting, undefined)

  const valOptions = {
    minCellGames: demoDataset.analysis.minCellGames,
    minRoleGames: 10,
    priorMinGames: demoDataset.analysis.minCellGames,
    permutations: 5,
    bootstrapReplicates: 10,
    listSize: 5,
    seed: 12345,
    durationWindows: demoDataset.analysis.durationWindows,
    shortGameSeconds: 900,
  }
  const valUnweighted = validateInference(unweightedAcc.table(), valOptions)
  const valUnit = validateInference(unitWeightAcc.table(), valOptions)
  assert.deepEqual(valUnit, valUnweighted)

  const champions = Object.fromEntries(
    [...new Set(demoDataset.matches.flatMap(m => m.participants.map(p => p.championId)))].map(id => [
      String(id),
      { id, name: `Champ ${id}`, ddragonId: `Champ${id}` },
    ]),
  )
  const pubA = buildPublishedArtifacts({
    analysis: unweighted,
    champions,
    caveat: 'Test',
    samplingFrame: null,
    minRoleGames: 10,
    validation: valUnweighted,
    generatedAt: '2026-12-23T00:00:00.000Z',
  })
  const pubB = buildPublishedArtifacts({
    analysis: unitWeighted,
    champions,
    caveat: 'Test',
    samplingFrame: null,
    minRoleGames: 10,
    validation: valUnit,
    generatedAt: '2026-12-23T00:00:00.000Z',
  })
  assert.deepEqual(pubB.index, pubA.index)
  assert.deepEqual(buildBlindPicks(pubB.index, pubB.details.values()), buildBlindPicks(pubA.index, pubA.details.values()))
})

test('post-stratified weights recover true ladder win, pick, and ban rates under equal-tier oversampling and repeated players', () => {
  // Four strata with realistic ladder game shares: Low 55%, Mid 30%, High 13%, Apex 2%.
  // Collector draws equal games (25% each) from every stratum -> 12.5x Apex oversampling!
  const strata = [
    { name: 'LOW', targetShare: 0.55, pickA: 0.25, banA: 0.04, winA: 0.44, winB: 0.55 },
    { name: 'MID', targetShare: 0.30, pickA: 0.40, banA: 0.12, winA: 0.50, winB: 0.51 },
    { name: 'HIGH', targetShare: 0.13, pickA: 0.60, banA: 0.28, winA: 0.57, winB: 0.46 },
    { name: 'APEX', targetShare: 0.02, pickA: 0.80, banA: 0.50, winA: 0.64, winB: 0.41 },
  ]
  const sampleShare = 0.25
  const gamesPerStratum = 900
  const rng = mulberry32(20261223)

  // True ladder quantities:
  // Champ 1 (high-elo skewed top) and Champ 2 (low-elo staple top) vs Champ 3 (baseline top).
  // In each game, team 100 picks Champ 1 with prob pickA (else Champ 3), team 200 picks Champ 2 with prob 0.5 (else Champ 4).
  const truePickRateA = strata.reduce((s, st) => s + st.targetShare * st.pickA, 0)
  const trueBanRateA = strata.reduce((s, st) => s + st.targetShare * st.banA, 0)
  const trueWinA = strata.reduce((s, st) => s + st.targetShare * st.pickA * st.winA, 0) / truePickRateA
  const trueWinB = strata.reduce((s, st) => s + st.targetShare * st.winB, 0)

  const unweightedMatches: ChampionMatch[] = []
  const weightedMatches: ChampionMatch[] = []
  const baseMs = Date.parse('2026-12-05T00:00:00Z')
  let idx = 0

  for (const st of strata) {
    const weight = st.targetShare / sampleShare
    for (let g = 0; g < gamesPerStratum; g++) {
      const hasA = rng() < st.pickA
      const topBlue = hasA ? 1 : 3
      const topRed = g % 2 === 0 ? 2 : 4
      // Win probability depends on topBlue (Champ 1) when present, else Champ 2 on red side.
      const blueWinProb = hasA ? st.winA : (topRed === 2 ? 1 - st.winB : 0.5)
      const blueWon = rng() < blueWinProb
      const bannedA = rng() < st.banA
      const matchId = `SIM_${st.name}_${g}`
      const startedAt = new Date(baseMs + idx * 60_000).toISOString()
      idx++

      // Repeat players (each player plays ~4-5 games in their stratum)
      const playerBucket = Math.floor(g / 5)
      const participants = ROLES.flatMap((role: Role, rIdx: number) => {
        const blueChamp = role === 'TOP' ? topBlue : 10 + rIdx * 2
        const redChamp = role === 'TOP' ? topRed : 11 + rIdx * 2
        return [
          {
            participantId: String(rIdx + 1),
            teamId: 100 as const,
            role,
            championId: blueChamp,
            playerKey: `${st.name}_B_${rIdx}_${playerBucket}`,
            won: blueWon,
          },
          {
            participantId: String(rIdx + 6),
            teamId: 200 as const,
            role,
            championId: redChamp,
            playerKey: `${st.name}_R_${rIdx}_${playerBucket}`,
            won: !blueWon,
          },
        ]
      })

      const baseMatch: ChampionMatch = {
        matchId,
        scope: SIM_SCOPE,
        startedAt,
        durationSeconds: 1680,
        winnerTeamId: blueWon ? 100 : 200,
        bans: bannedA ? [1] : [99],
        participants,
      }
      unweightedMatches.push(baseMatch)
      weightedMatches.push({ ...baseMatch, weight })
    }
  }

  const rawAnalysis = analyzeChampions(makeWeightedDataset(unweightedMatches))
  const wAnalysis = analyzeChampions(makeWeightedDataset(weightedMatches))

  const rawA = rawAnalysis.championRoles.find(r => r.role === 'TOP' && r.championId === 1)!
  const wA = wAnalysis.championRoles.find(r => r.role === 'TOP' && r.championId === 1)!
  const rawB = rawAnalysis.championRoles.find(r => r.role === 'TOP' && r.championId === 2)!
  const wB = wAnalysis.championRoles.find(r => r.role === 'TOP' && r.championId === 2)!
  const rawPresA = rawAnalysis.championPresence.find(p => p.championId === 1)!
  const wPresA = wAnalysis.championPresence.find(p => p.championId === 1)!

  // Raw distinctGames and wins stay exact raw integers
  assert.equal(wA.distinctGames, rawA.distinctGames)
  assert.equal(wA.wins, rawA.wins)
  assert.equal(wB.distinctGames, rawB.distinctGames)
  assert.equal(wB.wins, rawB.wins)

  // Unweighted estimates are badly distorted (>5 pp off true ladder)
  const rawPickRateA = rawPresA.pickedGames / rawAnalysis.coverage.distinctGames
  const rawBanRateA = rawPresA.bannedGames! / rawAnalysis.coverage.gamesWithBans
  assert.ok(Math.abs(rawA.winRate! - trueWinA) > 0.05, `expected raw A WR bias > 5pp, got ${rawA.winRate} vs ${trueWinA}`)
  assert.ok(Math.abs(rawPickRateA - truePickRateA) > 0.10, `expected raw pickRate bias > 10pp, got ${rawPickRateA} vs ${truePickRateA}`)
  assert.ok(Math.abs(rawBanRateA - trueBanRateA) > 0.10, `expected raw banRate bias > 10pp, got ${rawBanRateA} vs ${trueBanRateA}`)

  // Weighted estimates recover true ladder win, pick, and ban rates
  assert.ok(Math.abs(wA.winRate! - trueWinA) < 0.03, `weighted A WR ${wA.winRate} should be near ${trueWinA}`)
  assert.ok(Math.abs(wB.winRate! - trueWinB) < 0.03, `weighted B WR ${wB.winRate} should be near ${trueWinB}`)
  assert.ok(Math.abs(wPresA.pickRate! - truePickRateA) < 0.025, `weighted A pickRate ${wPresA.pickRate} near ${truePickRateA}`)
  assert.ok(Math.abs(wPresA.banRate! - trueBanRateA) < 0.025, `weighted A banRate ${wPresA.banRate} near ${trueBanRateA}`)

  // True values sit inside the weighted 95% Wilson intervals
  assert.ok(wA.wilson95![0] <= trueWinA && trueWinA <= wA.wilson95![1], `trueWinA=${trueWinA} outside ${wA.wilson95}`)
  assert.ok(wB.wilson95![0] <= trueWinB && trueWinB <= wB.wilson95![1], `trueWinB=${trueWinB} outside ${wB.wilson95}`)

  // Design effect accounts for unequal weights (effectiveGames < distinctGames) and widens CI vs naive
  assert.ok(wA.designEffect > 1.2, `expected designEffect > 1.2, got ${wA.designEffect}`)
  assert.ok(wA.effectiveGames < wA.distinctGames)
  const widthClustered = wA.wilson95![1] - wA.wilson95![0]
  const widthNaive = wA.naiveWilson95![1] - wA.naiveWilson95![0]
  assert.ok(widthClustered > widthNaive, 'clustered+weighted Wilson CI must be wider than naive CI')
})

test('weighted 95% Wilson intervals maintain nominal coverage under unequal weights and correlated repeat players', () => {
  const reps = 60
  const rng = mulberry32(991122)
  // Two strata: Stratum 0 has target share 0.85, Stratum 1 has target share 0.15; sampled 50/50 -> weights 1.7 and 0.3 (Kish deff ~ 1.49)
  // Plus repeated players (8 games per player) with player-level skill effect so rho > 0.
  const trueP = 0.5
  let coveredWeighted = 0
  let coveredNaive = 0

  for (let rep = 0; rep < reps; rep++) {
    const matches: ChampionMatch[] = []
    const baseMs = Date.parse('2026-12-01T00:00:00Z')
    let idx = 0
    for (const [sIdx, targetShare] of [0.85, 0.15].entries()) {
      const weight = targetShare / 0.5
      const players = 20
      const gamesPerPlayer = 8
      for (let p = 0; p < players; p++) {
        // Player skill shift +-0.18 creates genuine intra-player correlation while preserving marginal mean 0.5
        const playerProb = p % 2 === 0 ? 0.68 : 0.32
        for (let k = 0; k < gamesPerPlayer; k++) {
          const blueWon = rng() < playerProb
          const participants = ROLES.flatMap((role: Role, rIdx: number) => [
            {
              participantId: String(rIdx + 1),
              teamId: 100 as const,
              role,
              championId: 10 + rIdx * 2,
              playerKey: `S${sIdx}_B_${rIdx}_${p}`,
              won: blueWon,
            },
            {
              participantId: String(rIdx + 6),
              teamId: 200 as const,
              role,
              championId: 11 + rIdx * 2,
              playerKey: `S${sIdx}_R_${rIdx}_${p}_${k}`,
              won: !blueWon,
            },
          ])
          matches.push({
            matchId: `R${rep}_${sIdx}_${p}_${k}`,
            scope: SIM_SCOPE,
            startedAt: new Date(baseMs + idx * 60_000).toISOString(),
            durationSeconds: 1600,
            winnerTeamId: blueWon ? 100 : 200,
            bans: [],
            weight,
            participants,
          })
          idx++
        }
      }
    }
    const analysis = analyzeChampions(makeWeightedDataset(matches))
    const row = analysis.championRoles.find(r => r.role === 'TOP' && r.championId === 10)!
    if (row.wilson95![0] <= trueP && trueP <= row.wilson95![1]) coveredWeighted++
    if (row.naiveWilson95![0] <= trueP && trueP <= row.naiveWilson95![1]) coveredNaive++
  }

  const rateWeighted = coveredWeighted / reps
  const rateNaive = coveredNaive / reps
  assert.ok(rateWeighted >= 0.88, `expected weighted+clustered 95% CI coverage >= 88%, got ${(rateWeighted * 100).toFixed(1)}%`)
  assert.ok(rateWeighted > rateNaive, `weighted+clustered coverage (${rateWeighted}) should exceed naive (${rateNaive})`)
})

test('mergeIndexes weights ALL-regions by ladderGameVolume and propagates effective sample sizes', () => {
  const makeIndex = (platform: string, opts: {
    distinctGames: number
    gamesWithBans: number
    ladderGameVolume: number
    ladderPlayers: number
    winRate: number
    wins: number
    rowGames: number
    effectiveGames: number
    pickShare: number
    pickRate: number
    banRate: number
    presence: number
    weighted: boolean
  }): PublishedChampionsIndex => ({
    version: 6,
    detailBaseUrl: `/data/champions/${platform}/30d/champions`,
    champions: { '1': { id: 1, name: 'Annie', ddragonId: 'Annie' } },
    meta: {
      version: 6,
      generatedAt: '2026-12-23T00:00:00.000Z',
      scope: { platform, patch: '16.24', queueId: 420, population: 'solo-queue', rankSnapshotLabel: 'All ranks' },
      source: { kind: 'riot', id: platform, collectedAt: '2026-12-23T00:00:00.000Z', selectionDescription: '', caveat: '', samplingFrame: null },
      window: { start: '2026-12-01T00:00:00Z', end: '2026-12-23T00:00:00Z' },
      thresholds: { minRoleGames: 50, minCellGames: 20, priorMinGames: 20, concentrationThreshold: 0.8 },
      methods: {
        version: 'rift-delta-champions-6', winRate: '', pickShare: '', presence: '', association: '', shrinkage: '',
        clustering: '', blindPick: '', poolCoverage: '', damage: '', duration: '', durationWindows: [],
      },
      coverage: {
        distinctGames: opts.distinctGames, participants: opts.distinctGames * 10, knownRoleParticipants: opts.distinctGames * 10,
        unknownRoleParticipants: 0, gamesWithAllRoles: opts.distinctGames,
        participantsWithOpaquePlayerKey: opts.distinctGames * 10, distinctPlayerKeys: opts.distinctGames * 2,
        participantsWithDamage: 0, gamesWithBans: opts.gamesWithBans,
      },
      playerCorrelation: 0.05,
      side: { redWinShare: 0.5, logOdds: 0 },
      weighting: {
        weighted: opts.weighted,
        method: opts.weighted ? 'Post-stratified to ranked ladder.' : 'Unweighted.',
        estimand: 'Ranked ladder game volume.',
        designEffect: opts.weighted ? 2 : 1,
        effectiveGames: opts.distinctGames / (opts.weighted ? 2 : 1),
        ...(opts.weighted ? { ladderGameVolume: opts.ladderGameVolume, ladderPlayers: opts.ladderPlayers } : {}),
      },
      poolCoverage: { margin: 0.02, counter: 0.05, maxFalseCoverRate: 0.05, weightStep: 0.05, minDataWeight: 0.5, byRole: [] },
      validation: null,
    },
    roles: ROLES.map(role => ({
      role, totalAppearances: opts.distinctGames * 2, observedChampions: role === 'MIDDLE' ? 1 : 0,
      supportedChampions: role === 'MIDDLE' ? 1 : 0,
      concentration: { threshold: 0.8, poolSize: null, cumulativeShare: null },
      roleInteractions: [], laneSpread: null,
    })),
    tierRows: [{
      role: 'MIDDLE', championId: 1, distinctGames: opts.rowGames, wins: opts.wins,
      winRate: opts.winRate, wilson95: [opts.winRate - 0.02, opts.winRate + 0.02],
      naiveWilson95: [opts.winRate - 0.01, opts.winRate + 0.01],
      designEffect: opts.rowGames / opts.effectiveGames, effectiveGames: opts.effectiveGames,
      pickShare: opts.pickShare, pickRate: opts.pickRate, banRate: opts.banRate, presence: opts.presence,
      supported: true, versusHalf: null,
      blindPick: {
        estimand: 'lane-matchup-spread', weighting: 'faced', status: 'unresolved', spread: null, spread95: null,
        metaSpread: null, metaSpread95: null, dataWeight: null, opponents: 0, includedGames: 0, coverage: 0, unresolvedReason: null,
      },
      damage: { observedDamageGames: 0, missingDamageGames: opts.rowGames, physicalShare: null, magicShare: null, trueShare: null, perGameMean: null },
    }],
  })

  // Big region has 10x the ladder game volume of small region, despite equal sample sizes!
  const big = makeIndex('EUW1', {
    distinctGames: 50_000, gamesWithBans: 50_000, ladderGameVolume: 4_000_000, ladderPlayers: 4_000_000,
    winRate: 0.54, wins: 2700, rowGames: 5000, effectiveGames: 2000,
    pickShare: 0.10, pickRate: 0.20, banRate: 0.15, presence: 0.32, weighted: true,
  })
  const small = makeIndex('SG2', {
    distinctGames: 50_000, gamesWithBans: 50_000, ladderGameVolume: 400_000, ladderPlayers: 400_000,
    winRate: 0.44, wins: 2200, rowGames: 5000, effectiveGames: 2000,
    pickShare: 0.10, pickRate: 0.20, banRate: 0.05, presence: 0.24, weighted: true,
  })
  const set: ChampionSet = {
    platform: 'ALL', kind: '30d', patch: null, asOf: '2026-12-23T00:00:00.000Z', patches: ['16.24'],
    firstStart: '2026-12-01T00:00:00Z', lastStart: '2026-12-22T00:00:00Z',
    eligibleGames: 100_000, heldOutGames: 0, available: true, reason: null, indexUrl: null,
  }

  const merged = mergeIndexes([big, small], set)
  assert.equal(merged.meta.weighting?.weighted, true)
  assert.equal(merged.meta.weighting?.ladderGameVolume, 4_400_000)
  assert.equal(merged.meta.weighting?.ladderPlayers, 4_400_000)

  // The latest all-ranks start and the raw, used and excluded counts carry over to All regions
  const bigWithGap = { ...big, meta: { ...big.meta, weighting: { ...big.meta.weighting!, allRanksSince: '2026-12-10T00:00:00.000Z', rawPeriodGames: 55_000, gamesUsed: 50_000, excludedGames: 5_000 } } }
  const smallWithGap = { ...small, meta: { ...small.meta, weighting: { ...small.meta.weighting!, allRanksSince: '2026-12-11T00:00:00.000Z', rawPeriodGames: 50_000, gamesUsed: 50_000, excludedGames: 0 } } }
  const mergedGap = mergeIndexes([bigWithGap, smallWithGap], set)
  assert.equal(mergedGap.meta.weighting?.allRanksSince, '2026-12-11T00:00:00.000Z')
  assert.equal(mergedGap.meta.weighting?.rawPeriodGames, 105_000)
  assert.equal(mergedGap.meta.weighting?.gamesUsed, 100_000)
  assert.equal(mergedGap.meta.weighting?.excludedGames, 5_000)

  const row = merged.tierRows[0]!
  // Raw distinctGames and wins are summed without modification
  assert.equal(row.distinctGames, 10_000)
  assert.equal(row.wins, 4900)
  // Win rate, ban rate, presence reflect 10:1 ladder volume (NOT 50:50 raw sum!)
  const expectedWr = (40 / 44) * 0.54 + (4 / 44) * 0.44
  const expectedBan = (40 / 44) * 0.15 + (4 / 44) * 0.05
  assert.ok(Math.abs(row.winRate! - expectedWr) < 1e-12)
  assert.ok(Math.abs(row.banRate! - expectedBan) < 1e-12)
  // Combined effectiveGames = 1 / ((40/44)^2/2000 + (4/44)^2/2000) ≈ 2396.04 < 4000
  const expectedEff = 1 / ((40 / 44) ** 2 / 2000 + (4 / 44) ** 2 / 2000)
  assert.ok(Math.abs(row.effectiveGames - expectedEff) < 1e-6)
  assert.ok(row.designEffect > 4)

  // Mixed weighted + unweighted regional indexes fall back cleanly to unweighted disclosure
  const unweightedSmall = makeIndex('SG2', {
    distinctGames: 50_000, gamesWithBans: 50_000, ladderGameVolume: 400_000, ladderPlayers: 400_000,
    winRate: 0.44, wins: 2200, rowGames: 5000, effectiveGames: 2000,
    pickShare: 0.10, pickRate: 0.20, banRate: 0.05, presence: 0.24, weighted: false,
  })
  const mixed = mergeIndexes([big, unweightedSmall], set)
  assert.equal(mixed.meta.weighting?.weighted, false)
  assert.equal(mixed.tierRows[0]!.winRate, 4900 / 10_000)
})

test('All regions counts the bans of a champion that one region never picked', () => {
  const region = (platform: string, picked: number, banned: number) => {
    const matches = Array.from({ length: 20 }, (_, i): ChampionMatch => ({
      matchId: `${platform}_${i}`, scope: { ...SIM_SCOPE, platform }, startedAt: '2026-12-10T00:00:00Z', durationSeconds: 1800, winnerTeamId: 100,
      // Champion 99 is never picked and banned in the same game.
      bans: i >= picked && i < picked + banned ? [99] : [50],
      participants: Array.from({ length: 10 }, (_, p) => ({
        participantId: String(p + 1), teamId: p < 5 ? 100 : 200, championId: p === 0 && i < picked ? 99 : p + 1, role: ROLES[p % 5]!, won: p < 5,
      })),
    }))
    const data = makeWeightedDataset(matches)
    return buildPublishedArtifacts({
      analysis: analyzeChampions({ ...data, scope: { ...SIM_SCOPE, platform } }), champions: {}, caveat: '', samplingFrame: null, minRoleGames: 1,
      validation: null, generatedAt: '2026-12-23T00:00:00.000Z',
    }).index
  }
  const set = { platform: 'ALL', patches: ['16.24'], firstStart: '2026-12-01T00:00:00Z', lastStart: '2026-12-19T00:00:00Z', eligibleGames: 40, heldOutGames: 0 } as unknown as ChampionSet
  const merged = (indexes: PublishedChampionsIndex[]) => {
    const row = mergeIndexes(indexes, set).tierRows.find(row => row.championId === 99)!
    return [row.pickRate, row.banRate!, row.presence].map(rate => Number(rate.toFixed(5)))
  }
  const weighted = (index: PublishedChampionsIndex, ladderGameVolume: number) =>
    ({ ...index, meta: { ...index.meta, weighting: { weighted: true, ladderGameVolume, effectiveGames: 20 } } }) as unknown as PublishedChampionsIndex
  const a = region('EUW1', 4, 2), b = region('KR', 0, 4)
  assert.equal(b.tierRows.some(row => row.championId === 99), false)
  assert.deepEqual(merged([a, b]), [.1, .15, .25])
  assert.deepEqual(merged([b, a]), [.1, .15, .25])
  assert.deepEqual(merged([weighted(a, 1000), weighted(b, 1000)]), [.1, .15, .25])
  assert.deepEqual(merged([weighted(a, 3000), weighted(b, 1000)]), [.15, .125, .275])
  // Champions that nobody picked in any region stay out of the table.
  assert.equal(mergeIndexes([b, b], set).tierRows.some(row => row.championId === 99), false)
})

test('computePeriodWeights splits L and S with consistent targets, combines by Kish shares, handles L-only/S-only, and refuses thin strata', () => {
  const apexSet = new Set<string>(APEX_TIERS)
  const seedTarget26 = Object.fromEntries(POSTSTRAT_STRATA.map(k => [k, 1 / POSTSTRAT_STRATA.length]))
  // Shift T_median slightly from T_seed (e.g. BRONZE_IV lower, SILVER_IV higher) to verify distinct targets are applied to L vs S.
  const medianTarget26 = { ...seedTarget26, BRONZE_IV: seedTarget26.BRONZE_IV! * 0.8, SILVER_IV: seedTarget26.SILVER_IV! * 1.2 }

  const population: LadderPopulation = {
    platform: 'EUW1',
    stateUpdatedAt: '2026-12-23T00:00:00Z',
    pageSize: 205,
    totalPlayers: 1_000_000,
    totalGameVolume: 500_000,
    masterCapped: false,
    masterMinLp: 0,
    limits: null,
    seedTarget26,
    medianTarget26,
    medianTargetReason: null,
    minTransitionRowCount: 500,
    excludedActiveSeedAppearances: 0,
    strata: Object.fromEntries(STRATA.map((s, i) => [s, {
      stratum: s,
      players: apexSet.has(s) ? 2000 : 35_000,
      playRate: apexSet.has(s) ? 2.5 : 0.5,
      gameVolume: apexSet.has(s) ? 5000 : 17_500,
      targetShare: 1 / STRATA.length,
      seedsPolled: 1000,
      forwardAppearances: 500 + i,
    }])),
  }

  // Create 15 lobby-ranked games (L) and 15 seed-only games (S) per 26-stratum, plus 20 unlabelled apex-ladder-seeded games in S.
  const games: Game[] = []
  const sampleStratum = new Map<string, { stratum: string; regime: string }>()
  const lobbyStratum = new Map<string, string>()
  let gIdx = 0
  const baseTs = Date.parse('2026-12-10T00:00:00Z')
  for (const k26 of POSTSTRAT_STRATA) {
    const rawStratum = k26 === 'IRON' ? 'IRON_IV' : k26 === 'APEX' ? 'MASTER' : k26
    for (let j = 0; j < 15; j++) {
      const idL = `L_${gIdx++}`
      games.push({ id: idL, design: 'rank-stratified', patch: '16.24', start: baseTs + gIdx * 60_000 })
      sampleStratum.set(idL, { stratum: 'IRON_IV', regime: 'forward_stratified' })
      lobbyStratum.set(idL, rawStratum)
    }
    for (let j = 0; j < 15; j++) {
      const idS = `S_${gIdx++}`
      games.push({ id: idS, design: 'rank-stratified', patch: '16.24', start: baseTs + gIdx * 60_000 })
      sampleStratum.set(idS, { stratum: rawStratum, regime: 'retrospective_stratified' })
    }
  }
  for (let j = 0; j < 20; j++) {
    const idA = `APEX_${j}`
    games.push({ id: idA, design: 'apex-ladder-seeded', patch: '16.24', start: baseTs - 5 * 86_400_000 + j * 60_000 })
  }

  const rankSources: MatchRankSources = {
    sampleStratum,
    lobbyStratum,
    forwardAppearances: new Map(),
    excludedActiveSeedAppearances: 0,
    transitionCounts: new Map(),
    transitionRowTotals: new Map(),
  }

  // 1. Both L and S supported: combined by Kish effective sample sizes, mean weight = 1, 0 excluded
  const combined = computePeriodWeights({ games, population, populationReason: null, rankSources })
  assert.equal(combined.weighted, true)
  assert.equal(combined.summary.rawPeriodGames, games.length)
  assert.equal(combined.summary.gamesUsed, games.length)
  assert.equal(combined.summary.excludedGames, 0)
  assert.ok(combined.weightsByMatchId)
  const sumW = [...combined.weightsByMatchId.values()].reduce((s, w) => s + w, 0)
  assert.ok(Math.abs(sumW - games.length) < 1e-6)
  // Lobby-classified game uses T_median (SILVER_IV > BRONZE_IV), seed-only uses T_seed (equal in this setup)
  const lBronze = games.find(g => g.id.startsWith('L_') && lobbyStratum.get(g.id) === 'BRONZE_IV')!.id
  const lSilver = games.find(g => g.id.startsWith('L_') && lobbyStratum.get(g.id) === 'SILVER_IV')!.id
  const sBronze = games.find(g => g.id.startsWith('S_') && sampleStratum.get(g.id)?.stratum === 'BRONZE_IV')!.id
  const sSilver = games.find(g => g.id.startsWith('S_') && sampleStratum.get(g.id)?.stratum === 'SILVER_IV')!.id
  assert.ok(combined.weightsByMatchId.get(lSilver)! > combined.weightsByMatchId.get(lBronze)!)
  assert.ok(Math.abs(combined.weightsByMatchId.get(sSilver)! - combined.weightsByMatchId.get(sBronze)!) < 1e-12)
  // Unlabelled apex-ladder-seeded games share APEX weight with S MASTER games
  const sMaster = games.find(g => g.id.startsWith('S_') && sampleStratum.get(g.id)?.stratum === 'MASTER')!.id
  assert.equal(combined.weightsByMatchId.get('APEX_0'), combined.weightsByMatchId.get(sMaster))

  // 2. L-only path: drop SILVER_IV from S below minStratumGames -> uses L only and discloses excludedGames
  const lOnlyGames = games.filter(g => !(g.id.startsWith('S_') && sampleStratum.get(g.id)?.stratum === 'SILVER_IV'))
  const lOnly = computePeriodWeights({ games: lOnlyGames, population, populationReason: null, rankSources })
  assert.equal(lOnly.weighted, true)
  assert.equal(lOnly.summary.rawPeriodGames, lOnlyGames.length)
  assert.equal(lOnly.summary.gamesUsed, POSTSTRAT_STRATA.length * 15)
  assert.equal(lOnly.summary.excludedGames, lOnlyGames.length - POSTSTRAT_STRATA.length * 15)
  assert.equal(lOnly.weightsByMatchId!.size, POSTSTRAT_STRATA.length * 15)
  assert.ok(!lOnly.weightsByMatchId!.has('APEX_0'))

  // 3. S-only path: when transition matrix is too thin (medianTarget26 = null) -> uses S only and discloses excluded L games
  const sOnly = computePeriodWeights({
    games,
    population: { ...population, medianTarget26: null, medianTargetReason: 'thin transition row' },
    populationReason: null,
    rankSources,
  })
  assert.equal(sOnly.weighted, true)
  assert.equal(sOnly.summary.rawPeriodGames, games.length)
  assert.equal(sOnly.summary.gamesUsed, POSTSTRAT_STRATA.length * 15 + 20)
  assert.equal(sOnly.summary.excludedGames, POSTSTRAT_STRATA.length * 15)
  assert.ok(!sOnly.weightsByMatchId!.has(lBronze))
  assert.ok(sOnly.weightsByMatchId!.has(sBronze))

  // 4. Pure apex-ladder-seeded period (like EUW1 16.22) must refuse weighting
  const apexOnly = computePeriodWeights({
    games: games.filter(g => g.design === 'apex-ladder-seeded'),
    population,
    populationReason: null,
    rankSources,
  })
  assert.equal(apexOnly.weighted, false)
  assert.equal(apexOnly.weightsByMatchId, null)
  assert.ok(apexOnly.reason && apexOnly.reason.includes('Cannot weight'))
})

test('a label subset with games in a stratum that has no ladder share is not used for weights', () => {
  const equal = Object.fromEntries(POSTSTRAT_STRATA.map(k => [k, 1 / POSTSTRAT_STRATA.length]))
  // No finished seed led to an Iron lobby, so the lobby target gives Iron nothing.
  const medianTarget26 = Object.fromEntries(POSTSTRAT_STRATA.map(k => [k, k === 'IRON' ? 0 : 1 / (POSTSTRAT_STRATA.length - 1)]))
  const population = {
    platform: 'EUW1', seedTarget26: equal, medianTarget26, medianTargetReason: null, limits: null, totalGameVolume: 1, totalPlayers: 1,
  } as unknown as LadderPopulation
  const raw = (k: string) => k === 'IRON' ? 'IRON_IV' : k === 'APEX' ? 'MASTER' : k
  const make = (prefix: string) => POSTSTRAT_STRATA.flatMap(k => Array.from({ length: 10 }, (_, i) => ({ id: `${prefix}_${k}_${i}`, k })))
  const lobby = make('L')
  const seed = make('S')
  const rankSources: MatchRankSources = {
    lobbyStratum: new Map(lobby.map(g => [g.id, raw(g.k)])),
    sampleStratum: new Map(seed.map(g => [g.id, { stratum: raw(g.k), regime: 'forward_stratified' }])),
    forwardAppearances: new Map(), excludedActiveSeedAppearances: 0, transitionCounts: new Map(), transitionRowTotals: new Map(),
  }
  const weigh = (games: Array<{ id: string }>) => computePeriodWeights({
    games: games.map(({ id }) => ({ id, design: 'rank-stratified' as const, start: 0 })), population, rankSources,
  })

  const lobbyOnly = weigh(lobby)
  assert.equal(lobbyOnly.weighted, false)
  assert.match(lobbyOnly.reason!, /IRON \(10 games, no ladder share\)/)

  const both = weigh([...lobby, ...seed])
  assert.equal(both.summary.gamesUsed, seed.length)
  assert.equal(both.summary.excludedGames, lobby.length)
  assert.ok([...both.weightsByMatchId!.values()].every(w => w > 0))

  // An empty stratum without a share does not matter.
  assert.equal(weigh(lobby.filter(g => g.k !== 'IRON')).weighted, true)
})

test('simulated lobby-median vs seed-rank mismatch: T_median recovers true ladder rate where mismatched T_seed fails', () => {
  // Construct a ladder where true game outcomes depend on lobby median rank, and seeds cross strata
  // into adjacent lobby medians 40% of the time (asymmetric shift at boundaries so T_median != T_seed).
  const rng = mulberry32(424242)
  const k26 = POSTSTRAT_STRATA
  const trueSeedShare = Object.fromEntries(k26.map((k, i) => [k, i < 12 ? 0.065 : i < 24 ? 0.015 : 0.02]))
  const sumS = Object.values(trueSeedShare).reduce((a, b) => a + b, 0)
  for (const k of k26) trueSeedShare[k] /= sumS

  // Asymmetric transition: each seed stratum s stays in s with prob 0.60, shifts up 1 stratum with prob 0.35, down 1 with prob 0.05
  // (clamped at endpoints). Because shift is asymmetric, T_median differs clearly from T_seed.
  const trans = new Map<string, Map<string, number>>()
  const trueMedianShare: Record<string, number> = Object.fromEntries(k26.map(k => [k, 0]))
  for (let i = 0; i < k26.length; i++) {
    const s = k26[i]!
    const row = new Map<string, number>()
    const stay = k26[i]!
    const up = k26[Math.min(k26.length - 1, i + 1)]!
    const down = k26[Math.max(0, i - 1)]!
    row.set(stay, (row.get(stay) ?? 0) + 0.60)
    row.set(up, (row.get(up) ?? 0) + 0.35)
    row.set(down, (row.get(down) ?? 0) + 0.05)
    trans.set(s, row)
    for (const [m, p] of row) trueMedianShare[m] += trueSeedShare[s]! * p
  }

  // Champion 1 win rate increases strongly with lobby median index (from 40% in IRON to 65% in APEX)
  const trueWinByMedian = Object.fromEntries(k26.map((k, i) => [k, 0.40 + 0.25 * (i / (k26.length - 1))]))
  const trueLadderWin = k26.reduce((sum, k) => sum + trueMedianShare[k]! * trueWinByMedian[k]!, 0)

  // Sample games equally by seed stratum (300 per stratum -> 7800 games) and assign lobby median via trans
  const games: Game[] = []
  const lobbyStratum = new Map<string, string>()
  const sampleStratum = new Map<string, { stratum: string; regime: string }>()
  const transitionCounts = new Map<string, Map<string, number>>()
  const transitionRowTotals = new Map<string, number>()
  const outcomes = new Map<string, number>()

  let idN = 0
  for (let i = 0; i < k26.length; i++) {
    const s = k26[i]!
    const rawS = s === 'IRON' ? 'IRON_IV' : s === 'APEX' ? 'MASTER' : s
    const row = trans.get(s)!
    const entries = [...row.entries()]
    for (let g = 0; g < 300; g++) {
      const u = rng()
      let acc = 0
      let med = entries[entries.length - 1]![0]
      for (const [m, p] of entries) {
        acc += p
        if (u <= acc) { med = m; break }
      }
      const rawMed = med === 'IRON' ? 'IRON_IV' : med === 'APEX' ? 'MASTER' : med
      const id = `SIM_${idN++}`
      games.push({ id, design: 'rank-stratified', patch: '16.24', start: 1_700_000_000_000 + idN * 1000 })
      sampleStratum.set(id, { stratum: rawS, regime: 'forward_stratified' })
      lobbyStratum.set(id, rawMed)
      let tc = transitionCounts.get(rawS)
      if (!tc) { tc = new Map(); transitionCounts.set(rawS, tc) }
      tc.set(med, (tc.get(med) ?? 0) + 1)
      transitionRowTotals.set(rawS, (transitionRowTotals.get(rawS) ?? 0) + 1)
      outcomes.set(id, rng() < trueWinByMedian[med]! ? 1 : 0)
    }
  }

  // Estimate T_median from the empirical forward transition counts
  const estMedianTarget26: Record<string, number> = Object.fromEntries(k26.map(k => [k, 0]))
  for (const s of k26) {
    const rawS = s === 'IRON' ? 'IRON_IV' : s === 'APEX' ? 'MASTER' : s
    const total = transitionRowTotals.get(rawS)!
    for (const [m, c] of transitionCounts.get(rawS)!) {
      estMedianTarget26[m] += trueSeedShare[s]! * (c / total)
    }
  }

  const population: LadderPopulation = {
    platform: 'EUW1', stateUpdatedAt: null, pageSize: 205, strata: {},
    seedTarget26: trueSeedShare, medianTarget26: estMedianTarget26, medianTargetReason: null,
    minTransitionRowCount: 300, excludedActiveSeedAppearances: 0,
    totalPlayers: 1_000_000, totalGameVolume: 500_000, masterCapped: false, masterMinLp: 0, limits: null,
  }
  const rankSources: MatchRankSources = {
    sampleStratum, lobbyStratum, forwardAppearances: new Map(),
    excludedActiveSeedAppearances: 0, transitionCounts, transitionRowTotals,
  }

  const res = computePeriodWeights({ games, population, populationReason: null, rankSources })
  assert.equal(res.weighted, true)
  let wWin = 0, wSum = 0, rawWin = 0
  for (const g of games) {
    const y = outcomes.get(g.id)!
    const w = res.weightsByMatchId!.get(g.id)!
    wWin += w * y
    wSum += w
    rawWin += y
  }
  const weightedRate = wWin / wSum
  const rawRate = rawWin / games.length
  // Raw rate is badly biased toward higher strata (~52.5% vs ~47.5%)
  assert.ok(Math.abs(rawRate - trueLadderWin) > 0.04, `expected raw bias > 4pp, got ${rawRate} vs ${trueLadderWin}`)
  // Consistent T_median weighting recovers the true ladder rate closely
  assert.ok(Math.abs(weightedRate - trueLadderWin) < 0.015, `expected weightedRate ${weightedRate} near ${trueLadderWin}`)
})

test('loadMatchRankSources excludes unfinished active seeds from forwardAppearances and computeAllRanksSince detects time gaps', async () => {
  const work = await mkdtemp(join(tmpdir(), 'champ-active-seed-test-'))
  try {
    await mkdir(join(work, 'samples'), { recursive: true })
    await mkdir(join(work, 'lobby-ranks'), { recursive: true })
    // One active (unfinished) seed in state.seeds, one finished seed not in state.seeds
    await writeFile(join(work, 'state.json'), JSON.stringify({
      seeds: [{ puuid: 'ACTIVE_SEED', rankPoll: 'poll-active.json.gz', stratum: 'GOLD_IV' }],
    }), 'utf8')
    await writeFile(join(work, 'samples', 'samples-test.jsonl'), [
      JSON.stringify({ kind: 'archive', matchId: 'M1', regime: 'forward_stratified', stratum: 'GOLD_IV', seedPuuid: 'FINISHED_SEED', rankPoll: 'poll-done.json.gz' }),
      JSON.stringify({ kind: 'archive', matchId: 'M2', regime: 'forward_stratified', stratum: 'GOLD_IV', seedPuuid: 'ACTIVE_SEED', rankPoll: 'poll-active.json.gz' }),
      JSON.stringify({ kind: 'rediscovery', matchId: 'M1', regime: 'forward_stratified', stratum: 'GOLD_IV', seedPuuid: 'ACTIVE_SEED', rankPoll: 'poll-active.json.gz' }),
    ].join('\n') + '\n', 'utf8')
    await writeFile(join(work, 'lobby-ranks', 'lobby-test.jsonl'), Array.from({ length: 6 }, (_, i) =>
      JSON.stringify({ matchId: 'M1', puuid: `P${i}`, entry: { tier: 'GOLD', rank: 'III' } }),
    ).join('\n') + '\n', 'utf8')

    const sources = await loadMatchRankSources(work)
    assert.equal(sources.forwardAppearances.get('GOLD_IV'), 1, 'only finished seed appearance counted')
    assert.equal(sources.excludedActiveSeedAppearances, 2, 'active seed archive + rediscovery excluded')
    assert.equal(sources.transitionRowTotals.get('GOLD_IV'), 1)
    assert.equal(sources.transitionCounts.get('GOLD_IV')?.get('GOLD_III'), 1)
    assert.equal(toPoststratStratum('IRON_II'), 'IRON')
    assert.equal(toPoststratStratum('GRANDMASTER'), 'APEX')

    // Generic allRanksSince check: 10 days of Master+ only, 1 day of 2 non-apex backfill noise, then 5 days of 200 non-apex/day
    const day0 = Date.parse('2026-12-01T12:00:00Z')
    const simGames: Array<{ start: number }> = []
    const nonApex: boolean[] = []
    for (let d = 0; d < 10; d++) {
      for (let k = 0; k < 100; k++) { simGames.push({ start: day0 + d * 86_400_000 + k * 1000 }); nonApex.push(false) }
    }
    // 2 noisy non-apex games on day 9 (below 5% of 200 = 10)
    for (let k = 0; k < 2; k++) { simGames.push({ start: day0 + 9 * 86_400_000 + k * 1000 }); nonApex.push(true) }
    // Active all-ranks collection starts on day 10 (2026-12-11)
    for (let d = 10; d < 15; d++) {
      for (let k = 0; k < 200; k++) { simGames.push({ start: day0 + d * 86_400_000 + k * 1000 }); nonApex.push(true) }
    }
    const since = computeAllRanksSince(simGames, nonApex)
    assert.ok(since && since.startsWith('2026-12-11'), `expected allRanksSince on 2026-12-11, got ${since}`)
  } finally {
    await rm(work, { recursive: true, force: true })
  }
})

test('the weights fingerprint changes when two games swap weights but every stratum total stays the same', () => {
  const seedTarget26 = Object.fromEntries(POSTSTRAT_STRATA.map((k, i) => [k, (i + 1) / 351]))
  const population = {
    platform: 'EUW1', seedTarget26, medianTarget26: null, medianTargetReason: 'thin', limits: null, totalGameVolume: 1, totalPlayers: 1,
  } as unknown as LadderPopulation
  const games = POSTSTRAT_STRATA.flatMap((_, s) => [0, 1].map(i => ({ id: `G${s}_${i}`, design: 'rank-stratified' as const, start: 0 })))
  const weigh = (swap: boolean) => {
    const sampleStratum = new Map(games.map(({ id }) => {
      const s = Number(id.slice(1).split('_')[0])
      const from = !swap ? s : id === 'G5_0' ? 11 : id === 'G11_0' ? 5 : s
      return [id, { stratum: POSTSTRAT_STRATA[from] === 'IRON' ? 'IRON_IV' : POSTSTRAT_STRATA[from] === 'APEX' ? 'MASTER' : POSTSTRAT_STRATA[from]!, regime: 'forward_stratified' }]
    }))
    const rankSources: MatchRankSources = {
      sampleStratum, lobbyStratum: new Map(), forwardAppearances: new Map(), excludedActiveSeedAppearances: 0,
      transitionCounts: new Map(), transitionRowTotals: new Map(),
    }
    return computePeriodWeights({ games, population, rankSources, minStratumGames: 2 })
  }
  const before = weigh(false)
  const after = weigh(true)
  assert.equal(before.weighted, true)
  assert.deepEqual(after.summary, before.summary)
  assert.equal(after.weightsByMatchId!.get('G5_0'), before.weightsByMatchId!.get('G11_0'))
  assert.notEqual(after.weightsByMatchId!.get('G5_0'), before.weightsByMatchId!.get('G5_0'))
  assert.notEqual(after.weightsHash, before.weightsHash)
  assert.equal(weigh(false).weightsHash, before.weightsHash)
})

test('a repeated rank lookup does not stand in for a sixth ranked player', async t => {
  const work = await mkdtemp(join(tmpdir(), 'champ-repeat-lookup-'))
  t.after(() => rm(work, { recursive: true, force: true }))
  await mkdir(join(work, 'lobby-ranks'), { recursive: true })
  const write = (name: string, rows: Array<[matchId: string, puuid: string, tier: string, lagMs: number]>) =>
    writeFile(join(work, 'lobby-ranks', name), rows.map(([matchId, puuid, tier, lagMs]) =>
      JSON.stringify({ matchId, puuid, lagMs, entry: { tier, rank: 'I' } })).join('\n') + '\n')
  const five = ['P1', 'P2', 'P3', 'P4', 'P5']
  // After a crash the collector repeats a lookup it had already written, here on the next day.
  await write('day-1.jsonl', [
    ...five.map((p): [string, string, string, number] => ['FIVE', p, 'GOLD', 1000]),
    ...five.map((p, i): [string, string, string, number] => ['SIX', p, i < 2 ? 'SILVER' : 'GOLD', 1000]),
    ['SIX', 'P6', 'GOLD', 90_000],
  ])
  await write('day-2.jsonl', [
    ['FIVE', 'P5', 'GOLD', 5000],
    // P6 was Silver right around the end of the game, which makes three Silver and a Silver lower median.
    ['SIX', 'P6', 'SILVER', -500],
    ['SIX', 'P1', 'DIAMOND', 90_000],
  ])

  const { lobbyStratum } = await loadMatchRankSources(work)
  assert.equal(lobbyStratum.has('FIVE'), false)
  assert.equal(lobbyStratum.get('SIX'), 'SILVER_I')
})

test('rows after the NUL bytes of a machine crash still count, other damage stops the build', async t => {
  const work = await mkdtemp(join(tmpdir(), 'champ-crash-lines-'))
  t.after(() => rm(work, { recursive: true, force: true }))
  await mkdir(join(work, 'lobby-ranks'), { recursive: true })
  await mkdir(join(work, 'samples'), { recursive: true })
  const nul = '\0'.repeat(700)
  const ranks = ['P1', 'P2', 'P3', 'P4', 'P5', 'P6'].map(puuid =>
    JSON.stringify({ matchId: 'M', puuid, lagMs: 1000, entry: { tier: 'GOLD', rank: 'I' } }))
  // The sixth player makes the lobby count, and is on the damaged line after a cut-off row.
  ranks[5] = `{"matchId":"M","pu${nul}${ranks[5]}`
  await writeFile(join(work, 'lobby-ranks', 'day.jsonl'), `${ranks.join('\n')}\n${nul}`)
  const sample = (matchId: string) => JSON.stringify({ kind: 'archive', matchId, regime: 'history_backfill', tier: 'GOLD', division: 'I' })
  await writeFile(join(work, 'samples', 'day.jsonl'), `${sample('A')}\n${nul}${sample('B')}\n${sample('C')}\n`)

  const sources = await loadMatchRankSources(work)
  assert.equal(sources.lobbyStratum.get('M'), 'GOLD_I')
  assert.deepEqual([...sources.sampleStratum.keys()], ['A', 'B', 'C'])

  await writeFile(join(work, 'samples', 'day.jsonl'), `${sample('A')}\n{"matchId":"B"\n`)
  await assert.rejects(loadMatchRankSources(work), /day\.jsonl:2 is not JSON$/)
})

test('an unfinished search for the last ladder page keeps the previous estimate', async t => {
  const work = await mkdtemp(join(tmpdir(), 'champ-page-search-'))
  t.after(() => rm(work, { recursive: true, force: true }))
  await mkdir(join(work, 'rank-polls'), { recursive: true })
  for (const tier of APEX_TIERS) {
    const entries = Array.from({ length: 300 }, (_, i) => ({ puuid: `${tier}-${i}`.padEnd(60, 'x'), leaguePoints: i }))
    await writeFile(join(work, 'rank-polls', `${tier}.json`), JSON.stringify({ pages: [{ tier, receivedAt: '2026-12-20T00:00:00Z', response: { entries } }] }))
  }
  const rankSources: MatchRankSources = {
    sampleStratum: new Map(), lobbyStratum: new Map(), excludedActiveSeedAppearances: 0,
    forwardAppearances: new Map(STRATA.map(s => [s, 100])), transitionCounts: new Map(), transitionRowTotals: new Map(),
  }
  const estimate = async (pageBound: { lo: unknown; hi: unknown }) => {
    const strata = Object.fromEntries(STRATA.map(s => [s, { seedsPolled: 100, pageBound: s === 'GOLD_IV' ? pageBound : { lo: 50, hi: 51 } }]))
    await writeFile(join(work, 'state.json'), JSON.stringify({ schemaVersion: 'riot-stratified-collector-v1', updatedAt: '2026-12-20T00:00:00Z', strata }))
    const { population, reason } = await loadLadderPopulation({ archive: { dir: work }, platform: 'EUW1', rankSources })
    return { reason, saved: await latestLadderPopulation(work, 'EUW1', population) }
  }

  const good = await estimate({ lo: 100, hi: 101 })
  assert.equal(good.saved?.strata.GOLD_IV?.pageLo, 100)
  // Pages double until one is empty, so everything between 64 and 128 is still unknown.
  const searching = await estimate({ lo: 64, hi: 128 })
  assert.match(searching.reason ?? '', /GOLD_IV on EUW1 has an unconverged pageBound \(lo=64, hi=128\)/)
  assert.equal(searching.saved?.strata.GOLD_IV?.pageLo, 100)
  for (const bound of [{ lo: 0, hi: 1 }, { lo: 64, hi: null }, { lo: 64.5, hi: 65.5 }, { lo: 64, hi: '65' }, { lo: 65, hi: 65 }]) {
    assert.equal((await estimate(bound)).saved?.strata.GOLD_IV?.pageLo, 100, JSON.stringify(bound))
  }
  assert.equal((await estimate({ lo: 101, hi: 102 })).saved?.strata.GOLD_IV?.pageLo, 101)
})

test('windows reuse cache skips unchanged periods and rejects tampered or partial cache entries', async () => {
  const work = await mkdtemp(join(tmpdir(), 'champ-reuse-test-'))
  try {
    const archiveDir = join(work, 'archive')
    const cacheDir = join(work, 'cache')
    const outputDir = join(work, 'out')
    const secretPath = join(work, 'secret.key')
    await mkdir(archiveDir, { recursive: true })
    await mkdir(cacheDir, { recursive: true })
    await mkdir(outputDir, { recursive: true })
    await writeFile(secretPath, '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\n', 'utf8')
    await writeFile(join(archiveDir, 'manifest.json'), JSON.stringify({
      platform: 'EUW1',
      sampling: { design: 'rank-stratified', schema: 'test', allocation: 'equal' },
    }), 'utf8')

    // Build a small synthetic platform store with 60 games on patch 16.24
    const storePath = join(cacheDir, 'EUW1.ndjson')
    const asOf = '2026-12-23T17:00:00.000Z'
    const baseMs = Date.parse('2026-12-20T00:00:00.000Z')
    const games: Game[] = []
    const lines = [JSON.stringify({ kind: 'games', version: 1, platform: 'EUW1', secretFingerprint: 'test' })]
    for (let i = 0; i < 60; i++) {
      const id = `EUW1_${1000 + i}`
      const start = baseMs + i * 3600_000
      const blueWon = i % 2 === 0
      games.push({ id, design: 'rank-stratified', patch: '16.24', start })
      const stored: StoredGame = {
        id,
        design: 'rank-stratified',
        match: {
          metadata: { matchId: id },
          info: {
            platformId: 'EUW1',
            queueId: 420,
            mapId: 11,
            gameVersion: '16.24.100.1',
            gameStartTimestamp: start,
            gameEndTimestamp: start + 1800_000,
            gameDuration: 1800,
            teams: [
              { bans: [{ championId: 1 }] },
              { bans: [{ championId: 2 }] },
            ],
            participants: ROLES.flatMap((role, rIdx) => [
              {
                participantId: rIdx + 1, teamId: 100, teamPosition: role, championId: 10 + rIdx * 10 + (i % 3),
                puuid: `P_B_${rIdx}_${i}`, win: blueWon, gameEndedInEarlySurrender: false,
                physicalDamageDealtToChampions: 10000, magicDamageDealtToChampions: 5000, trueDamageDealtToChampions: 1000,
              },
              {
                participantId: rIdx + 6, teamId: 200, teamPosition: role, championId: 100 + rIdx * 10 + (i % 3),
                puuid: `P_R_${rIdx}_${i}`, win: !blueWon, gameEndedInEarlySurrender: false,
                physicalDamageDealtToChampions: 10000, magicDamageDealtToChampions: 5000, trueDamageDealtToChampions: 1000,
              },
            ]),
          },
        },
      }
      lines.push(JSON.stringify(stored))
    }
    await writeFile(storePath, lines.join('\n') + '\n', 'utf8')

    const input: Input = { platform: 'EUW1', archives: [{ dir: archiveDir }] }
    const options = {
      asOf,
      minGames: 50,
      playerKeySecretPath: secretPath,
      cacheDir,
      outputDir,
      reuseCache: true,
      rankWeighting: false,
    }
    const patchScope = scopes(games, Date.parse(asOf)).find(s => s.kind === 'patch')!
    assert.ok(patchScope)

    // First build computes and caches
    const first = await buildSet(options, input, storePath, patchScope)
    assert.equal(first.available, true)
    assert.equal(first.reused, false)

    // Second build with identical inputs reuses cache
    const second = await buildSet(options, input, storePath, patchScope)
    assert.equal(second.reused, true)

    // Reuse key changes when weightsHash or minGames changes
    const k1 = await computeReuseKey({ input, options, scope: patchScope, patches: ['16.24'], frame: null as never, caveat: 'c', weightsHash: 'a' })
    const k2 = await computeReuseKey({ input, options, scope: patchScope, patches: ['16.24'], frame: null as never, caveat: 'c', weightsHash: 'b' })
    const k3 = await computeReuseKey({ input, options: { ...options, minGames: 51 }, scope: patchScope, patches: ['16.24'], frame: null as never, caveat: 'c', weightsHash: 'a' })
    assert.notEqual(k1, k2)
    assert.notEqual(k1, k3)

    // Tampering with a cached file (simulating corruption/partial cache) forces a clean rebuild
    const setsDir = join(cacheDir, 'sets')
    const idxJson = JSON.parse(await readFile(join(outputDir, 'EUW1/16.24/index.json'), 'utf8')) as { meta: { coverage: { distinctGames: number } } }
    assert.equal(idxJson.meta.coverage.distinctGames, 60)
    const entries = await readdir(setsDir)
    const keyDir = entries.find(e => !e.endsWith('.json'))!
    await rm(join(setsDir, keyDir, 'champions', 'blind-picks.json'))

    const third = await buildSet(options, input, storePath, patchScope)
    assert.equal(third.reused, false, 'partial/missing cached file must never be reused')

    // Tampering with a cached file's contents (SHA-256 mismatch) also forces a clean rebuild
    await writeFile(join(setsDir, keyDir, 'index.json'), '{"corrupt":true}\n', 'utf8')
    const fourth = await buildSet(options, input, storePath, patchScope)
    assert.equal(fourth.reused, false, 'corrupted cached file must never be reused')

    // A win and a loss that swap weights change the rates, so the saved set must not be reused
    const weigh = (order: Game[], totals = { totalGameVolume: 1000, totalPlayers: 500 }) => computePeriodWeights({
      games,
      population: {
        platform: 'EUW1', seedTarget26: Object.fromEntries(POSTSTRAT_STRATA.map((k, i) => [k, (i + 1) / 351])),
        medianTarget26: null, medianTargetReason: 'thin', limits: null, ...totals,
      } as unknown as LadderPopulation,
      rankSources: {
        sampleStratum: new Map(order.map((g, i) => [g.id, { stratum: ['IRON_IV', ...POSTSTRAT_STRATA.slice(1, -1), 'MASTER'][i % 26]!, regime: 'forward_stratified' }])),
        lobbyStratum: new Map(), forwardAppearances: new Map(), excludedActiveSeedAppearances: 0,
        transitionCounts: new Map(), transitionRowTotals: new Map(),
      },
      minStratumGames: 2,
    })
    const tierRows = async (dir: string) =>
      (JSON.parse(await readFile(join(dir, 'EUW1/16.24/index.json'), 'utf8')) as { tierRows: unknown }).tierRows
    const swapped = weigh([games[1]!, games[0]!, ...games.slice(2)])
    assert.equal((await buildSet(options, input, storePath, patchScope, weigh(games))).reused, false)
    assert.equal((await buildSet(options, input, storePath, patchScope, weigh(games))).reused, true)
    const beforeSwap = await tierRows(outputDir)
    assert.equal((await buildSet(options, input, storePath, patchScope, swapped)).reused, false)
    const fresh = { ...options, reuseCache: false, outputDir: join(work, 'fresh') }
    await buildSet(fresh, input, storePath, patchScope, swapped)
    assert.deepEqual(await tierRows(outputDir), await tierRows(fresh.outputDir))
    assert.notDeepEqual(await tierRows(outputDir), beforeSwap)

    // All regions weighs each region by these totals, so a change in either must reach the published index
    const published = async (dir: string) =>
      (JSON.parse(await readFile(join(dir, 'EUW1/16.24/index.json'), 'utf8')) as { meta: { weighting: { ladderGameVolume: number; ladderPlayers: number } } }).meta.weighting
    for (const totals of [{ totalGameVolume: 2000, totalPlayers: 500 }, { totalGameVolume: 2000, totalPlayers: 800 }]) {
      await buildSet(options, input, storePath, patchScope, weigh(games, totals))
      await buildSet(fresh, input, storePath, patchScope, weigh(games, totals))
      const warm = await published(outputDir)
      assert.deepEqual(warm, await published(fresh.outputDir))
      assert.deepEqual([warm.ladderGameVolume, warm.ladderPlayers], [totals.totalGameVolume, totals.totalPlayers])
      assert.equal((await buildSet(options, input, storePath, patchScope, weigh(games, totals))).reused, true)
    }
  } finally {
    await rm(work, { recursive: true, force: true })
  }
})

test('a finished patch keeps its ladder target while the ladder moves on', async t => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'champ-freeze-'))
  t.after(() => rm(cacheDir, { recursive: true, force: true }))
  const ladder = (totalPlayers: number) => ({ platform: 'NA1', totalPlayers, seedTarget26: { IRON: 1 / 3 } }) as unknown as LadderPopulation
  assert.equal(await freezeLadderPopulation(cacheDir, 'NA1', '16.9', null), null)
  await freezeLadderPopulation(cacheDir, 'NA1', '16.9', ladder(1000))
  assert.deepEqual(await freezeLadderPopulation(cacheDir, 'NA1', '16.9', ladder(2000)), ladder(1000))
  assert.deepEqual(await freezeLadderPopulation(cacheDir, 'NA1', '16.9', null), ladder(1000))
  assert.equal((await freezeLadderPopulation(cacheDir, 'NA1', '16.10', ladder(2000)))?.totalPlayers, 2000)

  // A missing estimate uses the last one for a week, and only for its own region.
  const now = Date.parse('2026-12-24T00:00:00Z')
  await latestLadderPopulation(cacheDir, 'NA1', ladder(3000), now)
  assert.deepEqual(await latestLadderPopulation(cacheDir, 'NA1', null, now + 6 * 86_400_000), ladder(3000))
  assert.equal(await latestLadderPopulation(cacheDir, 'NA1', null, now + 8 * 86_400_000), null)
  assert.equal(await latestLadderPopulation(cacheDir, 'KR', null, now), null)

  const start = Date.parse('2026-12-20T00:00:00Z')
  const games = (patch: string, count: number): Game[] => Array.from({ length: count }, (_, i) => ({ id: `${patch}_${i}`, design: 'rank-stratified', patch, start }))
  const periods = scopes([...games('16.9', 5), ...games('16.10', 5), ...games('16.11', 4)], start + 1)
  assert.deepEqual(['16.9', '16.10', '16.11'].map(patch => isFinishedPatch(patch, periods, 5)), [true, false, false])
})

test('a ladder target saved under an earlier weighting method is not reused', async t => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'champ-method-'))
  t.after(() => rm(cacheDir, { recursive: true, force: true }))
  const ladder = (totalPlayers: number) => ({ platform: 'NA1', totalPlayers }) as unknown as LadderPopulation
  // v3 counted a repeated lookup as a sixth ranked player and took ladder sizes from unfinished searches.
  const saved = JSON.stringify({ method: 'ladder-game-poststrat-v3', savedAt: new Date().toISOString(), population: ladder(1000) })
  await writeFile(join(cacheDir, 'ladder-final-NA1-16.9.json'), saved)
  await writeFile(join(cacheDir, 'ladder-latest-NA1.json'), saved)

  assert.equal(await latestLadderPopulation(cacheDir, 'NA1', null), null)
  assert.deepEqual(await freezeLadderPopulation(cacheDir, 'NA1', '16.9', ladder(2000)), ladder(2000))
  assert.deepEqual(await freezeLadderPopulation(cacheDir, 'NA1', '16.9', ladder(3000)), ladder(2000))
})

test('a game that one seed finds at two checks counts once, and another seed in it counts separately', async t => {
  const work = await mkdtemp(join(tmpdir(), 'champ-repeat-check-'))
  t.after(() => rm(work, { recursive: true, force: true }))
  await mkdir(join(work, 'samples'), { recursive: true })
  await mkdir(join(work, 'lobby-ranks'), { recursive: true })
  await writeFile(join(work, 'state.json'), JSON.stringify({ seeds: [] }))
  const found = (seedPuuid: string, rankPoll = 'poll-1') => ({ regime: 'forward_stratified', stratum: 'GOLD_IV', seedPuuid, rankPoll })
  const lines = (rows: object[]) => rows.map(row => JSON.stringify(row)).join('\n') + '\n'
  await writeFile(join(work, 'samples', '2026-12-20.jsonl'), lines([
    { kind: 'archive', matchId: 'M1', ...found('A'), alsoDiscoveredBy: [found('B')] },
    { kind: 'archive', matchId: 'M2', ...found('A') },
  ]))
  // The 25-hour check returns the whole window again, so it finds M1 a second time for both seeds.
  await writeFile(join(work, 'samples', '2026-12-21.jsonl'), lines([
    { kind: 'rediscovery', matchId: 'M1', ...found('A') },
    { kind: 'rediscovery', matchId: 'M1', ...found('B') },
    { kind: 'rediscovery', matchId: 'M1', ...found('C') },
    { kind: 'rediscovery', matchId: 'M1', ...found('A', 'poll-2') },
  ]))
  await writeFile(join(work, 'lobby-ranks', 'lobby.jsonl'), lines(Array.from({ length: 6 }, (_, i) =>
    ({ matchId: 'M1', puuid: `P${i}`, entry: { tier: 'GOLD', rank: 'III' } }))))

  const sources = await loadMatchRankSources(work)
  // M1 for A, B, C and A's second enrollment, plus M2 for A.
  assert.equal(sources.forwardAppearances.get('GOLD_IV'), 5)
  assert.equal(sources.transitionRowTotals.get('GOLD_IV'), 4)
  assert.equal(sources.transitionCounts.get('GOLD_IV')?.get('GOLD_III'), 4)
})

test('cache cleanup removes only cached sets that no recent run used', async t => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'champ-prune-'))
  t.after(() => rm(cacheDir, { recursive: true, force: true }))
  const sets = join(cacheDir, 'sets')
  const [old, recent] = ['a'.repeat(64), 'b'.repeat(64)]
  for (const key of [old, recent]) {
    await mkdir(join(sets, key), { recursive: true })
    await writeFile(join(sets, `${key}.manifest.json`), '{}')
  }
  await writeFile(join(sets, 'notes.txt'), 'keep')
  const now = Date.now()
  const past = new Date(now - 4 * 86_400_000)
  await utimes(join(sets, `${old}.manifest.json`), past, past)
  await utimes(join(sets, 'notes.txt'), past, past)
  assert.equal(await pruneCachedSets(cacheDir, now), 1)
  assert.deepEqual((await readdir(sets)).sort(), [recent, `${recent}.manifest.json`, 'notes.txt'])
  assert.equal(await pruneCachedSets(join(cacheDir, 'missing'), now), 0)
})
