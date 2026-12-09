import { compareCodeUnits } from '../../shared/codeUnitOrder.mjs'
import { analyzeChampions, poolOpponentEvidence } from './analyze.ts'
import { rate } from './internal/statistics.ts'
import type { PersonalHistory, PersonalMatch } from './personal.ts'
import {
  CHAMPION_ROLES,
  type PublishedChampionDetail,
  type PublishedChampionsIndex,
  type PublishedSupportedCell,
  type PublishedTierRow,
} from './published.ts'
import type { ChampionDataset, ChampionMatch, PlayerHistory, PoolEvidence, Rate, Role } from './types.ts'

/**
 * Personal pool report: one account's own results joined with a published population
 * aggregate. Personal rates come from analyzeChampions with analysis.player; population
 * coverage comes from poolOpponentEvidence over the published matchup cells.
 *
 * buildPoolReport is pure. It lists the champion detail shards it still needs in
 * `missingDetails`; call it again with those shards until the list is empty.
 */

export const POOL_REPORT_DEFAULTS = {
  /** Lane opponents checked for pool coverage, by population pick share. */
  commonOpponents: 12,
  /** Candidate additions shown for each gap. */
  candidatesPerGap: 3,
  /** Share of a role's personal games the listed pool covers (analysis concentration threshold). */
  concentrationThreshold: 0.8,
  /** A pool champion needs at least this many personal games in the role. */
  minPoolGames: 2,
  /**
   * Non-inferiority margin for coverage: an opponent is covered when a pool champion's shrunken 95%
   * interval against it sits wholly above −coverageMargin.
   */
  coverageMargin: 0.02,
  /**
   * A covering cell's own games must carry at least this share of its shrunken estimate. Without
   * it, a narrow role prior alone puts the interval above −coverageMargin: in Support (prior SD
   * about 0.6 pp) a cell with no games at all would count as covered. 0.3 is the smallest weight at
   * which a true 5 pp counter is called covered at most 5% of the time under every role's fitted
   * prior on the patch 16.23 EUW sample.
   */
  minCoverageDataWeight: 0.3,
}

export type PoolReportOptions = Partial<typeof POOL_REPORT_DEFAULTS> & {
  /** Lane opponents the player names as a problem; each becomes a gap even when the pool has evidence. */
  statedGaps?: ReadonlyArray<{ role: Role; championId: number }>
}

export interface PersonalChampionResult extends Rate {
  championId: number
  lastPlayedAt: string
}

export interface PersonalRoleResult extends Rate {
  role: Role
  champions: PersonalChampionResult[]
  /**
   * Most-played champions that cover the concentration threshold, keeping those with at least
   * minPoolGames games; the most-played champion when none qualifies.
   */
  poolChampionIds: number[]
  lastPlayedAt: string
}

/** Population evidence for one champion in one role. `unobserved` means no published row exists. */
export type PopulationChampionEvidence =
  | { status: 'unobserved' }
  | { status: 'supported' | 'insufficient'; row: PublishedTierRow }

/**
 * Coverage of one common lane opponent by the pool, judged on shrunken associations.
 * - `covered`: positive evidence. A pool champion's shrunken 95% interval against the opponent sits
 *   wholly above −coverageMargin, and the cell's own games carry at least minCoverageDataWeight of
 *   the estimate, so the cell's data, not the role prior, rule out that it is more than the margin behind.
 * - `unclear`: supported cells exist, but none meets that rule and not every one is clearly behind.
 * - `behind`: every supported pool cell is clearly below the expected rate (interval below zero).
 * - `thin`: pool champions met this opponent, but every cell is below the cell threshold.
 * - `unknown`: no published game puts a pool champion against this opponent.
 */
export type OpponentCoverageStatus = 'covered' | 'unclear' | 'behind' | 'thin' | 'unknown'

/**
 * Population estimate for one lane matchup, from one side. Only cells at or above the cell
 * threshold carry it. Never rank by the raw rate.
 */
export interface MatchupEstimate {
  distinctGames: number
  winRate: number
  /** Wilson 95% interval at the effective sample size (repeated players). */
  wilson95: [number, number]
  /** Association shrunk toward the odds baseline. */
  shrunkAssociation: number
  shrunk95: [number, number]
  /** Share of the shrunken estimate that comes from the cell's own games. */
  dataWeight: number
  evidence: PublishedSupportedCell['evidence']
}

/** A pool champion's cell against an opponent, from the pool champion's side. */
export type PoolMatchupCell =
  | ({ poolChampionId: number; supported: true } & MatchupEstimate)
  | { poolChampionId: number; supported: false; distinctGames: number }

export interface CommonOpponent {
  championId: number
  pickShare: number
  status: OpponentCoverageStatus
  supportedPoolChampions: number
  /**
   * Observed cells only, the best answer first: cells that meet the coverage rule, then other
   * supported cells by the lower end of the shrunken interval, then cells below the threshold by games.
   */
  cells: PoolMatchupCell[]
}

/** A champion outside the pool with a positive shrunken result against a gap opponent. */
export interface CandidateAddition extends MatchupEstimate {
  championId: number
  /** The estimate is the candidate's result against the gap opponent, from the candidate's side. */
  population: PopulationChampionEvidence
}

export interface PoolGap {
  opponentChampionId: number
  status: OpponentCoverageStatus
  /** True when the player named this opponent; false when the pool is behind, thin or unknown against it. */
  stated: boolean
  candidates: CandidateAddition[]
  /** False until the opponent's detail shard is loaded. */
  candidatesLoaded: boolean
}

export interface RolePoolReport {
  role: Role
  personal: PersonalRoleResult
  pool: Array<{ championId: number; personal: PersonalChampionResult; population: PopulationChampionEvidence }>
  /** Population pool evidence from the domain's poolOpponentEvidence; null until pool shards load. */
  evidence: Omit<PoolEvidence, 'distinctGamesWithPool'> | null
  commonOpponents: CommonOpponent[]
  gaps: PoolGap[]
}

export interface PopulationContext {
  label: string
  platform: string
  patch: string
  rankLabel: string | null
  games: number
  minCellGames: number
  /** Non-inferiority margin of the covered status, as a probability. */
  coverageMargin: number
  /** Minimum share of a covering cell's estimate that its own games must carry. */
  minCoverageDataWeight: number
  notes: string[]
}

export interface PoolReport {
  account: PersonalHistory['account']
  fetchedAt: string
  personal: Rate & { firstPlayedAt: string | null; lastPlayedAt: string | null; patches: string[]; unknownRoleGames: number }
  population: PopulationContext
  roles: RolePoolReport[]
  missingDetails: number[]
}

const SELF_KEY = 'self'

export function buildPoolReport(
  history: PersonalHistory,
  index: PublishedChampionsIndex,
  details: ReadonlyMap<number, PublishedChampionDetail>,
  options: PoolReportOptions = {},
): PoolReport {
  const settings = { ...POOL_REPORT_DEFAULTS, ...options }
  const missing = new Set<number>()
  const need = (championId: number) => {
    if (!details.has(championId)) missing.add(championId)
    return details.get(championId)
  }
  const minCellGames = index.meta.thresholds.minCellGames
  const rows = new Map(index.tierRows.map(row => [`${row.role}:${row.championId}`, row]))
  const populationOf = (role: Role, championId: number): PopulationChampionEvidence => {
    const row = rows.get(`${role}:${championId}`)
    return row ? { status: row.supported ? 'supported' : 'insufficient', row } : { status: 'unobserved' }
  }

  const personalRoles = personalRoleResults(history, settings.concentrationThreshold, settings.minPoolGames)
  const coverageRule: CoverageRule = { margin: settings.coverageMargin, minDataWeight: settings.minCoverageDataWeight }
  const roles = personalRoles.map((personal): RolePoolReport => {
    const role = personal.role
    const byId = new Map(personal.champions.map(champion => [champion.championId, champion]))
    const pool = personal.poolChampionIds.map(championId => ({
      championId,
      personal: byId.get(championId)!,
      population: populationOf(role, championId),
    }))
    const poolIds = new Set(pool.map(entry => entry.championId))
    const poolDetails = pool.map(entry => need(entry.championId))
    // Ranked draft has no mirrors, so a pool champion is never its own lane opponent.
    const commonRows = index.tierRows
      .filter(row => row.role === role && row.supported && !poolIds.has(row.championId))
      .sort((a, b) => b.pickShare - a.pickShare || a.championId - b.championId)
      .slice(0, settings.commonOpponents)
    if (poolDetails.some(detail => detail === undefined)) {
      return { role, personal, pool, evidence: null, commonOpponents: [], gaps: [] }
    }

    const cells = pool.flatMap(entry => {
      const roleDetail = details.get(entry.championId)!.roles.find(r => r.role === role)
      if (!roleDetail) return []
      return [
        ...roleDetail.enemySupported.map(cell => ({ otherRole: cell.otherRole, otherChampionId: cell.otherChampionId, matchup: {
          poolChampionId: entry.championId, supported: true as const, ...matchupEstimate(cell),
        } })),
        ...roleDetail.enemyInsufficient.map(cell => ({ otherRole: cell.otherRole, otherChampionId: cell.otherChampionId, matchup: {
          poolChampionId: entry.championId, supported: false as const, distinctGames: cell.distinctGames,
        } })),
      ]
    })
    const evidence = poolOpponentEvidence(
      { role, championIds: pool.map(entry => entry.championId) },
      minCellGames,
      (r, id) => rows.get(`${r}:${id}`),
      cells.map(cell => ({
        focalRole: role,
        focalChampionId: cell.matchup.poolChampionId,
        otherRole: cell.otherRole,
        otherChampionId: cell.otherChampionId,
        distinctGames: cell.matchup.distinctGames,
      })),
    )
    const coverage = new Map(evidence.opponentCoverage
      .filter(entry => entry.opponentRole === role)
      .map(entry => [entry.opponentChampionId, entry]))

    const commonOpponents = commonRows.map((row): CommonOpponent => {
      const entry = coverage.get(row.championId)
      const opponentCells = cells
        .filter(cell => cell.otherRole === role && cell.otherChampionId === row.championId)
        .map(cell => cell.matchup)
        .sort((a, b) => compareMatchupCells(a, b, coverageRule))
      return {
        championId: row.championId,
        pickShare: row.pickShare,
        status: coverageStatus(opponentCells, coverageRule),
        supportedPoolChampions: entry?.supportedPoolChampions ?? 0,
        cells: opponentCells,
      }
    })

    const gaps = commonOpponents.flatMap((opponent): PoolGap[] => {
      const stated = (settings.statedGaps ?? []).some(gap => gap.role === role && gap.championId === opponent.championId)
      if ((opponent.status === 'covered' || opponent.status === 'unclear') && !stated) return []
      const detail = need(opponent.championId)
      const opponentRole = detail?.roles.find(r => r.role === role)
      const candidates = (opponentRole?.enemySupported ?? [])
        .filter(cell => cell.otherRole === role && !poolIds.has(cell.otherChampionId) && cell.otherChampionId !== opponent.championId)
        .map((cell): CandidateAddition => ({
          championId: cell.otherChampionId,
          // The opponent's shard stores the opponent's side; the candidate's side mirrors it.
          ...mirroredEstimate(cell),
          population: populationOf(role, cell.otherChampionId),
        }))
        .filter(candidate => candidate.population.status === 'supported' && candidate.shrunkAssociation > 0)
        .sort((a, b) => b.shrunkAssociation - a.shrunkAssociation || b.distinctGames - a.distinctGames || a.championId - b.championId)
        .slice(0, settings.candidatesPerGap)
      return [{ opponentChampionId: opponent.championId, status: opponent.status, stated, candidates, candidatesLoaded: detail !== undefined }]
    })
    return { role, personal, pool, evidence, commonOpponents, gaps }
  })

  const own = history.matches.map(match => match.participants[match.selfIndex]!)
  const startTimes = history.matches.map(match => match.startedAt).sort()
  return {
    account: history.account,
    fetchedAt: history.fetchedAt,
    personal: {
      ...rate(own.filter(p => p.won).length, own.length),
      firstPlayedAt: startTimes[0] ?? null,
      lastPlayedAt: startTimes.at(-1) ?? null,
      patches: [...new Set(history.matches.map(match => match.patch))].sort(comparePatch),
      unknownRoleGames: own.filter(p => p.role === null).length,
    },
    population: populationContext(history, index, coverageRule),
    roles,
    missingDetails: [...missing].sort((a, b) => a - b),
  }
}

/** Per-role personal results through analyzeChampions with analysis.player. */
export function personalRoleResults(history: PersonalHistory, concentrationThreshold: number, minPoolGames: number): PersonalRoleResult[] {
  if (history.matches.length === 0) return []
  const dataset = personalDataset(history, concentrationThreshold)
  const results: PersonalRoleResult[] = []
  for (const role of CHAMPION_ROLES) {
    if (!history.matches.some(match => match.participants[match.selfIndex]!.role === role)) continue
    const player = analyzeChampions({ ...dataset, analysis: { ...dataset.analysis, player: { playerKey: SELF_KEY, role } } }).privatePlayerHistory
    if (player?.status !== 'observed') continue
    results.push(roleResult(player, minPoolGames))
  }
  return results.sort((a, b) => b.distinctGames - a.distinctGames || CHAMPION_ROLES.indexOf(a.role) - CHAMPION_ROLES.indexOf(b.role))
}

function roleResult(player: PlayerHistory, minPoolGames: number): PersonalRoleResult {
  const lastPlayed = new Map<number, string>()
  for (const match of player.matches) lastPlayed.set(match.championId, match.startedAt)
  const champions = player.championResults
    .map(result => ({
      championId: result.championId,
      distinctGames: result.distinctGames,
      wins: result.wins,
      winRate: result.winRate,
      wilson95: result.wilson95,
      lastPlayedAt: lastPlayed.get(result.championId)!,
    }))
    .sort((a, b) => b.distinctGames - a.distinctGames || compareCodeUnits(b.lastPlayedAt, a.lastPlayedAt) || a.championId - b.championId)
  const poolSize = player.concentration.poolSize ?? 0
  return {
    role: player.role,
    distinctGames: player.distinctGames,
    wins: player.wins,
    winRate: player.winRate,
    wilson95: player.wilson95,
    champions,
    poolChampionIds: (() => {
      const covering = champions.slice(0, Math.max(1, poolSize))
      const repeated = covering.filter(champion => champion.distinctGames >= minPoolGames)
      return (repeated.length > 0 ? repeated : covering.slice(0, 1)).map(champion => champion.championId)
    })(),
    lastPlayedAt: player.matches.at(-1)!.startedAt,
  }
}

/** The account's games as a single-account champion dataset. Only the account carries a player key. */
export function personalDataset(history: PersonalHistory, concentrationThreshold: number): ChampionDataset {
  const scope = { patch: 'personal-recent', queueId: 420, platform: history.account.platform, population: 'solo-queue' as const }
  const starts = history.matches.map(match => Date.parse(match.startedAt))
  const ends = history.matches.map(match => Date.parse(match.startedAt) + match.durationSeconds * 1000)
  const end = Math.max(...starts) + 1000
  return {
    version: 1,
    source: {
      kind: 'riot',
      id: 'personal-lookup',
      collectedAt: new Date(Math.max(Date.parse(history.fetchedAt), end, ...ends)).toISOString(),
      selectionDescription: `Most recent ${history.matches.length} ranked solo-queue games of one looked-up account.`,
    },
    scope,
    window: { start: new Date(Math.min(...starts)).toISOString(), end: new Date(end).toISOString() },
    matches: history.matches.map(match => toChampionMatch(match, scope)),
    analysis: { minCellGames: 2, concentrationThreshold, durationWindows: [] },
  }
}

function toChampionMatch(match: PersonalMatch, scope: ChampionMatch['scope']): ChampionMatch {
  return {
    matchId: match.matchId,
    scope,
    startedAt: match.startedAt,
    durationSeconds: match.durationSeconds,
    winnerTeamId: match.winnerTeamId,
    participants: match.participants.map((participant, index) => ({
      participantId: String(index + 1),
      teamId: participant.teamId,
      championId: participant.championId,
      role: participant.role,
      won: participant.won,
      ...(index === match.selfIndex ? { playerKey: SELF_KEY } : {}),
    })),
  }
}

function matchupEstimate(cell: PublishedSupportedCell): MatchupEstimate {
  return {
    distinctGames: cell.distinctGames,
    winRate: cell.winRate,
    wilson95: cell.wilson95,
    shrunkAssociation: cell.shrunkAssociation,
    shrunk95: cell.shrunk95,
    dataWeight: cell.dataWeight,
    evidence: cell.evidence,
  }
}

/** The other side of an unordered pair: rates complement, associations and intervals negate. */
function mirroredEstimate(cell: PublishedSupportedCell): MatchupEstimate {
  return {
    distinctGames: cell.distinctGames,
    winRate: 1 - cell.winRate,
    wilson95: [1 - cell.wilson95[1], 1 - cell.wilson95[0]],
    shrunkAssociation: -cell.shrunkAssociation,
    shrunk95: [-cell.shrunk95[1], -cell.shrunk95[0]],
    dataWeight: cell.dataWeight,
    evidence: cell.evidence === 'above' ? 'below' : cell.evidence === 'below' ? 'above' : 'unclear',
  }
}

/** The coverage order: lower bound of the shrunken interval, then the shrunken estimate, then games. */
function compareEstimates(a: MatchupEstimate, b: MatchupEstimate): number {
  return b.shrunk95[0] - a.shrunk95[0] || b.shrunkAssociation - a.shrunkAssociation || b.distinctGames - a.distinctGames
}

export interface CoverageRule {
  margin: number
  minDataWeight: number
}

/** The non-inferiority rule of the covered status: interval above −margin, carried by the cell's own games. */
export function coversOpponent(estimate: MatchupEstimate, rule: CoverageRule): boolean {
  return estimate.shrunk95[0] > -rule.margin && estimate.dataWeight >= rule.minDataWeight
}

/** Covering cells first, then supported cells by compareEstimates, then cells below the threshold by games. */
function compareMatchupCells(a: PoolMatchupCell, b: PoolMatchupCell, rule: CoverageRule): number {
  if (a.supported && b.supported) {
    return Number(coversOpponent(b, rule)) - Number(coversOpponent(a, rule)) || compareEstimates(a, b) || a.poolChampionId - b.poolChampionId
  }
  if (a.supported !== b.supported) return a.supported ? -1 : 1
  return b.distinctGames - a.distinctGames || a.poolChampionId - b.poolChampionId
}

export function coverageStatus(cells: readonly PoolMatchupCell[], rule: CoverageRule): OpponentCoverageStatus {
  if (cells.length === 0) return 'unknown'
  const supported = cells.filter(cell => cell.supported)
  if (supported.length === 0) return 'thin'
  if (supported.some(cell => coversOpponent(cell, rule))) return 'covered'
  return supported.every(cell => cell.evidence === 'below') ? 'behind' : 'unclear'
}

function populationContext(history: PersonalHistory, index: PublishedChampionsIndex, rule: CoverageRule): PopulationContext {
  const { scope, coverage, source } = index.meta
  const rankLabel = scope.rankSnapshotLabel ?? null
  const population = source.samplingFrame?.label ?? `${scope.platform}${rankLabel ? ` ${rankLabel}` : ''} sample`
  const label = `${population} · solo queue · patch ${scope.patch}`
  const notes: string[] = []
  if (source.caveat) notes.push(source.caveat)
  if (scope.platform !== history.account.platform) {
    notes.push(`This account plays on ${history.account.platform}, but the population is ${scope.platform}. Matchup evidence can differ between servers.`)
  }
  if (rankLabel) {
    notes.push(`The population is ${rankLabel} games. This lookup does not read the account's rank, so population rates can differ from games at its rank.`)
  }
  const patches = new Set(history.matches.map(match => match.patch))
  if (patches.size > 0 && (patches.size > 1 || !patches.has(scope.patch))) {
    notes.push(`Personal games span patch ${[...patches].sort(comparePatch).join(', ')}; population estimates are from patch ${scope.patch} only.`)
  }
  return { label, platform: scope.platform, patch: scope.patch, rankLabel, games: coverage.distinctGames, minCellGames: index.meta.thresholds.minCellGames, coverageMargin: rule.margin, minCoverageDataWeight: rule.minDataWeight, notes }
}

function comparePatch(a: string, b: string): number {
  const [aMajor = 0, aMinor = 0] = a.split('.').map(Number)
  const [bMajor = 0, bMinor = 0] = b.split('.').map(Number)
  return aMajor - bMajor || aMinor - bMinor
}
