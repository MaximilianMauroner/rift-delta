import { diagnosticBegin, diagnosticEnd } from './benchmark-diagnostics.mjs'
import { createHash } from 'node:crypto'
import { archiveReferences, hydrateArchive, ARCHIVE_PAGE_BYTES } from '../src/domains/rankings/internal/published/archive.mjs'
import { artifactReferences, assertReferenceClosure } from '../src/domains/rankings/internal/published/logicalReferences.mjs'
import { createReadStream, createWriteStream } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip, gunzip, gunzipSync } from 'node:zlib'
import { promisify } from 'node:util'
const gunzipAsync = promisify(gunzip)
import { basename, dirname, extname, join, posix, relative, resolve, sep } from 'node:path'
import { GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { sendPutWithRetry } from './s3-put-retry.mjs'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { manifestWithResolvedFiles } from './local-data-manifest.js'
import {
  assertLegacyGenerationCutoverPointer,
  assertLegacyNativeGenerationCutoverPointer,
  classifyActiveGenerationPointer,
  createGenerationPublicationReceipt,
  deduplicatePublicationOutcomes,
  parseGenerationPublicationReceipt,
  publicationReceiptBytes,
  readLegacyNativeGenerationPublishReceipt,
} from './generation-publication.mjs'
import { CONTENT_ADDRESSED_STORAGE_MODE, canonicalJsonFor, canonicalPublicLogicalPath, createGenerationManifest, prepareSemanticArtifact } from './public-artifact-storage.mjs'
import { assertStateManifestAuthority, parseIncrementalStateManifest, readStoredJsonStateObject } from './incremental-state-storage.mjs'
import { decodeRawObject, parseRawSourceReceipt, rawObjectReferenceFor } from './raw-source-storage.mjs'
import { compareCodeUnits } from '../src/shared/codeUnitOrder.mjs'
import { BUCKET_OBJECT_CONCURRENCY, mapBucketObjects, mapBucketObjectsWithinBytes } from './bucket-object-concurrency.mjs'

export const PRESIGNED_URL_EXPIRY_SECONDS = 3600
const IMMUTABLE_PUBLIC_CACHE_CONTROL = 'public, max-age=31536000, immutable'
const PUBLIC_JSON_CONTENT_TYPE = 'application/json; charset=utf-8'
const verifiedRootServingCache = new WeakMap()
const verifiedPublicationClosureCache = new WeakMap()

export function createServingObjectCache({
  maxBytes = 64 * 1024 * 1024,
  maxEntries = 512,
  maxHeadEntries = 2048,
} = {}) {
  const objects = new Map()
  const heads = new Map()
  const inFlight = new Map()
  let totalBytes = 0
  return {
    getObject(key) {
      const entry = objects.get(key)
      if (!entry) return undefined
      objects.delete(key)
      objects.set(key, entry)
      return entry
    },
    setObject(key, entry) {
      const size = entry.compressed.byteLength
      if (size > maxBytes) return
      const existing = objects.get(key)
      if (existing) {
        totalBytes -= existing.compressed.byteLength
        objects.delete(key)
      }
      while ((totalBytes + size > maxBytes || objects.size >= maxEntries) && objects.size > 0) {
        const oldestKey = objects.keys().next().value
        const oldest = objects.get(oldestKey)
        totalBytes -= oldest.compressed.byteLength
        objects.delete(oldestKey)
      }
      objects.set(key, entry)
      totalBytes += size
    },
    getHead(key) {
      const entry = heads.get(key)
      if (!entry) return undefined
      heads.delete(key)
      heads.set(key, entry)
      return entry
    },
    setHead(key, entry) {
      if (heads.has(key)) heads.delete(key)
      else if (heads.size >= maxHeadEntries) heads.delete(heads.keys().next().value)
      heads.set(key, entry)
    },
    inFlight,
  }
}

export function bucketConfigFromEnv(env = process.env) {
  const bucket = env.RANKING_BUCKET_NAME ?? env.S3_BUCKET ?? env.BUCKET
  const endpoint = env.RANKING_BUCKET_ENDPOINT ?? env.S3_ENDPOINT ?? env.ENDPOINT
  const region = env.RANKING_BUCKET_REGION ?? env.AWS_REGION ?? env.AWS_DEFAULT_REGION ?? env.S3_REGION ?? env.REGION ?? 'auto'
  const accessKeyId = env.RANKING_BUCKET_ACCESS_KEY_ID ?? env.AWS_ACCESS_KEY_ID ?? env.ACCESS_KEY_ID
  const secretAccessKey = env.RANKING_BUCKET_SECRET_ACCESS_KEY ?? env.AWS_SECRET_ACCESS_KEY ?? env.SECRET_ACCESS_KEY
  const prefix = normalizePrefix(env.RANKING_BUCKET_PREFIX ?? 'rankings')
  const forcePathStyle = parseBoolean(env.RANKING_BUCKET_FORCE_PATH_STYLE)

  if (!bucket || !endpoint || !accessKeyId || !secretAccessKey) {
    return {
      enabled: false,
      missing: [
        !bucket ? 'BUCKET' : undefined,
        !endpoint ? 'ENDPOINT' : undefined,
        !accessKeyId ? 'ACCESS_KEY_ID' : undefined,
        !secretAccessKey ? 'SECRET_ACCESS_KEY' : undefined,
      ].filter(Boolean),
    }
  }

  return {
    enabled: true,
    bucket,
    endpoint,
    region,
    accessKeyId,
    secretAccessKey,
    prefix,
    forcePathStyle,
  }
}

export function createBucketClient(config = bucketConfigFromEnv()) {
  if (!config.enabled) return null
  return new S3Client({
    endpoint: config.endpoint,
    region: config.region,
    forcePathStyle: config.forcePathStyle,
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
  })
}

export async function uploadRankingArtifacts({
  publicDataDir,
  rawDir,
  fullSnapshotPath,
  manifestPath,
  statePath,
  config = bucketConfigFromEnv(),
  client = createBucketClient(config),
  refreshStateForUpload,
  generationId,
  fencingToken,
  leaseAuthority,
  now = () => new Date(),
  monotonicNow = () => performance.now(),
  onStage,
  refreshTelemetry,
  beforePromotionWrite,
  stateManifestAuthority,
  publicArtifactPatch,
  rawSourceGeneration,
} = {}) {
  if (!config.enabled) {
    return {
      enabled: false,
      missing: config.missing,
      uploaded: [],
      unchanged: [],
      skipped: [],
      artifactCount: 0,
      uploadedCount: 0,
      uploadedBytes: 0,
      unchangedCount: 0,
      unchangedBytes: 0,
    }
  }

  const uploads = []
  const unchanged = []
  const skipped = []
  const generationalPublication = generationId !== undefined || fencingToken !== undefined
  if (generationalPublication && (!generationId || !Number.isSafeInteger(fencingToken))) {
    throw new Error('Generation publication requires a generationId and fencing token')
  }
  if (generationalPublication && (!leaseAuthority?.lease || typeof leaseAuthority.key !== 'string' || leaseAuthority.key.length === 0)) {
    throw new Error('Generation publication requires a live refresh lease authority')
  }
  if (generationalPublication && Number(leaseAuthority.lease.fencingToken) !== fencingToken) {
    throw new Error('Generation publication fencing token must match its refresh lease')
  }
  if (generationalPublication && !rawSourceGeneration) {
    throw new Error('Generation publication requires a raw source generation authority')
  }
  const dataPrefix = generationId ? `generations/${safeObjectPath(generationId)}/data` : 'data'
  if (leaseAuthority) await assertBucketLease(leaseAuthority.key, leaseAuthority, {
    config,
    client,
    now: now(),
    requireEtag: Boolean(leaseAuthority.etag),
  })
  let stageStarted = monotonicNow()
  const verifiedObjects = new Map()
  const recordVerifiedObject = (proof) => verifiedObjects.set(proof.key, proof)
  const publicSync = generationalPublication
    ? publicArtifactPatch
      ? await uploadContentAddressedPublicArtifactPatch(client, config, { generationId, ...publicArtifactPatch }, recordVerifiedObject)
      : await uploadContentAddressedPublicArtifacts(client, config, publicDataDir, generationId, recordVerifiedObject)
    : { uploaded: await uploadDirectory(client, config, publicDataDir, dataPrefix, 'ranking-summary.json'), unchanged: [], reused: [] }
  uploads.push(...publicSync.uploaded)
  unchanged.push(...publicSync.unchanged)
  const reused = [...(publicSync.reused ?? [])]
  const operationalWarnings = []
  const storageMetrics = generationalPublication ? {
    mode: CONTENT_ADDRESSED_STORAGE_MODE,
    objectCount: publicSync.objectCount,
    logicalArtifactCount: publicSync.logicalArtifactCount,
    semanticLogicalBytes: publicSync.semanticLogicalBytes,
    compressedLogicalBytes: publicSync.compressedLogicalBytes,
    uniqueCompressedBytes: publicSync.uniqueCompressedBytes,
    ...(publicSync.changedLogicalPaths ? { changedLogicalPaths: publicSync.changedLogicalPaths } : {}),
    ...(publicSync.reusedLogicalPaths ? { reusedLogicalPaths: publicSync.reusedLogicalPaths } : {}),
    ...(publicSync.removedLogicalPaths ? { removedLogicalPaths: publicSync.removedLogicalPaths } : {}),
  } : undefined
  onStage?.('artifact-upload', {
    durationMs: monotonicNow() - stageStarted,
    output: {
      ...byteCounts(publicSync.uploaded),
      unchangedCount: publicSync.unchanged.length,
      unchangedBytes: sumBytes(publicSync.unchanged),
      reusedCount: publicSync.reused?.length ?? 0,
      reusedBytes: sumBytes(publicSync.reused ?? []),
      ...(generationalPublication ? { storageMode: CONTENT_ADDRESSED_STORAGE_MODE } : {}),
      ...(storageMetrics ? { storage: storageMetrics } : {}),
    },
  })
  let rawAuthority
  if (rawSourceGeneration) {
    if (!generationId || rawSourceGeneration.receipt?.generationId !== generationId) {
      throw new Error('Content-addressed raw generation must match the public generation')
    }
    stageStarted = monotonicNow()
    const rawSync = await uploadContentAddressedRawSourceGeneration(client, config, rawSourceGeneration)
    rawAuthority = rawSync.authority
    uploads.push(...rawSync.uploaded)
    unchanged.push(...rawSync.unchanged)
    onStage?.('raw-synchronization', {
      durationMs: monotonicNow() - stageStarted,
      output: {
        storageMode: rawSourceGeneration.receipt.storageMode,
        uploadedCount: rawSync.uploaded.length,
        uploadedBytes: sumBytes(rawSync.uploaded),
        unchangedCount: rawSync.unchanged.length,
        unchangedBytes: sumBytes(rawSync.unchanged),
      },
    })
  } else if (rawDir) {
    if (leaseAuthority) await assertBucketLease(leaseAuthority.key, leaseAuthority, {
      config,
      client,
      now: now(),
      requireEtag: Boolean(leaseAuthority.etag),
    })
    stageStarted = monotonicNow()
    const rawSync = await uploadRawSourceFiles(client, config, rawDir, manifestPath)
    uploads.push(...rawSync.uploaded)
    unchanged.push(...rawSync.unchanged)
    onStage?.('raw-synchronization', {
      durationMs: monotonicNow() - stageStarted,
      output: {
        uploadedCount: rawSync.uploaded.length,
        uploadedBytes: sumBytes(rawSync.uploaded),
        unchangedCount: rawSync.unchanged.length,
        unchangedBytes: sumBytes(rawSync.unchanged),
      },
    })
  }

  if (manifestPath && !rawSourceGeneration) {
    uploads.push(await uploadFile(client, config, manifestPath, 'raw/manifest.json'))
  }
  let promotionOutcome
  let publicationReceipt
  if (generationId) {
    stageStarted = monotonicNow()
    if (typeof leaseAuthority.promotionEtag !== 'string' || leaseAuthority.promotionEtag.length === 0) {
      throw new Error('Generation publication requires the handed-off promotion ETag')
    }
    const liveAuthority = leaseAuthority
      ? await assertBucketLease(leaseAuthority.key, leaseAuthority, {
          config,
          client,
          now: now(),
          requireEtag: false,
        })
      : undefined
    const active = liveAuthority
      ? { found: true, value: liveAuthority.lease, etag: liveAuthority.etag }
      : await readBucketJson('active-generation.json', { config, client })
    if (Number(active.value?.fencingToken ?? 0) > Number(fencingToken ?? 0)) {
      throw new Error('Stale refresh worker cannot promote an active generation')
    }
    // Complete every fallible generation-authority validation before the pointer CAS.
    // The later receipt is assembled only from these verified authorities and upload results.
    const [, verifiedState, verifiedRaw] = await Promise.all([
      generationalPublication
        ? assertGenerationManifestAuthority(client, config, publicSync.manifestAuthority)
        : undefined,
      stateManifestAuthority
        ? assertStateManifestAuthority(client, config, stateManifestAuthority)
        : undefined,
      rawAuthority
        ? assertRawSourceGenerationAuthority(client, config, rawAuthority)
        : undefined,
    ])
    for (const proof of [...(verifiedState?.verifiedObjects ?? []), ...(verifiedRaw?.verifiedObjects ?? [])]) recordVerifiedObject(proof)
    if (verifiedState && verifiedState.manifest.generationId !== generationId) {
      throw new Error('Incremental state generation does not match public generation')
    }
    if (verifiedRaw && verifiedRaw.receipt.generationId !== generationId) {
      throw new Error('Raw source receipt generation does not match public generation')
    }
    if (verifiedRaw && verifiedState
      && verifiedState.manifest.sourceReceiptDigest !== verifiedRaw.receipt.sourceReceiptDigest) {
      throw new Error('Incremental state source receipt does not match raw source authority')
    }
    if (verifiedState
      && (verifiedState.manifest.compatibility.modelVersion !== publicSync.manifest.model.version
        || verifiedState.manifest.compatibility.modelConfigHash !== publicSync.manifest.model.configHash)) {
      throw new Error('Incremental state model authority does not match public generation')
    }
    if (liveAuthority.etag !== leaseAuthority.promotionEtag) {
      throw new Error('Refresh lease no longer matches the handed-off promotion ETag')
    }
    const previousGeneration = previousGenerationForPromotion(active.value, generationId)
    const promotedAt = new Date(now()).toISOString()
    const activePointerBase = { ...active.value }
    delete activePointerBase.stateManifestKey
    delete activePointerBase.stateManifestDigest
    delete activePointerBase.rawReceiptKey
    delete activePointerBase.rawReceiptDigest
    delete activePointerBase.rawReceiptBytes
    delete activePointerBase.rawReceiptCompressedBytes
    delete activePointerBase.sourceReceiptDigest
    delete activePointerBase.rawIdentityDigest
    delete activePointerBase.previousGeneration
    const stateClosure = verifiedState
      ? statePublicationClosure(config, verifiedState, stateManifestAuthority?.publicationObjects)
      : []
    const rawClosure = verifiedRaw ? verifiedRaw.verifiedObjects.map((object) => publicationObject(object, 'reused')) : []
    publicationReceipt = createGenerationPublicationReceipt({
      generationId,
      preparedAt: promotedAt,
      prefix: config.prefix ?? '',
      fencingToken,
      leaseOwner: leaseAuthority.lease.owner,
      promotionEtag: leaseAuthority.promotionEtag,
      provenance: {
        modelVersion: publicSync.manifest.model.version,
        modelConfigHash: publicSync.manifest.model.configHash,
        source: publicSync.manifest.provenance.source,
        dataMode: publicSync.manifest.provenance.dataMode,
        sourceProviders: publicSync.manifest.provenance.sourceProviders,
      },
      authorities: {
        publicManifest: publicationIdentity(publicSync.manifestAuthority),
        ...(verifiedState ? { stateManifest: publicationIdentity(verifiedState) } : {}),
        rawReceipt: {
          key: verifiedRaw.key,
          digest: verifiedRaw.reference.sha256,
          bytes: verifiedRaw.reference.compressedBytes,
        },
      },
      objects: deduplicatePublicationOutcomes([
        ...publicSync.uploaded.map((entry) => publicationObject(entry, 'uploaded')),
        ...publicSync.unchanged.map((entry) => publicationObject(entry, 'unchanged')),
        ...reused.map((entry) => publicationObject(entry, 'reused')),
        ...[...uploads, ...unchanged]
          .filter((entry) => entry.key.startsWith(`${config.prefix ? `${config.prefix}/` : ''}raw/objects/sha256/`))
          .map((entry) => publicationObject(entry, entry.status === 'uploaded' ? 'uploaded' : 'unchanged')),
        ...stateClosure,
        ...rawClosure,
      ]),
    })
    const receiptAuthority = await publishGenerationReadinessReceipt(
      client,
      config,
      publicationReceipt,
      leaseAuthority,
      now,
    )
    await assertGenerationReadinessAuthority(client, config, receiptAuthority, publicationReceipt)
    await beforePromotionWrite?.()
    await mapBucketObjects(publicationReceipt.objects, (member) => assertPublicationMember(client, config, member, verifiedObjects))
    const finalLease = await assertBucketLease(leaseAuthority.key, leaseAuthority, {
      config,
      client,
      now: now(),
      requireEtag: false,
    })
    if (finalLease.etag !== leaseAuthority.promotionEtag) {
      throw new Error('Refresh lease changed after publication readiness was staged')
    }
    const promotion = await writeBucketJson('active-generation.json', {
      ...activePointerBase,
      schemaVersion: 1,
      generationId,
      fencingToken,
      promotedAt,
      manifestKey: bucketKey(config, `generations/${safeObjectPath(generationId)}/manifest.json`),
      publicManifestSchemaVersion: 2,
      storageMode: CONTENT_ADDRESSED_STORAGE_MODE,
      manifestDigest: publicSync.manifestAuthority.digest,
      manifestBytes: publicSync.manifestAuthority.bytes,
      manifestEtag: publicSync.manifestAuthority.etag,
      publicationReceiptKey: receiptAuthority.key,
      publicationReceiptDigest: receiptAuthority.digest,
      publicationReceiptBytes: receiptAuthority.bytes,
      publicationReceiptEtag: receiptAuthority.etag,
      publicationSchemaVersion: 1,
      ...(verifiedState ? {
        stateManifestKey: verifiedState.key,
        stateManifestDigest: verifiedState.digest,
      } : {}),
      ...(verifiedRaw ? {
        rawReceiptKey: verifiedRaw.key,
        rawReceiptDigest: verifiedRaw.reference.sha256,
        rawReceiptBytes: verifiedRaw.reference.bytes,
        rawReceiptCompressedBytes: verifiedRaw.reference.compressedBytes,
        sourceReceiptDigest: verifiedRaw.receipt.sourceReceiptDigest,
        rawIdentityDigest: verifiedRaw.receipt.rawIdentityDigest,
      } : {}),
      ...(previousGeneration ? { previousGeneration } : {}),
    }, {
      config,
      client,
      ifMatch: leaseAuthority.promotionEtag,
    })
    if (!promotion.written) throw new Error('Active generation changed during promotion')
    promotionOutcome = {
      completed: true,
      generationId,
      fencingToken,
      promotedAt,
      etag: promotion.etag,
      storageMode: CONTENT_ADDRESSED_STORAGE_MODE,
      receipt: receiptAuthority,
    }
    try {
      onStage?.('promotion', {
        durationMs: monotonicNow() - stageStarted,
        output: { generationId, fencingToken, promotedAt, etag: promotion.etag },
      })
    } catch (error) {
      operationalWarnings.push(operationalWarning('promotion-observer', error))
    }
  }

  let telemetry
  if (generationalPublication) {
    if (fullSnapshotPath) {
      try {
        await assertBucketLease(leaseAuthority.key, leaseAuthority, { config, client, now: now(), requireEtag: false })
        uploads.push(await uploadFile(client, config, fullSnapshotPath, 'artifacts/latest-full.json'))
      } catch (error) {
        operationalWarnings.push(operationalWarning('post-commit-full-snapshot', error))
      }
    }
    if (refreshTelemetry) {
      try {
        telemetry = await (typeof refreshTelemetry === 'function' ? refreshTelemetry(promotionOutcome) : refreshTelemetry)
      } catch (error) {
        operationalWarnings.push(operationalWarning('post-commit-telemetry', error))
      }
    }
    if (statePath) {
      try {
        uploads.push(refreshStateForUpload
          ? await uploadRefreshState(client, config, refreshStateForUpload, {
              uploads,
              unchanged,
              skipped,
              promotion: promotionOutcome,
              refreshTelemetry: telemetry,
              storage: storageMetrics,
            })
          : await uploadFile(client, config, statePath, 'raw/refresh-state.json'))
      } catch (error) {
        operationalWarnings.push(operationalWarning('post-commit-refresh-state', error))
      }
    }
  } else {
    if (fullSnapshotPath) {
      if (leaseAuthority) await assertBucketLease(leaseAuthority.key, leaseAuthority, {
        config, client, now: now(), requireEtag: false,
      })
      uploads.push(await uploadFile(client, config, fullSnapshotPath, 'artifacts/latest-full.json'))
    }
    telemetry = refreshTelemetry
      ? await (typeof refreshTelemetry === 'function' ? refreshTelemetry(promotionOutcome) : refreshTelemetry)
      : undefined
    if (leaseAuthority) await assertBucketLease(leaseAuthority.key, leaseAuthority, {
      config,
      client,
      now: now(),
      requireEtag: false,
    })
    if (statePath) {
      uploads.push(refreshStateForUpload
        ? await uploadRefreshState(client, config, refreshStateForUpload, {
            uploads,
            unchanged,
            skipped,
            promotion: promotionOutcome,
            refreshTelemetry: telemetry,
            storage: storageMetrics,
          })
        : await uploadFile(client, config, statePath, 'raw/refresh-state.json'))
    }
  }
  const publishedArtifacts = [...uploads]
  const publishMetrics = publishMetricsFor(publishedArtifacts, unchanged)
  const publishReceipt = {
    schemaVersion: generationalPublication ? 2 : 1,
    publishedAt: promotionOutcome?.promotedAt ?? new Date(now()).toISOString(),
    prefix: config.prefix ?? '',
    ...(generationId ? { generationId } : {}),
    ...(generationalPublication ? { storageMode: CONTENT_ADDRESSED_STORAGE_MODE } : {}),
    ...(generationalPublication ? {
      authorities: {
        publicManifest: {
          key: publicSync.manifestAuthority.key,
          digest: publicSync.manifestAuthority.digest,
          bytes: publicSync.manifestAuthority.bytes,
          contentType: PUBLIC_JSON_CONTENT_TYPE,
        },
        rawReceipt: {
          key: rawAuthority.key,
          digest: rawAuthority.reference.sha256,
          bytes: rawAuthority.reference.compressedBytes,
          contentType: PUBLIC_JSON_CONTENT_TYPE,
        },
      },
    } : {}),
    ...(storageMetrics ? { storage: storageMetrics } : {}),
    ...publishMetrics,
    artifacts: publishedArtifacts.map(({ key, bytes, contentType, digest }) => ({ key, bytes, contentType, ...(digest ? { digest } : {}) })),
    unchanged: unchanged.map(({ key, bytes, contentType, digest }) => ({ key, bytes, contentType, digest })),
    skipped,
    ...(telemetry ? { refreshTelemetry: telemetry } : {}),
  }
  if (!generationalPublication && leaseAuthority) await assertBucketLease(leaseAuthority.key, leaseAuthority, {
    config,
    client,
    now: now(),
    requireEtag: false,
  })
  if (!generationId) {
    await uploadJson(client, config, 'latest-publish.json', publishReceipt)
  }

  return {
    enabled: true,
    bucket: config.bucket,
    prefix: config.prefix,
    uploaded: uploads,
    unchanged,
    reused,
    skipped,
    promotion: promotionOutcome,
    refreshTelemetry: telemetry,
    ...(generationalPublication ? { storageMode: CONTENT_ADDRESSED_STORAGE_MODE } : {}),
    ...(storageMetrics ? { storage: storageMetrics } : {}),
    ...(publicationReceipt ? { publicationReceipt } : {}),
    ...(operationalWarnings.length ? {
      committedWithOperationalWarnings: true,
      operationalWarnings,
    } : {}),
    ...publishMetrics,
  }
}

function operationalWarning(stage, error) {
  return {
    stage,
    message: error instanceof Error ? error.message : String(error),
  }
}

function previousGenerationForPromotion(active, nextGenerationId) {
  if (active?.generationId === nextGenerationId) {
    return active.publicManifestSchemaVersion === 2 ? active.previousGeneration : undefined
  }
  if (typeof active?.generationId !== 'string' || active.generationId.length === 0
    || typeof active?.manifestKey !== 'string' || active.manifestKey.length === 0
    || active.publicManifestSchemaVersion !== 2
    || active.storageMode !== CONTENT_ADDRESSED_STORAGE_MODE) return undefined
  return {
    generationId: active.generationId,
    manifestKey: active.manifestKey,
    ...(typeof active.promotedAt === 'string' ? { promotedAt: active.promotedAt } : {}),
    ...(completeAuthorityPair(active, 'stateManifestKey', 'stateManifestDigest')
      ? { stateManifestKey: active.stateManifestKey, stateManifestDigest: active.stateManifestDigest }
      : {}),
    ...(completeAuthorityPair(active, 'rawReceiptKey', 'rawReceiptDigest')
      ? { rawReceiptKey: active.rawReceiptKey, rawReceiptDigest: active.rawReceiptDigest }
      : {}),
    ...(active.publicationSchemaVersion === 1 ? {
      publicationSchemaVersion: 1,
      publicationReceiptKey: active.publicationReceiptKey,
      publicationReceiptDigest: active.publicationReceiptDigest,
      publicationReceiptBytes: active.publicationReceiptBytes,
      publicationReceiptEtag: active.publicationReceiptEtag,
    } : {}),
  }
}

function completeAuthorityPair(value, keyField, digestField) {
  return typeof value?.[keyField] === 'string' && value[keyField].length > 0
    && /^[a-f0-9]{64}$/.test(value[digestField] ?? '')
}

export async function readPreviousGenerationAuthorities({
  config = bucketConfigFromEnv(),
  client = createBucketClient(config),
  verifyArtifacts = true,
  beforePointerRecheck,
} = {}) {
  const pointer = await readBucketJson('active-generation.json', { config, client })
  const previous = pointer.value?.previousGeneration
  if (!pointer.found || !previous) return { found: false, reason: pointer.found ? 'previous-generation-missing' : 'active-generation-missing' }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(previous.generationId ?? '') || typeof previous.manifestKey !== 'string') {
    throw new Error('Previous generation authority is invalid')
  }
  const expectedManifestKey = bucketKey(config, `generations/${previous.generationId}/manifest.json`)
  if (previous.manifestKey !== expectedManifestKey) throw new Error('Previous public generation manifest key is not canonical')
  const publicObject = await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: previous.manifestKey }))
  let publicationReceipt
  if (previous.publicationSchemaVersion === 1) {
    const publication = await readActiveGenerationPublication({ config, client, active: previous })
    if (!publication.found) throw new Error('Previous generation publication receipt is unavailable')
    publicationReceipt = publication.receipt
  }
  const publicBytes = await bodyBytes(publicObject.Body)
  const publicDigest = createHash('sha256').update(publicBytes).digest('hex')
  if (Number(publicObject.ContentLength) !== publicBytes.byteLength
    || (previous.manifestKey === expectedManifestKey && publicObject.Metadata?.sha256 !== publicDigest)) {
    throw new Error('Previous public generation manifest metadata mismatch')
  }
  const assertMember = publicClosureMembership(config, publicationReceipt)
  const manifest = await expandPublicArtifactDirectory(client, config, JSON.parse(publicBytes.toString('utf8')), { onReference: assertMember })
  if (manifest.schemaVersion !== 2 || manifest.storageMode !== CONTENT_ADDRESSED_STORAGE_MODE || manifest.generationId !== previous.generationId
    || manifest.runId !== previous.generationId || manifest.rootArtifact !== '/data/ranking-summary.json'
    || !manifest.model || typeof manifest.model !== 'object' || Array.isArray(manifest.model)
    || typeof manifest.model.version !== 'string' || manifest.model.version.length === 0
    || typeof manifest.model.configHash !== 'string' || manifest.model.configHash.length === 0
    || !manifest.artifacts || typeof manifest.artifacts !== 'object' || Array.isArray(manifest.artifacts)) throw new Error('Previous public generation manifest is invalid')
  const publicArtifacts = {}
  if (verifyArtifacts) {
    const artifactEntries = Object.entries(manifest.artifacts).map(([logicalPath, identity]) => {
      const canonical = canonicalPublicLogicalPath(logicalPath)
      if (identity?.logicalPath !== canonical || identity?.generationId !== previous.generationId
        || identity?.objectUrl !== `/data/objects/sha256/${identity?.sha256}`) throw new Error('Previous public artifact mapping is invalid')
      assertMember(identity)
      return { canonical, identity }
    })
    const loaded = await mapBucketObjectsWithinBytes(
      artifactEntries,
      (entry) => entry.identity.bytes,
      async (entry) => [
        entry.canonical,
        await readVerifiedPublicArtifact(client, config, entry.identity, entry.canonical, { onReference: assertMember }),
      ],
    )
    for (const [canonical, value] of loaded) publicArtifacts[canonical] = value
  }
  let state
  if (previous.stateManifestKey !== undefined || previous.stateManifestDigest !== undefined) {
    if (!completeAuthorityPair(previous, 'stateManifestKey', 'stateManifestDigest')) throw new Error('Previous state authority is incomplete')
    if (previous.stateManifestKey !== bucketKey(config, `state/generations/${previous.generationId}.json`)) {
      throw new Error('Previous state manifest key is not canonical')
    }
    const object = await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: previous.stateManifestKey }))
    const bytes = await bodyBytes(object.Body)
    const digest = createHash('sha256').update(bytes).digest('hex')
    if (digest !== previous.stateManifestDigest || object.Metadata?.sha256 !== digest
      || object.Metadata?.['semantic-bytes'] !== String(bytes.byteLength)) throw new Error('Previous state manifest authority mismatch')
    const stateManifest = parseIncrementalStateManifest(JSON.parse(bytes.toString('utf8')))
    if (stateManifest.generationId !== previous.generationId || canonicalJsonFor(stateManifest) !== bytes.toString('utf8')) throw new Error('Previous state manifest is invalid')
    const canonicalLedger = await readStoredJsonStateObject(client, config, stateManifest.canonicalLedger)
    const checkpoints = verifyArtifacts
      ? await Promise.all(stateManifest.checkpoints.map(async (candidate) => ({ candidate, bundle: await readStoredJsonStateObject(client, config, candidate.object) })))
      : []
    state = { manifest: stateManifest, canonicalLedger, checkpoints }
  }
  let raw
  if (previous.rawReceiptKey !== undefined || previous.rawReceiptDigest !== undefined) {
    if (!completeAuthorityPair(previous, 'rawReceiptKey', 'rawReceiptDigest')) throw new Error('Previous raw authority is incomplete')
    if (previous.rawReceiptKey !== bucketKey(config, `raw/objects/sha256/${previous.rawReceiptDigest}`)) {
      throw new Error('Previous raw receipt key is not canonical')
    }
    const object = await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: previous.rawReceiptKey }))
    const compressed = await bodyBytes(object.Body)
    const reference = {
      key: relativeBucketKey(config, previous.rawReceiptKey),
      sha256: previous.rawReceiptDigest,
      bytes: Number(object.Metadata?.['semantic-bytes']),
      compressedBytes: Number(object.ContentLength),
      storageEncoding: 'gzip',
    }
    if (object.ContentEncoding !== 'gzip' || object.Metadata?.encoding !== 'gzip' || object.Metadata?.sha256 !== reference.sha256
      || !Number.isSafeInteger(reference.bytes) || reference.bytes <= 0 || compressed.byteLength !== reference.compressedBytes) {
      throw new Error('Previous raw receipt authority mismatch')
    }
    const receipt = parseRawSourceReceipt(decodeRawObject(reference, compressed))
    if (receipt.generationId !== previous.generationId) throw new Error('Previous raw receipt generation mismatch')
    if (verifyArtifacts) {
      await mapBucketObjectsWithinBytes([
        ...receipt.oracle.flatMap((source) => [source.baseline, ...source.deltas]),
        ...receipt.leaguepedia.map((source) => source.object),
        ...receipt.lolesports.map((source) => source.object),
      ], (child) => child.compressedBytes ?? child.bytes, (child) => readRawObjectBytes(client, config, child))
    }
    raw = { receipt, receiptReference: reference }
  }
  if (state && raw && state.manifest.sourceReceiptDigest !== raw.receipt.sourceReceiptDigest) {
    throw new Error('Previous state and raw source receipt authorities do not match')
  }
  const publicModel = manifest?.model
  if (publicationReceipt
    && (publicationReceipt.provenance.modelVersion !== publicModel.version
      || publicationReceipt.provenance.modelConfigHash !== publicModel.configHash)) {
    throw new Error('Previous publication receipt and public model authorities do not match')
  }
  if (state
    && (state.manifest.compatibility.modelVersion !== publicModel.version
      || state.manifest.compatibility.modelConfigHash !== publicModel.configHash)) {
    throw new Error('Previous public and state model authorities do not match')
  }
  await beforePointerRecheck?.()
  const current = await readBucketJson('active-generation.json', { config, client })
  if (!current.found || current.etag !== pointer.etag
    || canonicalJsonFor(current.value?.previousGeneration) !== canonicalJsonFor(previous)) {
    throw new Error('Active previous-generation authority changed during rollback hydration')
  }
  return { found: true, previous, public: { manifest, digest: publicDigest, artifacts: publicArtifacts }, ...(state ? { state } : {}), ...(raw ? { raw } : {}) }
}

export async function getBucketObject(relativePath, {
  config = bucketConfigFromEnv(),
  client = createBucketClient(config),
  generationId,
  servingCache,
} = {}) {
  if (!config.enabled || !client) return { found: false, missingConfig: config.missing ?? [] }
  const safePath = safeRequestedObjectPath(relativePath)
  const contentObjectRequest = safePath.startsWith('objects/sha256/')
  const directContentObject = /^objects\/sha256\/[a-f0-9]{64}$/.test(safePath)
  if (contentObjectRequest && !directContentObject) return { found: false }
  if (directContentObject) {
    return readVerifiedContentAddressedObjectForServing(client, config, safePath, servingCache)
  }
  if (generationId === undefined && safePath === 'ranking-summary.json') {
    const activeAuthority = await readBucketJson('active-generation.json', { config, client })
    if (activeAuthority.found) classifyActiveGenerationPointer(activeAuthority.value)
    const cacheKey = activeAuthority.found
      ? rootServingCacheKey(config, activeAuthority)
      : undefined
    const cached = cacheKey ? verifiedRootServingCache.get(client) : undefined
    if (cached && cached.key === cacheKey) return rootServingResponse(cached.value)
    const verified = await readActiveContentAddressedGeneration({
      config,
      client,
      verifyArtifacts: false,
      verifyPublicationClosure: false,
      resolveDirectory: false,
      activeAuthority,
    })
    if (verified.found) {
      const body = verified.cutover ? Buffer.from(jsonBody(verified.manifest)) : verified.manifestBytes
      const etag = verified.cutover
        ? `"cutover-v2-${createHash('sha256').update(body).digest('hex')}"`
        : verified.active.manifestEtag
      const value = {
        found: true,
        key: verified.active.manifestKey,
        body,
        contentLength: body.byteLength,
        contentType: PUBLIC_JSON_CONTENT_TYPE,
        contentEncoding: undefined,
        etag,
        ...(verified.cutover ? { cutover: verified.cutover } : {}),
      }
      if (cacheKey) verifiedRootServingCache.set(client, { key: cacheKey, value })
      return rootServingResponse(value)
    }
  }
  const active = typeof generationId === 'string'
    ? undefined
    : await activeGeneration(config, client)
  const generation = typeof generationId === 'string' && generationId.length > 0
      ? generationId
      : active?.generationId
  const keys = [
    ...(generation && safePath === 'ranking-summary.json'
      ? [bucketKey(config, `generations/${safeObjectPath(generation)}/manifest.json`)]
      : []),
    ...(generation ? [bucketKey(config, `generations/${safeObjectPath(generation)}/data/${safePath}`)] : []),
    ...(generationId ? [] : [bucketKey(config, `data/${safePath}`)]),
  ]

  for (const key of keys) {
    try {
      const object = await client.send(new GetObjectCommand({
        Bucket: config.bucket,
        Key: key,
      }))
      if (generationId === undefined && safePath === 'ranking-summary.json' && key.endsWith('/manifest.json')) {
        const storedBytes = await bodyBytes(object.Body)
        const parsed = JSON.parse(storedBytes.toString('utf8'))
        const compatible = compatibleGenerationManifest(parsed, generation, {
          publicManifestSchemaVersion: active?.publicManifestSchemaVersion,
        })
        if (compatible.cutover) {
          const migratedBytes = Buffer.from(jsonBody(compatible.manifest))
          const migratedDigest = createHash('sha256').update(migratedBytes).digest('hex')
          return {
            found: true,
            key,
            body: Readable.from([migratedBytes]),
            contentLength: migratedBytes.byteLength,
            contentType: PUBLIC_JSON_CONTENT_TYPE,
            contentEncoding: undefined,
            etag: `"cutover-v2-${migratedDigest}"`,
            lastModified: object.LastModified,
            cutover: 'schema-v1-active-manifest-to-v2',
          }
        }
        object.Body = Readable.from([storedBytes])
      }
      return {
        found: true,
        key,
        body: object.Body,
        contentLength: object.ContentLength,
        contentType: object.ContentType ?? contentTypeForPath(relativePath),
        contentEncoding: object.ContentEncoding,
        etag: object.ETag,
        lastModified: object.LastModified,
      }
    } catch (error) {
      if (!isMissingObjectError(error)) throw error
    }
  }
  return { found: false, key: keys[0] }
}

function rootServingCacheKey(config, activeAuthority) {
  if (typeof activeAuthority.etag !== 'string' || activeAuthority.etag.length === 0) return undefined
  const immutableAuthority = activeAuthority.value.publicationReceiptDigest
    ?? activeAuthority.value.manifestDigest
  if (typeof immutableAuthority !== 'string' || immutableAuthority.length === 0) return undefined
  return [
    config.bucket,
    normalizePrefix(config.prefix),
    activeAuthority.etag,
    immutableAuthority,
  ].join('\0')
}

function rootServingResponse(value) {
  return {
    ...value,
    body: Readable.from([value.body]),
  }
}

function cachedServingResponse(entry) {
  return {
    found: true,
    key: entry.key,
    body: Readable.from([entry.compressed]),
    contentLength: entry.contentLength,
    contentType: entry.contentType,
    contentEncoding: entry.contentEncoding,
    etag: entry.etag,
    lastModified: entry.lastModified,
  }
}

async function readVerifiedContentAddressedObjectForServing(client, config, safePath, servingCache) {
  const digest = safePath.slice('objects/sha256/'.length)
  const key = bucketKey(config, safePath)
  const cacheKey = servingCache ? `${config.bucket}\0${key}` : undefined
  if (cacheKey) {
    const cached = servingCache.getObject(cacheKey)
    if (cached) return cachedServingResponse(cached)
    const pending = servingCache.inFlight.get(cacheKey)
    if (pending) {
      const entry = await pending
      return entry ? cachedServingResponse(entry) : { found: false, key }
    }
  }
  const load = async () => {
    let object
    try {
      object = await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: key }))
    } catch (error) {
      if (isMissingObjectError(error)) return null
      throw error
    }
    const compressed = await bodyBytes(object.Body)
    const semanticBytes = Number(object.Metadata?.['semantic-bytes'])
    if (object.ContentEncoding !== 'gzip'
      || object.Metadata?.sha256 !== digest
      || object.Metadata?.encoding !== 'gzip'
      || !Number.isSafeInteger(semanticBytes) || semanticBytes <= 0
      || Number(object.ContentLength) !== compressed.byteLength) {
      throw new Error(`Referenced content-addressed object metadata mismatch: ${safePath}`)
    }
    let semantic
    try {
      semantic = await gunzipAsync(compressed)
    } catch (error) {
      throw new Error(`Referenced content-addressed object gzip is corrupt: ${safePath}`, { cause: error })
    }
    if (semantic.byteLength !== semanticBytes
      || createHash('sha256').update(semantic).digest('hex') !== digest) {
      throw new Error(`Referenced content-addressed object digest mismatch: ${safePath}`)
    }
    const entry = {
      key,
      compressed,
      contentLength: compressed.byteLength,
      contentType: object.ContentType ?? PUBLIC_JSON_CONTENT_TYPE,
      contentEncoding: 'gzip',
      etag: object.ETag,
      lastModified: object.LastModified,
    }
    if (cacheKey) servingCache.setObject(cacheKey, entry)
    return entry
  }
  if (!cacheKey) {
    const entry = await load()
    return entry ? cachedServingResponse(entry) : { found: false, key }
  }
  const promise = load()
  servingCache.inFlight.set(cacheKey, promise)
  try {
    const entry = await promise
    return entry ? cachedServingResponse(entry) : { found: false, key }
  } finally {
    servingCache.inFlight.delete(cacheKey)
  }
}

export async function headBucketObject(relativePath, {
  config = bucketConfigFromEnv(),
  client = createBucketClient(config),
  servingCache,
} = {}) {
  const { path } = parseContentAddressedObjectPath(relativePath)
  if (!config.enabled || !client) return { found: false, missingConfig: config.missing ?? [] }
  const key = bucketKey(config, path)
  const cacheKey = servingCache ? `${config.bucket}\0${key}` : undefined
  if (cacheKey) {
    const cached = servingCache.getHead(cacheKey)
    if (cached) return cached
  }
  try {
    const object = await client.send(new HeadObjectCommand({ Bucket: config.bucket, Key: key }))
    const result = {
      found: true,
      key,
      contentLength: object.ContentLength,
      contentType: object.ContentType,
      contentEncoding: object.ContentEncoding,
      cacheControl: object.CacheControl,
      metadata: object.Metadata,
      etag: object.ETag,
      lastModified: object.LastModified,
    }
    if (cacheKey) servingCache.setHead(cacheKey, result)
    return result
  } catch (error) {
    if (isMissingObjectError(error)) return { found: false, key }
    throw error
  }
}

export async function presignBucketObject(relativePath, {
  method = 'GET',
  config = bucketConfigFromEnv(),
  client = createBucketClient(config),
  signer = getSignedUrl,
} = {}) {
  const { path } = parseContentAddressedObjectPath(relativePath)
  if (method !== 'GET' && method !== 'HEAD') throw new Error('Invalid presigned bucket object method')
  if (!config.enabled || !client) throw new Error('Bucket storage is not configured')
  const input = { Bucket: config.bucket, Key: bucketKey(config, path) }
  const command = method === 'HEAD' ? new HeadObjectCommand(input) : new GetObjectCommand(input)
  return signer(client, command, { expiresIn: PRESIGNED_URL_EXPIRY_SECONDS })
}

export async function preparePresignedBucketDelivery(relativePath, {
  method = 'GET',
  thresholdBytes,
  config = bucketConfigFromEnv(),
  client = createBucketClient(config),
  servingCache,
  head = headBucketObject,
  presign = presignBucketObject,
} = {}) {
  const { sha256 } = parseContentAddressedObjectPath(relativePath)
  let bucketHead
  try {
    bucketHead = await head(relativePath, { config, client, servingCache })
  } catch {
    return { kind: 'head-failed' }
  }
  if (!bucketHead.found || !isPresignedDeliveryMetadata(bucketHead, sha256, thresholdBytes)) {
    return { kind: 'proxy', bucketHead }
  }
  try {
    return {
      kind: 'redirect',
      location: await presign(relativePath, { method, config, client }),
    }
  } catch {
    return { kind: 'sign-failed', bucketHead }
  }
}

function isPresignedDeliveryMetadata(object, digest, thresholdBytes) {
  return Number.isSafeInteger(object.contentLength)
    && object.contentLength >= thresholdBytes
    && object.contentType?.toLowerCase() === PUBLIC_JSON_CONTENT_TYPE
    && object.contentEncoding?.toLowerCase() === 'gzip'
    && object.cacheControl?.toLowerCase() === IMMUTABLE_PUBLIC_CACHE_CONTROL
    && object.metadata?.sha256 === digest
    && object.metadata?.encoding === 'gzip'
    && /^[1-9]\d*$/.test(object.metadata?.['semantic-bytes'] ?? '')
}

export function parseContentAddressedObjectPath(path) {
  const value = String(path ?? '')
  const match = /^objects\/sha256\/([a-f0-9]{64})$/.exec(value)
  if (!match) throw new Error('Invalid content-addressed bucket object path')
  return { path: value, sha256: match[1] }
}

export async function readBucketJson(relativeKey, {
  config = bucketConfigFromEnv(),
  client = createBucketClient(config),
} = {}) {
  if (!config.enabled || !client) return { found: false, missingConfig: config.missing ?? [] }
  const key = bucketKey(config, relativeKey)
  try {
    const object = await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: key }))
    return {
      found: true,
      key,
      etag: object.ETag,
      value: JSON.parse(await bodyText(object.Body)),
    }
  } catch (error) {
    if (isMissingObjectError(error)) return { found: false, key }
    throw error
  }
}

export async function readActiveContentAddressedGeneration({
  config = bucketConfigFromEnv(),
  client = createBucketClient(config),
  verifyArtifacts = true,
  verifyPublicationClosure = true,
  resolveDirectory = true,
  activeAuthority,
} = {}) {
  const active = activeAuthority ?? await readBucketJson('active-generation.json', { config, client })
  if (!active.found) {
    return { found: false, reason: 'active-generation-missing', active: active.value, etag: active.etag }
  }
  const pointerKind = classifyActiveGenerationPointer(active.value)
  if (active.value?.storageMode !== CONTENT_ADDRESSED_STORAGE_MODE) {
    if (pointerKind === 'receipt-bound') {
      throw new Error('Receipt-bound active generation pointer has invalid storage authority')
    }
    return { found: false, reason: 'content-addressed-authority-missing', active: active.value, etag: active.etag }
  }
  const generationId = active.value.generationId
  const publication = pointerKind === 'receipt-bound'
    ? await readActiveGenerationPublication({
        client,
        config,
        active: active.value,
        verifyClosure: verifyPublicationClosure,
      })
    : undefined
  const legacyNativePublication = pointerKind === 'legacy-native'
    ? await readLegacyNativeGenerationPublishReceipt(client, config, active.value)
    : undefined
  const expectedKey = bucketKey(config, `generations/${safeObjectPath(generationId)}/manifest.json`)
  if (active.value.manifestKey !== expectedKey) throw new Error('Active public generation manifest key is not canonical')
  const object = await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: expectedKey }))
  const manifestBytes = await bodyBytes(object.Body)
  const manifestDigest = createHash('sha256').update(manifestBytes).digest('hex')
  if (!/^[a-f0-9]{64}$/.test(active.value.manifestDigest ?? '')
    || !Number.isSafeInteger(active.value.manifestBytes) || active.value.manifestBytes <= 0
    || typeof active.value.manifestEtag !== 'string'
    || active.value.manifestDigest !== manifestDigest
    || active.value.manifestBytes !== manifestBytes.byteLength
    || active.value.manifestEtag !== object.ETag
    || object.Metadata?.sha256 !== manifestDigest) {
    throw new Error('Active public generation manifest authority mismatch')
  }
  const assertMember = publicClosureMembership(config, publication?.found ? publication.receipt : undefined)
  const parsedManifest = JSON.parse(manifestBytes.toString('utf8'))
  const storedManifest = resolveDirectory ? await expandPublicArtifactDirectory(client, config, parsedManifest, { onReference: assertMember }) : parsedManifest
  if (pointerKind === 'legacy') assertLegacyGenerationCutoverPointer(active.value, storedManifest)
  if (legacyNativePublication) {
    assertLegacyNativeGenerationCutoverPointer(active.value, storedManifest, legacyNativePublication)
  }
  const { manifest, cutover } = compatibleGenerationManifest(storedManifest, generationId, {
    publicManifestSchemaVersion: active.value.publicManifestSchemaVersion,
  })
  if (publication) {
    if (!publication.found) throw new Error('Active generation publication receipt is unavailable')
    const provenance = publication.receipt.provenance
    if (provenance.modelVersion !== manifest.model.version
      || provenance.modelConfigHash !== manifest.model.configHash
      || provenance.source !== manifest.provenance.source
      || provenance.dataMode !== manifest.provenance.dataMode
      || canonicalJsonFor(provenance.sourceProviders) !== canonicalJsonFor(manifest.provenance.sourceProviders)) {
      throw new Error('Active generation publication provenance does not match public manifest')
    }
  }
  const identities = {}
  for (const [logicalPath, identity] of Object.entries(manifest.artifacts)) {
    identities[canonicalPublicLogicalPath(logicalPath)] = identity
  }
  const loadArtifacts = async (logicalPaths) => Object.fromEntries(await Promise.all(
    [...new Set(logicalPaths.map((path) => canonicalPublicLogicalPath(path)))]
      .filter((canonical) => identities[canonical])
      .map(async (canonical) => {
      const identity = identities[canonical]
      assertMember(identity)
      return [canonical, await readVerifiedPublicArtifact(client, config, identity, canonical, { onReference: assertMember })]
      }),
  ))
  const artifacts = verifyArtifacts
    ? await loadArtifacts(Object.keys(identities))
    : await loadArtifacts(['/data/ranking-summary.json'])
  const rootArtifact = artifacts['/data/ranking-summary.json']
  if (!rootArtifact) throw new Error('Active public generation has no valid root artifact')
  return {
    found: true,
    active: active.value,
    etag: active.etag,
    manifest,
    manifestBytes,
    rootArtifact,
    artifacts,
    loadArtifacts,
    ...(publication?.found ? { publication: publication.receipt } : {}),
    ...(cutover ? { cutover: 'schema-v1-active-manifest-to-v2' } : {}),
  }
}

export async function readActiveGenerationPublication({
  config = bucketConfigFromEnv(),
  client = createBucketClient(config),
  active,
  verifyClosure = true,
} = {}) {
  if (!active) {
    const pointer = await readBucketJson('active-generation.json', { config, client })
    if (!pointer.found) return { found: false, reason: 'active-generation-missing' }
    active = pointer.value
  }
  if (classifyActiveGenerationPointer(active) !== 'receipt-bound') {
    return { found: false, reason: 'legacy-publication-without-receipt-binding' }
  }
  const generationId = active.generationId
  const expectedKey = bucketKey(config, `generations/${safeObjectPath(generationId)}/publish.json`)
  if (active.publicationReceiptKey !== expectedKey
    || !/^[a-f0-9]{64}$/.test(active.publicationReceiptDigest ?? '')
    || !Number.isSafeInteger(active.publicationReceiptBytes) || active.publicationReceiptBytes <= 0
    || typeof active.publicationReceiptEtag !== 'string') {
    throw new Error('Active generation publication receipt binding is incomplete')
  }
  const object = await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: expectedKey }))
  const bytes = await bodyBytes(object.Body)
  const digest = createHash('sha256').update(bytes).digest('hex')
  if (digest !== active.publicationReceiptDigest || bytes.byteLength !== active.publicationReceiptBytes
    || object.ETag !== active.publicationReceiptEtag || Number(object.ContentLength) !== bytes.byteLength
    || object.ContentType !== PUBLIC_JSON_CONTENT_TYPE || object.ContentEncoding !== undefined
    || object.Metadata?.sha256 !== digest || object.Metadata?.['semantic-bytes'] !== String(bytes.byteLength)) {
    throw new Error('Active generation publication receipt authority mismatch')
  }
  const receipt = parseGenerationPublicationReceipt(JSON.parse(bytes.toString('utf8')), {
    generationId,
    prefix: config.prefix ?? '',
  })
  if ((active.fencingToken !== undefined && receipt.fencing.token !== Number(active.fencingToken))
    || receipt.authorities.publicManifest.key !== active.manifestKey
    || (active.manifestDigest !== undefined && receipt.authorities.publicManifest.digest !== active.manifestDigest)
    || (active.manifestBytes !== undefined && receipt.authorities.publicManifest.bytes !== active.manifestBytes)
    || (active.rawReceiptKey !== undefined && receipt.authorities.rawReceipt.key !== active.rawReceiptKey)
    || (active.rawReceiptDigest !== undefined && receipt.authorities.rawReceipt.digest !== active.rawReceiptDigest)
    || (active.stateManifestKey !== undefined
      && (receipt.authorities.stateManifest?.key !== active.stateManifestKey
        || receipt.authorities.stateManifest?.digest !== active.stateManifestDigest))) {
    throw new Error('Active generation pointer and publication receipt authorities differ')
  }
  if (verifyClosure) {
    const binding = {
      bucket: config.bucket,
      prefix: config.prefix ?? '',
      key: expectedKey,
      digest,
      bytes: bytes.byteLength,
      etag: object.ETag,
    }
    const cached = verifiedPublicationClosureCache.get(client)
    const matching = cached && Object.entries(binding).every(([key, value]) => cached[key] === value)
    // Keep this read's proofs separate from concurrent reads of another receipt.
    const scope = { ...binding, verifiedObjects: new Map(matching ? cached.verifiedObjects : undefined) }
    // A cold cache buffers and decompresses each member, including full checkpoints, so
    // the in-flight compressed bytes are capped and an oversized member runs alone.
    const known = new Map(scope.verifiedObjects)
    await mapBucketObjectsWithinBytes(receipt.objects, (member) => member.bytes, async (member) => {
      const proof = await assertPublicationMember(client, binding, member, known)
      scope.verifiedObjects.set(proof.key, proof)
    })
    verifiedPublicationClosureCache.set(client, scope)
  }
  return { found: true, receipt }
}

async function assertPublicationMember(client, config, member, verifiedObjects) {
  const proof = verifiedObjects?.get(member.key)
  if (proof?.etag && proof.digest === member.digest && proof.compressedBytes === member.bytes) {
    // This run already downloaded and hashed this object. An unchanged ETag, size and digest
    // show the stored bytes are still the verified ones, so the body is not fetched again.
    // Anything else falls through to the full download and hash check below.
    const head = await client.send(new HeadObjectCommand({ Bucket: config.bucket, Key: member.key }))
    if (head.ETag === proof.etag && Number(head.ContentLength) === member.bytes && head.Metadata?.sha256 === member.digest) {
      return proof
    }
  }
  const object = await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: member.key }))
  const stored = await bodyBytes(object.Body)
  if (Number(object.ContentLength) !== member.bytes || stored.byteLength !== member.bytes
    || object.Metadata?.sha256 !== member.digest) {
    throw new Error(`Generation publication object authority mismatch: ${member.key}`)
  }
  const relative = relativeBucketKeyAny(config, member.key)
  const compressedSha256 = createHash('sha256').update(stored).digest('hex')
  if (proof?.digest === member.digest && proof.compressedBytes === member.bytes
    && compressedSha256 === proof.compressedSha256) return proof
  let semantic = stored
  if (/^(?:objects|state\/objects|raw\/objects)\/sha256\//.test(relative)) {
    try {
      semantic = gunzipSync(stored)
    } catch (error) {
      throw new Error(`Generation publication object gzip is corrupt: ${member.key}`, { cause: error })
    }
  }
  const semanticSha256 = semantic === stored ? compressedSha256 : createHash('sha256').update(semantic).digest('hex')
  if (semanticSha256 !== member.digest) {
    throw new Error(`Generation publication object digest mismatch: ${member.key}`)
  }
  return { key: member.key, digest: member.digest, compressedBytes: member.bytes, compressedSha256 }
}

function relativeBucketKeyAny(config, key) {
  const prefix = normalizePrefix(config.prefix)
  const expected = prefix ? `${prefix}/` : ''
  if (expected && !key.startsWith(expected)) throw new Error('Generation publication object is outside configured prefix')
  return expected ? key.slice(expected.length) : key
}

function compatibleGenerationManifest(value, generationId, { publicManifestSchemaVersion } = {}) {
  const schemaPairIsValid = publicManifestSchemaVersion === undefined
    ? value?.schemaVersion === 1
    : publicManifestSchemaVersion === 2 && value?.schemaVersion === 2
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || value.artifactKind !== 'public-artifact-generation-manifest'
    || !schemaPairIsValid
    || value.storageMode !== CONTENT_ADDRESSED_STORAGE_MODE
    || value.generationId !== generationId || value.runId !== generationId
    || typeof value.generatedAt !== 'string' || Number.isNaN(new Date(value.generatedAt).getTime())
    || !value.model || typeof value.model !== 'object' || Array.isArray(value.model)
    || typeof value.model.version !== 'string' || value.model.version.length === 0
    || typeof value.model.configHash !== 'string' || value.model.configHash.length === 0
    || !value.provenance || typeof value.provenance !== 'object' || Array.isArray(value.provenance)
    || typeof value.provenance.source !== 'string' || value.provenance.source.length === 0
    || typeof value.provenance.dataMode !== 'string' || value.provenance.dataMode.length === 0
    || !Array.isArray(value.provenance.sourceProviders)
    || value.provenance.sourceProviders.some((provider) => typeof provider !== 'string' || provider.length === 0)
    || value.rootArtifact !== '/data/ranking-summary.json'
    || !value.artifacts || typeof value.artifacts !== 'object' || Array.isArray(value.artifacts)
    || Object.keys(value.artifacts).length === 0 || !Object.hasOwn(value.artifacts, value.rootArtifact)) {
    throw new Error('Active public generation manifest is invalid')
  }
  if (value.artifactDirectory !== undefined) {
    const ref = value.artifactDirectory
    if (value.schemaVersion !== 2 || !/^[a-f0-9]{64}$/.test(ref?.sha256 ?? '') || !Number.isSafeInteger(ref.bytes) || ref.bytes <= 0 || ref.bytes > ARCHIVE_PAGE_BYTES || ref.encoding !== 'gzip') throw new Error('Invalid public artifact directory authority')
  }
  for (const [logicalPath, identity] of Object.entries(value.artifacts)) {
    const canonical = canonicalPublicLogicalPath(logicalPath)
    if (!identity || typeof identity !== 'object' || Array.isArray(identity)
      || identity.logicalPath !== canonical || identity.objectUrl !== `/data/objects/sha256/${identity.sha256}`
      || identity.generationId !== generationId || !/^[a-f0-9]{64}$/.test(identity.sha256 ?? '')
      || !Number.isSafeInteger(identity.bytes) || identity.bytes <= 0
      || identity.encoding !== 'gzip' || identity.storageEncoding !== 'gzip'
      || !Array.isArray(identity.transportEncodings)
      || identity.transportEncodings.length !== 2
      || identity.transportEncodings[0] !== 'identity' || identity.transportEncodings[1] !== 'gzip') {
      throw new Error(`Active public generation has an invalid mapping for ${canonical}`)
    }
  }
  const cutover = value.schemaVersion === 1
  return { manifest: cutover ? { ...value, schemaVersion: 2 } : value, cutover }
}

export async function readActiveRawSourceAuthority({
  config = bucketConfigFromEnv(),
  client = createBucketClient(config),
} = {}) {
  const active = await readBucketJson('active-generation.json', { config, client })
  const pointerKind = active.found ? classifyActiveGenerationPointer(active.value) : undefined
  if (!active.found || typeof active.value?.rawReceiptKey !== 'string') {
    return { found: false, reason: active.found ? 'raw-source-authority-missing' : 'active-generation-missing' }
  }
  if (pointerKind === 'receipt-bound') {
    const publication = await readActiveGenerationPublication({ config, client, active: active.value })
    if (!publication.found) throw new Error('Active raw source publication receipt is unavailable')
  } else if (pointerKind === 'legacy') {
    const cutover = await readActiveContentAddressedGeneration({
      config,
      client,
      verifyArtifacts: false,
      verifyPublicationClosure: false,
      activeAuthority: active,
    })
    if (!cutover.found || cutover.cutover !== 'schema-v1-active-manifest-to-v2') {
      throw new Error('Legacy active raw source authority is not bound to the schema-v1 cutover')
    }
  } else {
    const cutover = await readActiveContentAddressedGeneration({
      config,
      client,
      verifyArtifacts: false,
      verifyPublicationClosure: false,
      activeAuthority: active,
    })
    if (!cutover.found) throw new Error('Legacy native active raw source authority is unavailable')
  }
  const reference = {
    key: relativeBucketKey(config, active.value.rawReceiptKey),
    sha256: active.value.rawReceiptDigest,
    bytes: active.value.rawReceiptBytes,
    compressedBytes: active.value.rawReceiptCompressedBytes,
    storageEncoding: 'gzip',
  }
  const compressed = await readRawObjectBytes(client, config, reference)
  const receipt = parseRawSourceReceipt(decodeRawObject(reference, compressed))
  if (receipt.generationId !== active.value.generationId
    || receipt.sourceReceiptDigest !== active.value.sourceReceiptDigest
    || receipt.rawIdentityDigest !== active.value.rawIdentityDigest) {
    throw new Error('Active raw source receipt authority mismatch')
  }
  return {
    found: true,
    active: active.value,
    receipt,
    receiptReference: reference,
    objectResolver: (objectReference) => readRawObjectBytes(client, config, objectReference),
    streamObjectToFile: (objectReference, destinationPath) => streamRawObjectToFile(client, config, objectReference, destinationPath),
  }
}

export async function uploadContentAddressedRawSourceGeneration(client, config, generation) {
  const uploaded = []
  const unchanged = []
  const unique = new Map()
  for (const prepared of [...generation.objects, generation.receiptPrepared]) unique.set(prepared.digest, prepared)
  // Existing objects are recognized by metadata alone, so syncs can run concurrently. Their
  // content is decoded and digest-checked by assertRawSourceGenerationAuthority before promotion.
  const results = await mapBucketObjects(unique.values(), (prepared) => syncContentAddressedRawObject(client, config, prepared))
  for (const result of results) {
    if (result.status === 'uploaded') uploaded.push(result)
    else unchanged.push(result)
  }
  return {
    uploaded,
    unchanged,
    reused: [],
    authority: {
      key: bucketKey(config, generation.receiptReference.key),
      reference: { ...generation.receiptReference,
        compressedBytes: [...uploaded, ...unchanged].find((entry) => entry.digest === generation.receiptReference.sha256).bytes,
      },
      receipt: generation.receipt,
    },
  }
}

async function syncContentAddressedRawObject(client, config, prepared) {
  const reference = rawObjectReferenceFor(prepared)
  const key = bucketKey(config, reference.key)
  // A HEAD avoids re-sending the whole body only to have IfNoneMatch reject it.
  const existingBytes = await storedRawObjectBytes(client, config, key, reference)
  if (existingBytes !== undefined) {
    return { status: 'unchanged', key, bytes: existingBytes, contentType: 'application/json; charset=utf-8', digest: prepared.digest }
  }
  try {
    await sendPutWithRetry({
      client,
      body: () => prepared.compressedPath ? verifiedFileBackedRawBody(prepared) : prepared.compressed,
      command: (body) => new PutObjectCommand({
        Bucket: config.bucket,
        Key: key,
        Body: body,
        ContentLength: prepared.compressedBytes,
        ContentType: 'application/json; charset=utf-8',
        ContentEncoding: 'gzip',
        Metadata: { sha256: prepared.digest, 'semantic-bytes': String(prepared.bytes), encoding: 'gzip' },
        IfNoneMatch: '*',
      }),
    })
    return { status: 'uploaded', key, bytes: prepared.compressedBytes, contentType: 'application/json; charset=utf-8', digest: prepared.digest }
  } catch (error) {
    if (!isPreconditionError(error)) throw error
    const compressed = await readRawObjectBytes(client, config, reference)
    return { status: 'unchanged', key, bytes: compressed.byteLength, contentType: 'application/json; charset=utf-8', digest: prepared.digest }
  }
}

async function storedRawObjectBytes(client, config, key, reference) {
  let head
  try {
    head = await client.send(new HeadObjectCommand({ Bucket: config.bucket, Key: key }))
  } catch (error) {
    if (isMissingObjectError(error)) return undefined
    throw error
  }
  const length = Number(head.ContentLength)
  const metadataMatches = head.ContentEncoding === 'gzip' && head.Metadata?.sha256 === reference.sha256
    && head.Metadata?.['semantic-bytes'] === String(reference.bytes) && head.Metadata?.encoding === 'gzip'
    && Number.isSafeInteger(length) && length > 0
  // Let the full read report a mismatched object exactly as before.
  return metadataMatches ? length : (await readRawObjectBytes(client, config, reference)).byteLength
}

function verifiedFileBackedRawBody(prepared) {
  const digest = createHash('sha256')
  let bytes = 0
  const verify = new Transform({
    transform(chunk, _encoding, callback) {
      bytes += chunk.length
      digest.update(chunk)
      callback(null, chunk)
    },
    flush(callback) {
      if (bytes !== prepared.compressedBytes || digest.digest('hex') !== prepared.compressedSha256) {
        callback(new Error(`File-backed raw source object changed before upload: ${prepared.digest}`))
      } else {
        callback()
      }
    },
  })
  return createReadStream(prepared.compressedPath).pipe(verify)
}

function rawObjectProof(key, digest, compressed, etag) {
  return {
    key, digest, bytes: compressed.byteLength, compressedBytes: compressed.byteLength,
    compressedSha256: createHash('sha256').update(compressed).digest('hex'),
    ...(etag ? { etag } : {}),
  }
}

export async function assertRawSourceGenerationAuthority(client, config, authority) {
  const { compressed, etag: receiptEtag } = await readVerifiedRawObject(client, config, authority.reference)
  const receipt = parseRawSourceReceipt(decodeRawObject(authority.reference, compressed))
  const references = [
    ...receipt.oracle.flatMap((source) => [source.baseline, ...source.deltas]),
    ...receipt.leaguepedia.map((source) => source.object),
    ...receipt.lolesports.map((source) => source.object),
  ]
  const verifiedObjects = [rawObjectProof(authority.key, authority.reference.sha256, compressed, receiptEtag)]
  // Objects are fetched concurrently, but the compressed bytes in flight stay under the byte
  // budget and each one is released after hashing, which bounds worker memory.
  const proofs = new Array(references.length)
  await mapBucketObjectsWithinBytes(references.map((reference, index) => ({ reference, index })),
    ({ reference }) => reference.compressedBytes ?? reference.bytes,
    async ({ reference, index }) => {
      const object = await readVerifiedRawObject(client, config, reference)
      proofs[index] = rawObjectProof(bucketKey(config, reference.key), reference.sha256, object.compressed, object.etag)
    })
  verifiedObjects.push(...proofs)
  return { ...authority, reference: { ...authority.reference, compressedBytes: compressed.byteLength }, receipt, verifiedObjects }
}

async function readRawObjectBytes(client, config, reference) {
  return (await readVerifiedRawObject(client, config, reference)).compressed
}

async function readVerifiedRawObject(client, config, reference) {
  const key = bucketKey(config, reference.key)
  let object
  try {
    object = await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: key }))
  } catch (error) {
    if (isMissingObjectError(error)) throw new Error(`Referenced raw source object is missing: ${reference.key}`, { cause: error })
    throw error
  }
  const compressed = await bodyBytes(object.Body)
  if (object.ContentEncoding !== 'gzip' || object.Metadata?.sha256 !== reference.sha256
    || object.Metadata?.['semantic-bytes'] !== String(reference.bytes) || object.Metadata?.encoding !== 'gzip'
    || !Number.isSafeInteger(Number(object.ContentLength)) || Number(object.ContentLength) <= 0
    || compressed.byteLength !== Number(object.ContentLength)
    || (reference.compressedBytes !== undefined && compressed.byteLength !== reference.compressedBytes)) {
    throw new Error(`Referenced raw source object metadata mismatch: ${reference.key}`)
  }
  decodeRawObject(reference, compressed)
  return { compressed, etag: typeof object.ETag === 'string' && object.ETag ? object.ETag : undefined }
}

async function streamRawObjectToFile(client, config, reference, destinationPath) {
  const key = bucketKey(config, reference.key)
  let object
  try {
    object = await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: key }))
  } catch (error) {
    if (isMissingObjectError(error)) throw new Error(`Referenced raw source object is missing: ${reference.key}`, { cause: error })
    throw error
  }
  if (object.ContentEncoding !== 'gzip' || object.Metadata?.sha256 !== reference.sha256
    || object.Metadata?.['semantic-bytes'] !== String(reference.bytes) || object.Metadata?.encoding !== 'gzip'
    || !Number.isSafeInteger(Number(object.ContentLength)) || Number(object.ContentLength) <= 0
    || (reference.compressedBytes !== undefined && Number(object.ContentLength) !== reference.compressedBytes)) {
    throw new Error(`Referenced raw source object metadata mismatch: ${reference.key}`)
  }
  const destination = resolve(destinationPath)
  const temporary = `${destination}.${process.pid}.tmp`
  let compressedBytes = 0
  const count = new Transform({
    transform(chunk, _encoding, callback) {
      compressedBytes += chunk.length
      callback(null, chunk)
    },
  })
  const body = typeof object.Body?.pipe === 'function'
    ? object.Body
    : Readable.from([await bodyBytes(object.Body)])
  await mkdir(dirname(destination), { recursive: true })
  try {
    await pipeline(body, count, createWriteStream(temporary, { flags: 'wx' }))
    if (compressedBytes !== Number(object.ContentLength)) throw new Error(`Referenced raw source object length mismatch: ${reference.key}`)
    await rename(temporary, destination)
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
  return { path: destination, compressedBytes }
}

function relativeBucketKey(config, key) {
  const prefix = normalizePrefix(config.prefix)
  const expectedPrefix = prefix ? `${prefix}/` : ''
  if (expectedPrefix && !key.startsWith(expectedPrefix)) throw new Error('Active raw receipt key is outside the configured prefix')
  const relativeKey = expectedPrefix ? key.slice(expectedPrefix.length) : key
  if (!relativeKey.startsWith('raw/objects/sha256/')) throw new Error('Active raw receipt key is not canonical')
  return relativeKey
}

export async function writeBucketJson(relativeKey, value, {
  ifMatch,
  ifNoneMatch,
  config = bucketConfigFromEnv(),
  client = createBucketClient(config),
} = {}) {
  if (!config.enabled || !client) return { written: false, missingConfig: config.missing ?? [] }
  const key = bucketKey(config, relativeKey)
  const body = jsonBody(value)
  try {
    const result = await client.send(new PutObjectCommand({
      Bucket: config.bucket,
      Key: key,
      Body: body,
      ContentType: 'application/json; charset=utf-8',
      ...(ifMatch ? { IfMatch: ifMatch } : {}),
      ...(ifNoneMatch ? { IfNoneMatch: ifNoneMatch } : {}),
    }))
    return { written: true, key, etag: result.ETag, bytes: Buffer.byteLength(body) }
  } catch (error) {
    if (isPreconditionError(error)) return { written: false, conflict: true, key }
    throw error
  }
}

export async function acquireBucketLease(relativeKey, {
  owner,
  ttlMs = 10 * 60_000,
  now = new Date(),
  config = bucketConfigFromEnv(),
  client = createBucketClient(config),
} = {}) {
  const active = await readBucketJson('active-generation.json', { config, client })
  const nowMs = new Date(now).getTime()
  const currentLease = {
    owner: active.value?.leaseOwner,
    fencingToken: active.value?.leaseFencingToken,
    acquiredAt: active.value?.leaseAcquiredAt,
    expiresAt: active.value?.leaseExpiresAt,
  }
  if (new Date(currentLease?.expiresAt).getTime() > nowMs && currentLease?.owner !== owner) {
    return { acquired: false, reason: 'active-lease', lease: currentLease }
  }
  const lease = {
    schemaVersion: 1,
    owner,
    fencingToken: Math.max(
      Number(active.value?.leaseFencingToken ?? 0),
      Number(active.value?.fencingToken ?? 0),
    ) + 1,
    acquiredAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + ttlMs).toISOString(),
  }
  const write = await writeBucketJson('active-generation.json', {
    ...(active.value ?? {}),
    schemaVersion: 1,
    leaseKey: relativeKey,
    leaseOwner: lease.owner,
    leaseFencingToken: lease.fencingToken,
    leaseAcquiredAt: lease.acquiredAt,
    leaseExpiresAt: lease.expiresAt,
  }, {
    config,
    client,
    ...(active.found ? { ifMatch: active.etag } : { ifNoneMatch: '*' }),
  })
  return write.written
    ? { acquired: true, lease, etag: write.etag, promotionEtag: write.etag }
    : { acquired: false, reason: write.conflict ? 'lease-race' : 'bucket-unavailable' }
}

export async function renewBucketLease(relativeKey, authority, {
  ttlMs = 10 * 60_000,
  now = new Date(),
  config = bucketConfigFromEnv(),
  client = createBucketClient(config),
} = {}) {
  if (!authority?.etag || !authority?.lease) return { renewed: false, reason: 'invalid-lease' }
  const current = await assertBucketLease(relativeKey, authority, { now, config, client, throwOnFailure: false })
  if (!current.live) return { renewed: false, reason: current.reason }
  const nowMs = new Date(now).getTime()
  const lease = {
    ...authority.lease,
    expiresAt: new Date(nowMs + ttlMs).toISOString(),
    renewedAt: new Date(nowMs).toISOString(),
  }
  const active = current.lease
  const write = await writeBucketJson('active-generation.json', {
    ...active,
    leaseExpiresAt: lease.expiresAt,
    leaseRenewedAt: lease.renewedAt,
  }, {
    config,
    client,
    ifMatch: authority.etag,
  })
  return write.written
    ? { renewed: true, lease, etag: write.etag, promotionEtag: write.etag }
    : { renewed: false, reason: write.conflict ? 'lease-changed' : 'bucket-unavailable' }
}

export async function assertBucketLease(relativeKey, authority, {
  now = new Date(),
  config = bucketConfigFromEnv(),
  client = createBucketClient(config),
  throwOnFailure = true,
  requireEtag = true,
} = {}) {
  const current = await readBucketJson('active-generation.json', { config, client })
  const reason = !authority?.lease || (requireEtag && !authority?.etag)
    ? 'invalid-lease'
    : !current.found
      ? 'lease-missing'
      : requireEtag && authority.etag && current.etag !== authority.etag
        ? 'lease-changed'
        : current.value?.leaseKey !== relativeKey
          ? 'lease-key-changed'
          : current.value?.leaseOwner !== authority.lease.owner
          ? 'lease-owner-changed'
          : Number(current.value?.leaseFencingToken) !== Number(authority.lease.fencingToken)
            ? 'lease-token-changed'
            : new Date(current.value?.leaseExpiresAt).getTime() <= new Date(now).getTime()
              ? 'lease-expired'
              : undefined
  if (!reason) return { live: true, lease: current.value, etag: current.etag }
  if (throwOnFailure) throw new Error(`Refresh lease is no longer authoritative: ${reason}`)
  return { live: false, reason }
}

export async function releaseBucketLease(relativeKey, lease, {
  now = new Date(),
  config = bucketConfigFromEnv(),
  client = createBucketClient(config),
} = {}) {
  if (!lease?.etag || !lease?.lease) return { released: false, reason: 'invalid-lease' }
  const current = await assertBucketLease(relativeKey, lease, { now, config, client, throwOnFailure: false })
  if (!current.live) return { released: false, reason: current.reason }
  const releasedAt = new Date(now).toISOString()
  const write = await writeBucketJson('active-generation.json', {
    ...current.lease,
    leaseExpiresAt: releasedAt,
    leaseReleasedAt: releasedAt,
  }, {
    config,
    client,
    ifMatch: lease.etag,
  })
  return write.written
    ? { released: true, etag: write.etag }
    : { released: false, reason: write.conflict ? 'lease-changed' : 'bucket-unavailable' }
}

export async function downloadBucketDirectory({
  destinationDir,
  sourcePrefix,
  config = bucketConfigFromEnv(),
  client = createBucketClient(config),
} = {}) {
  if (!config.enabled || !client) {
    return {
      enabled: false,
      missing: config.missing ?? [],
      downloaded: [],
    }
  }

  const root = resolve(destinationDir)
  const prefix = bucketKey(config, sourcePrefix).replace(/\/?$/, '/')
  const downloaded = []
  let continuationToken

  await mkdir(root, { recursive: true })

  do {
    const response = await client.send(new ListObjectsV2Command({
      Bucket: config.bucket,
      Prefix: prefix,
      ContinuationToken: continuationToken,
    }))

    const items = []
    for (const object of response.Contents ?? []) {
      if (!object.Key || object.Key.endsWith('/')) continue
      const relativeKey = object.Key.slice(prefix.length)
      const safePath = safeObjectPath(relativeKey)
      if (!safePath) continue

      const outputPath = resolve(root, safePath)
      const rootWithSeparator = `${root}${sep}`
      if (outputPath !== root && !outputPath.startsWith(rootWithSeparator)) continue
      items.push({ key: object.Key, outputPath, bytes: object.Size })
    }

    const pageDownloaded = await mapBucketObjects(items, async (item) => {
      const bucketObject = await client.send(new GetObjectCommand({
        Bucket: config.bucket,
        Key: item.key,
      }))
      await mkdir(dirname(item.outputPath), { recursive: true })
      await pipeline(bucketObject.Body, createWriteStream(item.outputPath))
      return {
        key: item.key,
        path: item.outputPath,
        bytes: item.bytes,
      }
    })
    downloaded.push(...pageDownloaded)

    continuationToken = response.NextContinuationToken
  } while (continuationToken)

  return {
    enabled: true,
    bucket: config.bucket,
    prefix: config.prefix,
    downloaded,
  }
}

export async function downloadBucketObject({
  relativeKey,
  destinationPath,
  config = bucketConfigFromEnv(),
  client = createBucketClient(config),
} = {}) {
  if (!config.enabled || !client) {
    return {
      enabled: false,
      found: false,
      missing: config.missing ?? [],
    }
  }

  const key = bucketKey(config, relativeKey)
  try {
    const object = await client.send(new GetObjectCommand({
      Bucket: config.bucket,
      Key: key,
    }))
    const outputPath = resolve(destinationPath)
    await mkdir(dirname(outputPath), { recursive: true })
    await pipeline(object.Body, createWriteStream(outputPath))
    return {
      enabled: true,
      found: true,
      key,
      path: outputPath,
      bytes: object.ContentLength,
    }
  } catch (error) {
    if (isMissingObjectError(error)) {
      return {
        enabled: true,
        found: false,
        key,
      }
    }
    throw error
  }
}

export async function uploadDirectory(client, config, dir, destinationPrefix, publishLast) {
  const root = resolve(dir)
  const files = await listFiles(root)
  if (publishLast) {
    files.sort((left, right) => Number(relative(root, left) === publishLast) - Number(relative(root, right) === publishLast))
  }
  const last = publishLast && relative(root, files.at(-1) ?? '') === publishLast ? files.pop() : undefined
  const upload = (file) => {
    const relativePath = relative(root, file).split(sep).join('/')
    return uploadFile(client, config, file, `${destinationPrefix}/${relativePath}`)
  }
  const uploads = await mapBucketObjects(files, upload)
  if (last) uploads.push(await upload(last))
  return uploads
}

export async function uploadContentAddressedPublicArtifacts(client, config, dir, generationId, onVerifiedStored) {
  const root = resolve(dir)
  const files = (await listFiles(root)).sort((left, right) => compareCodeUnits(relative(root, left), relative(root, right)))
  const entries = [], uploaded = [], unchanged = []
  const seen = new Set(), paths = new Set(), references = new Map()
  let semanticLogicalBytes = 0, compressedLogicalBytes = 0
  // Validate path aliases and root provenance before the first storage write.
  for (const file of files) {
    const relativePath = relative(root, file).split(sep).join('/')
    if (extname(relativePath).toLowerCase() !== '.json') throw new Error(`Content-addressed public artifact must be JSON: ${relativePath}`)
    const logicalPath = canonicalPublicLogicalPath(`/data/${relativePath}`)
    if (paths.has(logicalPath)) throw new Error(`Duplicate public artifact logical path alias: ${relativePath}`)
    paths.add(logicalPath)
  }
  const rootManifest = JSON.parse(await readFile(join(root, 'ranking-summary.json'), 'utf8'))
  createGenerationManifest({ generationId, rootManifest, entries: [] })
  // The window bounds prepared buffers; the shared sync bounds storage requests.
  const syncWindow = createArtifactSyncWindow(createContentAddressedArtifactSync(client, config, onVerifiedStored, seen))
  const collect = (results) => {
    for (const result of results) {
      if (result.status === 'unchanged') unchanged.push(result)
      else uploaded.push(result)
      semanticLogicalBytes += result.semanticBytes
      compressedLogicalBytes += result.bytes
    }
  }
  try {
    for (const file of files) {
      const relativePath = relative(root, file).split(sep).join('/')
      const value = JSON.parse(await readFile(file, 'utf8'))
      const logicalPath = canonicalPublicLogicalPath(`/data/${relativePath}`)
      const artifact = prepareSemanticArtifact(value)
      entries.push({ logicalPath, digest: artifact.digest, bytes: artifact.bytes })
      references.set(logicalPath, artifactReferences(value))
      await syncWindow.submit([artifact], collect)
    }
    await syncWindow.finish()
  } catch (error) {
    await syncWindow.settle()
    throw error
  }
  if (!rootManifest) throw new Error('Content-addressed publication requires ranking-summary.json')
  assertReferenceClosure(references, paths)
  const manifest = createGenerationManifest({ generationId, rootManifest, entries })
  const manifestSync = await syncGenerationManifest(client, config, generationId, manifest, onVerifiedStored)
  for (const result of manifestSync.directoryResults ?? []) {
    if (!seen.has(result.digest)) {
      seen.add(result.digest)
      semanticLogicalBytes += result.semanticBytes
      compressedLogicalBytes += result.bytes
    }
    if (result.status === 'unchanged') unchanged.push(result)
    else uploaded.push(result)
  }
  if (manifestSync.result.status === 'unchanged') unchanged.push(manifestSync.result)
  else uploaded.push(manifestSync.result)
  return { uploaded, unchanged, reused: [], manifest, manifestAuthority: manifestSync.authority,
    objectCount: seen.size, logicalArtifactCount: entries.length, compressedLogicalBytes,
    semanticLogicalBytes, uniqueCompressedBytes: compressedLogicalBytes }
}

/**
 * Composes a complete immutable generation from the prior logical mapping and
 * a validated set of changed values. Only content hashes absent from storage
 * are uploaded; removed logical paths are deliberately omitted.
 */
export async function uploadContentAddressedPublicArtifactPatch(client, config, {
  generationId,
  previousManifest,
  changedArtifacts,
  removedLogicalPaths = [],
  expectedLogicalPaths,
}, onVerifiedStored) {
  if (previousManifest?.storageMode !== CONTENT_ADDRESSED_STORAGE_MODE || !previousManifest?.artifacts) {
    throw new Error('Content-addressed artifact patch requires a compatible previous generation manifest')
  }
  const changedByPath = new Map()
  for (const entry of changedArtifacts ?? []) {
    const logicalPath = canonicalPublicLogicalPath(entry.logicalPath)
    if (changedByPath.has(logicalPath)) throw new Error(`Duplicate changed public artifact logical path: ${logicalPath}`)
    changedByPath.set(logicalPath, { logicalPath, value: entry.value })
  }
  const root = changedByPath.get('/data/ranking-summary.json')
  if (!root) throw new Error('Content-addressed artifact patch must include ranking-summary.json for generation provenance')
  const removed = new Set(removedLogicalPaths.map((path) => canonicalPublicLogicalPath(path)))
  const entriesByPath = new Map()
  for (const [logicalPath, identity] of Object.entries(previousManifest.artifacts)) {
    const canonical = canonicalPublicLogicalPath(logicalPath)
    if (removed.has(canonical) || changedByPath.has(canonical)) continue
    if (identity?.logicalPath !== canonical || !/^[a-f0-9]{64}$/.test(identity?.sha256 ?? '')
      || !Number.isSafeInteger(identity?.bytes) || identity.bytes <= 0) {
      throw new Error(`Previous generation has an invalid logical mapping for ${canonical}`)
    }
    entriesByPath.set(canonical, { logicalPath: canonical, digest: identity.sha256, bytes: identity.bytes })
  }
  const actualPaths = [...new Set([...entriesByPath.keys(), ...changedByPath.keys()])].sort()
  if (expectedLogicalPaths) {
    const expectedPaths = [...new Set(expectedLogicalPaths.map((path) => canonicalPublicLogicalPath(path)))].sort()
    if (actualPaths.join('\u0000') !== expectedPaths.join('\u0000')) {
      const actualPathSet = new Set(actualPaths)
      const missing = expectedPaths.filter((path) => !actualPathSet.has(path))
      const unexpected = actualPaths.filter((path) => !expectedPaths.includes(path))
      throw new Error(`Incomplete public artifact patch mapping; missing: ${missing.join(', ') || 'none'}; unexpected: ${unexpected.join(', ') || 'none'}`)
    }
  }
  if (!actualPaths.includes('/data/ranking-summary.json')) throw new Error('Public artifact patch removed the root manifest')

  const inheritedSpan = diagnosticBegin('public.inherited-integrity')
  const uniqueReused = new Map()
  for (const entry of entriesByPath.values()) uniqueReused.set(entry.digest, entry)
  const uploaded = []
  const unchanged = []
  const reused = []
  const inheritedReferences = new Map()
  const verifiedChildren = new Map()
  const inheritedResults = await mapBucketObjectsWithinBytes(
    [...uniqueReused.values()],
    (entry) => entry.bytes,
    async (entry) => {
      const proofs = []
      const results = []
      const verified = await assertReferencedContentAddressedIntegrity(client, config, {
        logicalPath: entry.logicalPath,
        sha256: entry.digest,
        bytes: entry.bytes,
      }, entry.logicalPath, {
        includeSemantic: true,
        onVerifiedStored: onVerifiedStored ? (proof) => proofs.push(proof) : undefined,
      })
      if (!hasImmutablePublicMetadata(verified)) {
        results.push(await putContentAddressedObject(client, config, bucketKey(config, `objects/sha256/${entry.digest}`), {
          digest: entry.digest,
          bytes: entry.bytes,
          compressed: verified.compressed,
          compressedBytes: verified.compressed.byteLength,
        }, publicContentAddressedMetadata(entry.digest, entry.bytes), {
          reason: 'content-addressed-object-metadata-upgraded',
          onVerifiedStored: onVerifiedStored ? (proof) => proofs.push(proof) : undefined,
        }))
      } else {
        results.push({
          status: 'reused',
          reason: 'inherited-generation-object-verified',
          key: bucketKey(config, `objects/sha256/${entry.digest}`),
          bytes: verified.compressed.byteLength,
          semanticBytes: entry.bytes,
          contentType: PUBLIC_JSON_CONTENT_TYPE,
          contentEncoding: 'gzip',
          digest: entry.digest,
        })
      }
      const content = JSON.parse(verified.semantic.toString('utf8')).content
      verified.compressed = undefined
      verified.semantic = undefined
      const references = artifactReferences(await hydrateArchive(content, async (reference) => {
        const existing = verifiedChildren.get(reference.sha256)
        if (existing) return existing
        const loadChild = (async () => {
          const child = await assertReferencedContentAddressedIntegrity(client, config, reference, entry.logicalPath, {
            includeSemantic: true,
            onVerifiedStored: onVerifiedStored ? (proof) => proofs.push(proof) : undefined,
          })
          if (!hasImmutablePublicMetadata(child)) results.push(await putContentAddressedObject(client, config,
            bucketKey(config, `objects/sha256/${reference.sha256}`), { digest: reference.sha256, bytes: reference.bytes,
              compressed: child.compressed, compressedBytes: child.compressed.byteLength }, publicContentAddressedMetadata(reference.sha256, reference.bytes),
            { onVerifiedStored: onVerifiedStored ? (proof) => proofs.push(proof) : undefined }))
          else results.push({ status: 'reused', reason: 'inherited-archive-node-verified', key: bucketKey(config, `objects/sha256/${reference.sha256}`),
            bytes: child.compressed.byteLength, semanticBytes: reference.bytes, contentType: PUBLIC_JSON_CONTENT_TYPE, contentEncoding: 'gzip', digest: reference.sha256 })
          return JSON.parse(child.semantic.toString('utf8')).content
        })()
        verifiedChildren.set(reference.sha256, loadChild)
        return loadChild
      }))
      return { digest: entry.digest, references, results, proofs }
    },
  )
  for (const entry of inheritedResults) {
    for (const proof of entry.proofs) onVerifiedStored(proof)
    inheritedReferences.set(entry.digest, entry.references)
    for (const result of entry.results) {
      if (result.status === 'reused') reused.push(result)
      else uploaded.push(result)
    }
  }
  diagnosticEnd(inheritedSpan, { objects: uniqueReused.size })
  assertReferenceClosure([
    ...[...entriesByPath.values()].map((entry) => [entry.logicalPath, inheritedReferences.get(entry.digest)]),
    ...[...changedByPath.values()].map((artifact) => [artifact.logicalPath, artifactReferences(artifact.value)]),
  ], new Set(actualPaths))
  const changedSpan = diagnosticBegin('public.changed-prepare-sync')
  const uniqueChanged = new Map()
  const changedSeen = new Set()
  const changedValues = [...changedByPath.values()]
  let compressedLogicalBytes = 0
  const syncWindow = createArtifactSyncWindow(createContentAddressedArtifactSync(client, config, onVerifiedStored, changedSeen))
  const collect = (results) => {
    for (const result of results) {
      if (result.status === 'unchanged') unchanged.push(result)
      else uploaded.push(result)
    }
  }
  try {
    for (const artifact of changedValues) {
      const prepared = prepareSemanticArtifact(artifact.value)
      compressedLogicalBytes += prepared.compressedBytes
      const existing = uniqueChanged.get(prepared.digest)
      if (existing && existing.canonicalJson !== prepared.canonicalJson) {
        throw new Error(`Local semantic SHA-256 collision: ${prepared.digest}`)
      }
      const metadata = existing ?? { ...artifact, digest: prepared.digest, bytes: prepared.bytes, compressedBytes: prepared.compressedBytes, canonicalJson: prepared.canonicalJson }
      uniqueChanged.set(prepared.digest, metadata)
      entriesByPath.set(artifact.logicalPath, {
        logicalPath: artifact.logicalPath,
        digest: prepared.digest,
        bytes: prepared.bytes,
      })
      if (!existing) await syncWindow.submit([prepared], collect)
    }
    await syncWindow.finish()
  } catch (error) {
    await syncWindow.settle()
    throw error
  }
  diagnosticEnd(changedSpan, { changedPaths: changedByPath.size })
  const manifest = createGenerationManifest({
    generationId,
    rootManifest: root.value,
    entries: [...entriesByPath.values()],
  })
  const manifestSync = await syncGenerationManifest(client, config, generationId, manifest, onVerifiedStored)
  for (const result of manifestSync.directoryResults ?? []) {
    if (result.status === 'unchanged') unchanged.push(result)
    else uploaded.push(result)
  }
  if (manifestSync.result.status === 'unchanged') unchanged.push(manifestSync.result)
  else uploaded.push(manifestSync.result)
  const physicalObjects = new Map([...uploaded, ...unchanged, ...reused]
    .filter((entry) => entry.key.startsWith(bucketKey(config, 'objects/sha256/')))
    .map((entry) => [entry.key, entry]))
  const semanticLogicalBytes = [...physicalObjects.values()].reduce((sum, entry) => sum + entry.semanticBytes, 0)
  compressedLogicalBytes = [...physicalObjects.values()].reduce((sum, entry) => sum + entry.bytes, 0)
  return {
    uploaded,
    unchanged,
    reused,
    manifest,
    manifestAuthority: manifestSync.authority,
    objectCount: physicalObjects.size,
    logicalArtifactCount: entriesByPath.size,
    compressedLogicalBytes,
    semanticLogicalBytes,
    uniqueCompressedBytes: [...physicalObjects.values()].filter((entry) => entry.status !== 'reused').reduce((sum, entry) => sum + entry.bytes, 0),
    changedLogicalPaths: [...changedByPath.keys()].sort(),
    reusedLogicalPaths: actualPaths.filter((path) => !changedByPath.has(path)),
    removedLogicalPaths: [...removed].sort(),
  }
}

async function syncGenerationManifest(client, config, generationId, manifest, onVerifiedStored) {
  const relativeKey = `generations/${safeObjectPath(generationId)}/manifest.json`
  const key = bucketKey(config, relativeKey)
  const directoryResults = []
  let storedManifest = manifest
  if (Buffer.byteLength(jsonBody(manifest)) > 250_000) {
    const artifacts = Object.fromEntries(Object.entries(manifest.artifacts).map(([path, entry]) => {
      return [path, Object.fromEntries(Object.entries(entry).filter(([key]) => key !== 'generationId'))]
    }))
    const directory = prepareSemanticArtifact({ artifactKind: 'public-artifact-directory', formatVersion: 1, artifacts })
    directoryResults.push(...await syncContentAddressedArtifacts(client, config, [directory], onVerifiedStored))
    storedManifest = { ...manifest, artifacts: { [manifest.rootArtifact]: manifest.artifacts[manifest.rootArtifact] },
      artifactDirectory: { sha256: directory.digest, bytes: directory.bytes, encoding: 'gzip' } }
  }
  const body = `${canonicalJsonFor(storedManifest)}\n`
  const bytes = Buffer.byteLength(body)
  const digest = createHash('sha256').update(body).digest('hex')
  try {
    const put = await client.send(new PutObjectCommand({
      Bucket: config.bucket,
      Key: key,
      Body: body,
      ContentLength: bytes,
      ContentType: 'application/json; charset=utf-8',
      Metadata: { sha256: digest, 'semantic-bytes': String(bytes) },
      IfNoneMatch: '*',
    }))
    return {
      result: { status: 'uploaded', key, bytes, contentType: 'application/json; charset=utf-8', digest },
      authority: { key, etag: put.ETag, bytes, digest },
      directoryResults,
    }
  } catch (error) {
    if (!isPreconditionError(error)) throw error
    const existing = await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: key }))
    const existingBody = await bodyText(existing.Body)
    if (existingBody !== body) {
      throw new Error(`Generation manifest collision for generationId ${generationId}`, { cause: error })
    }
    const metadataMatches = Number(existing.ContentLength) === bytes
      && existing.ContentType === PUBLIC_JSON_CONTENT_TYPE && existing.ContentEncoding === undefined
      && existing.Metadata?.sha256 === digest && existing.Metadata?.['semantic-bytes'] === String(bytes)
    if (!metadataMatches) {
      try {
        const repaired = await client.send(new PutObjectCommand({
          Bucket: config.bucket,
          Key: key,
          Body: body,
          ContentLength: bytes,
          ContentType: PUBLIC_JSON_CONTENT_TYPE,
          Metadata: { sha256: digest, 'semantic-bytes': String(bytes) },
          IfMatch: existing.ETag,
        }))
        return {
          result: { status: 'uploaded', reason: 'generation-manifest-metadata-upgraded', key, bytes, contentType: PUBLIC_JSON_CONTENT_TYPE, digest },
          authority: { key, etag: repaired.ETag, bytes, digest },
          directoryResults,
        }
      } catch (repairError) {
        if (!isPreconditionError(repairError)) throw repairError
        throw new Error(`Generation manifest changed during metadata repair for generationId ${generationId}`, { cause: repairError })
      }
    }
    return {
      result: {
        status: 'unchanged',
        reason: 'identical-generation-manifest-reused',
        key,
        bytes,
        contentType: 'application/json; charset=utf-8',
        digest,
      },
      authority: { key, etag: existing.ETag, bytes, digest },
      directoryResults,
    }
  }
}

async function assertGenerationManifestAuthority(client, config, authority) {
  if (!authority?.etag) throw new Error('Generation manifest authority is missing an ETag')
  const current = await client.send(new HeadObjectCommand({ Bucket: config.bucket, Key: authority.key }))
  const matches = current.ETag === authority.etag
    && Number(current.ContentLength) === authority.bytes
    && current.Metadata?.sha256 === authority.digest
    && current.Metadata?.['semantic-bytes'] === String(authority.bytes)
    && current.ContentType === PUBLIC_JSON_CONTENT_TYPE
    && current.ContentEncoding === undefined
  if (!matches) throw new Error('Generation manifest changed before active pointer promotion')
}

async function syncContentAddressedArtifacts(client, config, artifacts, onVerifiedStored, seen = new Set()) {
  const sync = createContentAddressedArtifactSync(client, config, onVerifiedStored, seen)
  return (await Promise.all(artifacts.map(sync))).flat()
}

/**
 * Returns sync(artifact) -> Promise<results>. Each object starts once the objects it
 * references are stored, so archive parents still follow their children, while
 * unrelated objects share one bounded request pool rather than waiting on batch barriers.
 * Only the first artifact to contain a digest reports a result for it.
 */
function createContentAddressedArtifactSync(client, config, onVerifiedStored, seen = new Set()) {
  const stored = new Map()
  const limit = createRequestLimiter(BUCKET_OBJECT_CONCURRENCY)
  return (artifact) => {
    const members = []
    for (const member of [...(artifact.children ?? []), artifact]) {
      if (seen.has(member.digest)) continue
      seen.add(member.digest)
      const dependencies = archiveReferences(member.semantic.content)
        .map((reference) => stored.get(reference.sha256))
        .filter(Boolean)
      const result = Promise.all(dependencies)
        .then(() => limit(() => syncContentAddressedObject(client, config, member, onVerifiedStored)))
      stored.set(member.digest, result)
      members.push(result)
    }
    return Promise.all(members)
  }
}

function createRequestLimiter(concurrency) {
  let active = 0
  const queue = []
  const release = () => {
    active -= 1
    queue.shift()?.()
  }
  return async (operation) => {
    if (active >= concurrency) await new Promise((resolveSlot) => queue.push(resolveSlot))
    active += 1
    try {
      return await operation()
    } finally {
      release()
    }
  }
}

/**
 * Keeps at most `window` artifacts in flight, which bounds their prepared buffers. A slow
 * artifact holds only its own slot; results are still handed back in submission order.
 * After the first failure no new work is accepted, and the error surfaces only once
 * in-flight requests settle, as with mapBucketObjects.
 */
function createArtifactSyncWindow(sync, window = BUCKET_OBJECT_CONCURRENCY * 2) {
  const inFlight = new Set()
  const ordered = []
  let failure
  const settle = () => Promise.allSettled([...inFlight])
  const fail = async (error) => {
    failure ??= { error }
    await settle()
    throw failure.error
  }
  const flush = () => {
    while (ordered[0]?.done) {
      const entry = ordered.shift()
      entry.onResults(entry.results)
    }
  }
  const waitBelow = async (size) => {
    while (inFlight.size > size && !failure) await Promise.race(inFlight)
    if (failure) await fail(failure.error)
    flush()
  }
  return {
    async submit(artifacts, onResults) {
      if (failure) await fail(failure.error)
      let synced
      try {
        synced = Promise.all(artifacts.map(sync))
      } catch (error) {
        await fail(error)
      }
      const entry = { done: false, results: undefined, onResults }
      ordered.push(entry)
      const tracked = synced
        .then((batches) => {
          entry.results = batches.flat()
          entry.done = true
        }, (error) => { failure ??= { error } })
        .finally(() => inFlight.delete(tracked))
      inFlight.add(tracked)
      await waitBelow(window - 1)
    },
    finish: () => waitBelow(0),
    /** Waits for in-flight requests after a caller-side failure, without reporting results. */
    settle,
  }
}

async function syncContentAddressedObject(client, config, artifact, onVerifiedStored) {
  const relativeKey = `objects/sha256/${artifact.digest}`
  const key = bucketKey(config, relativeKey)
  const expectedMetadata = publicContentAddressedMetadata(artifact.digest, artifact.bytes)
  const existing = await assertReferencedContentAddressedIntegrity(client, config, {
    sha256: artifact.digest,
    bytes: artifact.bytes,
  }, key, { missingIsAbsent: true, onVerifiedStored })
  if (existing && hasImmutablePublicMetadata(existing)) {
    return {
      status: 'unchanged',
      reason: 'content-addressed-object-reused',
      key,
      bytes: existing.compressed.byteLength,
      semanticBytes: artifact.bytes,
      contentType: 'application/json; charset=utf-8',
      contentEncoding: 'gzip',
      digest: artifact.digest,
    }
  }
  if (existing) {
    return putContentAddressedObject(client, config, key, artifact, expectedMetadata, {
      reason: 'content-addressed-object-metadata-upgraded',
      onVerifiedStored,
    })
  }

  try {
    return await putContentAddressedObject(client, config, key, artifact, expectedMetadata, { ifNoneMatch: '*', onVerifiedStored })
  } catch (error) {
    if (!isPreconditionError(error)) throw error
    const raced = await assertReferencedContentAddressedIntegrity(client, config, {
      sha256: artifact.digest,
      bytes: artifact.bytes,
    }, key, { onVerifiedStored })
    if (!hasImmutablePublicMetadata(raced)) {
      return putContentAddressedObject(client, config, key, artifact, expectedMetadata, {
        reason: 'content-addressed-object-metadata-upgraded',
        onVerifiedStored,
      })
    }
    return {
      status: 'unchanged',
      reason: 'content-addressed-object-race-reused',
      key,
      bytes: raced.compressed.byteLength,
      semanticBytes: artifact.bytes,
      contentType: 'application/json; charset=utf-8',
      contentEncoding: 'gzip',
      digest: artifact.digest,
    }
  }
}

async function putContentAddressedObject(client, config, key, artifact, metadata, {
  ifNoneMatch,
  reason,
  onVerifiedStored,
} = {}) {
  const result = await client.send(new PutObjectCommand({
    Bucket: config.bucket,
    Key: key,
    Body: artifact.compressed,
    ContentLength: artifact.compressedBytes,
    ContentType: PUBLIC_JSON_CONTENT_TYPE,
    ContentEncoding: 'gzip',
    CacheControl: IMMUTABLE_PUBLIC_CACHE_CONTROL,
    Metadata: metadata,
    ...(ifNoneMatch ? { IfNoneMatch: ifNoneMatch } : {}),
  }))
  // Replaces any proof read before this write. It carries the ETag only when the bucket's
  // ETag is the MD5 of the bytes sent, which confirms it stored exactly those bytes.
  onVerifiedStored?.(uploadProof(key, artifact, result.ETag))
  return {
    status: 'uploaded',
    ...(reason ? { reason } : {}),
    key,
    bytes: artifact.compressedBytes,
    semanticBytes: artifact.bytes,
    contentType: PUBLIC_JSON_CONTENT_TYPE,
    contentEncoding: 'gzip',
    digest: artifact.digest,
    etag: result.ETag,
  }
}

function uploadProof(key, artifact, etag) {
  const body = Buffer.from(artifact.compressed)
  const md5 = createHash('md5').update(body).digest('hex')
  const confirmed = typeof etag === 'string' && etag.replaceAll('"', '').toLowerCase() === md5
  return {
    key, digest: artifact.digest, compressedBytes: body.byteLength,
    compressedSha256: createHash('sha256').update(body).digest('hex'),
    ...(confirmed ? { etag } : {}),
  }
}

function hasImmutablePublicMetadata(remote) {
  return remote.contentType === PUBLIC_JSON_CONTENT_TYPE
    && remote.contentEncoding === 'gzip'
    && remote.cacheControl === IMMUTABLE_PUBLIC_CACHE_CONTROL
}

function publicContentAddressedMetadata(digest, bytes) {
  return { sha256: digest, 'semantic-bytes': String(bytes), encoding: 'gzip' }
}

async function assertReferencedContentAddressedIntegrity(client, config, identity, logicalPath, {
  missingIsAbsent = false,
  includeSemantic = false,
  onVerifiedStored,
} = {}) {
  if (!/^[a-f0-9]{64}$/.test(identity?.sha256 ?? '') || !Number.isSafeInteger(identity?.bytes) || identity.bytes <= 0) {
    throw new Error(`Invalid content-addressed object identity for ${logicalPath}`)
  }
  const key = bucketKey(config, `objects/sha256/${identity.sha256}`)
  let remote
  try {
    remote = await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: key }))
  } catch (error) {
    if (missingIsAbsent && isMissingObjectError(error)) return false
    if (isMissingObjectError(error)) throw new Error(`Referenced content-addressed object is missing: ${logicalPath}`, { cause: error })
    throw error
  }
  if (!Number.isSafeInteger(Number(remote.ContentLength)) || Number(remote.ContentLength) <= 0
    || remote.Metadata?.sha256 !== identity.sha256
    || remote.Metadata?.['semantic-bytes'] !== String(identity.bytes) || remote.Metadata?.encoding !== 'gzip') {
    throw new Error(`Referenced content-addressed object metadata mismatch: ${logicalPath}`)
  }
  let compressedBytes = 0
  let semanticBytes = 0
  const compressedChunks = []
  const semanticChunks = includeSemantic ? [] : undefined
  const digest = createHash('sha256')
  const compressedDigest = onVerifiedStored ? createHash('sha256') : undefined
  const countCompressed = new Transform({
    transform(chunk, _encoding, callback) {
      compressedBytes += chunk.length
      compressedChunks.push(Buffer.from(chunk))
      compressedDigest?.update(chunk)
      callback(null, chunk)
    },
  })
  const hashSemantic = new Transform({
    transform(chunk, _encoding, callback) {
      semanticBytes += chunk.length
      if (semanticChunks) semanticChunks.push(Buffer.from(chunk))
      digest.update(chunk)
      callback()
    },
  })
  try {
    await pipeline(remote.Body, countCompressed, createGunzip(), hashSemantic)
  } catch (error) {
    throw new Error(`Referenced content-addressed object gzip is corrupt: ${logicalPath}`, { cause: error })
  }
  if (compressedBytes !== Number(remote.ContentLength)
    || semanticBytes !== identity.bytes || digest.digest('hex') !== identity.sha256) {
    throw new Error(`Referenced content-addressed object digest mismatch: ${logicalPath}`)
  }
  onVerifiedStored?.({
    key, digest: identity.sha256, compressedBytes, compressedSha256: compressedDigest.digest('hex'),
    ...(typeof remote.ETag === 'string' && remote.ETag ? { etag: remote.ETag } : {}),
  })
  return {
    compressed: Buffer.concat(compressedChunks),
    ...(semanticChunks ? { semantic: Buffer.concat(semanticChunks) } : {}),
    contentType: remote.ContentType,
    contentEncoding: remote.ContentEncoding,
    cacheControl: remote.CacheControl,
  }
}


function publicClosureMembership(config, receipt) {
  const members = receipt ? new Map(receipt.objects.map((entry) => [entry.key, entry])) : undefined
  return (reference, compressedBytes) => {
    if (!members) return
    const member = members.get(bucketKey(config, `objects/sha256/${reference.sha256}`))
    if (!member || member.digest !== reference.sha256 || (compressedBytes !== undefined && member.bytes !== compressedBytes)) {
      throw new Error('Public archive object is outside publication receipt closure')
    }
  }
}

export async function expandPublicArtifactDirectory(client, config, manifest, { onReference } = {}) {
  if (!manifest.artifactDirectory) return manifest
  const reference = manifest.artifactDirectory
  if (!/^[a-f0-9]{64}$/.test(reference.sha256 ?? '') || !Number.isSafeInteger(reference.bytes) || reference.bytes <= 0 || reference.encoding !== 'gzip' || reference.bytes > ARCHIVE_PAGE_BYTES) throw new Error('Invalid public artifact directory authority')
  const directory = await readVerifiedPublicArtifact(client, config, reference, 'generation artifact directory', { onReference })
  if (directory?.artifactKind !== 'public-artifact-directory' || directory.formatVersion !== 1
    || !directory.artifacts || typeof directory.artifacts !== 'object' || Array.isArray(directory.artifacts)) throw new Error('Invalid public artifact directory')
  const artifacts = Object.fromEntries(Object.entries(directory.artifacts).map(([path, entry]) => [path, { ...entry, generationId: manifest.generationId }]))
  for (const [path, identity] of Object.entries(manifest.artifacts)) {
    if (canonicalJsonFor(artifacts[path]) !== canonicalJsonFor(identity)) throw new Error('Public artifact directory root mapping mismatch')
  }
  return { ...manifest, artifacts }
}

export async function readVerifiedPublicArtifact(client, config, identity, logicalPath, { onReference } = {}) {
  const { content, compressedBytes } = await readVerifiedContentAddressedContent(client, config, identity, logicalPath)
  if (onReference) onReference(identity, compressedBytes)
  return hydrateArchive(content, async (reference) => {
    if (reference.bytes > ARCHIVE_PAGE_BYTES) throw new Error('Public archive node exceeds page budget')
    const { content: child, compressedBytes: childBytes } = await readVerifiedContentAddressedContent(client, config, reference, logicalPath)
    if (onReference) onReference(reference, childBytes)
    return child
  })
}

async function readVerifiedContentAddressedContent(client, config, identity, logicalPath) {
  if (!/^[a-f0-9]{64}$/.test(identity?.sha256 ?? '') || !Number.isSafeInteger(identity?.bytes) || identity.bytes <= 0) {
    throw new Error(`Invalid content-addressed object identity for ${logicalPath}`)
  }
  const key = bucketKey(config, `objects/sha256/${identity.sha256}`)
  let remote
  try {
    remote = await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: key }))
  } catch (error) {
    if (isMissingObjectError(error)) throw new Error(`Referenced content-addressed object is missing: ${logicalPath}`, { cause: error })
    throw error
  }
  const compressed = await bodyBytes(remote.Body)
  if (remote.ContentEncoding !== 'gzip' || remote.Metadata?.sha256 !== identity.sha256
    || remote.Metadata?.['semantic-bytes'] !== String(identity.bytes) || remote.Metadata?.encoding !== 'gzip'
    || Number(remote.ContentLength) !== compressed.byteLength) {
    throw new Error(`Referenced content-addressed object metadata mismatch: ${logicalPath}`)
  }
  let canonicalBytes
  try { canonicalBytes = await gunzipAsync(compressed) } catch (error) {
    throw new Error(`Referenced content-addressed object gzip is corrupt: ${logicalPath}`, { cause: error })
  }
  if (canonicalBytes.byteLength !== identity.bytes
    || createHash('sha256').update(canonicalBytes).digest('hex') !== identity.sha256) {
    throw new Error(`Referenced content-addressed object digest mismatch: ${logicalPath}`)
  }
  const envelope = JSON.parse(canonicalBytes.toString('utf8'))
  if (envelope?.artifactKind !== 'public-semantic-artifact' || envelope?.schemaVersion !== 1
    || !envelope.content || typeof envelope.content !== 'object' || Array.isArray(envelope.content)) {
    throw new Error(`Referenced content-addressed object semantic envelope is invalid: ${logicalPath}`)
  }
  return { content: envelope.content, compressedBytes: compressed.byteLength }
}

export async function uploadRawSourceFiles(client, config, rawDir, manifestPath) {
  if (!manifestPath) return { uploaded: [], unchanged: [] }

  const root = resolve(rawDir)
  const manifest = manifestWithResolvedFiles(JSON.parse(await readFile(manifestPath, 'utf8')), root)
  const rootWithSeparator = `${root}${sep}`
  const files = uniqueValues(Object.values(manifest?.files ?? {})
    .flatMap((entries) => Array.isArray(entries) ? entries : []))
  const uploaded = []
  const unchanged = []

  const results = await mapBucketObjects(files, async (file) => {
    const filePath = resolve(file)
    if (filePath !== root && !filePath.startsWith(rootWithSeparator)) {
      throw new Error(`Raw source file is outside rawDir: ${file}`)
    }
    const relativePath = relative(root, filePath).split(sep).join('/')
    return syncRawFile(client, config, filePath, `raw/files/${relativePath}`)
  })
  for (const result of results) {
    if (result.status === 'unchanged') unchanged.push(result)
    else uploaded.push(result)
  }

  return { uploaded, unchanged }
}

export async function syncRawFile(client, config, filePath, relativeKey) {
  const key = bucketKey(config, relativeKey)
  const snapshotDir = await mkdtemp(join(tmpdir(), 'ranking-raw-upload-'))
  const snapshotPath = join(snapshotDir, basename(filePath))

  try {
    const sourceBeforeCopy = await stat(filePath)
    await copyFile(filePath, snapshotPath)
    const sourceAfterCopy = await stat(filePath)
    assertStableFile(sourceBeforeCopy, sourceAfterCopy, filePath)
    const snapshotStat = await stat(snapshotPath)
    const digest = await sha256File(snapshotPath)

    try {
      const remote = await client.send(new HeadObjectCommand({
        Bucket: config.bucket,
        Key: key,
      }))
      if (remote.ContentLength === snapshotStat.size && remote.Metadata?.sha256 === digest) {
        return {
          status: 'unchanged',
          reason: 'unchanged-content',
          key,
          bytes: snapshotStat.size,
          contentType: contentTypeForPath(filePath),
          digest,
        }
      }
    } catch {
      // A missing object or unverifiable comparison must upload to preserve recovery correctness.
    }

    return await uploadFile(client, config, snapshotPath, relativeKey, {
      metadata: { sha256: digest },
      digest,
      expectedStat: snapshotStat,
      contentType: contentTypeForPath(filePath),
    })
  } finally {
    await rm(snapshotDir, { recursive: true, force: true })
  }
}

export async function uploadFile(client, config, filePath, relativeKey, { metadata, digest, expectedStat, contentType } = {}) {
  const fileStat = await stat(filePath)
  if (expectedStat) assertStableFile(expectedStat, fileStat, filePath)
  const key = bucketKey(config, relativeKey)
  const resolvedContentType = contentType ?? contentTypeForPath(filePath)
  const resolvedDigest = digest ?? await sha256File(filePath)
  await sendPutWithRetry({
    client,
    body: () => createReadStream(filePath),
    command: (body) => new PutObjectCommand({
      Bucket: config.bucket,
      Key: key,
      Body: body,
      ContentLength: fileStat.size,
      ContentType: resolvedContentType,
      Metadata: { ...(metadata ?? {}), sha256: resolvedDigest, 'semantic-bytes': String(fileStat.size) },
    }),
  })
  return {
    status: 'uploaded',
    key,
    bytes: fileStat.size,
    contentType: resolvedContentType,
    digest: resolvedDigest,
  }
}

export async function uploadJson(client, config, relativeKey, value) {
  return uploadJsonBody(client, config, relativeKey, jsonBody(value))
}

async function uploadJsonBody(client, config, relativeKey, body) {
  const key = bucketKey(config, relativeKey)
  const bytes = Buffer.byteLength(body)
  const digest = createHash('sha256').update(body).digest('hex')
  await client.send(new PutObjectCommand({
    Bucket: config.bucket,
    Key: key,
    Body: body,
    ContentLength: bytes,
    ContentType: 'application/json; charset=utf-8',
    Metadata: { sha256: digest, 'semantic-bytes': String(bytes) },
  }))
  return {
    key,
    bytes,
    contentType: 'application/json; charset=utf-8',
    digest,
  }
}

async function uploadRefreshState(client, config, refreshStateForUpload, { uploads, unchanged, skipped, promotion, refreshTelemetry, storage }) {
  let stateBytes = 0
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const projectedState = {
      key: bucketKey(config, 'raw/refresh-state.json'),
      bytes: stateBytes,
    }
    const metrics = publishMetricsFor([...uploads, projectedState], unchanged)
    const body = jsonBody(refreshStateForUpload({
      bucket: config.bucket,
      prefix: config.prefix,
      ...metrics,
      skipped,
      promotion,
      refreshTelemetry,
      storage,
    }))
    const nextBytes = Buffer.byteLength(body)
    if (nextBytes === stateBytes) return uploadJsonBody(client, config, 'raw/refresh-state.json', body)
    stateBytes = nextBytes
  }
  throw new Error('Refresh-state upload metrics did not stabilize')
}

export function bucketKey(config, relativeKey) {
  const key = safeObjectPath(relativeKey)
  return config.prefix ? `${config.prefix}/${key}` : key
}

export function safeObjectPath(path) {
  if (!path) return ''
  const normalized = posix.normalize(String(path).replaceAll('\\', '/')).replace(/^(\.\.\/)+/, '')
  if (normalized === '.') return ''
  return normalized.replace(/^\/+/, '')
}

export function safeRequestedObjectPath(path) {
  const value = String(path ?? '')
  if (!value || value.includes('\\')) throw new Error('Invalid bucket object path')
  const segments = value.split('/')
  if (segments.some((segment) => segment.length === 0)) throw new Error('Invalid bucket object path')

  for (const segment of segments) {
    let decoded
    try {
      decoded = decodeURIComponent(segment)
    } catch {
      throw new Error('Invalid bucket object path')
    }
    if (decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')) {
      throw new Error('Invalid bucket object path')
    }
  }

  return value
}

export function contentTypeForPath(path) {
  switch (extname(path).toLowerCase()) {
    case '.css':
      return 'text/css; charset=utf-8'
    case '.html':
      return 'text/html; charset=utf-8'
    case '.ico':
      return 'image/x-icon'
    case '.js':
      return 'text/javascript; charset=utf-8'
    case '.json':
      return 'application/json; charset=utf-8'
    case '.webmanifest':
      return 'application/manifest+json; charset=utf-8'
    case '.png':
      return 'image/png'
    case '.svg':
      return 'image/svg+xml'
    case '.txt':
      return 'text/plain; charset=utf-8'
    case '.webp':
      return 'image/webp'
    case '.xml':
      return 'application/xml; charset=utf-8'
    default:
      return 'application/octet-stream'
  }
}

async function listFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true })
  const files = []
  for (const entry of entries) {
    const path = resolve(dir, entry.name)
    if (entry.isDirectory()) files.push(...await listFiles(path))
    else if (entry.isFile()) files.push(path)
  }
  return files
}

function normalizePrefix(value) {
  return safeObjectPath(value ?? '').replace(/\/$/, '')
}

function parseBoolean(value) {
  return value === true || value === 'true' || value === '1'
}

function uniqueValues(values) {
  return Array.from(new Set(values.filter((value) => value !== undefined && value !== null)))
}

async function sha256File(filePath) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filePath)) hash.update(chunk)
  return hash.digest('hex')
}

function sumBytes(entries) {
  return entries.reduce((total, entry) => total + (Number(entry?.bytes) || 0), 0)
}

function publishMetricsFor(uploaded, unchanged) {
  return {
    artifactCount: uploaded.length + unchanged.length,
    uploadedCount: uploaded.length,
    uploadedBytes: sumBytes(uploaded),
    unchangedCount: unchanged.length,
    unchangedBytes: sumBytes(unchanged),
  }
}

function publicationIdentity(authority) {
  return { key: authority.key, digest: authority.digest, bytes: authority.bytes }
}

function publicationObject(entry, outcome) {
  return { key: entry.key, digest: entry.digest, bytes: entry.bytes, outcome }
}

function stateReferences(manifest) {
  return [
    manifest.canonicalLedger,
    ...manifest.checkpoints.map((checkpoint) => checkpoint.object),
  ]
}

function statePublicationClosure(config, authority, publicationObjects) {
  const expected = [
    { key: authority.key, digest: authority.digest, bytes: authority.bytes },
    ...stateReferences(authority.manifest).map((reference) => {
      const key = bucketKey(config, reference.key)
      const verified = authority.verifiedObjects?.find((object) => object.key === key && object.digest === reference.sha256)
      if (!verified) throw new Error(`Incremental state publication object is not verified: ${key}`)
      return { key, digest: reference.sha256, bytes: verified.compressedBytes }
    }),
  ]
  if (!Array.isArray(publicationObjects)) {
    throw new Error('Incremental state publication outcomes are required')
  }
  const byKey = new Map()
  for (const entry of publicationObjects) {
    if (byKey.has(entry.key)) throw new Error(`Duplicate incremental state publication outcome: ${entry.key}`)
    byKey.set(entry.key, entry)
  }
  const expectedKeys = new Set(expected.map((entry) => entry.key))
  if (publicationObjects.length !== expected.length
    || publicationObjects.some((entry) => !expectedKeys.has(entry.key))) {
    throw new Error('Incremental state publication outcomes are not exhaustive')
  }
  return expected.map((entry) => {
    const reported = byKey.get(entry.key)
    if (!reported || reported.digest !== entry.digest || reported.bytes !== entry.bytes
      || !['uploaded', 'unchanged', 'reused'].includes(reported.outcome)) {
      throw new Error(`Incremental state publication outcome is incomplete: ${entry.key}`)
    }
    return { ...entry, outcome: reported.outcome }
  })
}

async function publishGenerationReadinessReceipt(client, config, receipt, leaseAuthority, now) {
  const relativeKey = `generations/${safeObjectPath(receipt.generationId)}/publish.json`
  const key = bucketKey(config, relativeKey)
  const prepared = publicationReceiptBytes(receipt)
  await assertBucketLease(leaseAuthority.key, leaseAuthority, {
    config,
    client,
    now: now(),
    requireEtag: false,
  })
  try {
    const put = await client.send(new PutObjectCommand({
      Bucket: config.bucket,
      Key: key,
      Body: prepared.body,
      ContentLength: prepared.bytes,
      ContentType: PUBLIC_JSON_CONTENT_TYPE,
      Metadata: { sha256: prepared.digest, 'semantic-bytes': String(prepared.bytes) },
      IfNoneMatch: '*',
    }))
    return { status: 'uploaded', key, etag: put.ETag, bytes: prepared.bytes, digest: prepared.digest }
  } catch (error) {
    if (!isPreconditionError(error)) throw error
    const existing = await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: key }))
    const body = await bodyBytes(existing.Body)
    if (!body.equals(prepared.body)
      || Number(existing.ContentLength) !== prepared.bytes
      || existing.ContentType !== PUBLIC_JSON_CONTENT_TYPE
      || existing.ContentEncoding !== undefined
      || existing.Metadata?.sha256 !== prepared.digest
      || existing.Metadata?.['semantic-bytes'] !== String(prepared.bytes)
      || !existing.ETag) {
      throw new Error('Existing generation readiness receipt is not identical and immutable', { cause: error })
    }
    return { status: 'unchanged', key, etag: existing.ETag, bytes: prepared.bytes, digest: prepared.digest }
  }
}

async function assertGenerationReadinessAuthority(client, config, authority, expectedReceipt) {
  const object = await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: authority.key }))
  const body = await bodyBytes(object.Body)
  const digest = createHash('sha256').update(body).digest('hex')
  if (object.ETag !== authority.etag || digest !== authority.digest || body.byteLength !== authority.bytes
    || Number(object.ContentLength) !== authority.bytes || object.ContentType !== PUBLIC_JSON_CONTENT_TYPE
    || object.ContentEncoding !== undefined || object.Metadata?.sha256 !== authority.digest
    || object.Metadata?.['semantic-bytes'] !== String(authority.bytes)) {
    throw new Error('Generation readiness receipt authority changed before promotion')
  }
  const parsed = parseGenerationPublicationReceipt(JSON.parse(body.toString('utf8')), {
    generationId: expectedReceipt.generationId,
    prefix: config.prefix ?? '',
  })
  if (canonicalJsonFor(parsed) !== canonicalJsonFor(expectedReceipt)) {
    throw new Error('Generation readiness receipt content changed before promotion')
  }
  return parsed
}

export function parseGenerationPublishReceipt(value, { generationId, prefix } = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid generation publish receipt')
  const requiredKeys = ['schemaVersion', 'publishedAt', 'prefix', 'generationId', 'artifactCount', 'uploadedCount', 'uploadedBytes', 'unchangedCount', 'unchangedBytes', 'artifacts', 'unchanged', 'skipped']
  const optionalKeys = new Set(['storageMode', 'storage', 'authorities', 'refreshTelemetry'])
  if (requiredKeys.some((key) => !Object.hasOwn(value, key))
    || Object.keys(value).some((key) => !requiredKeys.includes(key) && !optionalKeys.has(key))) {
    throw new Error('Invalid generation publish receipt fields')
  }
  if (value.schemaVersion !== 2 || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value.generationId ?? '')
    || (generationId !== undefined && value.generationId !== generationId)
    || typeof value.prefix !== 'string' || (value.prefix !== '' && safeRequestedObjectPath(value.prefix) !== value.prefix)
    || (prefix !== undefined && value.prefix !== prefix)
    || typeof value.publishedAt !== 'string' || new Date(value.publishedAt).toISOString() !== value.publishedAt
    || !Array.isArray(value.artifacts) || !Array.isArray(value.unchanged) || !Array.isArray(value.skipped)) {
    throw new Error('Invalid generation publish receipt schema')
  }
  const parseEntry = (entry, label) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error(`Invalid ${label} publish entry`)
    const allowed = ['key', 'bytes', 'contentType', 'digest']
    if (Object.keys(entry).some((key) => !allowed.includes(key)) || typeof entry.key !== 'string'
      || safeRequestedObjectPath(entry.key) !== entry.key || !Number.isSafeInteger(entry.bytes) || entry.bytes <= 0
      || typeof entry.contentType !== 'string' || entry.contentType.length === 0
      || !/^[a-f0-9]{64}$/.test(entry.digest ?? '')) throw new Error(`Invalid ${label} publish entry`)
    if (value.prefix && !entry.key.startsWith(`${value.prefix}/`)) throw new Error(`${label} publish entry is outside the canonical bucket prefix`)
    const relative = value.prefix && entry.key.startsWith(`${value.prefix}/`) ? entry.key.slice(value.prefix.length + 1) : entry.key
    const digestKey = /^(?:objects|raw\/objects|state\/objects)\/sha256\/([a-f0-9]{64})$/.exec(relative)
    if (digestKey && entry.digest !== digestKey[1]) throw new Error(`${label} content-addressed reference is missing its digest authority`)
    if (/^state\/generations\/.+\.json$/.test(relative) && !entry.digest) throw new Error(`${label} state manifest reference is missing its digest authority`)
    return entry
  }
  const artifacts = value.artifacts.map((entry) => parseEntry(entry, 'uploaded'))
  const unchanged = value.unchanged.map((entry) => parseEntry(entry, 'unchanged'))
  for (const entry of value.skipped) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)
      || Object.keys(entry).some((key) => key !== 'key' && key !== 'reason')
      || typeof entry.key !== 'string' || safeRequestedObjectPath(entry.key) !== entry.key
      || typeof entry.reason !== 'string' || entry.reason.length === 0) throw new Error('Invalid skipped publish entry')
    if (value.prefix && !entry.key.startsWith(`${value.prefix}/`)) throw new Error('Skipped publish entry is outside the canonical bucket prefix')
  }
  const entries = [...artifacts, ...unchanged]
  if (new Set(entries.map((entry) => entry.key)).size !== entries.length) throw new Error('Duplicate generation publish reference')
  const expected = {
    artifactCount: entries.length,
    uploadedCount: artifacts.length,
    uploadedBytes: sumBytes(artifacts),
    unchangedCount: unchanged.length,
    unchangedBytes: sumBytes(unchanged),
  }
  for (const [key, count] of Object.entries(expected)) {
    if (!Number.isSafeInteger(value[key]) || value[key] < 0 || value[key] !== count) throw new Error(`Generation publish receipt ${key} is inconsistent`)
  }
  if (value.storageMode === CONTENT_ADDRESSED_STORAGE_MODE) {
    const manifestKey = `${value.prefix ? `${value.prefix}/` : ''}generations/${value.generationId}/manifest.json`
    const authorityKeys = ['publicManifest', 'rawReceipt']
    if (!value.authorities || typeof value.authorities !== 'object' || Array.isArray(value.authorities)
      || Object.keys(value.authorities).length !== authorityKeys.length
      || authorityKeys.some((key) => !Object.hasOwn(value.authorities, key))) {
      throw new Error('Content-addressed publish receipt authorities are incomplete')
    }
    const parseAuthority = (authority, label) => {
      if (!authority || typeof authority !== 'object' || Array.isArray(authority)
        || Object.keys(authority).sort().join(',') !== 'bytes,contentType,digest,key'
        || typeof authority.key !== 'string' || safeRequestedObjectPath(authority.key) !== authority.key
        || !/^[a-f0-9]{64}$/.test(authority.digest ?? '') || !Number.isSafeInteger(authority.bytes) || authority.bytes <= 0
        || authority.contentType !== PUBLIC_JSON_CONTENT_TYPE) throw new Error(`Content-addressed ${label} authority is invalid`)
      const matches = entries.filter((entry) => entry.key === authority.key && entry.digest === authority.digest
        && entry.bytes === authority.bytes && entry.contentType === authority.contentType)
      if (matches.length !== 1) throw new Error(`Content-addressed ${label} authority must match exactly one publish entry`)
      return authority
    }
    const publicManifest = parseAuthority(value.authorities.publicManifest, 'public manifest')
    const rawReceipt = parseAuthority(value.authorities.rawReceipt, 'raw receipt')
    if (publicManifest.key !== manifestKey) throw new Error('Content-addressed public manifest authority key is not canonical')
    if (entries.filter((entry) => /\/generations\/[A-Za-z0-9][A-Za-z0-9._-]*\/manifest\.json$/.test(`/${entry.key}`)).length !== 1) {
      throw new Error('Content-addressed publish receipt must contain exactly one public manifest')
    }
    const rawPrefix = `${value.prefix ? `${value.prefix}/` : ''}raw/objects/sha256/`
    if (rawReceipt.key !== `${rawPrefix}${rawReceipt.digest}`) throw new Error('Content-addressed raw receipt authority key is not canonical')
    const storageRequiredKeys = ['mode', 'objectCount', 'logicalArtifactCount', 'semanticLogicalBytes', 'compressedLogicalBytes', 'uniqueCompressedBytes']
    const storagePathKeys = ['changedLogicalPaths', 'reusedLogicalPaths', 'removedLogicalPaths']
    if (!value.storage || typeof value.storage !== 'object' || Array.isArray(value.storage)
      || storageRequiredKeys.some((key) => !Object.hasOwn(value.storage, key))
      || Object.keys(value.storage).some((key) => !storageRequiredKeys.includes(key) && !storagePathKeys.includes(key))
      || value.storage.mode !== CONTENT_ADDRESSED_STORAGE_MODE
      || !Number.isSafeInteger(value.storage.objectCount) || value.storage.objectCount <= 0
      || !Number.isSafeInteger(value.storage.logicalArtifactCount) || value.storage.logicalArtifactCount <= 0
      || !Number.isSafeInteger(value.storage.semanticLogicalBytes) || value.storage.semanticLogicalBytes <= 0
      || !Number.isSafeInteger(value.storage.compressedLogicalBytes) || value.storage.compressedLogicalBytes <= 0
      || !Number.isSafeInteger(value.storage.uniqueCompressedBytes) || value.storage.uniqueCompressedBytes <= 0) {
      throw new Error('Content-addressed publish receipt storage metrics are incomplete')
    }
    for (const key of storagePathKeys) {
      if (value.storage[key] === undefined) continue
      if (!Array.isArray(value.storage[key]) || new Set(value.storage[key]).size !== value.storage[key].length
        || value.storage[key].some((path) => typeof path !== 'string' || canonicalPublicLogicalPath(path) !== path)) {
        throw new Error(`Content-addressed publish receipt ${key} is invalid`)
      }
    }
    const publicObjectPrefix = `${value.prefix ? `${value.prefix}/` : ''}objects/sha256/`
    if (entries.filter((entry) => entry.key.startsWith(publicObjectPrefix)).length !== value.storage.objectCount) {
      throw new Error('Content-addressed publish receipt public object count is inconsistent')
    }
  } else throw new Error('Generation publish receipt must use content-addressed storage')
  return value
}

function byteCounts(entries) {
  return { uploadedCount: entries.length, uploadedBytes: sumBytes(entries) }
}

function jsonBody(value) {
  return `${JSON.stringify(value, null, 2)}\n`
}

function assertStableFile(before, after, filePath) {
  if (before.dev !== after.dev
    || before.ino !== after.ino
    || before.size !== after.size
    || before.mtimeMs !== after.mtimeMs) {
    throw new Error(`Raw source file changed while preparing upload: ${filePath}`)
  }
}

function isMissingObjectError(error) {
  return error?.name === 'NoSuchKey'
    || error?.name === 'NotFound'
    || error?.$metadata?.httpStatusCode === 404
}

async function activeGeneration(config, client) {
  const pointer = await readBucketJson('active-generation.json', { config, client })
  if (!pointer.found) return null
  const pointerKind = classifyActiveGenerationPointer(pointer.value)
  if (pointer.value?.storageMode !== CONTENT_ADDRESSED_STORAGE_MODE) {
    if (pointerKind === 'receipt-bound') {
      throw new Error('Receipt-bound active generation pointer has invalid storage authority')
    }
    return pointer.value
  }
  const verified = await readActiveContentAddressedGeneration({ config, client, verifyArtifacts: false })
  return verified.found ? verified.active : null
}

function isPreconditionError(error) {
  return error?.name === 'PreconditionFailed' || error?.$metadata?.httpStatusCode === 412
}

async function bodyText(body) {
  if (typeof body?.transformToString === 'function') return body.transformToString()
  return (await bodyBytes(body)).toString('utf8')
}

async function bodyBytes(body) {
  if (typeof body?.transformToByteArray === 'function') return Buffer.from(await body.transformToByteArray())
  if (typeof body === 'string' || Buffer.isBuffer(body) || body instanceof Uint8Array) return Buffer.from(body)
  const chunks = []
  for await (const chunk of body ?? []) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks)
}
