import { replayEvidenceArtifact } from './replayEvidence.ts'
import { readReplayEvidence } from '../queries/replayEvidence.ts'
import {
  createPlayerDirectory,
  createRegionHistory,
  createMatchHistoryArtifacts,
  createStaticRankingSummaryData,
  createTeamDirectory,
  createTeamHistoryArtifacts,
  createTournamentMovementArtifacts,
} from '../projections/snapshot.ts'
import {
  parsePublicPlayerDirectory,
  parsePublicRankingManifest,
  parsePublicRankingShard,
  parsePublicRegionHistory,
  parsePublicMatchHistoryCatalog,
  parsePublicMatchHistoryIndex,
  parsePublicMatchHistoryPage,
  parsePublicTeamDirectory,
  parsePublicTeamHistoryIndex,
  parsePublicTeamHistoryShard,
  parsePublicTournamentMovementIndex,
  parsePublicTournamentMovementShard,
  runIdForArtifact,
  scopeArtifactFileNameForKey,
  teamHistoryShardFileName,
  tournamentMovementShardFileName,
} from './schema.ts'
import { canonicalPublicLogicalPath } from './logicalPath.mjs'
import { artifactReferences, assertReferenceClosure } from './logicalReferences.mjs'
import type { TournamentInstanceId } from '../evidence/internationalTournaments.ts'

type StaticRankingData = Parameters<typeof createStaticRankingSummaryData>[0]

export type PublicArtifactWrite = {
  family: 'manifest' | 'scope' | 'entity' | 'history'
  relativePath: string
  url: string
  value: unknown
  contents: string
  validate: (value: unknown) => unknown
}

/**
 * A published index with one file per entry, built outside the ranking domain. The writer selects, versions and
 * validates its writes like its own families, so incremental refreshes and reference checks cover it.
 */
export type PublicArtifactFamily = {
  indexPath: string
  shardDir: string
  /** The manifest field that links to the index. */
  manifestUrlKey: 'scoutingIndexUrl' | 'tournamentReportIndexUrl'
  create: (urlForPath: (relativePath: string) => string) => { index: unknown; shards: Readonly<Record<string, unknown>> }
  validateIndex: (value: unknown) => unknown
  /** Validates one file against the index that links to it. */
  validateShard: (index: unknown) => (value: unknown) => unknown
}

export type PublicArtifactWritePlan = {
  manifest: ReturnType<typeof createStaticRankingSummaryData>['manifest']
  snapshots: ReturnType<typeof createStaticRankingSummaryData>['snapshots']
  writes: PublicArtifactWrite[]
  budgets: typeof PUBLIC_ARTIFACT_BUDGETS
}

export const PUBLIC_ARTIFACT_BUDGETS = {
  manifestBytes: 500_000,
  defaultScopeBytes: 1_000_000,
  // Lazy-loaded directory includes nine coverage-aware stats across player scopes.
  playersBytes: 1_800_000,
  archivePageBytes: 512_000,
} as const

export const PUBLIC_ARTIFACT_PATHS = {
  manifest: 'ranking-summary.json',
  replayPredictions: 'evaluation/replay-predictions.json',
  players: 'entities/players.json',
  teams: 'entities/teams.json',
  teamHistoryIndex: 'history/team-series/index.json',
  teamHistoryShardDir: 'history/team-series',
  regionHistory: 'history/region-series.json',
  tournamentMovementIndex: 'history/tournament-moves/index.json',
  tournamentMovementShardDir: 'history/tournament-moves',
  matchHistoryIndex: 'matches/index.json',
  matchHistoryShardDir: 'matches',
  matchHistoryPageDir: 'matches/pages',
  scopeDir: 'scopes',
} as const

export function localPublicDataUrl(relativePath: string) {
  return `/data/${relativePath}`
}

export function versionedPublicDataUrl(relativePath: string, version: string) {
  return `${localPublicDataUrl(relativePath)}?v=${encodeURIComponent(version)}`
}

export function publicScopeArtifactPath(key: string) {
  return `${PUBLIC_ARTIFACT_PATHS.scopeDir}/${scopeArtifactFileNameForKey(key)}`
}

export function publicTeamHistoryShardPath(key: string) {
  return `${PUBLIC_ARTIFACT_PATHS.teamHistoryShardDir}/${encodeURIComponent(teamHistoryShardFileName(key))}`
}

export function publicTournamentMovementShardPath(id: TournamentInstanceId) {
  return `${PUBLIC_ARTIFACT_PATHS.tournamentMovementShardDir}/${tournamentMovementShardFileName(id)}`
}

export function publicMatchHistoryShardPath(key: string) {
  return `${PUBLIC_ARTIFACT_PATHS.matchHistoryShardDir}/${scopeArtifactFileNameForKey(key)}`
}

export function publicMatchHistoryPagePath(key: string, page: number) {
  return `${PUBLIC_ARTIFACT_PATHS.matchHistoryPageDir}/${scopeArtifactFileNameForKey(key).replace(/\.json$/, '')}-${page}.json`
}

export function createPublicArtifactWritePlan(
  data: StaticRankingData,
  {
    fullSnapshotUrl,
    affectedLogicalPaths,
    retainedLogicalPaths = new Set(),
    previousArtifacts,
    families = [],
  }: {
    fullSnapshotUrl?: string
    /** Optional dependency plan; omitted for the authoritative full writer. */
    affectedLogicalPaths?: ReadonlySet<string>
    /** Logical paths of the verified active generation that partial writes may reference without rewriting. */
    retainedLogicalPaths?: ReadonlySet<string>
    /** Verified semantic values from the active generation, used to merge partial indexes. */
    previousArtifacts?: Readonly<Record<string, unknown>>
    families?: readonly PublicArtifactFamily[]
  } = {},
): PublicArtifactWritePlan {
  const artifactVersion = runIdForArtifact({
    generatedAt: data.generatedAt,
    modelVersion: data.model.version,
    modelConfigHash: data.model.configHash,
  })
  const versionedUrlForPath = (relativePath: string) => versionedPublicDataUrl(relativePath, artifactVersion)
  const selected = (relativePath: string) => !affectedLogicalPaths || affectedLogicalPaths.has(relativePath)
  const selectedFamily = (indexPath: string, prefix: string) => !affectedLogicalPaths
    || selected(indexPath)
    || [...affectedLogicalPaths].some((path) => path.startsWith(`${prefix}/`))
  const previous = (relativePath: string) => previousArtifacts?.[`/data/${relativePath}`]
  const playerDirectory = selected(PUBLIC_ARTIFACT_PATHS.players)
    ? data.precomputedPlayerDirectory ?? createPlayerDirectory(data)
    : undefined
  const teamDirectory = selected(PUBLIC_ARTIFACT_PATHS.teams) ? createTeamDirectory(data) : undefined
  const teamHistory = selectedFamily(PUBLIC_ARTIFACT_PATHS.teamHistoryIndex, PUBLIC_ARTIFACT_PATHS.teamHistoryShardDir)
    ? createTeamHistoryArtifacts(data, {
        teamHistoryUrlForKey: (key) => versionedUrlForPath(publicTeamHistoryShardPath(key)),
      })
    : undefined
  const regionHistory = selected(PUBLIC_ARTIFACT_PATHS.regionHistory) ? createRegionHistory(data) : undefined
  const tournamentMovements = selectedFamily(PUBLIC_ARTIFACT_PATHS.tournamentMovementIndex, PUBLIC_ARTIFACT_PATHS.tournamentMovementShardDir)
    ? createTournamentMovementArtifacts(data, {
        tournamentMovementUrlForId: (id) => versionedUrlForPath(publicTournamentMovementShardPath(id)),
      })
    : undefined
  const matchHistory = selectedFamily(PUBLIC_ARTIFACT_PATHS.matchHistoryIndex, PUBLIC_ARTIFACT_PATHS.matchHistoryShardDir)
    ? createMatchHistoryArtifacts(data, {
        matchHistoryCatalogUrlForKey: (key) => versionedUrlForPath(publicMatchHistoryShardPath(key)),
        matchHistoryPageUrlForKey: (key, page) => versionedUrlForPath(publicMatchHistoryPagePath(key, page)),
      })
    : undefined
  const familyWrites = families.flatMap((family) => {
    if (!selectedFamily(family.indexPath, family.shardDir)) return []
    const { index, shards } = family.create(versionedUrlForPath)
    const validateShard = family.validateShard(index)
    return [
      write('entity', family.indexPath, index, family.validateIndex),
      ...Object.entries(shards).map(([path, shard]) => write('entity', path, shard, validateShard)),
    ]
  })
  // Only the family knows which files a change touches, so a selected family keeps every file and the caller compares digests.
  const closurePaths = affectedLogicalPaths && familyWrites.length
    ? new Set([...affectedLogicalPaths, ...familyWrites.map((entry) => entry.relativePath)])
    : affectedLogicalPaths
  const familyUrls = Object.fromEntries(families.map((family) => [family.manifestUrlKey, versionedUrlForPath(family.indexPath)]))
  const summary = createStaticRankingSummaryData(data, {
    ...familyUrls,
    fullSnapshotUrl,
    playerDirectoryUrl: versionedUrlForPath(PUBLIC_ARTIFACT_PATHS.players),
    teamDirectoryUrl: versionedUrlForPath(PUBLIC_ARTIFACT_PATHS.teams),
    teamHistoryIndexUrl: versionedUrlForPath(PUBLIC_ARTIFACT_PATHS.teamHistoryIndex),
    regionHistoryUrl: versionedUrlForPath(PUBLIC_ARTIFACT_PATHS.regionHistory),
    tournamentMovementIndexUrl: versionedUrlForPath(PUBLIC_ARTIFACT_PATHS.tournamentMovementIndex),
    matchHistoryIndexUrl: versionedUrlForPath(PUBLIC_ARTIFACT_PATHS.matchHistoryIndex),
    replayPredictionsUrl: versionedUrlForPath(PUBLIC_ARTIFACT_PATHS.replayPredictions),
    snapshotUrlForKey: (key) => versionedUrlForPath(publicScopeArtifactPath(key)),
  })
  const mergedSummaryManifest = mergeRecordIndex(summary.manifest, previous(PUBLIC_ARTIFACT_PATHS.manifest), 'snapshotIndex')
  const mergedTeamHistoryIndex = teamHistory ? mergeRecordIndex(teamHistory.index, previous(PUBLIC_ARTIFACT_PATHS.teamHistoryIndex), 'scopeIndex') : undefined
  const mergedMatchHistoryIndex = matchHistory ? mergeRecordIndex(matchHistory.index, previous(PUBLIC_ARTIFACT_PATHS.matchHistoryIndex), 'scopeIndex') : undefined
  const mergedTournamentMovementIndex = tournamentMovements ? mergeArrayIndex(tournamentMovements.index, previous(PUBLIC_ARTIFACT_PATHS.tournamentMovementIndex), 'tournaments', 'id') : undefined
  const mergedRegionHistory = regionHistory ? mergeRecordIndex(regionHistory, previous(PUBLIC_ARTIFACT_PATHS.regionHistory), 'scopes') : undefined

  const allWrites: PublicArtifactWrite[] = [
    ...(selected(PUBLIC_ARTIFACT_PATHS.replayPredictions) ? [write('history', PUBLIC_ARTIFACT_PATHS.replayPredictions, replayEvidenceArtifact(data.replayEvidence, data.generatedAt), readReplayEvidence)] : []),
    ...(playerDirectory ? [write('entity', PUBLIC_ARTIFACT_PATHS.players, playerDirectory, parsePublicPlayerDirectory)] : []),
    ...familyWrites,
    ...(teamDirectory ? [write('entity', PUBLIC_ARTIFACT_PATHS.teams, teamDirectory, parsePublicTeamDirectory)] : []),
    ...(selected(PUBLIC_ARTIFACT_PATHS.teamHistoryIndex) && mergedTeamHistoryIndex ? [write('history', PUBLIC_ARTIFACT_PATHS.teamHistoryIndex, mergedTeamHistoryIndex, parsePublicTeamHistoryIndex)] : []),
    ...Object.entries(teamHistory?.shards ?? {}).map(([key, shard]) => (
      write('history', publicTeamHistoryShardPath(key), shard, parsePublicTeamHistoryShard)
    )),
    ...(mergedRegionHistory ? [write('history', PUBLIC_ARTIFACT_PATHS.regionHistory, mergedRegionHistory, parsePublicRegionHistory)] : []),
    ...(selected(PUBLIC_ARTIFACT_PATHS.tournamentMovementIndex) && mergedTournamentMovementIndex ? [write('history', PUBLIC_ARTIFACT_PATHS.tournamentMovementIndex, mergedTournamentMovementIndex, parsePublicTournamentMovementIndex)] : []),
    ...Object.entries(tournamentMovements?.shards ?? {}).map(([id, shard]) => (
      write('history', publicTournamentMovementShardPath(id as TournamentInstanceId), shard, parsePublicTournamentMovementShard)
    )),
    ...(selected(PUBLIC_ARTIFACT_PATHS.matchHistoryIndex) && mergedMatchHistoryIndex ? [write('history', PUBLIC_ARTIFACT_PATHS.matchHistoryIndex, mergedMatchHistoryIndex, parsePublicMatchHistoryIndex)] : []),
    ...Object.entries(matchHistory?.catalogs ?? {}).map(([key, catalog]) => (
      write('history', publicMatchHistoryShardPath(key), catalog, parsePublicMatchHistoryCatalog)
    )),
    ...Object.entries(matchHistory?.pages ?? {}).flatMap(([key, pages]) => Object.entries(pages).map(([page, shard]) => (
      write('history', publicMatchHistoryPagePath(key, Number(page)), shard, parsePublicMatchHistoryPage)
    ))),
    ...Object.entries(summary.snapshots).map(([key, snapshot]) => (
      write('scope', publicScopeArtifactPath(key), snapshot, parsePublicRankingShard)
    )),
    ...(selected(PUBLIC_ARTIFACT_PATHS.manifest) ? [write('manifest', PUBLIC_ARTIFACT_PATHS.manifest, mergedSummaryManifest, parsePublicRankingManifest, true)] : []),
  ]

  assertPublicArtifactBudgets(allWrites, data.defaultSnapshotKey)

  return {
    manifest: mergedSummaryManifest,
    snapshots: summary.snapshots,
    writes: transitiveWriteClosure(allWrites, closurePaths, retainedLogicalPaths),
    budgets: PUBLIC_ARTIFACT_BUDGETS,
  }
}

function transitiveWriteClosure(
  writes: PublicArtifactWrite[],
  affectedLogicalPaths: ReadonlySet<string> | undefined,
  retainedLogicalPaths: ReadonlySet<string>,
) {
  const generated = new Map(writes.map((entry) => [canonicalPublicLogicalPath(entry.url), entry]))
  const retained = new Set([...retainedLogicalPaths].map(canonicalPublicLogicalPath))
  const selected = affectedLogicalPaths
    ? new Map([...generated].filter(([, entry]) => affectedLogicalPaths.has(entry.relativePath)))
    : generated
  const edges = new Map<string, string[]>()
  for (const [logicalPath, entry] of selected) {
    const targets = artifactReferences(entry.value as Record<string, unknown>)
    edges.set(logicalPath, targets)
    if (!affectedLogicalPaths) continue
    for (const target of targets) {
      const write = generated.get(target)
      if (write && !retained.has(target)) selected.set(target, write)
    }
  }
  assertReferenceClosure(edges, new Set([...selected.keys(), ...retained]))
  if (selected.size === writes.length) return writes
  const selectedWrites = new Set(selected.values())
  return writes.filter((entry) => selectedWrites.has(entry))
}

function mergeRecordIndex<T extends Record<string, unknown>>(current: T, previous: unknown, key: string): T {
  if (!previous || typeof previous !== 'object' || Array.isArray(previous)) return current
  const before = (previous as Record<string, unknown>)[key]
  const after = current[key]
  if (!before || typeof before !== 'object' || Array.isArray(before)
    || !after || typeof after !== 'object' || Array.isArray(after)) return current
  return { ...current, [key]: { ...(before as Record<string, unknown>), ...(after as Record<string, unknown>) } }
}

function mergeArrayIndex<T extends Record<string, unknown>>(current: T, previous: unknown, key: string, identityKey: string): T {
  if (!previous || typeof previous !== 'object' || Array.isArray(previous)) return current
  const before = (previous as Record<string, unknown>)[key]
  const after = current[key]
  if (!Array.isArray(before) || !Array.isArray(after)) return current
  const merged = new Map<string, unknown>()
  for (const entry of [...before, ...after]) {
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const identity = (entry as Record<string, unknown>)[identityKey]
      if (typeof identity === 'string') merged.set(identity, entry)
    }
  }
  return { ...current, [key]: [...merged.values()] }
}

export function assertPublicArtifactBudgets(writes: PublicArtifactWrite[], defaultSnapshotKey: string) {
  const manifest = writes.find((entry) => entry.relativePath === PUBLIC_ARTIFACT_PATHS.manifest)
  const defaultScope = writes.find((entry) => entry.relativePath === publicScopeArtifactPath(defaultSnapshotKey))

  if (manifest) {
    const manifestBytes = byteLength(manifest.contents)
    if (manifestBytes > PUBLIC_ARTIFACT_BUDGETS.manifestBytes) {
      throw new Error(`Public manifest budget exceeded: ${manifestBytes} bytes > ${PUBLIC_ARTIFACT_BUDGETS.manifestBytes} bytes`)
    }
  }
  if (defaultScope) {
    const defaultScopeBytes = byteLength(defaultScope.contents)
    if (defaultScopeBytes > PUBLIC_ARTIFACT_BUDGETS.defaultScopeBytes) {
      throw new Error(`Default ranking scope budget exceeded: ${defaultScopeBytes} bytes > ${PUBLIC_ARTIFACT_BUDGETS.defaultScopeBytes} bytes`)
    }
  }
}

declare const Buffer: { byteLength(value: string, encoding?: string): number } | undefined

function byteLength(value: string) {
  return typeof Buffer !== 'undefined' ? Buffer.byteLength(value, 'utf8') : new TextEncoder().encode(value).length
}

function write(
  family: PublicArtifactWrite['family'],
  relativePath: string,
  value: unknown,
  validate: (value: unknown) => unknown,
  pretty = false,
): PublicArtifactWrite {
  let overriddenContents: string | undefined
  return {
    family,
    relativePath,
    url: localPublicDataUrl(relativePath),
    value,
    get contents() { return overriddenContents ?? `${JSON.stringify(this.value, null, pretty ? 2 : 0)}\n` },
    set contents(contents: string) { overriddenContents = contents },
    validate,
  }
}
