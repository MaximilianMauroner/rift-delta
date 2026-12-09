import { compareCodeUnits } from '../../shared/codeUnitOrder.mjs'
import type {
  ChampionAnalysis, ChampionDataset, ChampionMatch, ChampionPresence, ChampionRole, DamageComposition, DurationResult,
  MatchupSpread, MatchupSpreadGroup, PairCell, PlayerHistory, PoolEvidence, Rate, Role, RoleInteraction, SpreadEstimate,
} from './types.ts'
import {
  parseMatchRecord,
  sameScope,
  validateAnalysisOptions,
  validateDataset,
  validateHeader,
  validateMatchInvariants,
  type ChampionDatasetHeader,
} from './internal/validate.ts'
import { rate } from './internal/statistics.ts'
import { exposureConcentration } from './internal/preparation.ts'
import {
  countTable,
  createMatchTableBuilder,
  inferTable,
  PRIOR_SD_MAX,
  type CountedTable,
  type MatchTable,
  type TableInference,
} from './internal/inference.ts'
import { matchupSpreads, SPREAD_MIN_CELLS, SPREAD_MIN_COVERAGE, type SpreadEstimate as FittedSpread } from './internal/spread.ts'
import { differenceInterval, durationContrasts, durationVerdicts, DURATION_FDR } from './internal/duration.ts'

export type { MatchTable } from './internal/inference.ts'

const ROLES: Role[] = ['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY']
const ROLE_INDEX: Record<Role, number> = { TOP: 0, JUNGLE: 1, MIDDLE: 2, BOTTOM: 3, UTILITY: 4 }
const keyOf = (role: Role, championId: number) => `${role}:${championId}`

/** Canonical cells with fewer games do not inform the shrinkage prior. */
export const DEFAULT_PRIOR_MIN_GAMES = 5

interface DamageCount {
  role: Role | null
  championId: number
  games: number
  observed: number
  physical: number
  magic: number
  true: number
  shareGames: number
  physicalShareSum: number
  magicShareSum: number
  trueShareSum: number
}
interface PlayerMatchEntry {
  startedAt: string
  championId: number
  won: boolean
  durationSeconds: number
}

function buildPairCells(counted: CountedTable, inference: TableInference, relation: 'enemy' | 'ally'): PairCell[] {
  const rows = counted.rows
  const keyed: Array<[string, PairCell]> = []
  counted.cells.forEach((cell, index) => {
    if (cell.relation !== relation) return
    const focal = rows[cell.focal]!
    const other = rows[cell.other]!
    const inferred = inference.cells[index]!
    const effectiveGames = cell.games / inferred.designEffect
    const observed = rate(cell.wins, cell.games)
    keyed.push([`${keyOf(focal.role, focal.championId)}|${keyOf(other.role, other.championId)}`, {
      focalRole: focal.role, focalChampionId: focal.championId,
      otherRole: other.role, otherChampionId: other.championId,
      ...observed,
      wilson95: rate(cell.wins, cell.games, effectiveGames).wilson95,
      expectedProbability: inferred.expectedProbability,
      association: inferred.association,
      designEffect: inferred.designEffect,
      samplingSd: Math.sqrt(inferred.samplingVariance),
      shrunkAssociation: inferred.posterior.mean,
      dataWeight: inferred.posterior.dataWeight,
      shrunk95: inferred.posterior.interval,
      evidence: inferred.posterior.evidence,
    }])
  })
  return keyed.sort(([a], [b]) => compareCodeUnits(a, b)).map(([, cell]) => cell)
}

const isCanonicalCell = (cell: PairCell) =>
  ROLE_INDEX[cell.focalRole] < ROLE_INDEX[cell.otherRole]
  || (cell.focalRole === cell.otherRole && cell.focalChampionId < cell.otherChampionId)

function spreadEstimate(fitted: FittedSpread | null): SpreadEstimate | null {
  if (!fitted) return null
  return { spread: fitted.posterior.mean, spread95: fitted.posterior.interval, rawVariance: fitted.rawVariance, dataWeight: fitted.posterior.dataWeight }
}

/** Spearman rank correlation with average ranks for ties; null below three pairs. */
function spearman(a: readonly number[], b: readonly number[]): number | null {
  if (a.length < 3) return null
  const ranks = (values: readonly number[]) => {
    const order = values.map((v, i) => [v, i] as const).sort((x, y) => x[0] - y[0])
    const out = new Array<number>(values.length)
    for (let k = 0; k < order.length;) {
      let end = k
      while (end + 1 < order.length && order[end + 1]![0] === order[k]![0]) end++
      for (let j = k; j <= end; j++) out[order[j]![1]] = (k + end) / 2
      k = end + 1
    }
    return out
  }
  const ra = ranks(a)
  const rb = ranks(b)
  const mean = (a.length - 1) / 2
  let sab = 0
  let saa = 0
  let sbb = 0
  for (let i = 0; i < a.length; i++) {
    sab += (ra[i]! - mean) * (rb[i]! - mean)
    saa += (ra[i]! - mean) ** 2
    sbb += (rb[i]! - mean) ** 2
  }
  return saa > 0 && sbb > 0 ? sab / Math.sqrt(saa * sbb) : null
}

function buildPoolEvidence(
  analysis: ChampionDataset['analysis'],
  distinctGamesWithPool: number,
  champions: Map<string, ChampionRole>,
  enemies: PairCell[],
): PoolEvidence | null {
  const pool = analysis.pool
  if (!pool) return null
  const evidence = poolOpponentEvidence(pool, analysis.minCellGames, (role, championId) => champions.get(keyOf(role, championId)), enemies)
  return { ...evidence, distinctGamesWithPool }
}

/**
 * Pool evidence from enemy matchup cells: the requested champions' rates and, for each
 * opponent met by any champion in the pool role, how many pool champions reach minCellGames.
 * Published aggregates call this with their stored cells.
 */
export function poolOpponentEvidence(
  pool: { role: Role; championIds: number[] },
  minCellGames: number,
  championRate: (role: Role, championId: number) => Pick<Rate, 'wins' | 'distinctGames'> | undefined,
  enemies: ReadonlyArray<Pick<PairCell, 'focalRole' | 'focalChampionId' | 'otherRole' | 'otherChampionId' | 'distinctGames'>>,
): Omit<PoolEvidence, 'distinctGamesWithPool'> {
  const poolIds = new Set(pool.championIds)
  const requested = pool.championIds.map(championId => {
    const evidence = championRate(pool.role, championId)
    return {
      championId,
      status: evidence ? 'observed' as const : 'unavailable' as const,
      evidence: evidence ? rate(evidence.wins, evidence.distinctGames) : rate(0, 0),
    }
  })
  const dimensions = new Map<string, { opponentRole: Role; opponentChampionId: number; champions: Set<number> }>()
  for (const cell of enemies) {
    if (cell.focalRole !== pool.role) continue
    const key = keyOf(cell.otherRole, cell.otherChampionId)
    let dimension = dimensions.get(key)
    if (!dimension) {
      dimension = { opponentRole: cell.otherRole, opponentChampionId: cell.otherChampionId, champions: new Set<number>() }
      dimensions.set(key, dimension)
    }
    if (poolIds.has(cell.focalChampionId) && cell.distinctGames >= minCellGames) {
      dimension.champions.add(cell.focalChampionId)
    }
  }
  return {
    role: pool.role,
    requestedChampions: requested,
    observedRequestedChampions: requested.filter(c => c.status === 'observed').length,
    requestedChampionCount: requested.length,
    opponentCoverage: [...dimensions].sort(([a], [b]) => compareCodeUnits(a, b)).map(([, d]) => ({
      opponentRole: d.opponentRole,
      opponentChampionId: d.opponentChampionId,
      supportedPoolChampions: d.champions.size,
      requestedPoolChampions: requested.length,
    })),
  }
}

function buildPlayerHistory(
  analysis: ChampionDataset['analysis'],
  entries: PlayerMatchEntry[],
): PlayerHistory | null {
  const query = analysis.player
  if (!query) return null
  const matches = [...entries].sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt) || a.championId - b.championId || compareCodeUnits(a.startedAt, b.startedAt))
  const counts = new Map<number, { wins: number; games: number }>()
  for (const match of matches) {
    let count = counts.get(match.championId)
    if (!count) {
      count = { wins: 0, games: 0 }
      counts.set(match.championId, count)
    }
    count.games++
    if (match.won) count.wins++
  }
  const championResults = [...counts].sort(([a], [b]) => a - b).map(([championId, count]) => ({
    role: query.role, championId, appearances: count.games, ...rate(count.wins, count.games),
  }))
  return {
    role: query.role,
    status: matches.length ? 'observed' : 'unavailable',
    ...rate(matches.filter(m => m.won).length, matches.length),
    championResults,
    concentration: exposureConcentration(championResults, query.role, analysis.concentrationThreshold),
    matches,
  }
}

export interface FinalizeOptions {
  priorMinGames?: number
}

export interface ChampionAnalysisAccumulator {
  addMatch: (match: ChampionMatch, options?: { skipSchemaParse?: boolean }) => void
  finalize: (header: Omit<ChampionDatasetHeader, 'analysis'>, options?: FinalizeOptions) => ChampionAnalysis
  /** Snapshot of the encoded matches for validation runs. Player keys become opaque indices. */
  table: () => MatchTable
}

/**
 * Streaming match-by-match accumulator for champion analysis.
 * Keeps memory bounded by a compact participant table rather than match objects.
 */
export function createChampionAccumulator(analysisInput: ChampionDataset['analysis']): ChampionAnalysisAccumulator {
  const analysis = validateAnalysisOptions(analysisInput)
  const seenMatchIds = new Set<string>()
  const tableBuilder = createMatchTableBuilder()
  const damageCounts = new Map<string, DamageCount>()
  const enemyRoleGames = new Int32Array(25)
  const allyRoleGames = new Int32Array(25)
  const pickedGames = new Map<number, number>()
  const bannedGames = new Map<number, number>()
  const presentGames = new Map<number, number>()
  const bump = (map: Map<number, number>, id: number) => map.set(id, (map.get(id) ?? 0) + 1)

  const poolSet = analysis.pool ? new Set(analysis.pool.championIds) : null
  let distinctGamesWithPool = 0
  const playerEntries: PlayerMatchEntry[] = []

  const coverage = {
    distinctGames: 0,
    participants: 0,
    knownRoleParticipants: 0,
    unknownRoleParticipants: 0,
    gamesWithAllRoles: 0,
    participantsWithOpaquePlayerKey: 0,
    distinctPlayerKeys: 0,
    participantsWithDamage: 0,
    gamesWithBans: 0,
  }

  let firstScope: ChampionMatch['scope'] | null = null
  let minStartMs = Number.POSITIVE_INFINITY
  let maxStartMs = Number.NEGATIVE_INFINITY
  let maxEndMs = Number.NEGATIVE_INFINITY

  function addMatch(rawMatch: ChampionMatch, options?: { skipSchemaParse?: boolean }) {
    const match = options?.skipSchemaParse ? rawMatch : parseMatchRecord(rawMatch)
    if (firstScope === null) {
      firstScope = match.scope
    } else if (!sameScope(firstScope, match.scope)) {
      throw new Error(`Mixed cohort in ${match.matchId}`)
    }
    validateMatchInvariants(match, seenMatchIds)
    tableBuilder.add(match)

    const startMs = Date.parse(match.startedAt)
    const endMs = startMs + match.durationSeconds * 1000
    if (startMs < minStartMs) minStartMs = startMs
    if (startMs > maxStartMs) maxStartMs = startMs
    if (endMs > maxEndMs) maxEndMs = endMs

    coverage.distinctGames++
    coverage.participants += match.participants.length

    let allRolesKnown = true
    let hasPoolChampion = false
    let blueMask = 0
    let redMask = 0

    for (const p of match.participants) bump(pickedGames, p.championId)
    if (match.bans) {
      coverage.gamesWithBans++
      for (const id of match.bans) bump(bannedGames, id)
      for (const id of new Set([...match.bans, ...match.participants.map(p => p.championId)])) bump(presentGames, id)
    }

    for (const p of match.participants) {
      if (p.role !== null) {
        coverage.knownRoleParticipants++
        const bit = 1 << ROLE_INDEX[p.role]
        if (p.teamId === 100) blueMask |= bit
        else redMask |= bit
        if (poolSet && p.role === analysis.pool!.role && poolSet.has(p.championId)) {
          hasPoolChampion = true
        }
        if (analysis.player && p.playerKey === analysis.player.playerKey && p.role === analysis.player.role) {
          playerEntries.push({
            startedAt: match.startedAt,
            championId: p.championId,
            won: p.won,
            durationSeconds: match.durationSeconds,
          })
        }
      } else {
        coverage.unknownRoleParticipants++
        allRolesKnown = false
      }

      if (p.playerKey !== undefined) coverage.participantsWithOpaquePlayerKey++
      if (p.finalDamage !== undefined) coverage.participantsWithDamage++

      const dmgKey = `${p.role}:${p.championId}`
      let dmg = damageCounts.get(dmgKey)
      if (!dmg) {
        dmg = {
          role: p.role, championId: p.championId, games: 0, observed: 0, physical: 0, magic: 0, true: 0,
          shareGames: 0, physicalShareSum: 0, magicShareSum: 0, trueShareSum: 0,
        }
        damageCounts.set(dmgKey, dmg)
      }
      dmg.games++
      if (p.finalDamage) {
        dmg.observed++
        dmg.physical += p.finalDamage.physical
        dmg.magic += p.finalDamage.magic
        dmg.true += p.finalDamage.true
        const total = p.finalDamage.physical + p.finalDamage.magic + p.finalDamage.true
        if (total > 0) {
          dmg.shareGames++
          dmg.physicalShareSum += p.finalDamage.physical / total
          dmg.magicShareSum += p.finalDamage.magic / total
          dmg.trueShareSum += p.finalDamage.true / total
        }
      }
    }

    if (allRolesKnown) coverage.gamesWithAllRoles++
    if (hasPoolChampion) distinctGamesWithPool++

    // Role interaction distinct-game counts (deduplicated per match via 5-bit team role masks)
    for (let f = 0; f < 5; f++) {
      const fBit = 1 << f
      const blueHasF = (blueMask & fBit) !== 0
      const redHasF = (redMask & fBit) !== 0
      if (!blueHasF && !redHasF) continue
      for (let o = 0; o < 5; o++) {
        const oBit = 1 << o
        const idx = f * 5 + o
        if (f !== o && ((blueHasF && (blueMask & oBit) !== 0) || (redHasF && (redMask & oBit) !== 0))) {
          allyRoleGames[idx]!++
        }
        if ((blueHasF && (redMask & oBit) !== 0) || (redHasF && (blueMask & oBit) !== 0)) {
          enemyRoleGames[idx]!++
        }
      }
    }
  }

  function finalize(headerInput: Omit<ChampionDatasetHeader, 'analysis'>, options?: FinalizeOptions): ChampionAnalysis {
    const header = validateHeader({ ...headerInput, analysis })
    const startMs = Date.parse(header.window.start)
    const endMs = Date.parse(header.window.end)
    const collectedMs = Date.parse(header.source.collectedAt)

    if (firstScope !== null && !sameScope(header.scope, firstScope)) {
      throw new Error('Mixed cohort in dataset')
    }
    if (coverage.distinctGames > 0) {
      if (minStartMs < startMs || maxStartMs >= endMs) {
        throw new Error('Match outside the start-inclusive, end-exclusive window')
      }
      if (maxEndMs > collectedMs) {
        throw new Error('Match ends after collection')
      }
    }

    const priorMinGames = options?.priorMinGames ?? DEFAULT_PRIOR_MIN_GAMES
    const table = tableBuilder.finish()
    const counted = countTable(table)
    const inference = inferTable(counted, { priorMinGames, intervalMinGames: analysis.minCellGames })

    const keyedRoles = counted.rows.map((row, index): [string, ChampionRole] => {
      const clustered = inference.rows[index]!
      return [keyOf(row.role, row.championId), {
        role: row.role,
        championId: row.championId,
        appearances: row.games,
        ...rate(row.wins, row.games, clustered.effectiveGames),
        naiveWilson95: clustered.naiveWilson95,
        designEffect: clustered.designEffect,
        effectiveGames: clustered.effectiveGames,
      }]
    }).sort(([a], [b]) => compareCodeUnits(a, b))
    const champions = new Map(keyedRoles)
    const championRoles = [...champions.values()]
    const enemyMatchups = buildPairCells(counted, inference, 'enemy')
    const allySynergies = buildPairCells(counted, inference, 'ally')
    const relationTables = [
      { relation: 'enemy' as const, cells: enemyMatchups, roleGames: enemyRoleGames },
      { relation: 'ally' as const, cells: allySynergies, roleGames: allyRoleGames },
    ]

    const roleInteractions: RoleInteraction[] = relationTables.flatMap(({ relation, cells, roleGames }) => {
      const canonical = cells.filter(isCanonicalCell)
      return inference.groups.filter(g => g.relation === relation).flatMap(group => {
        const selected = canonical.filter(c => c.focalRole === group.roleA && c.otherRole === group.roleB)
        if (!selected.length) return []
        const supported = selected.filter(c => c.distinctGames >= analysis.minCellGames)
        const weight = supported.reduce((sum, c) => sum + c.distinctGames, 0)
        return [{
          relation,
          focalRole: group.roleA,
          otherRole: group.roleB,
          distinctGames: roleGames[ROLE_INDEX[group.roleA] * 5 + ROLE_INDEX[group.roleB]]!,
          cells: selected.length,
          supportedCells: supported.length,
          meanAbsoluteAssociation: weight ? supported.reduce((sum, c) => sum + Math.abs(c.association) * c.distinctGames, 0) / weight : null,
          priorSd: group.priorSd,
          priorSdUpper95: group.priorSdUpper95,
          estimationCells: group.estimationCells,
        }]
      })
    })

    const spreadFit = matchupSpreads(counted, inference, {
      minCellGames: analysis.minCellGames,
      minCells: SPREAD_MIN_CELLS,
      minCoverage: SPREAD_MIN_COVERAGE,
    })
    const matchupSpread: MatchupSpread[] = spreadFit.spreads
      .map(({ focal, faced, meta, ...rest }) => ({
        role: counted.rows[focal]!.role,
        championId: counted.rows[focal]!.championId,
        ...rest,
        faced: spreadEstimate(faced),
        meta: spreadEstimate(meta),
      }))
      .sort((a, b) => compareCodeUnits(keyOf(a.role, a.championId), keyOf(b.role, b.championId)) || ROLE_INDEX[a.otherRole] - ROLE_INDEX[b.otherRole])
    const matchupSpreadGroups: MatchupSpreadGroup[] = []
    for (const role of ROLES) {
      for (const otherRole of ROLES) {
        const faced = spreadFit.groups.find(g => g.role === role && g.otherRole === otherRole && g.weighting === 'faced')
        const meta = spreadFit.groups.find(g => g.role === role && g.otherRole === otherRole && g.weighting === 'meta')
        if (!faced || !meta) continue
        const members = matchupSpread.filter(s => s.role === role && s.otherRole === otherRole && s.faced && s.meta)
        matchupSpreadGroups.push({
          role,
          otherRole,
          champions: faced.champions,
          faced: { typical: faced.typical, typical95: faced.typical95 },
          meta: { typical: meta.typical, typical95: meta.typical95 },
          rankCorrelation: spearman(members.map(s => s.faced!.spread), members.map(s => s.meta!.spread)),
        })
      }
    }

    const contrasts = durationContrasts(table, analysis.durationWindows, inference.playerCorrelation)
    const { qValues, verdicts } = durationVerdicts(contrasts, analysis.minCellGames)
    const durationByKey = new Map<string, DurationResult>()
    contrasts.forEach((c, i) => {
      const window = analysis.durationWindows[c.window]!
      durationByKey.set(`${keyOf(c.role, c.championId)}\0${c.window}`, {
        role: c.role,
        championId: c.championId,
        window: window.label,
        minSeconds: window.minSeconds,
        maxSeconds: window.maxSeconds,
        ...rate(c.bucket.wins, c.bucket.games, c.bucket.effectiveGames),
        designEffect: c.bucket.designEffect,
        overallWinRate: c.overallWins / c.overallGames,
        difference: c.difference,
        difference95: differenceInterval(c),
        pValue: c.pValue,
        qValue: qValues[i]!,
        verdict: verdicts[i]!,
      })
    })
    // durationContrasts covers every champion-role of the table in every window.
    const durationResults = championRoles.flatMap(c => analysis.durationWindows.map((_, index) => durationByKey.get(`${keyOf(c.role, c.championId)}\0${index}`)!))

    const championPresence: ChampionPresence[] = [...new Set([...pickedGames.keys(), ...bannedGames.keys()])].sort((a, b) => a - b).map(championId => ({
      championId,
      pickedGames: pickedGames.get(championId) ?? 0,
      bannedGames: coverage.gamesWithBans ? bannedGames.get(championId) ?? 0 : null,
      presence: coverage.gamesWithBans ? (presentGames.get(championId) ?? 0) / coverage.gamesWithBans : null,
    }))

    const damageComposition: DamageComposition[] = [...damageCounts]
      .sort(([a], [b]) => compareCodeUnits(a, b))
      .map(([, c]) => {
        const total = c.physical + c.magic + c.true
        return {
          role: c.role,
          championId: c.championId,
          distinctGames: c.games,
          observedDamageGames: c.observed,
          missingDamageGames: c.games - c.observed,
          physicalShare: total > 0 ? c.physical / total : null,
          magicShare: total > 0 ? c.magic / total : null,
          trueShare: total > 0 ? c.true / total : null,
          meanGameShares: c.shareGames > 0
            ? { physical: c.physicalShareSum / c.shareGames, magic: c.magicShareSum / c.shareGames, true: c.trueShareSum / c.shareGames }
            : null,
          shareGames: c.shareGames,
        }
      })

    const scenario = analysis.counterAvailability
    const redShare = `${(inference.side.redWinShare * 100).toFixed(1)}%`

    return {
      version: 1,
      source: header.source,
      scope: header.scope,
      window: header.window,
      methods: {
        version: 'rift-delta-champions-4',
        eligibility: 'Normalized records include every supplied match. Document remake and early-ending selection in source.selectionDescription. The local Riot adapter requires modern timestamps and explicit early-surrender flags, and refuses flagged matches.',
        unit: 'Each champion-role and directional pair cell counts distinct games. Cells and participants share games and are not independent replicates. A reverse cell is the same evidence: enemy rates complement, ally rates repeat.',
        intervals: 'Wilson 95% intervals at the effective sample size n / design effect. The champion-role design effect is the larger of the cluster-robust (CR1, by opaque player key) and the pooled intra-player-correlation (Kish) values, and at least 1. Cells use the Kish value for both players. Records without player keys count as single-game players.',
        baseline: `Odds combination of Jeffreys-smoothed marginal rates p=(wins+0.5)/(games+1), with a map-side term. The red side won ${redShare} of games. Each champion gets a side-neutral log-odds strength from its own record and red-side share. A pair's expected rate mixes its red-side and blue-side games at the pair's own split, with the red-side log-odds added or subtracted. Enemy strengths subtract, ally strengths add. Fitted on this same sample.`,
        association: 'Observed win rate minus odds baseline. Empirical baseline-adjusted association, NOT calibrated or causal prediction. The raw value includes sampling noise; rank by the shrunken value.',
        shrinkage: `Hierarchical normal model, one per relation and unordered role pair; each unordered champion pair counts once. The association d has sampling variance v = e(1-e)/n × design effect. The baseline is fitted on the same games, and the cell's games make up the share h = n/n_focal + n/n_other of its two marginal rows, so the residual variance is (1-h)·v. True associations are N(0, τ²). τ has a uniform prior on 0-${Math.round(PRIOR_SD_MAX * 100)} pp, and its grid posterior comes from pairs with ≥${priorMinGames} games. Each cell's posterior averages N(B·d, B·V), with V = (1-h)·v and B = τ²/(τ²+V), over that τ posterior, so uncertainty about τ widens the intervals. "Clear" means the central 95% posterior interval excludes zero.`,
        clustering: 'Repeated players: a keyed hash of the provider account groups games locally and is never emitted. The pooled intra-player correlation ρ uses a moment estimator across champion-role rows.',
        matchupSpread: `Blind-pick risk is the spread (SD) of true lane-matchup results over the opponents this champion met at least ${analysis.minCellGames} times. The page weighs each opponent by how often this champion met it (the faced mix, so counter-picks count at their real rate); the meta mix, which weighs each opponent by its pick count, is shown next to it. For each champion, Q − N removes sampling noise from the weighted variance Q of the cell results. N adds up each cell's binomial variance × player design effect × (1 − its share of the opponent's games). Across the champions of one role, true spreads follow a gamma distribution fitted from all of them. Each champion's spread is shrunk toward that distribution, and its 95% interval is the central posterior interval (2.5% to 97.5%). Rank by the shrunken estimate. Unresolved below ${SPREAD_MIN_CELLS} opponents or ${Math.round(SPREAD_MIN_COVERAGE * 100)}% game coverage.`,
        duration: `Win rate by completed game length (minimum inclusive, maximum exclusive), with 95% intervals widened for repeated players. Each bucket is compared with the champion's own win rate over all its games, using a player-clustered test. Benjamini-Hochberg control holds the expected share of false verdicts at ${Math.round(DURATION_FDR * 100)}% over all ${contrasts.length.toLocaleString('en-US')} published buckets; only buckets that pass and have at least ${analysis.minCellGames} games get a verdict.`,
        presence: coverage.gamesWithBans
          ? `Pick rate is the share of games where the champion was picked in any role. Ban rate is the share where either team banned it. Presence is the share where it was picked or banned, over the ${coverage.gamesWithBans.toLocaleString('en-US')} games with ban lists.`
          : 'Presence is the share of games where the champion was picked in any role. The records carry no ban lists.',
        minCellGames: analysis.minCellGames,
        priorMinGames,
        concentrationThreshold: analysis.concentrationThreshold,
        durationWindows: analysis.durationWindows,
      },
      coverage: { ...coverage, distinctPlayerKeys: table.players },
      playerCorrelation: inference.playerCorrelation,
      side: inference.side,
      lanePriorSd: inference.groups
        .filter(group => group.relation === 'enemy' && group.roleA === group.roleB)
        .map(group => ({ role: group.roleA, tau: Array.from(group.posterior.tau), weight: Array.from(group.posterior.weight) })),
      championRoles,
      enemyMatchups,
      allySynergies,
      roleInteractions,
      matchupSpread,
      matchupSpreadGroups,
      championPresence,
      damageComposition,
      durationResults,
      concentration: ROLES.map(role => exposureConcentration(championRoles, role, analysis.concentrationThreshold)),
      poolEvidence: buildPoolEvidence(analysis, distinctGamesWithPool, champions, enemyMatchups),
      privatePlayerHistory: buildPlayerHistory(analysis, playerEntries),
      counterAvailability: scenario ? { ...scenario, probability: scenario.k === 0 ? 0 : -Math.expm1(scenario.k * Math.log1p(-scenario.q)), label: 'Hypothetical independent availability. NOT measured actual counterpick chance.' } : null,
      unavailableCapabilities: [
        { capability: 'Timeline and scaling', reason: 'Final-duration results describe selected completed games. They do not measure power growth or controlled combat.', requiredFields: ['timestampSeconds', 'all ten participants at each timestamp', 'level', 'gold', 'inventory', 'health', 'position', 'alive state', 'game state and sampling policy'] },
        { capability: 'Objective effects', reason: 'No objective event or pre-event state. Descriptive association cannot identify a causal effect.', requiredFields: ['objective event type and time', 'teamId', 'complete pre-event state', 'treatment definition', 'confounder and identification plan'] },
        { capability: 'Historical rank', reason: 'Scope labels are caller declarations. No historical rank reconstruction or rank equivalence.', requiredFields: ['contemporaneous rank snapshot time', 'queueId', 'platform', 'tier', 'division', 'LP', 'selection and linkage provenance'] },
        { capability: 'Build simulation', reason: 'Final damage totals cannot reconstruct builds or combat. No new combat simulator.', requiredFields: ['ruleset and patch', 'champion level and skill ranks', 'item inventory', 'runes', 'target state', 'combat scenario for the existing DPS engine'] },
        ...(!analysis.player ? [{ capability: 'Player histories', reason: 'No private player request. Supply analysis.player and stable opaque keys in authorized records to enable local history. Keys are never emitted.', requiredFields: ['analysis.player with role and playerKey', 'stable opaque participant playerKey', 'authorized private history selection'] }] : []),
      ],
    }
  }

  return { addMatch, finalize, table: () => tableBuilder.finish() }
}

export function analyzeChampions(input: unknown): ChampionAnalysis {
  const data = validateDataset(input)
  const accumulator = createChampionAccumulator(data.analysis)
  for (const match of data.matches) {
    accumulator.addMatch(match, { skipSchemaParse: true })
  }
  return accumulator.finalize({
    version: data.version,
    source: data.source,
    scope: data.scope,
    window: data.window,
  })
}
