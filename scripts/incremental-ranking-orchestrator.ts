import { type TournamentReportInput, retainTournamentReportInput, TOURNAMENT_REPORT_INDEX_PATH, TOURNAMENT_REPORT_SHARD_DIR } from '../src/domains/rankings/build.ts'
import { diagnosticBegin, diagnosticEnd } from './benchmark-diagnostics.mjs'
import { mapBucketObjects } from './bucket-object-concurrency.mjs'
import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { buildCausalContextIdentity, causalInputRow, CAUSAL_PREFIX_SCHEMA_VERSION, type CausalInputRow, type CausalSurfaceId } from '../src/domains/rankings/build.ts'
import { affectedPublicArtifacts, assertArtifactDependencyPlanMatchesSemanticChanges, type ArtifactScopeDependency, type PublicArtifactChange } from '../src/lib/incremental/artifactDependencies.ts'
import { buildCanonicalMatchLedger, canonicalMatchLedgerKey, classifyRankingChange, parseCanonicalMatchLedger } from '../src/lib/incremental/changeClassifier.ts'
import { buildExternalCausalBundle, reconcileExternalCausalBundle, REQUIRED_EXTERNAL_CAUSAL_SURFACES, type ExternalCausalBundle, type ExternalCausalSurfaceInput } from '../src/domains/rankings/build.ts'
import { parseProPublication, rankingSourceList, replayRankingState } from '../src/domains/rankings/build.ts'
import { compareSemanticArtifactMaps, type SemanticArtifactMap } from '../src/lib/incremental/semanticParity.ts'
import { stableDigest, stableJson, type CanonicalMatchLedger, type RankingChangeClassification } from '../src/domains/rankings/build.ts'
import { SCOUTING_INDEX_PATH, SCOUTING_SHARD_DIR } from '../src/domains/scouting/build.ts'
import { createRatingEventContext, createRatingReplayContext, replayRatingDates, transparentGprModelMetadata } from '../src/domains/rankings/build.ts'
import { RATING_CHECKPOINT_SCHEMA_VERSION, encodeRatingCheckpointEnvelope, selectSafeCheckpoint } from '../src/domains/rankings/build.ts'
import { buildRatingCheckpointEventContract, reconcileRatingCheckpointEvents } from '../src/domains/rankings/build.ts'
import { PUBLIC_ARTIFACT_SCHEMA_VERSION, artifactMetaFor, snapshotKey } from '../src/domains/rankings/published-read.ts'
import { PUBLIC_ARTIFACT_PATHS, publicMatchHistoryPagePath, publicMatchHistoryShardPath, publicScopeArtifactPath, publicTeamHistoryShardPath, publicTournamentMovementShardPath } from '../src/domains/rankings/artifact-write.ts'
import { canonicalScheduleReferences, deriveTournamentInstances, tournamentInstanceForEvent, type TournamentInstanceId } from '../src/domains/rankings/evidence.ts'
import type { MatchRecord } from '../src/domains/rankings/types.ts'
import { isSeasonHistoryLeadIn } from '../src/domains/rankings/evidence.ts'
import { canonicalPublicLogicalPath, prepareSemanticArtifact } from './public-artifact-storage.mjs'
import { buildStaticSnapshot, writeReconciliationOutput } from './build-static-snapshot.ts'
import { importRankingSourceData, type RankingSourceImport } from './rankings/source-input.ts'
import {
  assertStoredStateObjectIntegrity,
  prepareContentAddressedState,
  prepareStateCheckpoint,
  prepareStateObject,
  stateObjectReferenceFor,
  stateCheckpointIdentityFor,
  syncContentAddressedStateObject,
  writeIncrementalStateManifest,
  type IncrementalStateManifest,
  type StateManifestAuthority,
  type StateCompatibility,
  type StateObjectReference,
} from './incremental-state-storage.mjs'
import type { BucketClient, BucketStorageConfig } from './railway-bucket.mjs'
import { collectRefreshGarbage } from './refresh-worker-memory.mjs'
import { compareCodeUnits } from '../src/shared/codeUnitOrder.mjs'
import { stableJsonSha256 } from './stable-json-digest.ts'

/** Format of the retained raw source objects. A change here makes every stored receipt unreadable. */
export const RANKING_INCREMENTAL_IMPORTER_VERSION = 'community-source-import-v1'
/** How imported games are linked, grouped and formatted. Raise it to rebuild saved ledgers and rating checkpoints. */
export const RANKING_REPLAY_IMPORT_VERSION = 'community-source-import-v2'

/** Artifacts an incremental refresh can only update. A retained generation without one takes a full build first. */
const REQUIRED_GENERATION_CAPABILITIES = [
  { urlKey: 'replayPredictionsUrl', path: `/data/${PUBLIC_ARTIFACT_PATHS.replayPredictions}`, reason: 'replay-evidence-capability-missing' },
  { urlKey: 'scoutingIndexUrl', path: `/data/${SCOUTING_INDEX_PATH}`, reason: 'scouting-capability-missing' },
] as const

type RestoredCheckpoint = {
  candidate: IncrementalStateManifest['checkpoints'][number]
  bundle: Record<string, unknown>
}

export type RestoredIncrementalAuthority = {
  stateManifest: IncrementalStateManifest
  canonicalLedger: Record<string, unknown>
  checkpoints: RestoredCheckpoint[]
  publicManifest: Record<string, unknown>
  rootArtifact?: Record<string, unknown>
  artifacts?: Record<string, unknown>
  loadArtifacts?: (paths: string[]) => Promise<Record<string, unknown>>
  loadCheckpoints?: (candidates?: IncrementalStateManifest['checkpoints']) => Promise<RestoredCheckpoint[]>
}

export type IncrementalBuildMetrics = {
  classification: RankingChangeClassification['kind']
  addedCount: number
  changedCount: number
  removedCount: number
  replayFromUtcDate?: string
  replayedMatchCount: number
  candidateCount: number
  rejectedCandidates: string[]
  selectedBoundary?: string
  fallbackReason?: string
  canonicalRows: number
  canonicalBytes: number
  suffixRows: number
  suffixDates: number
  changedPaths: string[]
  reusedPaths: string[]
  removedPaths: string[]
  semanticBytes: number
  compressedBytes: number
  fullSnapshotWritten: boolean
  parity: boolean | null
  stateParity: boolean | null
  semanticParityReport?: ReturnType<typeof compareSemanticArtifactMaps>
  stateParityReport?: ReturnType<typeof compareIncrementalState>
  materializedScopeCount: number
  providerAvailableAt?: string
  playerLifecycleStages?: Array<{
    name: 'player-build' | 'player-compaction'
    durationMs: number
    input: Record<string, unknown>
    output: Record<string, unknown>
  }>
  memoryCollections?: {
    afterInputRelease?: { heapUsedBytes: number; heapTotalBytes: number; rssBytes: number }
    afterReplayState?: { heapUsedBytes: number; heapTotalBytes: number; rssBytes: number }
    afterScopedSnapshot?: { heapUsedBytes: number; heapTotalBytes: number; rssBytes: number }
  }
}

export type IncrementalStateBuild = {
  ledger: CanonicalMatchLedger
  compatibility: StateCompatibility
  sourceReceiptDigest: string
  checkpoints: Array<{
    boundary: { date: string; matchId: string }
    rawPrefix: { matchCount: number; digest: string }
    ratingCheckpoint?: Record<string, unknown>
    storedObjectReference?: StateObjectReference
    causalSummaries?: {
      sourcedPlayer: Record<string, unknown>
      dssTeam: Record<string, unknown>
      dssRegion: Record<string, unknown>
      rosterEra: Record<string, unknown>
      playerResume: Record<string, unknown>
    }
  }>
}

type ProPublication = ReturnType<typeof parseProPublication>
type PublishedModel = Pick<StateCompatibility, 'modelVersion' | 'modelConfigHash'>

function publishedModel(pro?: ProPublication): PublishedModel {
  return pro
    ? { modelVersion: pro.modelVersion, modelConfigHash: pro.modelConfigHash }
    : { modelVersion: transparentGprModelMetadata.version, modelConfigHash: transparentGprModelMetadata.configHash }
}

type SnapshotBuild = Awaited<ReturnType<typeof buildStaticSnapshot>>
type RawPrefixForDate = (throughDate: string) => ReturnType<typeof rawPrefix>

export type IncrementalRankingBuildResult =
  | { action: 'no-change'; sourceData: RankingSourceImport; metrics: IncrementalBuildMetrics }
  | {
      action: 'publish-full'
      sourceData: RankingSourceImport
      build: SnapshotBuild
      state: IncrementalStateBuild
      diagnostic?: IncrementalDiagnostic
      metrics: IncrementalBuildMetrics
    }
  | {
      action: 'publish-incremental'
      sourceData: RankingSourceImport
      build?: SnapshotBuild
      rootManifest?: Record<string, unknown>
      state: IncrementalStateBuild
      patch: {
        previousManifest: Record<string, unknown>
        changedArtifacts: Array<{ logicalPath: string; value: unknown }>
        removedLogicalPaths: string[]
        expectedLogicalPaths: string[]
      }
      diagnostic?: IncrementalDiagnostic
      metrics: IncrementalBuildMetrics
    }

export type IncrementalDiagnostic = {
  schemaVersion: 1
  kind: 'incremental-fallback' | 'shadow-parity'
  reason: string
  classification?: string
  parity?: ReturnType<typeof compareSemanticArtifactMaps>
  stateParity?: { equal: boolean; expectedDigest: string; actualDigest: string; expectedCheckpointDigests: string[]; actualCheckpointDigests: string[] }
}

/** Release replay inputs once state persistence has completed and only the public patch remains to publish. */
export function releasePersistedIncrementalInputs(
  result: Exclude<IncrementalRankingBuildResult, { action: 'no-change' }>,
) {
  result.sourceData.matches.length = 0
  result.sourceData.importedMatches.length = 0
  result.state.ledger.rows.length = 0
  result.state.checkpoints.length = 0
}

function releaseRestoredReplayPayloads(restored: RestoredIncrementalAuthority) {
  restored.checkpoints = []
  restored.canonicalLedger = {}
  restored.loadCheckpoints = undefined
}

export async function persistIncrementalStateBuild({
  state,
  generationId,
  runId = generationId,
  baseGenerationId = null,
  baseRunId = null,
  client,
  config,
}: {
  state: IncrementalStateBuild
  generationId: string
  runId?: string
  baseGenerationId?: string | null
  baseRunId?: string | null
  client: BucketClient
  config: BucketStorageConfig
}) {
  const persistSpan = diagnosticBegin('state.persist', { checkpoints: state.checkpoints.length })
  const ledgerPrepared = prepareStateObject(state.ledger)
  const ledgerSync = await syncContentAddressedStateObject(client, config, ledgerPrepared)
  const checkpoints = []
  const objectResults = []
  // Retain only references between writes, not every checkpoint's canonical
  // string and buffer alongside the already encoded replay state.
  for (const [index, checkpoint] of state.checkpoints.entries()) {
    const { candidate, prepared: object } = prepareStateCheckpoint(checkpoint, state.compatibility, index)
    if (object) objectResults.push(await syncContentAddressedStateObject(client, config, object))
    checkpoints.push({
      boundary: candidate.boundary,
      rawPrefix: candidate.rawPrefix,
      storedObjectReference: candidate.object,
    })
  }
  const prepared = prepareContentAddressedState({
    generationId, runId, baseGenerationId, baseRunId,
    canonicalLedgerReference: stateObjectReferenceFor(ledgerPrepared),
    sourceReceiptDigest: state.sourceReceiptDigest,
    compatibility: state.compatibility,
    checkpoints,
  })
  // Promotion validates the ledger and every checkpoint body before activation,
  // so avoid repeating that exhaustive audit while writing the immutable manifest.
  const manifest = await writeIncrementalStateManifest(client, config, prepared, { verifyObjects: false })
  const publicationObjects: NonNullable<StateManifestAuthority['publicationObjects']> =
    [ledgerSync, ...objectResults, manifest.result].map((entry) => ({
    key: String(entry.key),
    digest: String(entry.digest),
    bytes: Number(entry.bytes),
    outcome: entry.status === 'uploaded' ? 'uploaded' as const : 'unchanged' as const,
  }))
  const reportedKeys = new Set(publicationObjects.map((entry) => entry.key))
  const reusedCheckpoints = prepared.manifest.checkpoints.filter((checkpoint) => {
    const key = statePublicationKey(config, checkpoint.object.key)
    if (reportedKeys.has(key)) return false
    reportedKeys.add(key)
    return true
  })
  const reusedObjects = await mapBucketObjects(reusedCheckpoints, async (checkpoint) => {
    const key = statePublicationKey(config, checkpoint.object.key)
    const verified = await assertStoredStateObjectIntegrity(client, config, checkpoint.object)
    return {
      key,
      digest: checkpoint.object.sha256,
      bytes: verified.compressedBytes,
      outcome: 'reused' as const,
    }
  })
  publicationObjects.push(...reusedObjects)
  diagnosticEnd(persistSpan, { ledgerBytes: ledgerPrepared.bytes, ledgerCompressedBytes: ledgerPrepared.compressedBytes, newObjects: objectResults.length })
  return {
    authority: { ...manifest.authority, publicationObjects },
    uploadedBytes: [ledgerSync, ...objectResults, manifest.result]
      .filter((entry) => entry.status === 'uploaded').reduce((sum, entry) => sum + Number(entry.bytes), 0),
    objectCount: 2 + objectResults.length,
    ledgerBytes: ledgerPrepared.bytes,
    ledgerCompressedBytes: ledgerSync.bytes,
    checkpointCount: state.checkpoints.length,
  }
}

function statePublicationKey(config: BucketStorageConfig, relativeKey: string) {
  const prefix = String(config.prefix ?? 'rankings').replace(/^\/+|\/+$/g, '')
  return prefix ? `${prefix}/${relativeKey}` : relativeKey
}

export async function buildRankingIncrementally({
  mode,
  cause,
  enabled,
  manifestPath,
  output,
  publicDataDir,
  reconciliationOutput,
  generatedAt = new Date().toISOString(),
  restored,
  diagnosticPath,
  env = process.env,
  sourceData: providedSourceData,
  silent = false,
  buildSnapshot: buildSnapshotWith = buildStaticSnapshot,
  sourceReceiptDigest,
  pro,
}: {
  mode: 'shadow' | 'gated'
  cause: string
  enabled: boolean
  manifestPath: string
  output: string
  publicDataDir: string
  reconciliationOutput?: string
  generatedAt?: string
  restored?: RestoredIncrementalAuthority
  diagnosticPath?: string
  env?: NodeJS.ProcessEnv
  sourceData?: RankingSourceImport
  silent?: boolean
  buildSnapshot?: typeof buildStaticSnapshot
  sourceReceiptDigest?: string
  /** Sets Power instead of the built-in ratings. Its identity is saved with the state, so adding, replacing or removing it rebuilds everything. */
  pro?: ProPublication
}): Promise<IncrementalRankingBuildResult> {
  const model = publishedModel(pro)
  const buildSnapshot: typeof buildStaticSnapshot = (options) => buildSnapshotWith({ ...options, ...(pro ? { pro } : {}) })
  const sourceData = providedSourceData ?? await importRankingSourceData({ manifestPath })
  const tournamentReportInput = retainTournamentReportInput(sourceData.importedMatches, sourceData.mergedTeams)
  const importedMatchCount = sourceData.importedMatches.length
  restored = restored ? { ...restored } : undefined
  const ledger = buildCurrentCanonicalLedger(sourceData, tournamentReportInput, restored, model)
  const auditComparison = cause === 'daily-audit'
  const comparisonMode = mode === 'shadow' || auditComparison
  const forceFull = !enabled || cause === 'manual-force'
  if (forceFull) {
    const fullSnapshotSpan = diagnosticBegin('build.full-snapshot')
    const full = await buildSnapshot({ output, publicDataDir, reconciliationOutput, sourceData, tournamentReportInput, generatedAt, env, silent })
    diagnosticEnd(fullSnapshotSpan)
    const state = buildStateFromFullReplay(sourceData, ledger, generatedAt, sourceReceiptDigest, model)
    return {
      action: 'publish-full', sourceData, build: full, state,
      metrics: baseMetrics('full-invalidation', ledger, { fullSnapshotWritten: true }),
    }
  }

  let classification: RankingChangeClassification | undefined
  const memoryCollections: NonNullable<IncrementalBuildMetrics['memoryCollections']> = {}
  try {
    if (!restored) throw new Error('incremental-state-missing')
    const retainedArtifacts = requiredRecord(restored.publicManifest.artifacts, 'public generation artifacts')
    for (const { urlKey, path, reason } of REQUIRED_GENERATION_CAPABILITIES) {
      const url = restored.rootArtifact?.[urlKey]
      if (typeof url !== 'string' || canonicalPublicLogicalPath(url) !== path || !Object.hasOwn(retainedArtifacts, path)) throw new Error(reason)
    }
    let previousLedger: CanonicalMatchLedger | undefined = parseCanonicalMatchLedger(restored.canonicalLedger)
    classification = classifyRankingChange(previousLedger, ledger, ledger.compatibility)
    if (classification.kind === 'no-change' && !auditComparison) {
      await emitReconciliation(reconciliationOutput, sourceData.importedMatches, generatedAt)
      return { action: 'no-change', sourceData, metrics: baseMetrics('no-change', ledger) }
    }
    // Fresh provider downloads usually change only source metadata, so a daily audit must not
    // take the metadata-only shortcut or it would never compare against a full rebuild.
    if ((classification.kind === 'no-change' || classification.kind === 'metadata-only') && auditComparison) {
      const metadataOnly = classification.kind === 'metadata-only'
      if (metadataOnly && !restored.rootArtifact) throw new Error('metadata-only-root-artifact-missing')
      const full = await buildSnapshot({ output, publicDataDir, reconciliationOutput, sourceData, tournamentReportInput, generatedAt, env, silent })
      const fullState = buildStateFromFullReplay(sourceData, ledger, generatedAt, sourceReceiptDigest, model)
      const restoredState = await stateFromRestoredAudit(restored, ledger)
      // The candidate is what the metadata-only path would have published.
      const candidateState = metadataOnly
        ? {
            ...restoredState,
            compatibility: stateCompatibility(sourceData, model),
            sourceReceiptDigest: resolvedSourceReceiptDigest(sourceReceiptDigest, ledger),
          }
        : restoredState
      const restoredSemantic = semanticMapFromGeneration(restored.publicManifest)
      const candidateSemantic = metadataOnly
        ? {
            ...restoredSemantic,
            '/data/ranking-summary.json': {
              digest: prepareSemanticArtifact(metadataOnlyRootArtifact(restored.rootArtifact!, sourceData, generatedAt, pro), { compress: false }).digest,
            },
          }
        : restoredSemantic
      const parity = compareSemanticArtifactMaps(semanticMapFromWrites(full.publicPlan.writes), candidateSemantic)
      const stateReport = compareIncrementalState(fullState, candidateState)
      return {
        action: 'publish-full', sourceData, build: full, state: fullState,
        metrics: baseMetrics(classification.kind, ledger, {
          fullSnapshotWritten: true, parity: parity.equal, stateParity: stateReport.equal,
          semanticParityReport: parity, stateParityReport: stateReport,
          candidateCount: restored.stateManifest.checkpoints.length,
        }),
      }
    }
    if (classification.kind === 'full-invalidation') throw new Error(classification.reasons.join(',') || 'full-invalidation')
    if (classification.kind === 'metadata-only') {
      if (!restored.rootArtifact) throw new Error('metadata-only-root-artifact-missing')
      const rootManifest = metadataOnlyRootArtifact(restored.rootArtifact, sourceData, generatedAt, pro)
      const rootPrepared = prepareSemanticArtifact(rootManifest)
      const state = buildMetadataOnlyState(sourceData, ledger, restored, sourceReceiptDigest, model)
      const expectedLogicalPaths = Object.keys(requiredRecord(restored.publicManifest.artifacts, 'public generation artifacts')).sort()
      const changedPath = '/data/ranking-summary.json'
      await emitReconciliation(reconciliationOutput, sourceData.importedMatches, generatedAt)
      return {
        action: 'publish-incremental', sourceData, rootManifest, state,
        patch: {
          previousManifest: restored.publicManifest,
          changedArtifacts: [{ logicalPath: changedPath, value: rootManifest }],
          removedLogicalPaths: [], expectedLogicalPaths,
        },
        metrics: {
          ...baseMetrics('metadata-only', ledger, {
            addedCount: classification.addedKeys.length,
            changedCount: classification.changedKeys.length,
            removedCount: classification.removedKeys.length,
          }), changedPaths: [changedPath],
          reusedPaths: expectedLogicalPaths.filter((path) => path !== changedPath),
          semanticBytes: rootPrepared.bytes,
          compressedBytes: rootPrepared.compressedBytes,
        },
      }
    }

    // A Pro file rates every date at once, so changed games cannot be patched in.
    if (pro) throw new Error('pro-model-full-build')
    if (!restored.rootArtifact) throw new Error('verified-active-root-artifact-missing')
    if (mode === 'gated' && !comparisonMode) {
      sourceData.mergedTeams = {}
    }
    const changes = changesForClassification(previousLedger, ledger, classification)
    previousLedger = undefined
    if (mode === 'gated' && !comparisonMode) memoryCollections.afterInputRelease = collectRefreshGarbage()
    const prefixForDate = createRawPrefixReader(ledger)
    const replay = await selectReplay(restored, sourceData, prefixForDate, classification, generatedAt)
    releaseRestoredReplayPayloads(restored)
    const replaySpan = diagnosticBegin('build.replay-terminal-state')
    const {
      replayModel,
      state,
      replayedMatchCount,
    } = replayAndBuildTerminalState(
      sourceData,
      ledger,
      prefixForDate,
      restored,
      replay,
      generatedAt,
      comparisonMode,
      sourceReceiptDigest,
    )
    diagnosticEnd(replaySpan, { replayedMatches: replayedMatchCount })
    replay.checkpointState = undefined
    if (mode === 'gated' && !comparisonMode) memoryCollections.afterReplayState = collectRefreshGarbage()
    const dependencyArtifacts = restored.loadArtifacts
      ? { ...restored.artifacts, ...await restored.loadArtifacts([
          `/data/${PUBLIC_ARTIFACT_PATHS.matchHistoryIndex}`,
          `/data/${PUBLIC_ARTIFACT_PATHS.teamHistoryIndex}`,
          `/data/${PUBLIC_ARTIFACT_PATHS.tournamentMovementIndex}`,
        ]) }
      : restored.artifacts
    const preliminaryPlan = scopedDependencyPlan(changes, classification, restored.rootArtifact, restored.publicManifest, dependencyArtifacts)
    const dynamicCheckpointKeys = dynamicCheckpointKeysForPlan(restored.rootArtifact, changes)
    addNewScopeArtifactsToPlan(preliminaryPlan.logicalPaths, restored.rootArtifact, new Set([
      ...dynamicCheckpointKeys,
      ...changes.flatMap((change) => [change.before, change.after].flatMap((match) => match
        ? [snapshotKey({ season: String(match.season), event: 'All', region: 'All' })] : [])),
    ]))
    const affectedSnapshotKeys = snapshotKeysForPlan(restored.rootArtifact, preliminaryPlan.logicalPaths, changes)
    for (const key of dynamicCheckpointKeys) affectedSnapshotKeys.add(key)
    const affectedLogicalPaths = new Set(preliminaryPlan.logicalPaths.map(stripDataPrefix))
    const affectedTournamentIds = tournamentIdsForPlan(preliminaryPlan.logicalPaths, changes)
    const mergePaths = previousArtifactMergePaths(preliminaryPlan.logicalPaths)
    const missingMergePaths = mergePaths.filter((path) => !Object.hasOwn(dependencyArtifacts ?? {}, path))
    const previousArtifacts = restored.loadArtifacts
      ? {
          ...dependencyArtifacts,
          ...(missingMergePaths.length > 0 ? await restored.loadArtifacts(missingMergePaths) : {}),
        }
      : dependencyArtifacts
    if (!previousArtifacts) throw new Error('verified-active-artifacts-missing')
    const previousSemantic = semanticMapFromGeneration(restored.publicManifest)
    const candidateSpan = diagnosticBegin('build.scoped-snapshot')
    const candidate = await buildSnapshot({
      output,
      publicDataDir,
      reconciliationOutput,
      sourceData,
      generatedAt,
      precomputedGlobalRanking: replayModel,
      affectedLogicalPaths,
      tournamentReportInput,
      retainedLogicalPaths: new Set(Object.keys(previousSemantic)),
      affectedSnapshotKeys,
      affectedTournamentIds,
      previousArtifacts,
      importedMatchCount,
      releaseImportAuditBeforeSnapshot: mode === 'gated' && !comparisonMode,
      writeFullSnapshot: false,
      writePublicFiles: false,
      replacePublicDirectory: false,
      env,
      silent,
    })
    diagnosticEnd(candidateSpan, { logicalWrites: candidate.publicPlan.writes.length })
    if (mode === 'gated' && !comparisonMode) memoryCollections.afterScopedSnapshot = collectRefreshGarbage()
    const validScopeKeys = publishedScopeKeys(candidate.publicPlan.manifest)
    const validTournamentIds = new Set(deriveTournamentInstances({
      matches: sourceData.matches,
      scheduleReferences: sourceData.tournamentScheduleReferences,
      generatedAt,
    }).map((instance) => instance.id))
    const playerDirectoryWrite = candidate.publicPlan.writes.find((write) => write.relativePath === PUBLIC_ARTIFACT_PATHS.players)
    const previousPlayerDirectory = optionalRecord(previousArtifacts[`/data/${PUBLIC_ARTIFACT_PATHS.players}`])
    if (playerDirectoryWrite && previousPlayerDirectory) {
      playerDirectoryWrite.value = mergePartialPlayerDirectoryArtifact(
        requiredRecord(playerDirectoryWrite.value, 'candidate player directory'),
        previousPlayerDirectory,
        affectedSnapshotKeys,
        validScopeKeys,
      )
    }
    prunePartialPublicIndexes(candidate.publicPlan.writes, validScopeKeys, validTournamentIds)
    const candidateReceipts = candidate.publicPlan.writes.map((write) => prepareArtifactReceipt(write.value))
    const candidateSemantic = Object.fromEntries(candidate.publicPlan.writes.map((write, index) => [
      `/data/${write.relativePath}`, { digest: candidateReceipts[index]!.digest },
    ]))
    const currentSemantic = { ...previousSemantic, ...candidateSemantic }
    const removedPaths = obsoletePublicArtifactPaths({
      previousPaths: Object.keys(previousSemantic),
      previousRoot: restored.rootArtifact,
      candidateWrites: candidate.publicPlan.writes,
      validScopeKeys,
      validTournamentIds,
    })
    for (const path of removedPaths) delete currentSemantic[path]
    const dependencyPlan = affectedPublicArtifacts({
      changes,
      inventory: dependencyInventory(restored.rootArtifact, restored.publicManifest, changes, previousArtifacts),
      previousSemanticArtifacts: previousSemantic,
      currentSemanticArtifacts: currentSemantic,
    })
    assertArtifactDependencyPlanMatchesSemanticChanges(dependencyPlan, previousSemantic, currentSemantic)
    const changed = new Set(dependencyPlan.logicalPaths)
    const currentPaths = Object.keys(currentSemantic).sort()
    const changedWriteIndexes = candidate.publicPlan.writes.flatMap((write, index) => changed.has(`/data/${write.relativePath}`) ? [index] : [])
    const rootIndex = candidate.publicPlan.writes.findIndex((write) => write.relativePath === 'ranking-summary.json')
    if (rootIndex !== -1 && !changedWriteIndexes.includes(rootIndex)) changedWriteIndexes.push(rootIndex)
    const changedWrites = changedWriteIndexes.map((index) => candidate.publicPlan.writes[index]!)
    const changedReceipts = changedWriteIndexes.map((index) => candidateReceipts[index]!)
    let parity: boolean | null = null

    if (comparisonMode) {
      const full = await buildSnapshot({ output, publicDataDir, reconciliationOutput, sourceData, tournamentReportInput, generatedAt, env, silent })
      const fullState = buildStateFromFullReplay(sourceData, ledger, generatedAt, sourceReceiptDigest, model)
      const report = compareSemanticArtifactMaps(
        semanticMapFromWrites(full.publicPlan.writes),
        currentSemantic,
      )
      const stateReport = compareIncrementalState(fullState, state)
      const stateParity = stateReport.equal
      parity = report.equal && stateParity
      if (!parity) {
        const diagnostic = await persistDiagnostic(diagnosticPath, {
          schemaVersion: 1, kind: 'shadow-parity', reason: report.equal ? 'checkpoint-state-parity-mismatch' : 'semantic-parity-mismatch', classification: classification.kind, parity: report, stateParity: stateReport,
        })
        return {
          action: 'publish-full', sourceData, build: full, state: fullState, diagnostic,
          metrics: { ...withMemoryCollections(withPlayerLifecycle(withArtifactBytes(metricsFor(classification, ledger, replay, replayedMatchCount, currentSemantic, [], currentPaths, removedPaths, true, false, stateParity, affectedSnapshotKeys.size), candidateReceipts), candidate), memoryCollections), semanticParityReport: report, stateParityReport: stateReport },
        }
      }
      return {
        action: 'publish-full', sourceData, build: full, state: fullState, metrics: { ...withMemoryCollections(withPlayerLifecycle(withArtifactBytes(metricsFor(classification, ledger, replay, replayedMatchCount, currentSemantic, dependencyPlan.logicalPaths, currentPaths.filter((path) => !changed.has(path)), removedPaths, true, true, true, affectedSnapshotKeys.size), candidateReceipts), candidate), memoryCollections), semanticParityReport: report, stateParityReport: stateReport },
      }
    }

    releaseMatchRosterPayloads(sourceData.matches)
    return {
      action: 'publish-incremental', sourceData, state,
      patch: {
        previousManifest: restored.publicManifest,
        changedArtifacts: changedWrites.map((write) => ({ logicalPath: `/data/${write.relativePath}`, value: write.value })),
        removedLogicalPaths: removedPaths,
        expectedLogicalPaths: currentPaths,
      },
      metrics: withMemoryCollections(withPlayerLifecycle(withArtifactBytes(metricsFor(classification, ledger, replay, replayedMatchCount, currentSemantic, changedWrites.map((write) => `/data/${write.relativePath}`).sort(), currentPaths.filter((path) => !changed.has(path)), removedPaths, false, parity, null, affectedSnapshotKeys.size), changedReceipts), candidate), memoryCollections),
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    const diagnostic = await persistDiagnostic(diagnosticPath, {
      schemaVersion: 1, kind: 'incremental-fallback', reason,
      ...(classification ? {
        classification: classification.kind,
        classificationReasons: classification.reasons,
        addedKeys: classification.addedKeys,
        removedKeys: classification.removedKeys,
        changedKeys: classification.changedKeys,
      } : {}),
    })
    const fallbackSpan = diagnosticBegin('build.fallback-full-snapshot')
    const full = await buildSnapshot({ output, publicDataDir, reconciliationOutput, sourceData, tournamentReportInput, generatedAt, importedMatchCount, env, silent })
    diagnosticEnd(fallbackSpan)
    const state = buildStateFromFullReplay(sourceData, ledger, generatedAt, sourceReceiptDigest, model)
    const metrics = baseMetrics(classification?.kind ?? 'full-invalidation', ledger, {
      fullSnapshotWritten: true,
      fallbackReason: reason,
      addedCount: classification?.addedKeys.length ?? 0,
      changedCount: classification?.changedKeys.length ?? 0,
      removedCount: classification?.removedKeys.length ?? 0,
    })
    return { action: 'publish-full', sourceData, build: full, state, diagnostic, metrics }
  }
}

async function emitReconciliation(
  reconciliationOutput: string | undefined,
  importedMatches: MatchRecord[],
  generatedAt: string | undefined,
) {
  if (!reconciliationOutput) return
  await writeReconciliationOutput({
    reconciliationOutput,
    importedMatches,
    generatedAt: generatedAt ?? new Date().toISOString(),
  })
}

function buildCurrentCanonicalLedger(
  sourceData: RankingSourceImport,
  reports: TournamentReportInput,
  restored: RestoredIncrementalAuthority | undefined,
  model: PublishedModel,
) {
  let previous: CanonicalMatchLedger | undefined
  if (restored) {
    try { previous = parseCanonicalMatchLedger(restored.canonicalLedger) } catch { /* fail closed in the guarded path below */ }
  }
  return buildCanonicalMatchLedger(sourceData.matches, ledgerContext(sourceData, reports, model, previous))
}

function replayAndBuildTerminalState(
  sourceData: RankingSourceImport,
  ledger: CanonicalMatchLedger,
  prefixForDate: RawPrefixForDate,
  restored: RestoredIncrementalAuthority,
  replay: Awaited<ReturnType<typeof selectReplay>>,
  generatedAt: string,
  persistTerminalCheckpoint: boolean,
  sourceReceiptDigest?: string,
) {
  const result = replayRankingState({
    authoritativeMatches: sourceData.matches,
    teams: sourceData.teams,
    tournamentLifecycles: tournamentLifecyclesFor(sourceData, generatedAt),
    ...(replay.checkpointState ? { checkpointState: replay.checkpointState } : {}),
    ...(replay.replayFromUtcDate ? { replayFromUtcDate: replay.replayFromUtcDate } : {}),
  })
  return {
    replayModel: result.model,
    replayedMatchCount: result.replayedMatchCount,
    state: buildTerminalState(
      sourceData,
      ledger,
      prefixForDate,
      result.state,
      restored,
      generatedAt,
      persistTerminalCheckpoint || result.replayedMatchCount >= 100,
      sourceReceiptDigest,
    ),
  }
}

function releaseMatchRosterPayloads(matches: MatchRecord[]) {
  for (const match of matches) {
    match.teamARoster = undefined
    match.teamBRoster = undefined
  }
}

function previousArtifactMergePaths(logicalPaths: string[]) {
  const mergePaths = new Set([
    `/data/${PUBLIC_ARTIFACT_PATHS.manifest}`,
    `/data/${PUBLIC_ARTIFACT_PATHS.teamHistoryIndex}`,
    `/data/${PUBLIC_ARTIFACT_PATHS.matchHistoryIndex}`,
    `/data/${PUBLIC_ARTIFACT_PATHS.tournamentMovementIndex}`,
    `/data/${PUBLIC_ARTIFACT_PATHS.regionHistory}`,
    `/data/${PUBLIC_ARTIFACT_PATHS.players}`,
  ])
  return logicalPaths.filter((path) => mergePaths.has(path))
}

function publishedScopeKeys(manifest: Record<string, unknown>) {
  const keys = new Set([snapshotKey({ season: 'All', event: 'All', region: 'All' })])
  const options = optionalRecord(manifest.filterOptions)
  for (const season of Array.isArray(options?.seasons) ? options.seasons : []) {
    if (typeof season === 'string' && season !== 'All') keys.add(snapshotKey({ season, event: 'All', region: 'All' }))
  }
  const checkpoints = optionalRecord(options?.checkpoints)
  for (const [season, values] of Object.entries(checkpoints ?? {})) {
    if (!Array.isArray(values)) continue
    for (const value of values) {
      const checkpoint = optionalRecord(value)
      if (typeof checkpoint?.id === 'string') keys.add(snapshotKey({ season, event: 'All', region: 'All', checkpoint: checkpoint.id }))
    }
  }
  return keys
}

function prunePartialPublicIndexes(
  writes: SnapshotBuild['publicPlan']['writes'],
  validScopeKeys: ReadonlySet<string>,
  validTournamentIds: ReadonlySet<string>,
) {
  for (const write of writes) {
    const value = optionalRecord(write.value)
    if (!value) continue
    if (write.relativePath === PUBLIC_ARTIFACT_PATHS.manifest) {
      write.value = pruneRecordEntries(value, 'snapshotIndex', validScopeKeys)
    } else if (write.relativePath === PUBLIC_ARTIFACT_PATHS.teamHistoryIndex
      || write.relativePath === PUBLIC_ARTIFACT_PATHS.matchHistoryIndex) {
      write.value = pruneRecordEntries(value, 'scopeIndex', validScopeKeys)
    } else if (write.relativePath === PUBLIC_ARTIFACT_PATHS.regionHistory) {
      write.value = pruneRecordEntries(value, 'scopes', validScopeKeys)
    } else if (write.relativePath === PUBLIC_ARTIFACT_PATHS.tournamentMovementIndex && Array.isArray(value.tournaments)) {
      write.value = {
        ...value,
        tournaments: value.tournaments.filter((entry) => {
          const tournament = optionalRecord(entry)
          return typeof tournament?.id === 'string' && validTournamentIds.has(tournament.id)
        }),
      }
    }
  }
}

function pruneRecordEntries(value: Record<string, unknown>, key: string, allowed: ReadonlySet<string>) {
  const entries = optionalRecord(value[key])
  if (!entries) return value
  return { ...value, [key]: Object.fromEntries(Object.entries(entries).filter(([entryKey]) => allowed.has(entryKey))) }
}

export function mergePartialPlayerDirectoryArtifact(
  candidate: Record<string, unknown>,
  previous: Record<string, unknown>,
  affectedScopeKeys: ReadonlySet<string>,
  validScopeKeys: ReadonlySet<string>,
) {
  const merged = { ...candidate }
  const scopedPlayers = mergeUnaffectedScopedRecords(
    optionalRecord(previous.scopedPlayers),
    optionalRecord(candidate.scopedPlayers),
    affectedScopeKeys,
    validScopeKeys,
  )
  if (Object.keys(scopedPlayers).length > 0) merged.scopedPlayers = scopedPlayers
  else delete merged.scopedPlayers

  const candidateDiagnostics = optionalRecord(candidate.diagnostics) ?? {}
  const previousDiagnostics = optionalRecord(previous.diagnostics)
  const scopedDiagnostics = mergeUnaffectedScopedRecords(
    optionalRecord(previousDiagnostics?.scopedSameTeamTopFiveClustering),
    optionalRecord(candidateDiagnostics.scopedSameTeamTopFiveClustering),
    affectedScopeKeys,
    validScopeKeys,
  )
  const diagnostics = { ...candidateDiagnostics }
  if (Object.keys(scopedDiagnostics).length > 0) diagnostics.scopedSameTeamTopFiveClustering = scopedDiagnostics
  else delete diagnostics.scopedSameTeamTopFiveClustering
  merged.diagnostics = diagnostics
  return merged
}

function mergeUnaffectedScopedRecords(
  previous: Record<string, unknown> | undefined,
  candidate: Record<string, unknown> | undefined,
  affectedScopeKeys: ReadonlySet<string>,
  validScopeKeys: ReadonlySet<string>,
) {
  return Object.fromEntries([
    ...Object.entries(previous ?? {}).filter(([key]) => validScopeKeys.has(key) && !affectedScopeKeys.has(key)),
    ...Object.entries(candidate ?? {}).filter(([key]) => validScopeKeys.has(key)),
  ])
}

export function obsoletePublicArtifactPaths({
  previousPaths,
  previousRoot,
  candidateWrites,
  validScopeKeys,
  validTournamentIds,
}: {
  previousPaths: string[]
  previousRoot: Record<string, unknown>
  candidateWrites: SnapshotBuild['publicPlan']['writes']
  validScopeKeys: ReadonlySet<string>
  validTournamentIds: ReadonlySet<string>
}) {
  const removed = new Set<string>()
  const previousScopeKeys = Object.keys(requiredRecord(previousRoot.snapshotIndex, 'ranking root snapshot index'))
  for (const key of previousScopeKeys) {
    if (validScopeKeys.has(key)) continue
    removed.add(`/data/${publicScopeArtifactPath(key)}`)
    removed.add(`/data/${publicTeamHistoryShardPath(key)}`)
    removed.add(`/data/${publicMatchHistoryShardPath(key)}`)
    const pagePrefix = `/data/${publicMatchHistoryPagePath(key, 1).replace(/-1\.json$/, '-')}`
    for (const path of previousPaths) if (isNumberedPagePath(path, pagePrefix)) removed.add(path)
  }
  const tournamentPrefix = `/data/${PUBLIC_ARTIFACT_PATHS.tournamentMovementShardDir}/`
  const validTournamentPaths = new Set([...validTournamentIds].map((id) => `/data/${publicTournamentMovementShardPath(id as TournamentInstanceId)}`))
  for (const path of previousPaths) {
    if (!path.startsWith(tournamentPrefix) || path.endsWith('/index.json')) continue
    if (!validTournamentPaths.has(path)) removed.add(path)
  }
  // A player whose last game was removed has no entry in the new scouting index, so the file goes too.
  const scoutingIndex = optionalRecord(candidateWrites.find((write) => write.relativePath === SCOUTING_INDEX_PATH)?.value)
  if (scoutingIndex && Array.isArray(scoutingIndex.players)) {
    const listed = new Set(scoutingIndex.players.flatMap((player) => logicalUrlPath(optionalRecord(player)?.url) ?? []))
    for (const path of previousPaths) {
      if (path.startsWith(`/data/${SCOUTING_SHARD_DIR}/`) && !listed.has(path)) removed.add(path)
    }
  }
  const reportIndex = optionalRecord(candidateWrites.find(write => write.relativePath === TOURNAMENT_REPORT_INDEX_PATH)?.value)
  if (reportIndex && Array.isArray(reportIndex.tournaments)) {
    const listed = new Set(reportIndex.tournaments.flatMap(event => logicalUrlPath(optionalRecord(event)?.url) ?? []))
    for (const path of previousPaths) {
      if (path.startsWith(`/data/${TOURNAMENT_REPORT_SHARD_DIR}/`) && !listed.has(path)) removed.add(path)
    }
  }
  for (const write of candidateWrites) {
    if (!write.relativePath.startsWith(`${PUBLIC_ARTIFACT_PATHS.matchHistoryShardDir}/`)
      || write.relativePath === PUBLIC_ARTIFACT_PATHS.matchHistoryIndex
      || write.relativePath.startsWith(`${PUBLIC_ARTIFACT_PATHS.matchHistoryPageDir}/`)) continue
    const catalog = optionalRecord(write.value)
    const filter = optionalRecord(catalog?.filter)
    if (!filter || !Array.isArray(catalog?.pages)) continue
    const key = snapshotKey(filter as Parameters<typeof snapshotKey>[0])
    const validPages = new Set(catalog.pages.flatMap((page) => {
      const entry = optionalRecord(page)
      const path = logicalUrlPath(entry?.url)
      return path ? [path] : []
    }))
    const pagePrefix = `/data/${publicMatchHistoryPagePath(key, 1).replace(/-1\.json$/, '-')}`
    for (const path of previousPaths) if (isNumberedPagePath(path, pagePrefix) && !validPages.has(path)) removed.add(path)
  }
  return [...removed].filter((path) => previousPaths.includes(path)).sort()
}

function isNumberedPagePath(path: string, prefix: string) {
  return path.startsWith(prefix) && /^\d+\.json$/.test(path.slice(prefix.length))
}

function ledgerContext(sourceData: RankingSourceImport, reports: TournamentReportInput, model: PublishedModel, previous?: CanonicalMatchLedger) {
  const previousByKey = new Map(previous?.rows.map((row) => [row.key, row]) ?? [])
  const teamIdentity = stableDigest(sourceData.teams)
  const ratedById = new Map(sourceData.matches.map(match => [match.id, match]))
  const profiles = { ...sourceData.teams, ...reports.teams }
  // The rated ledger already covers these games unless the report uses different evidence.
  const reportOnly = reports.matches.filter(match =>
    !isDeepStrictEqual(match, ratedById.get(match.id))
    || !isDeepStrictEqual(profiles[match.teamA], sourceData.teams[match.teamA])
    || !isDeepStrictEqual(profiles[match.teamB], sourceData.teams[match.teamB]))
  const scheduleCausalRows = [
    ...scheduleCausalRowsFor(sourceData),
    ...reportOnly.map(match => ({
      key: `tournament-report:${match.id}`,
      utcDate: match.date,
      digest: stableDigest({ match, teams: [profiles[match.teamA], profiles[match.teamB]] }),
    })),
  ].sort((a, b) => compareCodeUnits(a.utcDate ?? '', b.utcDate ?? '') || compareCodeUnits(a.key, b.key))
  return {
    ...model,
    importerVersion: RANKING_REPLAY_IMPORT_VERSION,
    identityTaxonomyHash: teamIdentity,
    scheduleReceiptIdentity: stableDigest(scheduleCausalRows),
    contextReceiptIdentity: teamIdentity,
    provenanceReceiptIdentity: stableDigest(sourceData.externalSources),
    teams: sourceData.teams,
    scheduleCausalRows,
    providerAvailableAtForMatch: (match: RankingSourceImport['matches'][number], scoringDigest: string) => {
      const prior = previousByKey.get(canonicalMatchLedgerKey(match))
      if (prior?.scoringDigest === scoringDigest && prior.providerAvailableAt) return prior.providerAvailableAt
      return providerReceiptForMatch(sourceData, match)
    },
  }
}

function stateCompatibility(sourceData: RankingSourceImport, model: PublishedModel): StateCompatibility {
  return {
    ...model,
    importerVersion: RANKING_REPLAY_IMPORT_VERSION,
    taxonomyVersion: stableDigest(sourceData.teams),
    ratingCheckpointSchemaVersion: RATING_CHECKPOINT_SCHEMA_VERSION,
    causalPrefixSchemaVersion: CAUSAL_PREFIX_SCHEMA_VERSION,
    publicArtifactSchemaVersion: PUBLIC_ARTIFACT_SCHEMA_VERSION,
  }
}

async function selectReplay(
  restored: RestoredIncrementalAuthority,
  sourceData: RankingSourceImport,
  prefixForDate: RawPrefixForDate,
  classification: RankingChangeClassification,
  generatedAt: string,
) {
  const changedDate = classification.earliestChangedUtcDate
  if (!changedDate) return { replayFromUtcDate: undefined, rejectedCandidates: [], candidateCount: restored.stateManifest.checkpoints.length }
  const eligibleReferences = restored.stateManifest.checkpoints
    .filter((candidate) => candidate.boundary.date < changedDate && rawPrefixMatchesLedger(candidate.rawPrefix, prefixForDate, candidate.boundary.date))
    .toReversed()
  const checkpointIdentity = (candidate: IncrementalStateManifest['checkpoints'][number]) =>
    `${candidate.boundary.date}\u0000${candidate.boundary.matchId}\u0000${candidate.object.sha256}`
  const loadedByObject = new Map(restored.checkpoints.map((checkpoint) => [checkpointIdentity(checkpoint.candidate), checkpoint]))
  const checkpoints: RestoredCheckpoint[] = []
  const availableProcessedThroughUtcDates = eligibleReferences.map((candidate) => candidate.boundary.date)
  let freshEventContext: ReturnType<typeof createRatingEventContext> | undefined
  const identityTaxonomyHash = stableDigest(sourceData.teams)
  type CausalProof = ReturnType<NonNullable<Parameters<typeof selectSafeCheckpoint>[0]['reconcileCausalProof']>>
  const causalProofCache = new Map<string, CausalProof>()
  const selectLoadedCheckpoint = () => selectSafeCheckpoint({
    changedUtcDate: changedDate,
    candidates: checkpoints.map(({ candidate, bundle }) => ({
      id: `${candidate.boundary.date}/${candidate.boundary.matchId}`,
      processedThroughUtcDate: candidate.boundary.date,
      value: bundle.ratingCheckpoint,
      expectedIdentity: {
        importerVersion: RANKING_REPLAY_IMPORT_VERSION,
        identityTaxonomyHash,
        rawLedgerPrefixHash: candidate.rawPrefix.digest,
      },
    })),
    reconcileCausalProof: (checkpoint) => {
      const proofKey = `${checkpoint.metadata.processedThroughUtcDate}/${checkpoint.metadata.processedThroughMatchId}`
      const cachedProof = causalProofCache.get(proofKey)
      if (cachedProof) return cachedProof
      const stored = checkpoints.find(({ candidate }) => candidate.boundary.date === checkpoint.metadata.processedThroughUtcDate
        && candidate.boundary.matchId === checkpoint.metadata.processedThroughMatchId)
      if (!stored) return { status: 'replay-required', replayFromUtcDate: changedDate, requiresFullReplay: true, reason: 'context-unproven' }
      let outcome: CausalProof
      try {
        const throughDate = checkpoint.metadata.processedThroughUtcDate
        const freshContext = freshEventContext ??= createRatingEventContext(sourceData.matches)
        const tournamentLifecycles = tournamentLifecyclesFor(sourceData, generatedAt, throughDate)
        const eventReconciliation = reconcileRatingCheckpointEvents({
          checkpoint,
          freshMatches: freshContext.authoritativeMatches,
          freshEventWeightContext: freshContext.eventWeightContext,
          freshTournamentLifecycles: tournamentLifecycles,
          availableProcessedThroughUtcDates,
        })
        if (eventReconciliation.status === 'replay-required') {
          outcome = {
            status: 'replay-required', replayFromUtcDate: eventReconciliation.replayFromUtcDate,
            requiresFullReplay: eventReconciliation.requiresFullReplay, reason: eventReconciliation.reason,
          }
        } else {
          const bundle = externalBundleFromSummaries(stored.bundle.causalSummaries, throughDate)
          const prefixMatches = sourceData.matches.filter((match) => match.date <= throughDate)
          const reconciliation = reconcileExternalCausalBundle({
            bundle,
            authoritativeMatches: prefixMatches,
            eventWeightContext: checkpoint.state.eventWeightContext,
            tournamentLifecycles,
            surfaces: externalCausalSurfacesFor(sourceData, throughDate),
            availableProcessedThroughUtcDates,
          })
          outcome = reconciliation.status === 'ready'
            ? { status: 'ready' }
            : {
                status: 'replay-required', replayFromUtcDate: reconciliation.replayFromUtcDate,
                requiresFullReplay: reconciliation.requiresFullReplay, reason: reconciliation.reasons.join(','),
              }
        }
      } catch {
        outcome = { status: 'replay-required', replayFromUtcDate: changedDate, requiresFullReplay: true, reason: 'context-unproven' }
      }
      causalProofCache.set(proofKey, outcome)
      return outcome
    },
  })
  for (const candidate of eligibleReferences) {
    const identity = checkpointIdentity(candidate)
    let loaded = loadedByObject.get(identity)
    if (!loaded && restored.loadCheckpoints) {
      loaded = (await restored.loadCheckpoints([candidate]))[0]
      if (loaded) loadedByObject.set(identity, loaded)
    }
    if (!loaded) continue
    checkpoints.push(loaded)
    const selected = selectLoadedCheckpoint()
    if (selected.status === 'selected') {
      return {
        checkpointState: selected.checkpoint.state,
        replayFromUtcDate: utcDateAfter(selected.checkpoint.metadata.processedThroughUtcDate),
        selectedBoundary: selected.checkpoint.metadata.processedThroughUtcDate,
        rejectedCandidates: selected.rejectedCandidateIds,
        candidateCount: eligibleReferences.length,
      }
    }
    if (selected.reason !== 'no-safe-checkpoint') throw new Error(`checkpoint-${selected.reason}`)
  }
  throw new Error('checkpoint-no-safe-checkpoint')
}

function buildStateFromFullReplay(
  sourceData: RankingSourceImport,
  ledger: CanonicalMatchLedger,
  generatedAt: string,
  sourceReceiptDigest: string | undefined,
  model: PublishedModel,
): IncrementalStateBuild {
  const checkpointSpan = diagnosticBegin('build.full-checkpoints', { matches: sourceData.matches.length })
  const lifecycles = tournamentLifecyclesFor(sourceData, generatedAt)
  const context = createRatingReplayContext(sourceData.matches, sourceData.teams, { tournamentLifecycles: lifecycles })
  const terminalDates = new Set<string>()
  const lastBySeason = new Map<number, string>()
  const lastByEvent = new Map<string, string>()
  const matchesByUtcDate = new Map<string, MatchRecord[]>()
  for (const match of context.authoritativeMatches) {
    lastBySeason.set(match.season, match.date)
    lastByEvent.set(match.event, match.date)
    let list = matchesByUtcDate.get(match.date)
    if (!list) {
      list = []
      matchesByUtcDate.set(match.date, list)
    }
    list.push(match)
  }
  for (const date of [...lastBySeason.values(), ...lastByEvent.values()]) terminalDates.add(date)
  const finalDate = context.authoritativeMatches.at(-1)?.date
  if (finalDate) terminalDates.add(finalDate)
  const prefixForDate = createRawPrefixReader(ledger)
  const identityTaxonomyHash = stableDigest(sourceData.teams)
  const causalSurfaceCache = createPrecomputedCausalSurfaces(sourceData)
  let state: ReturnType<typeof replayRatingDates> | undefined
  const checkpoints: IncrementalStateBuild['checkpoints'] = []
  for (const [date, dateMatches] of matchesByUtcDate) {
    state = replayRatingDates({ context, ...(state ? { state } : {}), replayMatches: dateMatches })
    if (terminalDates.has(date)) {
      try {
        checkpoints.push(checkpointFromState(
          sourceData,
          ledger,
          state,
          generatedAt,
          prefixForDate,
          { identityTaxonomyHash, fullLifecycles: lifecycles, causalSurfaceCache },
        ))
      } catch (error) {
        if (date === finalDate) throw error
      }
    }
  }
  diagnosticEnd(checkpointSpan, { checkpoints: checkpoints.length })
  if (!state || checkpoints.length === 0) throw new Error('Cannot bootstrap incremental checkpoints without rated matches')
  return {
    ledger, compatibility: stateCompatibility(sourceData, model),
    sourceReceiptDigest: resolvedSourceReceiptDigest(sourceReceiptDigest, ledger),
    checkpoints,
  }
}

function buildMetadataOnlyState(
  sourceData: RankingSourceImport,
  ledger: CanonicalMatchLedger,
  restored: RestoredIncrementalAuthority,
  sourceReceiptDigest: string | undefined,
  model: PublishedModel,
): IncrementalStateBuild {
  return {
    ledger,
    compatibility: stateCompatibility(sourceData, model),
    sourceReceiptDigest: resolvedSourceReceiptDigest(sourceReceiptDigest, ledger),
    checkpoints: restored.stateManifest.checkpoints.map((candidate) => ({
      boundary: candidate.boundary,
      rawPrefix: candidate.rawPrefix,
      storedObjectReference: candidate.object,
    })),
  }
}

/**
 * A metadata-only change leaves every match in place, so the match-derived entries of the
 * previous root still hold: whether Oracle and Leaguepedia rows exist, and the seed entry.
 * Only the provider entries are replaced.
 */
function metadataOnlySourceList(previous: unknown, externalSources: RankingSourceImport['externalSources'], generatedAt: string) {
  const entries = Array.isArray(previous) ? previous as Array<Record<string, unknown>> : []
  const named = (name: string) => entries.find((entry) => entry?.name === name)
  const seed = entries.find((entry) => entry?.kind === 'seed')
  return rankingSourceList({
    externalSources,
    ...(seed ? { seedSource: { ...seed, retrievedAt: generatedAt } as unknown as RankingSourceImport['externalSources'][number] } : {}),
    hasOracleSource: named("Oracle's Elixir CSVs")?.status === 'active',
    hasLeaguepediaSource: named('Leaguepedia Cargo API')?.status === 'active',
  })
}

function metadataOnlyRootArtifact(previous: Record<string, unknown>, sourceData: RankingSourceImport, generatedAt: string, pro?: ProPublication) {
  return {
    ...previous,
    schemaVersion: PUBLIC_ARTIFACT_SCHEMA_VERSION,
    generatedAt,
    source: sourceData.source,
    dataMode: sourceData.dataMode,
    sources: metadataOnlySourceList(previous.sources, sourceData.externalSources, generatedAt),
    model: pro ? previous.model : transparentGprModelMetadata,
    artifactMeta: artifactMetaFor({ generatedAt, ...publishedModel(pro) }),
  }
}

function buildTerminalState(
  sourceData: RankingSourceImport,
  ledger: CanonicalMatchLedger,
  prefixForDate: RawPrefixForDate,
  state: ReturnType<typeof replayRankingState>['state'],
  restored: RestoredIncrementalAuthority,
  generatedAt: string,
  persistTerminalCheckpoint: boolean,
  sourceReceiptDigest?: string,
): IncrementalStateBuild {
  // Only the built-in ratings replay from checkpoints.
  const model = publishedModel()

  const previous = restored.stateManifest.checkpoints
    .filter((candidate) => rawPrefixMatchesLedger(candidate.rawPrefix, prefixForDate, candidate.boundary.date))
    .map((candidate) => ({
    boundary: candidate.boundary,
    rawPrefix: candidate.rawPrefix,
    storedObjectReference: candidate.object,
  }))
  const final = ledger.rows.at(-1)
  if (!final || !state.processedThroughUtcDate || !state.previousMatch) throw new Error('Cannot persist incremental state without a terminal rated match')
  const byBoundary = new Map<string, IncrementalStateBuild['checkpoints'][number]>(
    previous.map((checkpoint) => [`${checkpoint.boundary.date}\u0000${checkpoint.boundary.matchId}`, checkpoint]),
  )
  if (persistTerminalCheckpoint || previous.length === 0) {
    const terminal = checkpointFromState(sourceData, ledger, state, generatedAt, prefixForDate)
    byBoundary.set(`${terminal.boundary.date}\u0000${terminal.boundary.matchId}`, terminal)
  }
  return {
    ledger,
    compatibility: stateCompatibility(sourceData, model),
    sourceReceiptDigest: resolvedSourceReceiptDigest(sourceReceiptDigest, ledger),
    checkpoints: [...byBoundary.values()].sort((left, right) => compareCodeUnits(left.boundary.date, right.boundary.date) || compareCodeUnits(left.boundary.matchId, right.boundary.matchId)),
  }
}

function resolvedSourceReceiptDigest(provided: string | undefined, ledger: CanonicalMatchLedger) {
  const digest = provided ?? sha256(stableJson({
    schedule: ledger.scheduleReceiptIdentity,
    context: ledger.contextReceiptIdentity,
    provenance: ledger.provenanceReceiptIdentity,
  }))
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('sourceReceiptDigest must be a SHA-256 digest')
  return digest
}

function checkpointFromState(
  sourceData: RankingSourceImport,
  ledger: CanonicalMatchLedger,
  state: ReturnType<typeof replayRatingDates>,
  generatedAt: string,
  prefixForDate?: RawPrefixForDate,
  precomputed?: {
    identityTaxonomyHash: string
    fullLifecycles: ReturnType<typeof tournamentLifecyclesFor>
    causalSurfaceCache: ReturnType<typeof createPrecomputedCausalSurfaces>
  },
) {
  if (!state.processedThroughUtcDate || !state.previousMatch) throw new Error('Cannot encode an incomplete rating boundary')
  const date = state.processedThroughUtcDate
  const prefix = prefixForDate?.(date) ?? rawPrefix(ledger, date)
  const prefixMatches = sourceData.matches.filter((match) => match.date <= date)
  const eventContract = buildRatingCheckpointEventContract(
    prefixMatches,
    state.eventWeightContext,
    precomputed?.fullLifecycles ?? tournamentLifecyclesFor(sourceData, generatedAt),
  )
  const ratingCheckpoint = encodeRatingCheckpointEnvelope(state, {
    importerVersion: RANKING_REPLAY_IMPORT_VERSION,
    identityTaxonomyHash: precomputed?.identityTaxonomyHash ?? stableDigest(sourceData.teams),
    rawLedgerPrefixHash: prefix.digest,
  }, { processedThroughUtcDate: date, processedThroughMatchId: state.previousMatch.id }, eventContract)
  return {
    boundary: { date, matchId: state.previousMatch.id }, rawPrefix: prefix,
    ratingCheckpoint,
    causalSummaries: causalSummariesForBundle(buildExternalCausalBundle({
      prefixMatches,
      processedThroughUtcDate: date,
      eventWeightContext: state.eventWeightContext,
      tournamentLifecycles: tournamentLifecyclesFor(sourceData, generatedAt, date),
      surfaces: precomputed?.causalSurfaceCache.forDate(date) ?? externalCausalSurfacesFor(sourceData, date),
    })),
  }
}

function tournamentLifecyclesFor(sourceData: RankingSourceImport, generatedAt: string, throughDate?: string) {
  const matches = throughDate ? sourceData.matches.filter((match) => match.date <= throughDate) : sourceData.matches
  const matchIds = new Set(matches.flatMap((match) => [match.officialMatchId, match.sourceMatchId].filter(isString)))
  const scheduleReferences = throughDate
    ? sourceData.tournamentScheduleReferences.filter((reference) => {
        const date = scheduleReferenceDate(reference)
        return date ? date <= throughDate : Boolean(reference.matchId && matchIds.has(reference.matchId))
      })
    : sourceData.tournamentScheduleReferences
  return new Map(deriveTournamentInstances({
    matches,
    scheduleReferences,
    generatedAt,
  }).map((instance) => [instance.id, {
    status: instance.status,
    boundaryDate: instance.boundaryDate,
    ratedThroughDate: instance.ratedThroughDate,
    dataLag: instance.dataLag,
    resultCoverageComplete: instance.resultCoverageComplete,
  }] as const))
}

function parseCausalSummaries(value: unknown): NonNullable<IncrementalStateBuild['checkpoints'][number]['causalSummaries']> {
  const record = requiredRecord(value, 'causal summaries')
  return {
    sourcedPlayer: requiredRecord(record.sourcedPlayer, 'sourcedPlayer'),
    dssTeam: requiredRecord(record.dssTeam, 'dssTeam'),
    dssRegion: requiredRecord(record.dssRegion, 'dssRegion'),
    rosterEra: requiredRecord(record.rosterEra, 'rosterEra'),
    playerResume: requiredRecord(record.playerResume, 'playerResume'),
  }
}

function causalSummariesForBundle(bundle: ExternalCausalBundle): NonNullable<IncrementalStateBuild['checkpoints'][number]['causalSummaries']> {
  return {
    sourcedPlayer: { summary: bundle.surfaces['sourced-player'], eventContract: bundle.eventContract, bundleDigest: bundle.digest },
    dssTeam: { summary: bundle.surfaces['dss-team'] },
    dssRegion: { summary: bundle.surfaces['dss-region'] },
    rosterEra: { summary: bundle.surfaces['roster-era'] },
    playerResume: { summary: bundle.surfaces['player-resume-ledger'] },
  }
}

function externalBundleFromSummaries(value: unknown, throughDate: string): ExternalCausalBundle {
  const summaries = parseCausalSummaries(value)
  const sourced = requiredRecord(summaries.sourcedPlayer, 'sourcedPlayer external causal wrapper')
  const surfaces = {
    'sourced-player': requiredRecord(sourced.summary, 'sourced-player causal summary'),
    'dss-team': requiredRecord(summaries.dssTeam.summary, 'dss-team causal summary'),
    'dss-region': requiredRecord(summaries.dssRegion.summary, 'dss-region causal summary'),
    'roster-era': requiredRecord(summaries.rosterEra.summary, 'roster-era causal summary'),
    'player-resume-ledger': requiredRecord(summaries.playerResume.summary, 'player-resume causal summary'),
  } as ExternalCausalBundle['surfaces']
  if (typeof sourced.bundleDigest !== 'string') throw new Error('External causal bundle digest is missing')
  return {
    schemaVersion: 1,
    processedThroughUtcDate: throughDate,
    eventContract: requiredRecord(sourced.eventContract, 'external causal event contract') as ExternalCausalBundle['eventContract'],
    surfaces,
    digest: sourced.bundleDigest,
  }
}

function createPrecomputedCausalSurfaces(sourceData: RankingSourceImport) {
  const allMatches = sourceData.matches
  const precomputedRows: Record<CausalSurfaceId, CausalInputRow[]> = {
    'sourced-player': allMatches.map((match) => causalInputRow(`match:${canonicalMatchLedgerKey(match)}`, match.date, {
      teamA: match.teamA, teamB: match.teamB, teamARoster: match.teamARoster, teamBRoster: match.teamBRoster,
      tier: match.tier,
    })),
    'dss-team': allMatches.map((match) => causalInputRow(`series:${match.sourceProvider ?? 'unknown'}:${match.sourceMatchId ?? match.id}:${match.id}`, match.date, {
      teamA: match.teamA, teamB: match.teamB, winner: match.winner, event: match.event, tier: match.tier,
      bestOf: match.bestOf, phase: match.phase, gameNumber: match.gameNumber,
    })),
    'dss-region': allMatches.map((match) => causalInputRow(`match:${canonicalMatchLedgerKey(match)}`, match.date, {
      teamA: match.teamA, teamB: match.teamB, winner: match.winner, league: match.league, region: match.region,
      teamARegion: match.teamARegion, teamBRegion: match.teamBRegion, tier: match.tier,
    })),
    'roster-era': allMatches.map((match) => causalInputRow(`match:${canonicalMatchLedgerKey(match)}`, match.date, {
      teamA: match.teamA, teamB: match.teamB, teamARoster: match.teamARoster, teamBRoster: match.teamBRoster,
    })),
    'player-resume-ledger': allMatches.map((match) => causalInputRow(`series:${match.sourceProvider ?? 'unknown'}:${match.sourceMatchId ?? match.id}:${match.id}`, match.date, {
      teamA: match.teamA, teamB: match.teamB, winner: match.winner, teamARoster: match.teamARoster, teamBRoster: match.teamBRoster,
      event: match.event, tier: match.tier, bestOf: match.bestOf,
    })),
  }
  return {
    forDate(throughDate: string): ExternalCausalSurfaceInput[] {
      const touchedTeams = new Set<string>()
      const includedIndices: number[] = []
      for (let i = 0; i < allMatches.length; i += 1) {
        const match = allMatches[i]
        if (match.date <= throughDate) {
          includedIndices.push(i)
          touchedTeams.add(match.teamA)
          touchedTeams.add(match.teamB)
        }
      }
      const teams = Object.fromEntries(Object.entries(sourceData.teams).filter(([name]) => touchedTeams.has(name)))
      return REQUIRED_EXTERNAL_CAUSAL_SURFACES.map((surface) => {
        const surfaceAll = precomputedRows[surface]
        const rows = new Array<CausalInputRow>(includedIndices.length)
        for (let i = 0; i < includedIndices.length; i += 1) rows[i] = surfaceAll[includedIndices[i]]
        const contextIdentity = buildCausalContextIdentity({
          semanticId: `${surface}-production-v1`,
          serializableInputs: { modelVersion: transparentGprModelMetadata.version, modelConfigHash: transparentGprModelMetadata.configHash, teams },
        })
        if (!contextIdentity) throw new Error(`External causal context is incomplete for ${surface}`)
        return { surface, inputs: rows, contextIdentity }
      })
    },
  }
}

function externalCausalSurfacesFor(sourceData: RankingSourceImport, throughDate: string): ExternalCausalSurfaceInput[] {
  const matches = sourceData.matches.filter((match) => match.date <= throughDate)
  return createPrecomputedCausalSurfaces({ ...sourceData, matches }).forDate(throughDate)
}

function rawPrefix(ledger: CanonicalMatchLedger, throughDate: string) {
  const rows = ledger.rows.filter((row) => row.utcDate <= throughDate)
  return { matchCount: rows.length, digest: sha256(stableJson(rows.map((row) => ({ key: row.key, scoringDigest: row.scoringDigest, utcDate: row.utcDate })))) }
}

function createRawPrefixReader(ledger: CanonicalMatchLedger): RawPrefixForDate {
  // The ledger stays fixed during one build. Cache values, never candidate verdicts.
  const byDate = new Map<string, ReturnType<typeof rawPrefix>>()
  return (throughDate) => {
    let prefix = byDate.get(throughDate)
    if (!prefix) {
      prefix = rawPrefix(ledger, throughDate)
      byDate.set(throughDate, prefix)
    }
    return prefix
  }
}

function rawPrefixMatchesLedger(prefix: { matchCount: number; digest: string }, prefixForDate: RawPrefixForDate, throughDate: string) {
  const current = prefixForDate(throughDate)
  return current.matchCount === prefix.matchCount && current.digest === prefix.digest
}

function semanticMapFromWrites(writes: SnapshotBuild['publicPlan']['writes'], includeProvenance = false): SemanticArtifactMap {
  return Object.fromEntries(writes.map((write) => {
    const prepared = prepareSemanticArtifact(write.value, { compress: false })
    return [`/data/${write.relativePath}`, {
      digest: prepared.digest,
      ...(includeProvenance ? { provenanceDigest: stableDigest(provenanceFor(write.value)) } : {}),
    }]
  }))
}

function semanticMapFromGeneration(manifest: Record<string, unknown>): SemanticArtifactMap {
  const artifacts = requiredRecord(manifest.artifacts, 'public generation artifacts')
  return Object.fromEntries(Object.entries(artifacts).map(([path, value]) => {
    const identity = requiredRecord(value, `public generation artifact ${path}`)
    if (typeof identity.sha256 !== 'string') throw new Error(`Public generation artifact ${path} has no digest`)
    return [path, { digest: identity.sha256 }]
  }))
}

function provenanceFor(value: unknown) {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? { artifactMeta: (value as Record<string, unknown>).artifactMeta, generatedAt: (value as Record<string, unknown>).generatedAt }
    : {}
}

function changesForClassification(previous: CanonicalMatchLedger, current: CanonicalMatchLedger, classification: RankingChangeClassification): PublicArtifactChange[] {
  const before = new Map(previous.rows.map((row) => [row.key, row.match]))
  const after = new Map(current.rows.map((row) => [row.key, row.match]))
  if (classification.kind === 'metadata-only') return [{ metadataOnly: true }]
  const changes = [...new Set([...classification.addedKeys, ...classification.removedKeys, ...classification.changedKeys])].map((key) => ({
    before: before.get(key), after: after.get(key), kind: classification.kind, rollingBaselineChanged: true,
  }))
  return changes.length > 0 || !classification.reasons.some((reason) => reason.startsWith('schedule-context'))
    ? changes
    : [{ rollingBaselineChanged: true, kind: classification.kind }]
}

function scopedDependencyPlan(
  changes: ReturnType<typeof changesForClassification>,
  classification: RankingChangeClassification,
  rootArtifact: Record<string, unknown>,
  publicManifest: Record<string, unknown>,
  artifacts?: Record<string, unknown>,
) {
  const inventory = dependencyInventory(rootArtifact, publicManifest, changes, artifacts)
  const plan = affectedPublicArtifacts({ changes, inventory })
  if (classification.reasons.some((reason) => reason.startsWith('schedule-context'))) {
    const additions = [inventory.manifestPath, inventory.regionHistoryPath, inventory.tournamentMovementIndexPath, inventory.replayPredictionsPath, `/data/${TOURNAMENT_REPORT_INDEX_PATH}`,
      ...inventory.scopes.map((scope) => scope.rankingPath), ...Object.values(inventory.tournamentMovementPaths)]
    plan.logicalPaths = [...new Set([...plan.logicalPaths, ...additions])].sort()
  }
  return plan
}

function dependencyInventory(
  rootArtifact: Record<string, unknown>,
  publicManifest: Record<string, unknown>,
  changes: ReturnType<typeof changesForClassification> = [],
  artifacts?: Record<string, unknown>,
) {
  const artifactPaths = Object.keys(requiredRecord(publicManifest.artifacts, 'public generation artifacts'))
  const snapshotIndex = requiredRecord(rootArtifact.snapshotIndex, 'ranking root snapshot index')
  const matchHistoryIndex = optionalRecord(artifacts?.[`/data/${PUBLIC_ARTIFACT_PATHS.matchHistoryIndex}`])
  const matchScopeIndex = optionalRecord(matchHistoryIndex?.scopeIndex)
  const scopes = Object.entries(snapshotIndex).flatMap(([key, value]) => {
    const entry = requiredRecord(value, `snapshot index ${key}`)
    const filter = requiredRecord(entry.filter, `snapshot index ${key} filter`)
    if (typeof filter.season !== 'string' || typeof filter.event !== 'string' || typeof filter.region !== 'string') return []
    const pagePrefix = `/data/${publicMatchHistoryPagePath(key, 1).replace(/-1\.json$/, '-')}`
    const checkpoint = typeof filter.checkpoint === 'string'
      ? checkpointBounds(rootArtifact, filter.season, filter.checkpoint)
      : undefined
    const scopeMatchInventory = optionalRecord(matchScopeIndex?.[key])
    const indexedPages = Array.isArray(scopeMatchInventory?.pages) ? scopeMatchInventory.pages : []
    return [{
      key,
      filter: {
        season: filter.season,
        event: filter.event,
        region: filter.region as Parameters<typeof snapshotKey>[0]['region'],
        ...(typeof filter.checkpoint === 'string' ? { checkpoint: filter.checkpoint } : {}),
      },
      rankingPath: logicalUrlPath(entry.url) ?? `/data/${publicScopeArtifactPath(key)}`,
      matchCatalogPath: `/data/${publicMatchHistoryShardPath(key)}`,
      ...(checkpoint ? {
        checkpointStartUtcDate: checkpoint.startDate,
        checkpointEndUtcDate: checkpoint.endDate,
        ...(checkpoint.ongoing ? { checkpointOngoing: true } : {}),
      } : {}),
      matchPages: indexedPages.length > 0
        ? indexedPages.flatMap((page) => {
            const entry = optionalRecord(page)
            const path = logicalUrlPath(entry?.url)
            if (!path || !Array.isArray(entry?.seriesIds)) return []
            return [{
              path,
              seriesIds: entry.seriesIds.filter(isString),
              ...(typeof entry.startUtcDate === 'string' ? { startUtcDate: entry.startUtcDate } : {}),
              ...(typeof entry.endUtcDate === 'string' ? { endUtcDate: entry.endUtcDate } : {}),
            }]
          }).sort((left, right) => matchPageNumber(left.path) - matchPageNumber(right.path) || compareCodeUnits(left.path, right.path))
        : artifactPaths
          .filter((path) => path.startsWith(pagePrefix))
          .sort((left, right) => matchPageNumber(left) - matchPageNumber(right) || compareCodeUnits(left, right))
          .map((path) => ({ path, seriesIds: [] })),
    }]
  })
  const historyPaths = scopes
    .filter((scope) => changes.length === 0 || changes.some((change) => [change.before, change.after]
      .filter((match): match is RankingSourceImport['matches'][number] => Boolean(match))
      .some((match) => changeTouchesSnapshotScope(match, scope, change.kind))))
    .map((scope) => `/data/${publicTeamHistoryShardPath(scope.key)}`)
  const changedTeams = new Set(changes.flatMap((change) => [change.before?.teamA, change.before?.teamB, change.after?.teamA, change.after?.teamB].filter(isString)))
  const tournamentMovementPaths = Object.fromEntries(artifactPaths
    .filter((path) => path.startsWith('/data/history/tournament-moves/') && !path.endsWith('/index.json'))
    .map((path) => [decodeURIComponent(path.split('/').at(-1)!.replace(/\.json$/, '')), path]))
  return {
    manifestPath: '/data/ranking-summary.json', playerDirectoryPath: '/data/entities/players.json',
    teamDirectoryPath: '/data/entities/teams.json', regionHistoryPath: '/data/history/region-series.json',
    teamHistoryIndexPath: '/data/history/team-series/index.json', tournamentMovementIndexPath: '/data/history/tournament-moves/index.json',
    matchHistoryIndexPath: '/data/matches/index.json', replayPredictionsPath: `/data/${PUBLIC_ARTIFACT_PATHS.replayPredictions}`, scopes,
    scoutingIndexPath: `/data/${SCOUTING_INDEX_PATH}`,
    tournamentReportIndexPath: `/data/${TOURNAMENT_REPORT_INDEX_PATH}`,
    teamHistoryPaths: Object.fromEntries([...changedTeams].map((team) => [team, historyPaths])),
    tournamentMovementPaths,
  }
}

function changeTouchesSnapshotScope(
  match: RankingSourceImport['matches'][number],
  scope: ArtifactScopeDependency,
  kind?: RankingChangeClassification['kind'],
) {
  const filter = scope.filter
  const scopeSeason = filter.season === 'All' ? undefined : Number(filter.season)
  if ((kind === 'historical-correction' || kind === 'same-day-insertion') && scopeSeason !== undefined && Number.isFinite(scopeSeason)) {
    if (scopeSeason > match.season) return true
    if (scopeSeason === match.season && filter.checkpoint && scope.checkpointEndUtcDate && match.date <= scope.checkpointEndUtcDate) return true
  }
  if (filter.season !== 'All' && Number(filter.season) !== match.season
    && !isSeasonHistoryLeadIn(match.date, match.event, filter)) return false
  if (filter.event !== 'All' && filter.event !== match.event) return false
  if (filter.region !== 'All'
    && filter.region !== match.region
    && filter.region !== match.teamARegion
    && filter.region !== match.teamBRegion) return false
  if (filter.checkpoint) {
    return Boolean(scope.checkpointStartUtcDate && scope.checkpointEndUtcDate
      && match.date >= scope.checkpointStartUtcDate
      && (scope.checkpointOngoing || match.date <= scope.checkpointEndUtcDate))
  }
  return filter.region === 'All'
    || filter.region === match.region
    || filter.region === match.teamARegion
    || filter.region === match.teamBRegion
}

function checkpointBounds(rootArtifact: Record<string, unknown>, season: unknown, checkpointId: string) {
  if (typeof season !== 'string') return undefined
  const filterOptions = optionalRecord(rootArtifact.filterOptions)
  const checkpoints = optionalRecord(filterOptions?.checkpoints)
  const entries = checkpoints?.[season]
  if (!Array.isArray(entries)) return undefined
  for (const value of entries) {
    const entry = optionalRecord(value)
    if (entry?.id === checkpointId && typeof entry.startDate === 'string' && typeof entry.endDate === 'string') {
      return { startDate: entry.startDate, endDate: entry.endDate, ongoing: entry.ongoing === true }
    }
  }
  return undefined
}

const checkpointSequence = ['split-1', 'split-2', 'split-3'] as const

function dynamicCheckpointKeysForPlan(
  rootArtifact: Record<string, unknown>,
  changes: ReturnType<typeof changesForClassification>,
) {
  const selected = new Set<string>()
  const checkpointOptions = optionalRecord(optionalRecord(rootArtifact.filterOptions)?.checkpoints)
  for (const change of changes) {
    for (const match of [change.before, change.after]) {
      if (!match) continue
      const season = String(match.season)
      const entries = checkpointOptions?.[season]
      if (!Array.isArray(entries)) continue
      const checkpoints = entries.map(optionalRecord).filter((entry): entry is Record<string, unknown> => Boolean(entry))
      const ongoing = checkpoints.find((entry) => entry.ongoing === true
        && typeof entry.startDate === 'string' && match.date >= entry.startDate)
      if (ongoing && typeof ongoing.id === 'string') {
        selected.add(snapshotKey({ season, event: 'All', region: 'All', checkpoint: ongoing.id }))
        continue
      }
      const latest = checkpoints.at(-1)
      if (!latest || typeof latest.id !== 'string' || typeof latest.endDate !== 'string' || match.date <= latest.endDate) continue
      const latestIndex = checkpointSequence.indexOf(latest.id as typeof checkpointSequence[number])
      const nextId = latestIndex >= 0 ? checkpointSequence[latestIndex + 1] : undefined
      if (nextId) selected.add(snapshotKey({ season, event: 'All', region: 'All', checkpoint: nextId }))
    }
  }
  return selected
}

function addNewScopeArtifactsToPlan(
  logicalPaths: string[],
  rootArtifact: Record<string, unknown>,
  scopeKeys: ReadonlySet<string>,
) {
  const snapshotIndex = requiredRecord(rootArtifact.snapshotIndex, 'ranking root snapshot index')
  for (const key of scopeKeys) {
    if (snapshotIndex[key]) continue
    logicalPaths.push(
      `/data/${publicScopeArtifactPath(key)}`,
      `/data/${publicTeamHistoryShardPath(key)}`,
      `/data/${publicMatchHistoryShardPath(key)}`,
    )
  }
  logicalPaths.splice(0, logicalPaths.length, ...new Set(logicalPaths))
  logicalPaths.sort()
}

function matchPageNumber(path: string) {
  const value = /-(\d+)\.json$/.exec(path)?.[1]
  return value ? Number(value) : Number.MAX_SAFE_INTEGER
}

function snapshotKeysForPlan(
  rootArtifact: Record<string, unknown>,
  logicalPaths: readonly string[],
  changes: ReturnType<typeof changesForClassification>,
) {
  const selected = new Set<string>()
  const paths = new Set(logicalPaths)
  const index = requiredRecord(rootArtifact.snapshotIndex, 'ranking root snapshot index')
  for (const [key, value] of Object.entries(index)) {
    const entry = requiredRecord(value, `snapshot index ${key}`)
    const candidates = [logicalUrlPath(entry.url), `/data/${publicTeamHistoryShardPath(key)}`, `/data/${publicMatchHistoryShardPath(key)}`]
    if (candidates.some((path) => path && paths.has(path))) selected.add(key)
  }
  selected.add(snapshotKey({ season: 'All', event: 'All', region: 'All' }))
  for (const change of changes) {
    for (const match of [change.before, change.after]) {
      if (match) selected.add(snapshotKey({ season: String(match.season), event: 'All', region: 'All' }))
    }
  }
  return selected
}

function tournamentIdsForPlan(
  logicalPaths: readonly string[],
  changes: ReturnType<typeof changesForClassification>,
) {
  const selected = new Set<TournamentInstanceId>()
  const prefix = `/data/${PUBLIC_ARTIFACT_PATHS.tournamentMovementShardDir}/`
  for (const path of logicalPaths) {
    if (!path.startsWith(prefix) || path.endsWith('/index.json')) continue
    selected.add(decodeURIComponent(path.slice(prefix.length).replace(/\.json$/, '')) as TournamentInstanceId)
  }
  for (const change of changes) {
    for (const match of [change.before, change.after]) {
      const id = match ? tournamentInstanceForEvent(match.event, match.season)?.id : undefined
      if (id) selected.add(id)
    }
  }
  return selected
}

function logicalUrlPath(value: unknown) {
  if (typeof value !== 'string') return undefined
  const url = new URL(value, 'https://ranking.invalid')
  return url.pathname.startsWith('/data/') ? url.pathname : undefined
}

function stripDataPrefix(value: string) {
  if (!value.startsWith('/data/')) throw new Error(`Dependency path is not public data: ${value}`)
  return value.slice('/data/'.length)
}

function scheduleCausalRowsFor(sourceData: RankingSourceImport) {
  // Overlapping cached windows contain repeated observations of a match. Bind
  // the same latest observation used by tournament lifecycle calculations.
  return canonicalScheduleReferences(sourceData.tournamentScheduleReferences).map((reference, index) => {
    const utcDate = scheduleReferenceDate(reference)
    const key = reference.matchId
      ? `match:${reference.matchId}`
      : `schedule:${reference.tournamentId ?? reference.leagueSlug ?? reference.leagueName ?? 'unknown'}:${reference.startTime ?? reference.date ?? index}`
    return {
      key,
      ...(utcDate ? { utcDate } : {}),
      digest: stableDigest({
        matchId: reference.matchId, tournamentId: reference.tournamentId, leagueName: reference.leagueName,
        leagueSlug: reference.leagueSlug, startTime: reference.startTime, date: reference.date, state: reference.state,
        coverageStart: reference.coverageStart, coverageEnd: reference.coverageEnd, coverageEndComplete: reference.coverageEndComplete,
      }),
    }
  }).sort((left, right) => compareCodeUnits(left.utcDate ?? '', right.utcDate ?? '') || compareCodeUnits(left.key, right.key))
}

function scheduleReferenceDate(reference: RankingSourceImport['tournamentScheduleReferences'][number]) {
  const candidate = reference.date ?? reference.startTime?.slice(0, 10)
  return candidate && /^\d{4}-\d{2}-\d{2}$/.test(candidate) ? candidate : undefined
}

function providerReceiptForMatch(sourceData: RankingSourceImport, match: RankingSourceImport['matches'][number]) {
  const expectedKind = match.sourceProvider === 'oracles-elixir'
    ? 'game-stats'
    : match.sourceProvider === 'leaguepedia-cargo'
      ? 'match-data'
      : undefined
  const observations = sourceData.externalSources
    .filter((source) => source.status === 'active' && (!expectedKind || source.kind === expectedKind))
    .filter((source) => (!source.coverageStart || source.coverageStart <= match.date) && (!source.coverageEnd || source.coverageEnd >= match.date))
    .map((source) => source.retrievedAt)
    .filter(isString)
    .sort()
  return observations.at(-1) ?? sourceData.manifest?.generatedAt
}

function providerAvailabilityForClassification(ledger: CanonicalMatchLedger, classification: RankingChangeClassification) {
  const affected = new Set([...classification.addedKeys, ...classification.changedKeys])
  return ledger.rows.filter((row) => affected.has(row.key)).map((row) => row.providerAvailableAt).filter(isString).sort()[0]
}

function metricsFor(classification: RankingChangeClassification, ledger: CanonicalMatchLedger, replay: Awaited<ReturnType<typeof selectReplay>>, replayedMatchCount: number, semantic: SemanticArtifactMap, changedPaths: string[], reusedPaths: string[], removedPaths: string[], fullSnapshotWritten: boolean, parity: boolean | null, stateParity: boolean | null, materializedScopeCount: number): IncrementalBuildMetrics {
  const base = baseMetrics(classification.kind, ledger, { fullSnapshotWritten })
  const suffixRows = replay.replayFromUtcDate ? ledger.rows.filter((row) => row.utcDate >= replay.replayFromUtcDate) : ledger.rows
  return {
    ...base, replayFromUtcDate: replay.replayFromUtcDate, replayedMatchCount, candidateCount: replay.candidateCount,
    addedCount: classification.addedKeys.length,
    changedCount: classification.changedKeys.length,
    removedCount: classification.removedKeys.length,
    rejectedCandidates: replay.rejectedCandidates, selectedBoundary: replay.selectedBoundary,
    suffixRows: suffixRows.length, suffixDates: new Set(suffixRows.map((row) => row.utcDate)).size,
    changedPaths, reusedPaths, removedPaths,
    semanticBytes: Object.keys(semantic).length, compressedBytes: 0, parity, stateParity, materializedScopeCount,
    ...(providerAvailabilityForClassification(ledger, classification) ? { providerAvailableAt: providerAvailabilityForClassification(ledger, classification) } : {}),
  }
}

function baseMetrics(classification: RankingChangeClassification['kind'], ledger: CanonicalMatchLedger, overrides: Partial<IncrementalBuildMetrics> = {}): IncrementalBuildMetrics {
  return {
    classification, addedCount: 0, changedCount: 0, removedCount: 0,
    replayedMatchCount: 0, candidateCount: 0, rejectedCandidates: [], canonicalRows: ledger.rows.length,
    canonicalBytes: Buffer.byteLength(stableJson(ledger)), suffixRows: 0, suffixDates: 0, changedPaths: [], reusedPaths: [], removedPaths: [],
    semanticBytes: 0, compressedBytes: 0, fullSnapshotWritten: false, parity: null, stateParity: null, materializedScopeCount: 0, ...overrides,
  }
}

function prepareArtifactReceipt(value: unknown) {
  const prepared = prepareSemanticArtifact(value)
  let semanticBytes = prepared.bytes, compressedBytes = prepared.compressedBytes
  for (const child of prepared.children ?? []) {
    semanticBytes += child.bytes
    compressedBytes += child.compressedBytes
  }
  return { digest: prepared.digest, semanticBytes, compressedBytes }
}

function withArtifactBytes(metrics: IncrementalBuildMetrics, receipts: ReturnType<typeof prepareArtifactReceipt>[]) {
  let semanticBytes = 0, compressedBytes = 0
  for (const receipt of receipts) {
    semanticBytes += receipt.semanticBytes
    compressedBytes += receipt.compressedBytes
  }
  return { ...metrics, semanticBytes, compressedBytes }
}

function withPlayerLifecycle(metrics: IncrementalBuildMetrics, build: SnapshotBuild): IncrementalBuildMetrics {
  return {
    ...metrics,
    playerLifecycleStages: build.playerLifecycleStages,
  }
}

function withMemoryCollections(
  metrics: IncrementalBuildMetrics,
  memoryCollections: NonNullable<IncrementalBuildMetrics['memoryCollections']>,
): IncrementalBuildMetrics {
  return { ...metrics, memoryCollections }
}

async function stateFromRestoredAudit(restored: RestoredIncrementalAuthority, ledger: CanonicalMatchLedger): Promise<IncrementalStateBuild> {
  const loaded = restored.loadCheckpoints
    ? await restored.loadCheckpoints(restored.stateManifest.checkpoints)
    : restored.checkpoints
  const byBoundary = new Map(loaded.map((entry) => [`${entry.candidate.boundary.date}\u0000${entry.candidate.boundary.matchId}`, entry]))
  return {
    ledger,
    compatibility: restored.stateManifest.compatibility,
    sourceReceiptDigest: restored.stateManifest.sourceReceiptDigest,
    checkpoints: restored.stateManifest.checkpoints.map((candidate) => {
      const entry = byBoundary.get(`${candidate.boundary.date}\u0000${candidate.boundary.matchId}`)
      if (!entry) throw new Error(`daily-audit-checkpoint-missing:${candidate.boundary.date}/${candidate.boundary.matchId}`)
      return {
        boundary: candidate.boundary,
        rawPrefix: candidate.rawPrefix,
        ratingCheckpoint: requiredRecord(entry.bundle.ratingCheckpoint, 'daily audit rating checkpoint'),
        causalSummaries: parseCausalSummaries(entry.bundle.causalSummaries),
      }
    }),
  }
}

function compareIncrementalState(expected: IncrementalStateBuild, actual: IncrementalStateBuild) {
  const expectedProjection = comparableIncrementalState(expected)
  const actualProjection = comparableIncrementalState(actual)
  const expectedDigest = stableJsonSha256(expectedProjection)
  const actualDigest = stableJsonSha256(actualProjection)
  const expectedCheckpointDigests = expectedProjection.checkpoints.map(stableJsonSha256)
  const actualCheckpointDigests = actualProjection.checkpoints.map(stableJsonSha256)
  return {
    equal: expectedDigest === actualDigest,
    sourceReceiptEqual: expected.sourceReceiptDigest === actual.sourceReceiptDigest,
    expectedSourceReceiptDigest: expected.sourceReceiptDigest,
    actualSourceReceiptDigest: actual.sourceReceiptDigest,
    checkpointEqual: expected.checkpoints.length === actual.checkpoints.length
      && expectedCheckpointDigests.every((digest, index) => digest === actualCheckpointDigests[index]),
    expectedDigest,
    actualDigest,
    expectedCheckpointDigests,
    actualCheckpointDigests,
    mismatchPaths: expectedDigest === actualDigest ? [] : firstMismatchPaths(expectedProjection, actualProjection),
  }
}

function comparableIncrementalState(state: IncrementalStateBuild) {
  return {
    ledger: state.ledger,
    compatibility: state.compatibility,
    checkpoints: state.checkpoints.map((checkpoint, index) => stateCheckpointIdentityFor(checkpoint, state.compatibility, index)),
  }
}

function firstMismatchPaths(expected: unknown, actual: unknown, path = '$', found: string[] = []): string[] {
  if (found.length >= 20 || expected === actual || stableJsonSha256(expected) === stableJsonSha256(actual)) return found
  if (!expected || !actual || typeof expected !== 'object' || typeof actual !== 'object') {
    found.push(path)
    return found
  }
  const expectedRecord = expected as Record<string, unknown>
  const actualRecord = actual as Record<string, unknown>
  for (const key of [...new Set([...Object.keys(expectedRecord), ...Object.keys(actualRecord)])].sort()) {
    firstMismatchPaths(expectedRecord[key], actualRecord[key], `${path}.${key}`, found)
    if (found.length >= 20) break
  }
  return found
}

async function persistDiagnostic(path: string | undefined, diagnostic: IncrementalDiagnostic) {
  if (path) {
    await mkdir(dirname(resolve(path)), { recursive: true })
    await writeFile(resolve(path), `${JSON.stringify(diagnostic, null, 2)}\n`)
  }
  return diagnostic
}

function requiredRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`)
  return value as Record<string, unknown>
}

function optionalRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function sha256(value: string) { return createHash('sha256').update(value).digest('hex') }

function utcDateAfter(date: string) {
  const parsed = new Date(`${date}T00:00:00.000Z`)
  parsed.setUTCDate(parsed.getUTCDate() + 1)
  return parsed.toISOString().slice(0, 10)
}

function isString(value: string | undefined): value is string {
  return value !== undefined
}
