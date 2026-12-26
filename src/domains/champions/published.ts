import {
  PUBLISHED_CHAMPIONS_VERSION,
  ROLE_INDEX,
  ROLES,
  type ChampionAnalysis,
  type DamageComposition,
  type DurationResult,
  type DurationWindow,
  type HalfTest,
  type MatchupSpread,
  type MatchupSpreadGroup,
  type Role,
  type RoleInteraction,
  type Scope,
} from './types.ts'
import { rate } from './internal/statistics.ts'

export const ROLE_LABELS: Record<Role, string> = {
  TOP: 'Top',
  JUNGLE: 'Jungle',
  MIDDLE: 'Mid',
  BOTTOM: 'Bot',
  UTILITY: 'Support',
}

export interface PublishedChampionCatalogEntry {
  id: number
  name: string
  ddragonId: string
}

export { PUBLISHED_CHAMPIONS_VERSION }

export interface PublishedArchiveStats {
  filesScanned: number
  matchesKept: number
  roleConflictsCleared: number
  excluded: {
    wrongPlatform: number
    wrongPatch: number
    wrongQueue: number
    earlySurrender: number
    remakeOrShort: number
    invalidTimestamps: number
    duplicate: number
    malformed: number
    excludedRegime?: number
  }
  /** Regime and tier mix of kept matches; absent in aggregates published before sample labels. */
  sampling?: {
    regimes: Record<string, number>
    tiers: Record<string, number>
    excludedRegimes: string[]
  }
  shortGames: {
    under15Minutes: number
    surrendered: number
    surrenderedUnder15Minutes: number
  }
}

/** How the archive chose its matches, read from the collector's metadata. */
export interface PublishedSamplingFrame {
  design: 'apex-ladder-seeded' | 'rank-stratified' | 'unspecified'
  /** Population label for headlines, e.g. "Ladder-seeded from EUW1 Master+ players". */
  label: string
  description: string
  collectorSchema: string | null
  allocation: string | null
  rankCheck: {
    polls: number
    firstPollAt: string
    lastPollAt: string
    gamesChecked: number
    participantsChecked: number
    participantsOnApexLadder: number
  } | null
}

export interface PublishedMethodNotes {
  version: ChampionAnalysis['methods']['version']
  winRate: string
  pickShare: string
  presence: string
  association: string
  shrinkage: string
  clustering: string
  blindPick: string
  poolCoverage: string
  damage: string
  duration: string
  durationWindows: DurationWindow[]
}

/** Before/after numbers for one list-building method. */
export interface PublishedListCheck {
  /** Distinct unordered pairs listed as best or worst across all champion scopes. */
  listedPairs: number
  /** Scopes (champion-role × enemy-lane or ally) with at least one listed entry. */
  scopesWithEntries: number
  /** Mean |association| of the listed pairs, in fractions (raw for "before", shrunken for "after"). */
  meanAbsListed: number | null
}

/** Shrunken lane spreads (faced mix) over the estimated champion-roles. */
export interface PublishedSpreadCheck {
  champions: number
  meanSpread: number | null
  /** Mean over roles of the fitted typical spread. */
  meanTypical: number | null
  meanDataWeight: number | null
}

/**
 * Whether the spreads of one role against one enemy role separate champions: the fitted typical
 * spread (faced mix) on the real data against the same fit on shuffled outcomes. The lane entry
 * (otherRole = role) is the blind-pick test.
 */
export interface PublishedSpreadSignal {
  role: Role
  otherRole: Role
  /** Lanes and cross-role pairs are two families; each holds a 5% familywise error rate on its own. */
  family: 'lane' | 'cross-role'
  observedTypical: number | null
  /** Largest and mean typical spread over the shuffled runs that fitted this role. */
  nullTypicalMax: number | null
  nullTypicalMean: number | null
  runs: number
  /** Shuffled runs whose typical spread is at or above the real one. */
  runsAtOrAbove: number
  /** Exact permutation p, (runsAtOrAbove + 1) / (runs + 1). */
  pValue: number
  /** 5% divided by the number of tested pairs in the family (Bonferroni). */
  threshold: number
  /**
   * pValue ≤ threshold. For a lane, pages rank and colour champions by their blind-pick values only
   * then. For another enemy role, a champion page shows its spread row only then.
   */
  separates: boolean
}

/** Late raw association regressed on the early shrunken estimate, through the origin, weighted by late games. */
export interface PublishedSlope {
  cells: number
  slope: number | null
  /** Sandwich standard error of the slope. */
  se: number | null
}

/** Half-width of the slope's 95% interval in the time-split check. */
export function slopeHalfWidth(se: number): number {
  return 1.96 * se
}

/** Out-of-sample signal: the slope's 95% interval sits wholly above zero. */
export function slopeShowsSignal(s: PublishedSlope): boolean {
  return s.slope !== null && s.se !== null && s.slope - slopeHalfWidth(s.se) > 0
}

export interface PublishedValidation {
  version: typeof PUBLISHED_CHAMPIONS_VERSION
  seed: number
  nullSimulation: {
    permutations: number
    description: string
    observed: {
      before: PublishedListCheck
      after: PublishedListCheck
      clearPairs: number
      priorSd: PublishedPriorSdRange
      durationVerdicts: number
      durationHalfVerdicts: number
      laneSpread: PublishedSpreadCheck
    }
    permuted: {
      before: PublishedListCheck
      after: PublishedListCheck
      clearPairsMean: number
      /** Monte Carlo standard error of clearPairsMean. */
      clearPairsSe: number
      clearPairsMax: number
      /** Over all runs and role-pair groups. */
      priorSd: PublishedPriorSdRange
      durationVerdictsMean: number
      durationVerdictsMax: number
      durationHalfVerdictsMean: number
      durationHalfVerdictsMax: number
      laneSpread: PublishedSpreadCheck
    }
  }
  /**
   * One entry per role and enemy role with estimated champions, in role order then enemy-role order.
   * Every pair gets `permutations` shuffled runs; a pair in either family at p ≤ extendAtP gets runs up to
   * extendedRuns in total.
   */
  spreadSignal: PublishedSpreadSignal[]
  spreadSignalRule: { familywiseErrorRate: number; extendAtP: number; extendedRuns: number }
  timeSplit: {
    splitAt: string
    earlyGames: number
    lateGames: number
    description: string
    /** Raw top and bottom associations. */
    before: PublishedStabilityCheck
    /** Top and bottom shrunken values, without the interval gate. */
    ranked: PublishedStabilityCheck
    /** Shrunken values whose 95% interval excludes zero (what the UI lists). */
    after: PublishedStabilityCheck
    /** Calibration slope of the shrunken estimates by kind of pair, each unordered pair once. */
    slopes: { lane: PublishedSlope; crossRole: PublishedSlope; ally: PublishedSlope }
  }
  /** The map-side term in the pair baseline and how much it moves the published cells. */
  side: {
    redWinShare: number
    games: number
    /** z of the red-side share against 50%, one result per game. */
    z: number
    supportedCells: number
    meanExpectedShift: number
    maxExpectedShift: number
    /** Supported cells whose clear/unclear verdict differs without the side term. */
    verdictChanges: number
    clearPairsWithoutSide: number
  }
  repeatPlayers: {
    available: boolean
    distinctPlayers: number
    participantGamesWithKey: number
    shareFromPlayersWith5Plus: number | null
    shareFromPlayersWith20Plus: number | null
    playerCorrelation: number
    supportedRows: number
    designEffect: { median: number; p90: number; max: number } | null
    effectiveGamesShare: number | null
    rowsClearOf50Naive: number
    rowsClearOf50Clustered: number
    medianWidthRatio: number | null
    bootstrap: { replicates: number; medianSeRatio: number; p10SeRatio: number; p90SeRatio: number } | null
    clearCellsWithoutClustering: number
    clearCellsWithClustering: number
  }
  shortGames: {
    under15Minutes: number
    surrendered: number | null
    surrenderedUnder15Minutes: number | null
    supportedRows: number
    maxWinRateShift: number | null
    medianWinRateShift: number | null
    rowsChangingClearOf50: number
    shortestBucket: { label: string; buckets: number; maxShift: number | null; medianShift: number | null }
  }
  extremes: {
    supportedCells: number
    medianGamesAll: number | null
    medianGamesTop200Raw: number | null
    medianGamesTop200Shrunk: number | null
  }
  /** Two or three plain lines that lead the method check; `summary` holds every number. */
  plain: string[]
  summary: string[]
}

/** Posterior-mean prior SD τ across the relation and role-pair groups. */
export interface PublishedPriorSdRange {
  mean: number
  max: number
  /** Largest one-sided 95% upper bound. */
  maxUpper95: number
}

export interface PublishedStabilityCheck {
  /** Early-half listed pairs (each unordered pair once) that also appear in the late half. */
  listedCells: number
  /** Share whose late-half raw association has the listed sign. */
  signAgreement: number | null
  /** Mean early estimate of the listed cells, signed toward the list direction. */
  meanEarlyEstimate: number | null
  /** Mean late raw association of the same cells, signed toward the list direction. */
  meanLateObserved: number | null
  /** Late raw association regressed on the early estimate (through the origin, late-games weighted). 1 means calibrated. */
  calibrationSlope: number | null
}

/** Ladder-population weighting applied to published rates, or explicit unweighted disclosure. */
export interface PublishedWeighting {
  weighted: boolean
  method: string
  estimand: string
  /** Kish design effect of the match weights alone (1 when unweighted). */
  designEffect: number
  /** Effective distinct games after unequal match weights (before repeated-player clustering). */
  effectiveGames: number
  /** Total eligible games in the period before excluding any unsupported label subset. */
  rawPeriodGames?: number
  /** Games included in the weighted rates. */
  gamesUsed?: number
  /** Games left out of weighted rates because their label subset lacked stratum support. */
  excludedGames?: number
  /** Earliest ISO timestamp in this period from which all non-apex ranks are covered. */
  allRanksSince?: string
  /** Estimated ranked player-games per forward window in this region (used to weight ALL-regions). */
  ladderGameVolume?: number
  /** Observed ranked ladder accounts across strata from archived league polls. */
  ladderPlayers?: number
  /** Known limits of the weighting target (e.g. Riot's 10,000-entry masterleagues cap). */
  limits?: string
  strata?: Array<{
    stratum: string
    sampleGames: number
    targetShare: number
    sampleShare: number
    weightPerGame: number
  }>
}

export interface PublishedCohortMeta {
  version: typeof PUBLISHED_CHAMPIONS_VERSION
  generatedAt: string
  source: {
    kind: 'riot' | 'synthetic' | 'other-recorded'
    id: string
    collectedAt: string
    selectionDescription: string
    caveat: string
    samplingFrame: PublishedSamplingFrame | null
    archiveStats?: PublishedArchiveStats
  }
  scope: Scope
  window: { start: string; end: string }
  thresholds: {
    minRoleGames: number
    minCellGames: number
    priorMinGames: number
    concentrationThreshold: number
  }
  methods: PublishedMethodNotes
  coverage: ChampionAnalysis['coverage']
  /** Pooled intra-player correlation of results on the same champion-role. */
  playerCorrelation: number
  /** Map side in the pair baseline. */
  side: ChampionAnalysis['side']
  /** Whether published rates are weighted to the ranked ladder, and how. */
  weighting?: PublishedWeighting
  poolCoverage: PublishedPoolCoverage
  validation: PublishedValidation | null
}

/**
 * The rule of the pool "Covered" status, derived from this build's fitted lane priors. A pool
 * champion covers a lane opponent when its shrunken 95% interval against it is above −margin and
 * the cell's own games carry at least minDataWeight of the estimate. minDataWeight is the lowest
 * weight (on a grid of weightStep) from which a cell whose true result is −counter is called
 * covered less than maxFalseCoverRate of the time, in every role.
 */
export interface PublishedPoolCoverage {
  margin: number
  counter: number
  maxFalseCoverRate: number
  weightStep: number
  minDataWeight: number
  /** Each role's own floor and the largest false-cover rate at or above the build floor. */
  byRole: Array<{ role: Role; minDataWeight: number; worstFalseCoverRate: number }>
}

export interface PublishedBlindPickMatchups {
  typical: number
  tough: number
  hardestId: number
}

/**
 * Blind-pick risk: the shrunken SD of true lane-matchup associations over the lane opponents this
 * champion faced (the faced mix; counter-picks count at their observed rate). The meta-mix value
 * weighs the same opponents by their pick count.
 */
export interface PublishedBlindPickSummary {
  /** Same-role rates over all included games and the toughest quarter. Absent on older indexes. */
  matchups?: PublishedBlindPickMatchups
  crossRole?: PublishedBlindPickMatchups & { hardestRole: Role }
  estimand: 'lane-matchup-spread'
  weighting: 'faced'
  /**
   * Values are published in every role. Where the role's lane fails the spread-signal rule
   * (PublishedRoleSummary.laneSpread.separatesChampions), pages show them as not yet separable and do
   * not rank or colour by them.
   */
  status: MatchupSpread['status']
  /** Posterior mean of the spread; rank by it. */
  spread: number | null
  /** Central 95% posterior interval (2.5% and 97.5% points). */
  spread95: [number, number] | null
  metaSpread: number | null
  metaSpread95: [number, number] | null
  /** 0 means the role average alone, 1 means this champion's games alone. */
  dataWeight: number | null
  opponents: number
  includedGames: number
  coverage: number
  unresolvedReason: string | null
}

export interface PublishedDamageSummary {
  observedDamageGames: number
  missingDamageGames: number
  /** Damage-volume-weighted: summed damage by type over summed total damage. */
  physicalShare: number | null
  magicShare: number | null
  trueShare: number | null
  /** Mean of per-game shares; each game counts equally. */
  perGameMean: { physical: number; magic: number; true: number } | null
}

/** `winRate` is pulled toward the role average by its uncertainty. */
type ExperienceResult = { winRate: number; games: number; players: number }

export type PublishedExperienceRow = Pick<PublishedTierRow, 'role' | 'championId' | 'newcomers' | 'mains'>

export interface PublishedTierRow {
  /** Standardized over a common opponent and pregame experience distribution. */
  adjustedWinRate?: number
  /** Average lead over the lane opponent at 14 minutes, pulled toward zero by its uncertainty. */
  lane14?: { gold: number; xp: number; games: number }
  /** Players with no earlier game on the champion among their last known games. */
  newcomers?: ExperienceResult
  mains?: ExperienceResult
  practice?: { withinPlayerPp: number; dropoutAdjusted: boolean; players: number }
  role: Role
  championId: number
  distinctGames: number
  wins: number
  winRate: number | null
  /** Wilson 95% interval at the effective sample size (repeated players). */
  wilson95: [number, number] | null
  /** Wilson 95% interval that treats every game as independent. */
  naiveWilson95: [number, number] | null
  designEffect: number
  effectiveGames: number
  pickShare: number
  /** Share of games with the champion picked in any role. */
  pickRate: number
  /** Share of games with a ban list where either team banned the champion; null without ban lists. */
  banRate: number | null
  /** Picked in any role or banned, over games with a ban list; the pick rate when there are no ban lists. */
  presence: number
  supported: boolean
  /**
   * The win rate against 50% under Benjamini-Hochberg control over every supported row of the
   * aggregate. Null below minRoleGames: those rows get no verdict.
   */
  versusHalf: HalfTest | null
  blindPick: PublishedBlindPickSummary
  damage: PublishedDamageSummary
}

export interface PublishedRoleSummary {
  role: Role
  totalAppearances: number
  observedChampions: number
  supportedChampions: number
  concentration: {
    threshold: number
    poolSize: number | null
    cumulativeShare: number | null
  }
  roleInteractions: RoleInteraction[]
  /** The fitted distribution of lane spreads in this role; null when no champion is estimated. */
  laneSpread: (Omit<MatchupSpreadGroup, 'role' | 'otherRole'> & {
    /** The lane passes the spread-signal rule; only then do pages rank and colour by per-champion values. */
    separatesChampions: boolean
  }) | null
}

export interface PublishedChampionsIndex {
  version: typeof PUBLISHED_CHAMPIONS_VERSION
  meta: PublishedCohortMeta
  champions: Record<string, PublishedChampionCatalogEntry>
  roles: PublishedRoleSummary[]
  tierRows: PublishedTierRow[]
  /** Champions without a tier row that were banned, or picked without a known role. Merged regions need their rates. */
  presenceOnly?: Pick<PublishedTierRow, 'championId' | 'pickRate' | 'banRate' | 'presence'>[]
  /** Pooled over every region, so it also lists champions without a tier row here. Older data has these results on the tier rows. */
  experience?: PublishedExperienceRow[]
  rankTiers?: Record<string, PublishedTierRow[]>
  detailBaseUrl: string
}

export interface PublishedSupportedCell {
  otherRole: Role
  otherChampionId: number
  distinctGames: number
  wins: number
  /** Weighted game total for this cell when rates are ladder-weighted (absent when unweighted). */
  weightedGames?: number
  winRate: number
  /** Wilson 95% interval at the effective sample size (repeated players on both sides). */
  wilson95: [number, number]
  expectedProbability: number
  /** Raw observed rate minus baseline; includes sampling noise. Do not rank by it. */
  association: number
  designEffect: number
  /** Posterior mean of the true association (hierarchical shrinkage). Rank by this value. */
  shrunkAssociation: number
  /** Share of the shrunken estimate that comes from this cell's own games (0 = role prior alone). */
  dataWeight: number
  shrunk95: [number, number]
  /** "above"/"below" when the shrunken 95% interval excludes zero. */
  evidence: 'above' | 'below' | 'unclear'
}

/** Compact on-disk tuple for observed cells below minCellGames: [otherRoleIdx, otherChampionId, distinctGames, wins]. */
export type PublishedInsufficientCellTuple = [number, number, number, number]

export interface PublishedInsufficientCell {
  otherRole: Role
  otherChampionId: number
  distinctGames: number
  wins: number
  winRate: number | null
  wilson95: [number, number] | null
}

/** The lane row is always published. Rows against another enemy role are left out when that role pair fails the spread-signal rule. */
export type PublishedMatchupSpread = Omit<MatchupSpread, 'role' | 'championId'>

export interface PublishedChampionRoleDetailRaw {
  role: Role
  summary: PublishedTierRow
  enemySupported: PublishedSupportedCell[]
  enemyInsufficient: PublishedInsufficientCellTuple[]
  allySupported: PublishedSupportedCell[]
  allyInsufficient: PublishedInsufficientCellTuple[]
  /** The lane entry (the blind-pick estimand), plus one entry per other enemy role whose role pair passes the spread-signal rule. */
  matchupSpread: PublishedMatchupSpread[]
  durationResults: DurationResult[]
  damage: DamageComposition | null
}

export interface PublishedChampionDetailRaw {
  version: typeof PUBLISHED_CHAMPIONS_VERSION
  championId: number
  scope: Scope
  minCellGames: number
  roles: PublishedChampionRoleDetailRaw[]
}

export interface PublishedChampionRoleDetail {
  role: Role
  summary: PublishedTierRow
  enemySupported: PublishedSupportedCell[]
  enemyInsufficient: PublishedInsufficientCell[]
  allySupported: PublishedSupportedCell[]
  allyInsufficient: PublishedInsufficientCell[]
  matchupSpread: PublishedMatchupSpread[]
  durationResults: DurationResult[]
  damage: DamageComposition | null
}

export interface PublishedChampionDetail {
  version: typeof PUBLISHED_CHAMPIONS_VERSION
  championId: number
  scope: Scope
  minCellGames: number
  roles: PublishedChampionRoleDetail[]
}

type Matchup = Pick<PublishedSupportedCell, 'otherRole' | 'otherChampionId' | 'distinctGames' | 'weightedGames' | 'expectedProbability' | 'shrunkAssociation'>

export function blindPickEstimate(row: PublishedTierRow, enemies: readonly Matchup[]): PublishedBlindPickMatchups | undefined {
  if (!row.supported || row.blindPick.status !== 'estimated') return
  const cells = enemies.filter(cell => cell.otherRole === row.role)
  const games = cells.reduce((sum, cell) => sum + cell.distinctGames, 0)
  if (!games || games !== row.blindPick.includedGames || cells.length !== row.blindPick.opponents) return
  const estimate = replyEstimate(cells)
  if (estimate) return { typical: estimate.typical, tough: estimate.tough, hardestId: estimate.hardestId }
}

export function replyEstimate(cells: readonly Matchup[]) {
  const matchups = cells.map(cell => ({
    id: cell.otherChampionId, role: cell.otherRole, games: cell.weightedGames ?? cell.distinctGames,
    rate: cell.expectedProbability + cell.shrunkAssociation,
  })).sort((a, b) => a.rate - b.rate || b.games - a.games)
  const games = matchups.reduce((sum, cell) => sum + cell.games, 0)
  if (!games) return
  // Count only the fraction of the last matchup needed to fill the bottom quarter.
  let remaining = games / 4
  let wins = 0
  for (const cell of matchups) {
    const weight = Math.min(remaining, cell.games)
    wins += weight * cell.rate
    remaining -= weight
    if (remaining <= 0) break
  }
  const tough = wins / (games / 4)
  const typical = matchups.reduce((sum, cell) => sum + cell.games * cell.rate, 0) / games
  return { typical, tough, hardestId: matchups[0].id, hardestRole: matchups[0].role }
}

/** Blind-pick rates of one champion-role, with the lane totals that tie them to their index row. */
export interface PublishedBlindPickRow {
  championId: number
  role: Role
  includedGames: number
  opponents: number
  matchups: PublishedBlindPickMatchups
  crossRole?: PublishedBlindPickSummary['crossRole']
}

/** Every role's blind-pick rates in one file, so the ranking needs no champion detail files. */
export interface PublishedBlindPicks {
  version: typeof PUBLISHED_CHAMPIONS_VERSION
  scope: Pick<Scope, 'platform' | 'patch'>
  rows: PublishedBlindPickRow[]
}

type BlindPickSource = Pick<PublishedChampionDetailRaw, 'championId' | 'scope'> & {
  roles: Pick<PublishedChampionRoleDetailRaw, 'role' | 'enemySupported'>[]
}

/** Leaves out details of another region or patch, and roles whose lane totals differ from the index. */
export function buildBlindPicks(index: PublishedChampionsIndex, details: Iterable<BlindPickSource>): PublishedBlindPicks {
  const { platform, patch } = index.meta.scope
  const byChampion = new Map<number, BlindPickSource>()
  for (const detail of details) {
    if (detail.scope.platform === platform && detail.scope.patch === patch) byChampion.set(detail.championId, detail)
  }
  const rows = index.tierRows.flatMap((row): PublishedBlindPickRow[] => {
    const lane = byChampion.get(row.championId)?.roles.find(entry => entry.role === row.role)
    const matchups = lane && blindPickEstimate(row, lane.enemySupported)
    if (!matchups) return []
    const { championId, role, blindPick: { includedGames, opponents } } = row
    return [{ championId, role, includedGames, opponents, matchups,
      crossRole: replyEstimate(lane.enemySupported.filter(cell => cell.otherRole !== role)) }]
  })
  return { version: PUBLISHED_CHAMPIONS_VERSION, scope: { platform, patch }, rows }
}

export function parsePublishedBlindPicks(value: unknown, index: PublishedChampionsIndex): PublishedBlindPicks {
  const { platform, patch } = index.meta.scope
  if (!isObject(value) || value.version !== PUBLISHED_CHAMPIONS_VERSION || !Array.isArray(value.rows)
    || !isObject(value.scope) || value.scope.platform !== platform || value.scope.patch !== patch) {
    throw new Error('Published blind picks do not match the champions index')
  }
  return value as unknown as PublishedBlindPicks
}

export function isRole(value: unknown): value is Role {
  return (ROLES as readonly unknown[]).includes(value)
}

export function roleIndex(role: Role): number {
  return ROLE_INDEX[role]
}

export function decodeInsufficientTuple(tuple: PublishedInsufficientCellTuple): PublishedInsufficientCell {
  const [rIdx, otherChampionId, distinctGames, wins] = tuple
  const otherRole = ROLES[rIdx]
  if (!otherRole) throw new Error(`Invalid insufficient-cell role index: ${String(rIdx)}`)
  const observed = rate(wins, distinctGames)
  return {
    otherRole,
    otherChampionId,
    distinctGames: observed.distinctGames,
    wins: observed.wins,
    winRate: observed.winRate,
    wilson95: observed.wilson95,
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function parsePublishedChampionsIndex(value: unknown): PublishedChampionsIndex {
  if (!isObject(value) || value.version !== PUBLISHED_CHAMPIONS_VERSION) {
    throw new Error(`Published champions index must have version ${PUBLISHED_CHAMPIONS_VERSION}`)
  }
  if (!isObject(value.meta) || !isObject(value.champions) || !Array.isArray(value.roles) || !Array.isArray(value.tierRows)) {
    throw new Error('Published champions index is missing required sections')
  }
  if (typeof value.detailBaseUrl !== 'string' || !value.detailBaseUrl) {
    throw new Error('Published champions index is missing detailBaseUrl')
  }
  const meta = value.meta as Record<string, unknown>
  if (!isObject(meta.scope) || !isObject(meta.source) || !isObject(meta.coverage) || !isObject(meta.methods) || !isObject(meta.thresholds) || !isObject(meta.poolCoverage)) {
    throw new Error('Published champions index metadata is incomplete')
  }
  return value as unknown as PublishedChampionsIndex
}

export function parsePublishedChampionDetail(value: unknown, expectedChampionId?: number): PublishedChampionDetail {
  if (!isObject(value) || value.version !== PUBLISHED_CHAMPIONS_VERSION) {
    throw new Error(`Published champion detail must have version ${PUBLISHED_CHAMPIONS_VERSION}`)
  }
  if (typeof value.championId !== 'number' || !Number.isInteger(value.championId) || value.championId <= 0) {
    throw new Error('Published champion detail has invalid championId')
  }
  if (expectedChampionId !== undefined && value.championId !== expectedChampionId) {
    throw new Error(`Published champion detail mismatch: expected ${expectedChampionId}, got ${value.championId}`)
  }
  if (!Array.isArray(value.roles)) {
    throw new Error('Published champion detail is missing roles')
  }
  const raw = value as unknown as PublishedChampionDetailRaw
  return {
    version: raw.version,
    championId: raw.championId,
    scope: raw.scope,
    minCellGames: raw.minCellGames,
    roles: raw.roles.map(roleEntry => ({
      ...roleEntry,
      enemyInsufficient: roleEntry.enemyInsufficient.map(decodeInsufficientTuple),
      allyInsufficient: roleEntry.allyInsufficient.map(decodeInsufficientTuple),
    })),
  }
}

export function championCatalogEntry(
  champions: Record<string, PublishedChampionCatalogEntry>,
  championId: number,
): PublishedChampionCatalogEntry {
  return champions[String(championId)] ?? {
    id: championId,
    name: `Champion #${championId}`,
    ddragonId: '',
  }
}
