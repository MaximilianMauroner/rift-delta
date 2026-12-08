import type {
  ChampionAnalysis,
  DamageComposition,
  DurationResult,
  DurationWindow,
  MatchupSpread,
  Role,
  RoleInteraction,
  Scope,
} from './types.ts'
import { rate } from './internal/statistics.ts'

export const CHAMPION_ROLES: readonly Role[] = ['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY']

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

export const PUBLISHED_CHAMPIONS_VERSION = 2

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
  version: 'rift-delta-champions-2'
  winRate: string
  pickShare: string
  association: string
  shrinkage: string
  clustering: string
  blindPick: string
  similarity: string
  damage: string
  duration: string
  durationWindows: DurationWindow[]
}

/** Before/after numbers for one list-building method. */
export interface PublishedListCheck {
  /** Listed best/worst entries across all champion scopes. */
  listedEntries: number
  /** Scopes (champion-role × enemy-lane or ally) with at least one listed entry. */
  scopesWithEntries: number
  /** Mean |association| of listed entries, in fractions (raw for "before", shrunken for "after"). */
  meanAbsListed: number | null
}

export interface PublishedValidation {
  version: 1
  seed: number
  nullSimulation: {
    permutations: number
    description: string
    observed: { before: PublishedListCheck; after: PublishedListCheck; clearCells: number; priorSd: PublishedPriorSdRange }
    permuted: {
      before: PublishedListCheck
      after: PublishedListCheck
      clearCellsMean: number
      clearCellsMax: number
      /** Over all runs and role-pair groups. */
      priorSd: PublishedPriorSdRange
    }
    /** Mean permuted clear cells over observed clear cells: an empirical false-discovery estimate. */
    estimatedFalseDiscoveryShare: number | null
  }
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
  }
  /** Whether same-role enemy-matchup profiles differ beyond sampling noise (the similarity signal). */
  similarity: {
    minDimensions: number
    observed: PublishedProfileSignal
    /** Averaged over the permutation runs. */
    permuted: PublishedProfileSignal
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
    shortestBucket: { label: string; buckets: number; maxShift: number | null; medianShift: number | null; bucketsChangingClearOf50: number }
  }
  extremes: {
    supportedCells: number
    medianGamesAll: number | null
    medianGamesTop200Raw: number | null
    medianGamesTop200Shrunk: number | null
  }
  summary: string[]
}

export interface PublishedProfileSignal {
  /** Same-role pairs with at least minDimensions shared opponents. */
  pairs: number
  /** Mean of (Σ w d² − k)/√(2k); about 0 when profiles differ only by noise. */
  meanExcessZ: number | null
  /** Share of pairs whose profile difference exceeds noise at the one-sided 5% level. */
  shareBeyondNoise: number | null
}

/** Posterior-mean prior SD τ across the relation and role-pair groups. */
export interface PublishedPriorSdRange {
  mean: number
  max: number
  /** Largest one-sided 95% upper bound. */
  maxUpper95: number
}

export interface PublishedStabilityCheck {
  /** Early-half listed cells that also appear in the late half. */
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

export interface PublishedCohortMeta {
  version: 2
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
    minSimilarityDimensions: number
    priorMinGames: number
    concentrationThreshold: number
  }
  methods: PublishedMethodNotes
  coverage: ChampionAnalysis['coverage']
  /** Pooled intra-player correlation of results on the same champion-role. */
  playerCorrelation: number
  validation: PublishedValidation | null
}

/**
 * Blind-pick risk: game-weighted SD of true lane-matchup associations over the lane
 * opponents this champion faced (counter-picks included at their observed rate).
 */
export interface PublishedBlindPickSummary {
  estimand: 'lane-matchup-spread'
  status: 'estimated' | 'unresolved'
  spread: number | null
  spread95: [number, number] | null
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

export interface PublishedTierRow {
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
  presence: number
  supported: boolean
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
}

export interface PublishedChampionsIndex {
  version: 2
  meta: PublishedCohortMeta
  champions: Record<string, PublishedChampionCatalogEntry>
  roles: PublishedRoleSummary[]
  tierRows: PublishedTierRow[]
  detailBaseUrl: string
}

export interface PublishedSupportedCell {
  otherRole: Role
  otherChampionId: number
  distinctGames: number
  wins: number
  winRate: number
  /** Wilson 95% interval at the effective sample size (repeated players on both sides). */
  wilson95: [number, number]
  expectedProbability: number
  /** Raw observed rate minus baseline; includes sampling noise. Do not rank by it. */
  association: number
  designEffect: number
  /** Posterior mean of the true association (hierarchical shrinkage). Rank by this value. */
  shrunkAssociation: number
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

/** A shared opponent where both champions' shrunken intervals exclude zero in the same direction. */
export interface PublishedSharedMatchupHighlight {
  otherRole: Role
  otherChampionId: number
  /** Shrunken associations. */
  focalAssociation: number
  similarAssociation: number
}

export interface PublishedSimilarChampion {
  championId: number
  commonOpponentDimensions: number
  /** Precision-weighted, noise-corrected RMS difference of the true association profiles (0 when within noise). */
  noiseCorrectedDistance: number
  /** One-sided 95% upper bound of that distance. Lists rank by it, smallest first. */
  distanceUpper95: number
  /** Raw RMS difference of observed associations (includes noise). */
  associationRmse: number
  centeredCorrelation: number | null
  sharedTough: PublishedSharedMatchupHighlight[]
  sharedFavorable: PublishedSharedMatchupHighlight[]
  reason: string
}

export type PublishedMatchupSpread = Omit<MatchupSpread, 'role' | 'championId'>

export interface PublishedChampionRoleDetailRaw {
  role: Role
  summary: PublishedTierRow
  enemySupported: PublishedSupportedCell[]
  enemyInsufficient: PublishedInsufficientCellTuple[]
  allySupported: PublishedSupportedCell[]
  allyInsufficient: PublishedInsufficientCellTuple[]
  /** One entry per enemy role faced; the lane entry is the blind-pick estimand. */
  matchupSpread: PublishedMatchupSpread[]
  similarChampions: PublishedSimilarChampion[]
  durationResults: DurationResult[]
  damage: DamageComposition | null
}

export interface PublishedChampionDetailRaw {
  version: 2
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
  similarChampions: PublishedSimilarChampion[]
  durationResults: DurationResult[]
  damage: DamageComposition | null
}

export interface PublishedChampionDetail {
  version: 2
  championId: number
  scope: Scope
  minCellGames: number
  roles: PublishedChampionRoleDetail[]
}

export function isRole(value: unknown): value is Role {
  return value === 'TOP' || value === 'JUNGLE' || value === 'MIDDLE' || value === 'BOTTOM' || value === 'UTILITY'
}

export function roleIndex(role: Role): number {
  return CHAMPION_ROLES.indexOf(role)
}

export function decodeInsufficientTuple(tuple: PublishedInsufficientCellTuple): PublishedInsufficientCell {
  const [rIdx, otherChampionId, distinctGames, wins] = tuple
  const otherRole = CHAMPION_ROLES[rIdx]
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
  if (!isObject(meta.scope) || !isObject(meta.source) || !isObject(meta.coverage) || !isObject(meta.methods) || !isObject(meta.thresholds)) {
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

export function formatCohortHeadline(meta: PublishedCohortMeta): string {
  const population = meta.source.samplingFrame?.label ?? meta.scope.rankSnapshotLabel ?? `${meta.scope.platform} sample`
  const games = meta.coverage.distinctGames.toLocaleString('en-US')
  return `${population} · Patch ${meta.scope.patch} · ${games} games`
}
