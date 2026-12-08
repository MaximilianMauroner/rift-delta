import type {
  ChampionAnalysis,
  ChampionVariability,
  DamageComposition,
  DurationResult,
  DurationWindow,
  Role,
  RoleInteraction,
  Scope,
  WithinRoleVariability,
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
}

export interface PublishedMethodNotes {
  version: 'rift-delta-champions-1'
  winRate: string
  pickShare: string
  association: string
  blindPick: string
  similarity: string
  damage: string
  duration: string
  durationWindows: DurationWindow[]
}

export interface PublishedCohortMeta {
  version: 1
  generatedAt: string
  source: {
    kind: 'riot' | 'synthetic' | 'other-recorded'
    id: string
    collectedAt: string
    selectionDescription: string
    caveat: string
    archiveStats?: PublishedArchiveStats
  }
  scope: Scope
  window: { start: string; end: string }
  thresholds: {
    minRoleGames: number
    minCellGames: number
    minSimilarityDimensions: number
    concentrationThreshold: number
  }
  methods: PublishedMethodNotes
  coverage: ChampionAnalysis['coverage']
}

export interface PublishedBlindPickSummary {
  laneExcessSd: number | null
  laneObservedSd: number | null
  laneSamplingSd: number | null
  laneCoverage: number | null
  laneSupportedCells: number
  allEnemyDownsideRms: number | null
  allEnemyWeightedSd: number | null
  allEnemySupportedCells: number
  status: 'supported' | 'insufficient'
}

export interface PublishedDamageSummary {
  observedDamageGames: number
  missingDamageGames: number
  physicalShare: number | null
  magicShare: number | null
  trueShare: number | null
}

export interface PublishedTierRow {
  role: Role
  championId: number
  distinctGames: number
  wins: number
  winRate: number | null
  wilson95: [number, number] | null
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
  version: 1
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
  wilson95: [number, number]
  expectedProbability: number
  association: number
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

export interface PublishedSharedMatchupHighlight {
  otherRole: Role
  otherChampionId: number
  focalAssociation: number
  similarAssociation: number
}

export interface PublishedSimilarChampion {
  championId: number
  commonOpponentDimensions: number
  associationRmse: number
  centeredCorrelation: number | null
  sharedTough: PublishedSharedMatchupHighlight[]
  sharedFavorable: PublishedSharedMatchupHighlight[]
  reason: string
}

export interface PublishedChampionRoleDetailRaw {
  role: Role
  summary: PublishedTierRow
  enemySupported: PublishedSupportedCell[]
  enemyInsufficient: PublishedInsufficientCellTuple[]
  allySupported: PublishedSupportedCell[]
  allyInsufficient: PublishedInsufficientCellTuple[]
  variability: {
    enemy: ChampionVariability | null
    ally: ChampionVariability | null
    withinRoleEnemy: WithinRoleVariability[]
    withinRoleAlly: WithinRoleVariability[]
  }
  similarChampions: PublishedSimilarChampion[]
  durationResults: DurationResult[]
  damage: DamageComposition | null
}

export interface PublishedChampionDetailRaw {
  version: 1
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
  variability: {
    enemy: ChampionVariability | null
    ally: ChampionVariability | null
    withinRoleEnemy: WithinRoleVariability[]
    withinRoleAlly: WithinRoleVariability[]
  }
  similarChampions: PublishedSimilarChampion[]
  durationResults: DurationResult[]
  damage: DamageComposition | null
}

export interface PublishedChampionDetail {
  version: 1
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
  if (!isObject(value) || value.version !== 1) {
    throw new Error('Published champions index must have version 1')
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
  if (!isObject(value) || value.version !== 1) {
    throw new Error('Published champion detail must have version 1')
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
  const rank = meta.scope.rankSnapshotLabel ? ` ${meta.scope.rankSnapshotLabel}` : ''
  const games = meta.coverage.distinctGames.toLocaleString('en-US')
  return `${meta.scope.platform}${rank} · Patch ${meta.scope.patch} · ${games} games`
}
