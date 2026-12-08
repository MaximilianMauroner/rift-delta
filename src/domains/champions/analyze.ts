import { compareCodeUnits } from '../../shared/codeUnitOrder.mjs'
import type {
  ChampionAnalysis, ChampionDataset, ChampionMatch, ChampionRole, DamageComposition,
  PairCell, Participant, PlayerHistory, PoolEvidence, ProfileSimilarity, Rate, Role, RoleInteraction,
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
import { expectedProbability, rate, spread } from './internal/statistics.ts'
import { exposureConcentration } from './internal/preparation.ts'
import { withinRoleVariability } from './internal/variability.ts'

const ROLES: Role[] = ['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY']
const ROLE_INDEX: Record<Role, number> = { TOP: 0, JUNGLE: 1, MIDDLE: 2, BOTTOM: 3, UTILITY: 4 }
const keyOf = (role: Role, championId: number) => `${role}:${championId}`

interface Count { wins: number; games: number }
interface PairCount extends Count {
  focalRole: Role
  focalChampionId: number
  otherRole: Role
  otherChampionId: number
}
interface DamageCount {
  role: Role | null
  championId: number
  games: number
  observed: number
  physical: number
  magic: number
  true: number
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

function pairCells(map: Map<string, PairCount>, marginals: Map<string, ChampionRole>, relation: 'enemy' | 'ally'): PairCell[] {
  return [...map].sort(([a], [b]) => compareCodeUnits(a, b)).map(([, c]) => {
    const observed = rate(c.wins, c.games)
    const expected = expectedProbability(marginals.get(keyOf(c.focalRole, c.focalChampionId))!, marginals.get(keyOf(c.otherRole, c.otherChampionId))!, relation)
    return {
      focalRole: c.focalRole, focalChampionId: c.focalChampionId,
      otherRole: c.otherRole, otherChampionId: c.otherChampionId,
      ...observed, expectedProbability: expected, association: observed.winRate! - expected,
    }
  })
}

function groupByFocal(cells: PairCell[]): Map<string, PairCell[]> {
  const grouped = new Map<string, PairCell[]>()
  for (const cell of cells) {
    const key = keyOf(cell.focalRole, cell.focalChampionId)
    let list = grouped.get(key)
    if (!list) {
      list = []
      grouped.set(key, list)
    }
    list.push(cell)
  }
  return grouped
}

function groupByRolePair(cells: PairCell[]): Map<string, PairCell[]> {
  const grouped = new Map<string, PairCell[]>()
  for (const cell of cells) {
    const key = `${cell.focalRole}|${cell.otherRole}`
    let list = grouped.get(key)
    if (!list) {
      list = []
      grouped.set(key, list)
    }
    list.push(cell)
  }
  return grouped
}

function similarities(champions: ChampionRole[], enemies: PairCell[], minGames: number): ProfileSimilarity[] {
  const profiles = new Map<string, Map<string, number>>()
  for (const cell of enemies) {
    if (cell.distinctGames < minGames) continue
    const key = keyOf(cell.focalRole, cell.focalChampionId)
    let profile = profiles.get(key)
    if (!profile) {
      profile = new Map<string, number>()
      profiles.set(key, profile)
    }
    profile.set(keyOf(cell.otherRole, cell.otherChampionId), cell.association)
  }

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
  for (const role of [...byRole.keys()]) {
    const list = byRole.get(role)!
    for (let i = 0; i < list.length; i++) {
      const a = list[i]!
      const first = profiles.get(keyOf(a.role, a.championId))
      for (let j = i + 1; j < list.length; j++) {
        const b = list[j]!
        const second = profiles.get(keyOf(b.role, b.championId))
        let commonCount = 0
        let sumSqDiff = 0
        let sumA = 0
        let sumB = 0
        let sumAA = 0
        let sumBB = 0
        let sumAB = 0

        if (first && second && first.size > 0 && second.size > 0) {
          if (first.size <= second.size) {
            for (const [k, x] of first) {
              const y = second.get(k)
              if (y === undefined) continue
              commonCount++
              const diff = x - y
              sumSqDiff += diff * diff
              sumA += x
              sumB += y
              sumAA += x * x
              sumBB += y * y
              sumAB += x * y
            }
          } else {
            for (const [k, y] of second) {
              const x = first.get(k)
              if (x === undefined) continue
              commonCount++
              const diff = x - y
              sumSqDiff += diff * diff
              sumA += x
              sumB += y
              sumAA += x * x
              sumBB += y * y
              sumAB += x * y
            }
          }
        }

        let rmse: number | null = null
        let correlation: number | null = null
        if (commonCount >= 2) {
          rmse = Math.sqrt(sumSqDiff / commonCount)
          const meanA = sumA / commonCount
          const meanB = sumB / commonCount
          const varA = Math.max(0, sumAA - commonCount * meanA * meanA)
          const varB = Math.max(0, sumBB - commonCount * meanB * meanB)
          const covariance = sumAB - commonCount * meanA * meanB
          const denominator = Math.sqrt(varA * varB)
          if (denominator > 1e-15) {
            correlation = Math.max(-1, Math.min(1, covariance / denominator))
          }
        }
        rows.push({
          role: a.role,
          championA: a.championId,
          championB: b.championId,
          commonOpponentDimensions: commonCount,
          associationRmse: rmse,
          centeredCorrelation: correlation,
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

export interface ChampionAnalysisAccumulator {
  addMatch: (match: ChampionMatch, options?: { skipSchemaParse?: boolean }) => void
  finalize: (header: Omit<ChampionDatasetHeader, 'analysis'>, options?: { includeProfileSimilarity?: boolean }) => ChampionAnalysis
}

/**
 * Streaming match-by-match accumulator for champion analysis.
 * Keeps memory bounded by observed champion pairs rather than match count.
 */
export function createChampionAccumulator(analysisInput: ChampionDataset['analysis']): ChampionAnalysisAccumulator {
  const analysis = validateAnalysisOptions(analysisInput)
  const seenMatchIds = new Set<string>()
  const marginals = new Map<string, Count>()
  const enemyCounts = new Map<string, PairCount>()
  const allyCounts = new Map<string, PairCount>()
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
    const known: Array<Participant & { role: Role }> = []

    for (const p of match.participants) {
      if (p.role !== null) {
        coverage.knownRoleParticipants++
        known.push(p as Participant & { role: Role })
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
        dmg = { role: p.role, championId: p.championId, games: 0, observed: 0, physical: 0, magic: 0, true: 0 }
        damageCounts.set(dmgKey, dmg)
      }
      dmg.games++
      if (p.finalDamage) {
        dmg.observed++
        dmg.physical += p.finalDamage.physical
        dmg.magic += p.finalDamage.magic
        dmg.true += p.finalDamage.true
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

    // Determine matching duration window once per match
    let matchedWindowLabel: string | null = null
    for (const window of analysis.durationWindows) {
      if (match.durationSeconds >= window.minSeconds && (window.maxSeconds === null || match.durationSeconds < window.maxSeconds)) {
        matchedWindowLabel = window.label
        break
      }
    }

    for (let i = 0; i < known.length; i++) {
      const focal = known[i]!
      const focalKey = keyOf(focal.role, focal.championId)
      addCount(marginals, focalKey, focal.won)
      if (matchedWindowLabel !== null) {
        addCount(durations, `${focalKey}\0${matchedWindowLabel}`, focal.won)
      }
      for (let j = 0; j < known.length; j++) {
        if (i === j) continue
        const other = known[j]!
        const map = other.teamId === focal.teamId ? allyCounts : enemyCounts
        const pairKey = `${focalKey}|${keyOf(other.role, other.championId)}`
        let count = map.get(pairKey)
        if (!count) {
          count = {
            focalRole: focal.role,
            focalChampionId: focal.championId,
            otherRole: other.role,
            otherChampionId: other.championId,
            wins: 0,
            games: 0,
          }
          map.set(pairKey, count)
        }
        count.games++
        if (focal.won) count.wins++
      }
    }
  }

  function finalize(headerInput: Omit<ChampionDatasetHeader, 'analysis'>, options?: { includeProfileSimilarity?: boolean }): ChampionAnalysis {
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

    const champions = new Map<string, ChampionRole>()
    for (const [key, count] of [...marginals].sort(([a], [b]) => compareCodeUnits(a, b))) {
      const [role, champion] = key.split(':')
      champions.set(key, { role: role as Role, championId: Number(champion), appearances: count.games, ...rate(count.wins, count.games) })
    }

    const championRoles = [...champions.values()]
    const enemyMatchups = pairCells(enemyCounts, champions, 'enemy')
    const allySynergies = pairCells(allyCounts, champions, 'ally')
    const relationTables = [
      { relation: 'enemy' as const, cells: enemyMatchups, roleGames: enemyRoleGames },
      { relation: 'ally' as const, cells: allySynergies, roleGames: allyRoleGames },
    ]

    const variability = relationTables.flatMap(({ relation, cells }) => {
      const byFocal = groupByFocal(cells)
      return championRoles.map(c => ({
        role: c.role,
        championId: c.championId,
        relation,
        ...spread(byFocal.get(keyOf(c.role, c.championId)) ?? [], analysis.minCellGames),
      }))
    })

    const roleInteractions: RoleInteraction[] = relationTables.flatMap(({ relation, cells, roleGames }) => {
      const byRolePair = groupByRolePair(cells)
      return ROLES.flatMap(focalRole => ROLES.flatMap(otherRole => {
        const selected = byRolePair.get(`${focalRole}|${otherRole}`)
        if (!selected?.length) return []
        const supported = selected.filter(c => c.distinctGames >= analysis.minCellGames)
        const weight = supported.reduce((sum, c) => sum + c.distinctGames, 0)
        const distinctGames = roleGames[ROLE_INDEX[focalRole] * 5 + ROLE_INDEX[otherRole]]!
        return [{
          relation,
          focalRole,
          otherRole,
          distinctGames,
          cells: selected.length,
          supportedCells: supported.length,
          meanAbsoluteAssociation: weight ? supported.reduce((sum, c) => sum + Math.abs(c.association) * c.distinctGames, 0) / weight : null,
        }]
      }))
    })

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
        version: 'rift-delta-champions-1',
        eligibility: 'Normalized records include every supplied match. Document remake and early-ending selection in source.selectionDescription. The local Riot adapter requires modern timestamps and explicit early-surrender flags, and refuses flagged matches.',
        unit: 'Each champion-role and directional pair cell counts distinct games. Cells and participants share games and are not independent replicates.',
        intervals: 'Wilson 95% intervals for raw within-cell Bernoulli rates. Assumes independent games. Repeated players, selection, and time dependence can narrow coverage. No adjusted intervals.',
        baseline: 'Odds combination of Jeffreys-smoothed marginal rates p=(wins+0.5)/(games+1). Enemy odds divide, ally odds multiply. Fitted on this same sample.',
        association: 'Observed win rate minus odds baseline. Empirical baseline-adjusted association, NOT calibrated or causal prediction. No shrinkage of observed cell rates.',
        variability: 'Game-count-weighted population SD and lower-tail RMS around the cell mean. Cells overlap. Includes sampling noise. Baseline-adjusted dispersion is uncorrected. No certainty of true spread.',
        minCellGames: analysis.minCellGames,
        concentrationThreshold: analysis.concentrationThreshold,
        durationWindows: analysis.durationWindows,
      },
      coverage,
      championRoles,
      enemyMatchups,
      allySynergies,
      variability,
      roleInteractions,
      withinRoleVariability: relationTables.flatMap(({ relation, cells }) => withinRoleVariability(championRoles, cells, relation, analysis.minCellGames)),
      profileSimilarity: includeSimilarity ? similarities(championRoles, enemyMatchups, analysis.minCellGames) : [],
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

  return { addMatch, finalize }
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
