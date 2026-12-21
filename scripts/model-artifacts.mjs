import { createHash, randomBytes } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { access, mkdir, readdir, rename, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, normalize, resolve, sep } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3'

export const DEFAULT_MODEL_PATCH = '16.24'
export const DEFAULT_MODEL_BUCKET_PREFIX = 'private-ml'
export const DEFAULT_MODEL_RELEASE_POINTER = 'active.json'

const RELEASE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const PATCH_PATTERN = /^\d+\.\d+$/
const SHA256_PATTERN = /^[a-f0-9]{64}$/
const ALLOWED_FILE_ROOTS = ['models/', 'catalog/', 'review/']

function parseBoolean(value) {
  if (typeof value !== 'string') return false
  return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase())
}

function normalizePrefix(value) {
  return String(value ?? '').replace(/^\/+|\/+$/g, '')
}

function parsePatchList(raw, fallbackPatch) {
  const patches = String(raw ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => PATCH_PATTERN.test(entry))
  if (patches.length > 0) return [...new Set(patches)]
  return [fallbackPatch]
}

export function isSafeRelativePath(relativePath) {
  if (typeof relativePath !== 'string' || !relativePath || relativePath.startsWith('/') || relativePath.includes('\\')) {
    return false
  }
  const segments = relativePath.split('/')
  if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')) {
    return false
  }
  return true
}

function resolveInside(rootDir, relativePath) {
  if (!isSafeRelativePath(relativePath)) return null
  const normalized = normalize(relativePath)
  const resolvedRoot = resolve(rootDir)
  const resolvedTarget = resolve(resolvedRoot, normalized)
  if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(`${resolvedRoot}${sep}`)) {
    return null
  }
  return resolvedTarget
}

export function mlBucketConfigFromEnv(env = process.env) {
  const explicitSource = String(env.MODEL_ARTIFACTS_SOURCE ?? '').trim().toLowerCase()
  const pointer = String(env.MODEL_RELEASE_POINTER ?? '').trim()
  const explicitBucket = env.MODEL_BUCKET_NAME
  const bucket = explicitBucket ?? (explicitSource === 'bucket' || pointer ? (env.RANKING_BUCKET_NAME ?? env.S3_BUCKET ?? env.BUCKET) : undefined)
  const endpoint = env.MODEL_BUCKET_ENDPOINT ?? env.RANKING_BUCKET_ENDPOINT ?? env.S3_ENDPOINT ?? env.ENDPOINT
  const region = env.MODEL_BUCKET_REGION ?? env.RANKING_BUCKET_REGION ?? env.AWS_REGION ?? env.AWS_DEFAULT_REGION ?? env.S3_REGION ?? env.REGION ?? 'auto'
  const accessKeyId = env.MODEL_BUCKET_ACCESS_KEY_ID ?? env.RANKING_BUCKET_ACCESS_KEY_ID ?? env.AWS_ACCESS_KEY_ID ?? env.ACCESS_KEY_ID
  const secretAccessKey = env.MODEL_BUCKET_SECRET_ACCESS_KEY ?? env.RANKING_BUCKET_SECRET_ACCESS_KEY ?? env.AWS_SECRET_ACCESS_KEY ?? env.SECRET_ACCESS_KEY
  const prefix = normalizePrefix(env.MODEL_BUCKET_PREFIX ?? DEFAULT_MODEL_BUCKET_PREFIX)
  const forcePathStyle = parseBoolean(env.MODEL_BUCKET_FORCE_PATH_STYLE ?? env.RANKING_BUCKET_FORCE_PATH_STYLE)
  const requested = explicitSource === 'bucket' || Boolean(explicitBucket) || Boolean(pointer)

  if (!requested || !bucket || !endpoint || !accessKeyId || !secretAccessKey) {
    return {
      enabled: false,
      requested,
      prefix,
      pointer: pointer || DEFAULT_MODEL_RELEASE_POINTER,
      missing: requested
        ? [
            !bucket ? 'MODEL_BUCKET_NAME' : undefined,
            !endpoint ? 'MODEL_BUCKET_ENDPOINT' : undefined,
            !accessKeyId ? 'MODEL_BUCKET_ACCESS_KEY_ID' : undefined,
            !secretAccessKey ? 'MODEL_BUCKET_SECRET_ACCESS_KEY' : undefined,
          ].filter(Boolean)
        : [],
    }
  }

  return {
    enabled: true,
    requested: true,
    bucket,
    endpoint,
    region,
    accessKeyId,
    secretAccessKey,
    prefix,
    pointer: pointer || DEFAULT_MODEL_RELEASE_POINTER,
    forcePathStyle,
    missing: [],
  }
}

export function createMlBucketClient(config = mlBucketConfigFromEnv()) {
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

export function parseActiveModelPointer(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Model active pointer must be a JSON object')
  }
  const release = typeof raw.release === 'string' ? raw.release.trim() : ''
  if (!RELEASE_ID_PATTERN.test(release)) {
    throw new Error(`Invalid active model release identifier: ${release || '<empty>'}`)
  }
  const manifestKey = typeof raw.manifestKey === 'string' && raw.manifestKey.trim()
    ? raw.manifestKey.trim()
    : `releases/${release}.json`
  if (!isSafeRelativePath(manifestKey)) {
    throw new Error(`Invalid model release manifest key: ${manifestKey}`)
  }
  return {
    release,
    manifestKey,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
  }
}

export function parseModelReleaseManifest(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Model release manifest must be a JSON object')
  }
  const release = typeof raw.release === 'string' ? raw.release.trim() : ''
  if (!RELEASE_ID_PATTERN.test(release)) {
    throw new Error(`Invalid model release identifier: ${release || '<empty>'}`)
  }
  const runtimeVersion = typeof raw.runtimeVersion === 'string' ? raw.runtimeVersion.trim() : ''
  if (!runtimeVersion) {
    throw new Error('Model release manifest requires runtimeVersion')
  }
  const checkpointDigest = typeof raw.checkpointDigest === 'string' ? raw.checkpointDigest.trim() : ''
  if (!SHA256_PATTERN.test(checkpointDigest)) {
    throw new Error('Model release manifest requires a 64-hex checkpointDigest')
  }
  const catalogDigest = typeof raw.catalogDigest === 'string' ? raw.catalogDigest.trim() : ''
  if (!SHA256_PATTERN.test(catalogDigest)) {
    throw new Error('Model release manifest requires a 64-hex catalogDigest')
  }
  if (!Array.isArray(raw.supportedPatches) || raw.supportedPatches.length === 0) {
    throw new Error('Model release manifest requires at least one supportedPatch')
  }
  const supportedPatches = [...new Set(raw.supportedPatches.map((patch) => String(patch).trim()))]
  if (supportedPatches.some((patch) => !PATCH_PATTERN.test(patch))) {
    throw new Error('Model release manifest contains an invalid patch string')
  }
  const defaultPatch = typeof raw.defaultPatch === 'string' ? raw.defaultPatch.trim() : ''
  if (!PATCH_PATTERN.test(defaultPatch) || !supportedPatches.includes(defaultPatch)) {
    throw new Error(`Model release manifest defaultPatch (${defaultPatch || '<empty>'}) must be listed in supportedPatches`)
  }
  const reviewEnabled = Boolean(raw.review && typeof raw.review === 'object' && raw.review.enabled === true)
  const reviewLakeDigest = reviewEnabled && typeof raw.review.lakeDigest === 'string'
    ? raw.review.lakeDigest.trim()
    : null
  if (reviewLakeDigest !== null && !SHA256_PATTERN.test(reviewLakeDigest)) {
    throw new Error('Model release manifest review.lakeDigest must be a 64-hex SHA-256')
  }
  if (!Array.isArray(raw.files) || raw.files.length === 0) {
    throw new Error('Model release manifest requires a non-empty files list')
  }
  const seenPaths = new Set()
  const files = raw.files.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`Model release manifest files[${index}] must be an object`)
    }
    const path = typeof entry.path === 'string' ? entry.path.trim() : ''
    const key = typeof entry.key === 'string' ? entry.key.trim() : ''
    const sha256 = typeof entry.sha256 === 'string' ? entry.sha256.trim() : ''
    const bytes = Number(entry.bytes)
    if (!isSafeRelativePath(path) || !ALLOWED_FILE_ROOTS.some((prefix) => path.startsWith(prefix))) {
      throw new Error(`Model release manifest files[${index}].path is not allowed: ${path}`)
    }
    if (seenPaths.has(path)) {
      throw new Error(`Model release manifest contains duplicate path: ${path}`)
    }
    seenPaths.add(path)
    if (!isSafeRelativePath(key)) {
      throw new Error(`Model release manifest files[${index}].key is invalid: ${key}`)
    }
    if (!SHA256_PATTERN.test(sha256)) {
      throw new Error(`Model release manifest files[${index}].sha256 is invalid`)
    }
    if (!Number.isSafeInteger(bytes) || bytes < 0) {
      throw new Error(`Model release manifest files[${index}].bytes must be a non-negative integer`)
    }
    return { path, key, sha256, bytes }
  })

  return {
    release,
    runtimeVersion,
    checkpointDigest,
    catalogDigest,
    supportedPatches,
    defaultPatch,
    review: {
      enabled: reviewEnabled,
      ...(reviewLakeDigest ? { lakeDigest: reviewLakeDigest } : {}),
    },
    files,
  }
}

function objectKey(prefix, relativeKey) {
  const cleanKey = String(relativeKey).replace(/^\/+/, '')
  return prefix ? `${prefix}/${cleanKey}` : cleanKey
}

async function readStreamToBuffer(body) {
  if (!body) return Buffer.alloc(0)
  if (Buffer.isBuffer(body)) return body
  if (typeof body === 'string') return Buffer.from(body)
  if (body instanceof Uint8Array) return Buffer.from(body)
  if (typeof body.transformToByteArray === 'function') {
    return Buffer.from(await body.transformToByteArray())
  }
  const chunks = []
  for await (const chunk of body) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

function toReadableStream(body) {
  if (body && typeof body.pipe === 'function') return body
  if (Buffer.isBuffer(body) || body instanceof Uint8Array || typeof body === 'string') {
    return Readable.from([Buffer.isBuffer(body) ? body : Buffer.from(body)])
  }
  if (body && typeof body[Symbol.asyncIterator] === 'function') return Readable.from(body)
  return Readable.from([Buffer.from(body)])
}

async function createS3ObjectReader(config, client) {
  return {
    async readJson(relativeKey) {
      const response = await client.send(new GetObjectCommand({
        Bucket: config.bucket,
        Key: objectKey(config.prefix, relativeKey),
      }))
      const bytes = await readStreamToBuffer(response.Body)
      return JSON.parse(bytes.toString('utf8'))
    },
    async readStream(relativeKey) {
      const response = await client.send(new GetObjectCommand({
        Bucket: config.bucket,
        Key: objectKey(config.prefix, relativeKey),
      }))
      if (response.Body && typeof response.Body.transformToByteArray === 'function' && typeof response.Body.pipe !== 'function') {
        return Readable.from([Buffer.from(await response.Body.transformToByteArray())])
      }
      return toReadableStream(response.Body)
    },
  }
}

async function verifyLocalFile(filePath, expectedBytes, expectedSha256) {
  let info
  try {
    info = await stat(filePath)
  } catch {
    return false
  }
  if (!info.isFile() || info.size !== expectedBytes) return false
  const digest = createHash('sha256')
  await pipeline(createReadStream(filePath), digest)
  return digest.digest('hex') === expectedSha256
}

async function downloadVerifiedFile(reader, key, destinationPath, expectedBytes, expectedSha256) {
  await mkdir(dirname(destinationPath), { recursive: true })
  const stream = toReadableStream(await reader.readStream(key))
  const hash = createHash('sha256')
  let written = 0
  const output = createWriteStream(destinationPath)
  try {
    await pipeline(
      stream,
      async function* (source) {
        for await (const chunk of source) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          written += buf.length
          if (written > expectedBytes) {
            throw new Error(`Artifact ${key} exceeded declared size (${expectedBytes} bytes)`)
          }
          hash.update(buf)
          yield buf
        }
      },
      output,
    )
  } catch (error) {
    await rm(destinationPath, { force: true }).catch(() => {})
    throw error
  }
  if (written !== expectedBytes) {
    await rm(destinationPath, { force: true }).catch(() => {})
    throw new Error(`Artifact ${key} size mismatch: expected ${expectedBytes}, got ${written}`)
  }
  const actualSha256 = hash.digest('hex')
  if (actualSha256 !== expectedSha256) {
    await rm(destinationPath, { force: true }).catch(() => {})
    throw new Error(`Artifact ${key} SHA-256 mismatch: expected ${expectedSha256}, got ${actualSha256}`)
  }
}

async function runWithConcurrency(items, concurrency, worker) {
  const limit = Math.max(1, Math.min(concurrency, items.length || 1))
  let cursor = 0
  await Promise.all(Array.from({ length: limit }, async () => {
    while (cursor < items.length) {
      const index = cursor
      cursor += 1
      await worker(items[index], index)
    }
  }))
}

async function directoryExists(dirPath) {
  if (!dirPath) return false
  try {
    await access(dirPath)
    return (await stat(dirPath)).isDirectory()
  } catch {
    return false
  }
}

export function createModelArtifactManager({
  env = process.env,
  bucketConfig = mlBucketConfigFromEnv(env),
  bucketClient = createMlBucketClient(bucketConfig),
  objectReader,
  stagingRoot = env.MODEL_STAGING_DIR ? resolve(env.MODEL_STAGING_DIR) : join(tmpdir(), 'rift-ml'),
  downloadConcurrency = 4,
  expectedRuntimeVersion = env.MODEL_RUNTIME_VERSION ? String(env.MODEL_RUNTIME_VERSION).trim() : null,
  // Called with a staged candidate before it replaces the active generation. Resolve `{ ok: false }` to reject it.
  validateCandidate,
  // A rejected release id is not re-downloaded or re-validated until this long has passed.
  rejectionRetryMs = 60 * 60 * 1000,
  // Releases still in use elsewhere (a running child may lag the active release); pruning keeps them.
  retainReleases = () => [],
  now = () => Date.now(),
  logger = console,
} = {}) {
  const fallbackPatch = PATCH_PATTERN.test(String(env.MODEL_DEFAULT_PATCH ?? '').trim())
    ? String(env.MODEL_DEFAULT_PATCH).trim()
    : DEFAULT_MODEL_PATCH
  const localSupportedPatches = parsePatchList(env.MODEL_SUPPORTED_PATCHES, fallbackPatch)
  const reviewRoot = parseBoolean(env.MODEL_REVIEW_ENABLED) && env.RIFT_REVIEW_ROOT
    ? resolve(env.RIFT_REVIEW_ROOT)
    : null
  const reviewIndex = parseBoolean(env.MODEL_REVIEW_ENABLED) && env.RIFT_REVIEW_INDEX
    ? resolve(env.RIFT_REVIEW_INDEX)
    : null
  if (reviewIndex && (reviewRoot || !env.RIFT_LAKE || !env.RIFT_MODELS || !env.RIFT_KIT_CATALOG
    || bucketConfig.requested || bucketConfig.enabled || objectReader)) {
    throw new Error('RIFT_REVIEW_INDEX requires a fixed local RIFT_LAKE, RIFT_MODELS and RIFT_KIT_CATALOG')
  }
  if (reviewRoot && (env.RIFT_LAKE || bucketConfig.requested || bucketConfig.enabled || objectReader)) {
    throw new Error('RIFT_REVIEW_ROOT requires local models and a separate review store without RIFT_LAKE')
  }
  if (reviewRoot && (!env.RIFT_MODELS || !env.RIFT_KIT_CATALOG)) {
    throw new Error('RIFT_REVIEW_ROOT requires RIFT_MODELS and RIFT_KIT_CATALOG')
  }
  const localReviewEnabled = parseBoolean(env.MODEL_REVIEW_ENABLED) && Boolean(env.RIFT_LAKE || reviewRoot)
  const localGeneration = {
    source: 'local',
    release: env.MODEL_RELEASE_ID ? String(env.MODEL_RELEASE_ID).trim() : 'local',
    runtimeVersion: expectedRuntimeVersion ?? 'local',
    modelsDir: env.RIFT_MODELS ? resolve(env.RIFT_MODELS) : null,
    kitCatalogDir: env.RIFT_KIT_CATALOG ? resolve(env.RIFT_KIT_CATALOG) : null,
    lakeDir: localReviewEnabled && env.RIFT_LAKE ? resolve(env.RIFT_LAKE) : null,
    ...(reviewRoot ? { reviewRoot } : {}),
    ...(reviewIndex ? { reviewIndex } : {}),
    defaultPatch: localSupportedPatches.includes(fallbackPatch) ? fallbackPatch : localSupportedPatches[0],
    supportedPatches: localSupportedPatches,
    reviewEnabled: localReviewEnabled,
    stagedAt: null,
  }

  let current = bucketConfig.enabled || objectReader ? null : localGeneration
  let previous = null
  let lastError = null
  let lastCheckedAt = null
  let inFlightSync = null
  const rejectedReleases = new Map()

  async function resolveReader() {
    if (objectReader) return objectReader
    if (!bucketConfig.enabled || !bucketClient) return null
    return createS3ObjectReader(bucketConfig, bucketClient)
  }

  async function verifyReleaseDir(releaseDir, manifest) {
    const targets = []
    for (const file of manifest.files) {
      const target = resolveInside(releaseDir, file.path)
      if (!target) return false
      targets.push({ target, bytes: file.bytes, sha256: file.sha256 })
    }
    let valid = true
    await runWithConcurrency(targets, downloadConcurrency, async (entry) => {
      if (!valid) return
      if (!await verifyLocalFile(entry.target, entry.bytes, entry.sha256)) {
        valid = false
      }
    })
    return valid
  }

  async function stageFromBucket() {
    const reader = await resolveReader()
    if (!reader) return current ?? localGeneration
    lastCheckedAt = new Date().toISOString()

    const pointer = parseActiveModelPointer(await reader.readJson(bucketConfig.pointer ?? DEFAULT_MODEL_RELEASE_POINTER))
    const manifest = parseModelReleaseManifest(await reader.readJson(pointer.manifestKey))
    if (manifest.release !== pointer.release) {
      throw new Error(`Release pointer mismatch: active=${pointer.release}, manifest=${manifest.release}`)
    }
    if (expectedRuntimeVersion && manifest.runtimeVersion !== expectedRuntimeVersion) {
      throw new Error(`Incompatible model runtimeVersion ${manifest.runtimeVersion} (expected ${expectedRuntimeVersion})`)
    }
    const rejected = rejectedReleases.get(manifest.release)
    if (rejected && now() < rejected.retryAt) {
      throw new Error(`Candidate release ${manifest.release} failed validation: ${rejected.reason}`)
    }

    const releasesRoot = join(stagingRoot, 'releases')
    const stagingBase = join(stagingRoot, 'staging')
    const finalDir = join(releasesRoot, manifest.release)
    await mkdir(releasesRoot, { recursive: true })
    await mkdir(stagingBase, { recursive: true })

    let alreadyVerified = false
    if (await directoryExists(finalDir)) {
      alreadyVerified = await verifyReleaseDir(finalDir, manifest)
      if (!alreadyVerified) {
        await rm(finalDir, { recursive: true, force: true })
      }
    }

    if (!alreadyVerified) {
      const tempDir = join(stagingBase, `${manifest.release}-${randomBytes(6).toString('hex')}`)
      await mkdir(tempDir, { recursive: true })
      try {
        await runWithConcurrency(manifest.files, downloadConcurrency, async (file) => {
          const target = resolveInside(tempDir, file.path)
          if (!target) throw new Error(`Unsafe staged path: ${file.path}`)
          await downloadVerifiedFile(reader, file.key, target, file.bytes, file.sha256)
        })
        await rename(tempDir, finalDir)
      } catch (error) {
        await rm(tempDir, { recursive: true, force: true }).catch(() => {})
        throw error
      }
    }

    const reviewDir = join(finalDir, 'review')
    const reviewEnabled = Boolean(manifest.review.enabled && await directoryExists(reviewDir))
    const nextGeneration = {
      source: 'bucket',
      release: manifest.release,
      runtimeVersion: manifest.runtimeVersion,
      checkpointDigest: manifest.checkpointDigest,
      catalogDigest: manifest.catalogDigest,
      modelsDir: join(finalDir, 'models'),
      kitCatalogDir: join(finalDir, 'catalog'),
      lakeDir: reviewEnabled ? reviewDir : null,
      defaultPatch: manifest.defaultPatch,
      supportedPatches: [...manifest.supportedPatches],
      reviewEnabled,
      stagedAt: new Date().toISOString(),
    }

    // The active release already passed validation; only a release that is about to go live is booted.
    if (validateCandidate && current?.release !== nextGeneration.release) {
      let verdict
      try {
        verdict = await validateCandidate(nextGeneration, manifest)
      } catch (error) {
        verdict = { ok: false, reason: error instanceof Error ? error.message : String(error) }
      }
      if (!verdict?.ok) {
        const reason = verdict?.reason ?? 'validation failed'
        rejectedReleases.set(manifest.release, { reason, retryAt: now() + rejectionRetryMs })
        await rm(finalDir, { recursive: true, force: true }).catch(() => {})
        if (previous?.release === manifest.release) previous = null
        throw new Error(`Candidate release ${manifest.release} failed validation: ${reason}`)
      }
    }
    rejectedReleases.delete(manifest.release)

    if (current && current.release !== nextGeneration.release) {
      previous = current
    }
    current = nextGeneration
    lastError = null
    await pruneStagedReleases(releasesRoot, stagingBase)
    return current
  }

  // Keep the active release, one previous release for rollback and any release still being served;
  // drop older ones and stale staging dirs.
  async function pruneStagedReleases(releasesRoot, stagingBase) {
    const keep = new Set([
      current?.release,
      previous?.source === 'bucket' ? previous.release : undefined,
      ...retainReleases(),
    ].filter(Boolean))
    const removals = []
    for (const [root, shouldRemove] of [
      [releasesRoot, (name) => !keep.has(name)],
      [stagingBase, () => true],
    ]) {
      const entries = await readdir(root).catch(() => [])
      for (const name of entries) {
        if (shouldRemove(name)) removals.push(rm(join(root, name), { recursive: true, force: true }))
      }
    }
    const results = await Promise.allSettled(removals)
    const failures = results.filter((result) => result.status === 'rejected')
    if (failures.length > 0) {
      logger.warn?.(`Model artifact cleanup could not remove ${failures.length} stale path(s)`)
    }
  }

  async function sync() {
    if (!bucketConfig.enabled && !objectReader) {
      return current
    }
    if (inFlightSync) return inFlightSync
    inFlightSync = (async () => {
      try {
        return await stageFromBucket()
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error)
        logger.warn?.(`Model artifact sync failed (keeping active generation ${current?.release ?? 'none'}): ${lastError}`)
        if (current) return current
        throw error
      } finally {
        inFlightSync = null
      }
    })()
    return inFlightSync
  }

  function rollback() {
    if (!previous) return null
    const restored = previous
    previous = current
    current = restored
    return current
  }

  function activeGeneration() {
    return current
  }

  function previousGeneration() {
    return previous
  }

  function capabilities() {
    const active = current ?? localGeneration
    return {
      defaultPatch: active.defaultPatch,
      supportedPatches: [...active.supportedPatches],
      reviewEnabled: Boolean(active.reviewEnabled),
      release: active.release,
      runtimeVersion: active.runtimeVersion,
      source: active.source,
      staged: Boolean(current),
      lastCheckedAt,
      lastError,
    }
  }

  return {
    bucketEnabled: Boolean(bucketConfig.enabled || objectReader),
    stagingRoot,
    sync,
    rollback,
    activeGeneration,
    previousGeneration,
    capabilities,
  }
}

export function defaultValidationPayloads(patch = DEFAULT_MODEL_PATCH) {
  const pickOrder = [
    { side: 'blue', slot: 1 }, { side: 'red', slot: 1 }, { side: 'red', slot: 2 },
    { side: 'blue', slot: 2 }, { side: 'blue', slot: 3 }, { side: 'red', slot: 3 },
    { side: 'red', slot: 4 }, { side: 'blue', slot: 4 }, { side: 'blue', slot: 5 },
    { side: 'red', slot: 5 },
  ]
  const blue = [
    { championId: 98, hover: false, roleOverride: 'TOP', riotId: null },
    { championId: 64, hover: false, roleOverride: 'JUNGLE', riotId: null },
    { championId: 103, hover: false, roleOverride: 'MIDDLE', riotId: null },
    { championId: 222, hover: false, roleOverride: 'BOTTOM', riotId: null },
    { championId: 89, hover: false, roleOverride: 'UTILITY', riotId: null },
  ]
  const red = [
    { championId: 86, hover: false, roleOverride: 'TOP', riotId: null },
    { championId: 11, hover: false, roleOverride: 'JUNGLE', riotId: null },
    { championId: 238, hover: false, roleOverride: 'MIDDLE', riotId: null },
    { championId: 51, hover: false, roleOverride: 'BOTTOM', riotId: null },
    { championId: 117, hover: false, roleOverride: 'UTILITY', riotId: null },
  ]
  return {
    draftPayload: {
      version: 1,
      patch,
      userRole: 'TOP',
      userSide: 'blue',
      userPickSlot: 1,
      pickOrder,
      bans: [24, 157, 122, 412, 236],
      blue,
      red,
      pool: [{ championId: 98, role: 'TOP', games: 25, wins: 15 }],
    },
    buildsPayload: {
      version: 1,
      patch,
      championId: 98,
      role: 'TOP',
      allies: [64, 103, 222, 89],
      enemies: [86, 11, 238, 51, 117],
    },
  }
}

export async function validateCandidateRelease({
  origin,
  defaultPatch = DEFAULT_MODEL_PATCH,
  draftPayload,
  buildsPayload,
  timeoutMs = 5_000,
  fetchImpl = fetch,
  readyBody: providedReadyBody,
  sequential = false,
}) {
  const defaults = defaultValidationPayloads(defaultPatch)
  const checks = []
  let readyBody = providedReadyBody ?? null

  if (providedReadyBody === undefined) {
    const readyRes = await fetchImpl(new URL('/api/models/ready', origin), {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    })
    readyBody = await readyRes.json().catch(() => null)
    checks.push({ route: '/api/models/ready', status: readyRes.status, ok: readyRes.status === 200 })
    if (readyRes.status !== 200) {
      return {
        ok: false,
        defaultPatch,
        reason: `Readiness check failed with HTTP ${readyRes.status}`,
        checks,
        readyBody,
      }
    }
  }

  const probes = [
    ['/api/coach/draft/recommend', draftPayload ?? defaults.draftPayload],
    ['/api/coach/builds/evaluate', buildsPayload ?? defaults.buildsPayload],
  ]
  const runProbe = async ([route, payload]) => {
    const res = await fetchImpl(new URL(route, origin), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const body = await res.json().catch(() => null)
    const ok = res.status === 200 && body !== null && typeof body === 'object'
    return { route, status: res.status, ok }
  }

  if (sequential) {
    for (const probe of probes) {
      const check = await runProbe(probe)
      checks.push(check)
      if (!check.ok) {
        return {
          ok: false,
          defaultPatch,
          reason: `Patch ${defaultPatch} validation failed at ${check.route} (HTTP ${check.status})`,
          checks,
          readyBody,
        }
      }
    }
  } else {
    const results = await Promise.all(probes.map(runProbe))
    for (const check of results) {
      checks.push(check)
    }
    const failed = results.find((check) => !check.ok)
    if (failed) {
      return {
        ok: false,
        defaultPatch,
        reason: `Patch ${defaultPatch} validation failed at ${failed.route} (HTTP ${failed.status})`,
        checks,
        readyBody,
      }
    }
  }

  return { ok: true, defaultPatch, reason: null, checks, readyBody }
}
