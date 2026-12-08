import { compareCodeUnits } from '../../shared/codeUnitOrder.mjs'
import type {
  ChampionAnalysis, ChampionDataset, ChampionMatch, ChampionRole, DamageComposition, MatchupSpread,
  PairCell, PlayerHistory, PoolEvidence, ProfileSimilarity, Rate, Role, RoleInteraction,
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
  compareProfiles,
  countTable,
  createMatchTableBuilder,
  enemyProfiles,
  inferTable,
  matchupSpreads,
  PRIOR_SD_MAX,
  type CountedTable,
  type MatchTable,
  type TableInference,
} from './internal/inference.ts'

export type { MatchTable } from './internal/inference.ts'

const ROLES: Role[] = ['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY']
const ROLE_INDEX: Record<Role, number> = { TOP: 0, JUNGLE: 1, MIDDLE: 2, BOTTOM: 3, UTILITY: 4 }
const keyOf = (role: Role, championId: number) => `${role}:${championId}`

/** Canonical cells with fewer games do not inform the shrinkage prior. */
export const DEFAULT_PRIOR_MIN_GAMES = 5
export const SPREAD_MIN_CELLS = 3
export const SPREAD_MIN_COVERAGE = 0.5
export const SPREAD_REPLICATES = 400
export const SPREAD_SEED = 20_261_208

interface Count { wins: number; games: number }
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

function addCount<K>(map: Map<K, Count>, key: K, won: boolean) {
  let count = map.get(key)
  if (!count) {
    count = { wins: 0, games: 0 }
    map.set(key, count)
  }
  count.games++
  if (won) count.wins++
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
      shrunk95: inferred.posterior.interval,
      evidence: inferred.posterior.evidence,
    }])
  })
  return keyed.sort(([a], [b]) => compareCodeUnits(a, b)).map(([, cell]) => cell)
}

const isCanonicalCell = (cell: PairCell) =>
  ROLE_INDEX[cell.focalRole] < ROLE_INDEX[cell.otherRole]
  || (cell.focalRole === cell.otherRole && cell.focalChampionId < cell.otherChampionId)

function similarities(champions: ChampionRole[], counted: CountedTable, inference: TableInference, minGames: number): ProfileSimilarity[] {
  const profiles = enemyProfiles(counted, inference, minGames)
  const rowIndex = new Map(counted.rows.map((row, index) => [keyOf(row.role, row.championId), index]))
  const profileOf = (c: ChampionRole) => profiles.get(rowIndex.get(keyOf(c.role, c.championId)) ?? -1)

  const byRole = new Map<Role, ChampionRole[]>()
  for (const c of champions) {
    let list = byRole.get(c.role)
    if (!list) {
      list = []
      byRole.set(c.role, list)
    }
    list.push(c)
  }

  const rows: ProfileSimilarity[] = []
  for (const list of byRole.values()) {
    for (let i = 0; i < list.length; i++) {
      const a = list[i]!
      for (let j = i + 1; j < list.length; j++) {
        const b = list[j]!
        const comparison = compareProfiles(profileOf(a), profileOf(b))
        rows.push({
          role: a.role,
          championA: a.championId,
          championB: b.championId,
          commonOpponentDimensions: comparison.commonOpponents,
          associationRmse: comparison.rmse,
          centeredCorrelation: comparison.correlation,
          noiseCorrectedMsd: comparison.noiseCorrectedMsd,
          noiseCorrectedMsdUpper95: comparison.msdUpper95,
        })
      }
    }
  }
  return rows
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
  includeProfileSimilarity?: boolean
  /** The lane-spread bootstrap is the slowest step; validation runs can skip it. */
  includeMatchupSpread?: boolean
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
  const durations = new Map<string, Count>()
  const damageCounts = new Map<string, DamageCount>()
  const enemyRoleGames = new Int32Array(25)
  const allyRoleGames = new Int32Array(25)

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

    // Determine matching duration window once per match
    let matchedWindowLabel: string | null = null
    for (const window of analysis.durationWindows) {
      if (match.durationSeconds >= window.minSeconds && (window.maxSeconds === null || match.durationSeconds < window.maxSeconds)) {
        matchedWindowLabel = window.label
        break
      }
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
        if (matchedWindowLabel !== null) {
          addCount(durations, `${keyOf(p.role, p.championId)}\0${matchedWindowLabel}`, p.won)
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

    const matchupSpread: MatchupSpread[] = (options?.includeMatchupSpread ?? true)
      ? matchupSpreads(counted, inference, {
          minCellGames: analysis.minCellGames,
          minCells: SPREAD_MIN_CELLS,
          minCoverage: SPREAD_MIN_COVERAGE,
          replicates: SPREAD_REPLICATES,
          seed: SPREAD_SEED,
        }).map(({ focal, ...rest }) => ({ role: counted.rows[focal]!.role, championId: counted.rows[focal]!.championId, ...rest }))
          .sort((a, b) => compareCodeUnits(keyOf(a.role, a.championId), keyOf(b.role, b.championId)) || ROLE_INDEX[a.otherRole] - ROLE_INDEX[b.otherRole])
      : []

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
    const includeSimilarity = options?.includeProfileSimilarity ?? true

    return {
      version: 1,
      source: header.source,
      scope: header.scope,
      window: header.window,
      methods: {
        version: 'rift-delta-champions-2',
        eligibility: 'Normalized records include every supplied match. Document remake and early-ending selection in source.selectionDescription. The local Riot adapter requires modern timestamps and explicit early-surrender flags, and refuses flagged matches.',
        unit: 'Each champion-role and directional pair cell counts distinct games. Cells and participants share games and are not independent replicates. A reverse cell is the same evidence: enemy rates complement, ally rates repeat.',
        intervals: 'Wilson 95% intervals at the effective sample size n / design effect. The champion-role design effect is the larger of the cluster-robust (CR1, by opaque player key) and the pooled intra-player-correlation (Kish) values, and at least 1. Cells use the Kish value for both players. Records without player keys count as single-game players.',
        baseline: 'Odds combination of Jeffreys-smoothed marginal rates p=(wins+0.5)/(games+1). Enemy odds divide, ally odds multiply. Fitted on this same sample.',
        association: 'Observed win rate minus odds baseline. Empirical baseline-adjusted association, NOT calibrated or causal prediction. The raw value includes sampling noise; rank by the shrunken value.',
        shrinkage: `Hierarchical normal model, one per relation and unordered role pair; each unordered champion pair counts once. The association d has sampling variance v = e(1-e)/n × design effect. The baseline is fitted on the same games, and the cell's games make up the share h = n/n_focal + n/n_other of its two marginal rows, so the residual variance is (1-h)·v. True associations are N(0, τ²). τ has a uniform prior on 0-${Math.round(PRIOR_SD_MAX * 100)} pp, and its grid posterior comes from pairs with ≥${priorMinGames} games. Each cell's posterior averages N(B·d, B·V), with V = (1-h)·v and B = τ²/(τ²+V), over that τ posterior, so uncertainty about τ widens the intervals. "Clear" means the central 95% posterior interval excludes zero.`,
        clustering: 'Repeated players: a keyed hash of the provider account groups games locally and is never emitted. The pooled intra-player correlation ρ uses a moment estimator across champion-role rows.',
        matchupSpread: `Blind-pick estimand: the game-weighted SD of true enemy-matchup associations against one enemy role. The opponents are those this champion faced, weighted by games, so counter-picks count at their observed rate. Only opponents with ≥${analysis.minCellGames} games count. The estimate subtracts design-effect-inflated binomial noise from the observed weighted variance. A bootstrap over this champion's players (${SPREAD_REPLICATES} replicates) gives the 95% interval. Its percentiles of the variance are shifted down by the bootstrap mean minus the point estimate, because each replicate adds the sampling noise once more; the bounds are then square-rooted and floored at zero. Unresolved below ${SPREAD_MIN_CELLS} opponents or ${Math.round(SPREAD_MIN_COVERAGE * 100)}% game coverage.`,
        minCellGames: analysis.minCellGames,
        priorMinGames,
        concentrationThreshold: analysis.concentrationThreshold,
        durationWindows: analysis.durationWindows,
      },
      coverage: { ...coverage, distinctPlayerKeys: table.players },
      playerCorrelation: inference.playerCorrelation,
      championRoles,
      enemyMatchups,
      allySynergies,
      roleInteractions,
      matchupSpread,
      profileSimilarity: includeSimilarity ? similarities(championRoles, counted, inference, analysis.minCellGames) : [],
      damageComposition,
      durationResults: championRoles.flatMap(c => analysis.durationWindows.map(w => {
        const count = durations.get(`${keyOf(c.role, c.championId)}\0${w.label}`)
        return {
          role: c.role,
          championId: c.championId,
          window: w.label,
          minSeconds: w.minSeconds,
          maxSeconds: w.maxSeconds,
          ...rate(count?.wins ?? 0, count?.games ?? 0),
        }
      })),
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
