import { GetObjectCommand } from '@aws-sdk/client-s3'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { assertProPublication, parseProPublication } from '../src/domains/rankings/build.ts'
import {
  bucketConfigFromEnv,
  bucketKey,
  createBucketClient,
  readBucketJson,
  uploadFile,
  type BucketClient,
  type BucketStorageConfig,
} from './railway-bucket.mjs'

/** Digest of the Pro file that sets Power, or "auto" to follow the scheduled pointer. Unset it to publish the built-in ratings again. */
export const PRO_MODEL_ENV = 'RANKING_PRO_MODEL_SHA256'
export const PRO_MODEL_AUTO = 'auto'
export const PRO_MODEL_POINTER_KEY = 'pro-models/current.json'
export const PRO_MODEL_POINTER_SCHEMA_VERSION = 1

export type ProModelPointerSource = {
  generationId: string
  rawIdentityDigest: string
  sourceReceiptDigest: string
  matchFilesDigest?: string
}

export type ProModelPointer = {
  schemaVersion: 1
  sha256: string
  previousSha256: string | null
  trainedAt: string
  throughMs: number
  games: number
  source: ProModelPointerSource
  checks: Record<string, unknown>
}

export type BucketJsonReader = (
  relativeKey: string,
  options?: { config?: unknown; client?: BucketClient },
) => Promise<{ found: boolean; key?: string; etag?: string; value?: Record<string, unknown> }>

const SHA256_RE = /^[a-f0-9]{64}$/
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
export const releaseKey = (digest: string) => `pro-models/${digest}.json`

export function isSha256Digest(value: unknown): value is string {
  return typeof value === 'string' && SHA256_RE.test(value)
}

function parseUsable(bytes: Buffer) {
  const pro = parseProPublication(bytes.toString('utf8'))
  assertProPublication(pro, Date.now())
  return pro
}

/** Validates pro-models/current.json strictly so a damaged pointer never selects or falls back silently. */
export function parseProModelPointer(value: unknown): ProModelPointer {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Invalid Pro model pointer at ${PRO_MODEL_POINTER_KEY}: expected an object`)
  }
  const record = value as Record<string, unknown>
  if (record.schemaVersion !== PRO_MODEL_POINTER_SCHEMA_VERSION) {
    throw new Error(`Invalid Pro model pointer at ${PRO_MODEL_POINTER_KEY}: unsupported schemaVersion`)
  }
  if (!isSha256Digest(record.sha256)) {
    throw new Error(`Invalid Pro model pointer at ${PRO_MODEL_POINTER_KEY}: sha256 must be a lowercase SHA-256 digest`)
  }
  if (record.previousSha256 !== null && !isSha256Digest(record.previousSha256)) {
    throw new Error(`Invalid Pro model pointer at ${PRO_MODEL_POINTER_KEY}: previousSha256 must be null or a lowercase SHA-256 digest`)
  }
  if (typeof record.trainedAt !== 'string' || !Number.isFinite(Date.parse(record.trainedAt))) {
    throw new Error(`Invalid Pro model pointer at ${PRO_MODEL_POINTER_KEY}: trainedAt must be an ISO timestamp`)
  }
  if (typeof record.throughMs !== 'number' || !Number.isSafeInteger(record.throughMs) || record.throughMs <= 0) {
    throw new Error(`Invalid Pro model pointer at ${PRO_MODEL_POINTER_KEY}: throughMs must be a positive integer`)
  }
  if (typeof record.games !== 'number' || !Number.isSafeInteger(record.games) || record.games <= 0) {
    throw new Error(`Invalid Pro model pointer at ${PRO_MODEL_POINTER_KEY}: games must be a positive integer`)
  }
  if (!record.source || typeof record.source !== 'object' || Array.isArray(record.source)) {
    throw new Error(`Invalid Pro model pointer at ${PRO_MODEL_POINTER_KEY}: source must be an object`)
  }
  const source = record.source as Record<string, unknown>
  if (typeof source.generationId !== 'string' || source.generationId.trim().length === 0) {
    throw new Error(`Invalid Pro model pointer at ${PRO_MODEL_POINTER_KEY}: source.generationId is required`)
  }
  if (!isSha256Digest(source.rawIdentityDigest)) {
    throw new Error(`Invalid Pro model pointer at ${PRO_MODEL_POINTER_KEY}: source.rawIdentityDigest must be a SHA-256 digest`)
  }
  if (!isSha256Digest(source.sourceReceiptDigest)) {
    throw new Error(`Invalid Pro model pointer at ${PRO_MODEL_POINTER_KEY}: source.sourceReceiptDigest must be a SHA-256 digest`)
  }
  if (source.matchFilesDigest !== undefined && !isSha256Digest(source.matchFilesDigest)) {
    throw new Error(`Invalid Pro model pointer at ${PRO_MODEL_POINTER_KEY}: source.matchFilesDigest must be a SHA-256 digest`)
  }
  if (!record.checks || typeof record.checks !== 'object' || Array.isArray(record.checks)) {
    throw new Error(`Invalid Pro model pointer at ${PRO_MODEL_POINTER_KEY}: checks must be an object`)
  }
  return {
    schemaVersion: 1,
    sha256: record.sha256,
    previousSha256: record.previousSha256,
    trainedAt: record.trainedAt,
    throughMs: record.throughMs,
    games: record.games,
    source: {
      generationId: source.generationId,
      rawIdentityDigest: source.rawIdentityDigest,
      sourceReceiptDigest: source.sourceReceiptDigest,
      ...(source.matchFilesDigest !== undefined ? { matchFilesDigest: source.matchFilesDigest } : {}),
    },
    checks: record.checks as Record<string, unknown>,
  }
}

export async function readProModelPointer({
  config,
  client,
  readRemote = readBucketJson,
}: {
  config: BucketStorageConfig
  client: BucketClient | undefined
  readRemote?: BucketJsonReader
}): Promise<{ found: false } | { found: true; pointer: ProModelPointer; etag?: string }> {
  if (!client) throw new Error(`Reading ${PRO_MODEL_POINTER_KEY} needs the ranking bucket`)
  const remote = await readRemote(PRO_MODEL_POINTER_KEY, { config, client })
  if (!remote.found) return { found: false }
  return {
    found: true,
    pointer: parseProModelPointer(remote.value),
    ...(remote.etag !== undefined ? { etag: remote.etag } : {}),
  }
}

/** Resolves RANKING_PRO_MODEL_SHA256 once: returns undefined when unset, a verified digest when pinned or "auto", or throws. */
export async function resolveProModelDigest({
  env = process.env,
  config,
  client,
  readRemote = readBucketJson,
}: {
  env?: NodeJS.ProcessEnv
  config: BucketStorageConfig
  client: BucketClient | undefined
  readRemote?: BucketJsonReader
}): Promise<string | undefined> {
  const setting = env[PRO_MODEL_ENV]?.trim()
  if (!setting) return undefined
  if (setting === PRO_MODEL_AUTO) {
    if (!client) throw new Error(`${PRO_MODEL_ENV}=${PRO_MODEL_AUTO} needs the ranking bucket`)
    const result = await readProModelPointer({ config, client, readRemote })
    if (!result.found) {
      throw new Error(`${PRO_MODEL_ENV}=${PRO_MODEL_AUTO} requires ${PRO_MODEL_POINTER_KEY} in the ranking bucket`)
    }
    return result.pointer.sha256
  }
  if (!isSha256Digest(setting)) {
    throw new Error(`${PRO_MODEL_ENV} must be "${PRO_MODEL_AUTO}" or a lowercase SHA-256 digest`)
  }
  return setting
}

export async function loadProModelByDigest(
  digest: string,
  { config, client }: { config: BucketStorageConfig; client: BucketClient | undefined },
) {
  if (!isSha256Digest(digest)) throw new Error(`${PRO_MODEL_ENV} must be "${PRO_MODEL_AUTO}" or a lowercase SHA-256 digest`)
  if (!client) throw new Error(`${PRO_MODEL_ENV} needs the ranking bucket`)
  const object = await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: bucketKey(config, releaseKey(digest)) })) as { Body: { transformToByteArray(): Promise<Uint8Array> } }
  const bytes = Buffer.from(await object.Body.transformToByteArray())
  if (sha256(bytes) !== digest) throw new Error(`The stored Pro file does not match ${PRO_MODEL_ENV}`)
  // The file's own hash covers only the trained weights. Its digest makes every new file a new model.
  return { ...parseUsable(bytes), modelConfigHash: digest }
}

/** Fails instead of falling back, so a missing or damaged pointer or file never swaps the published ratings. */
export async function loadProModel({ env = process.env, config, client, readRemote = readBucketJson }: {
  env?: NodeJS.ProcessEnv
  config: BucketStorageConfig
  client: BucketClient | undefined
  readRemote?: BucketJsonReader
}) {
  const digest = await resolveProModelDigest({ env, config, client, readRemote })
  if (!digest) return undefined
  return loadProModelByDigest(digest, { config, client })
}

/** Stores the file under its digest. Nothing uses it until PRO_MODEL_ENV names that digest or the pointer selects it. */
export async function uploadProModel(path: string, { config, client }: { config: BucketStorageConfig; client: BucketClient }) {
  const bytes = await readFile(path)
  parseUsable(bytes)
  const digest = sha256(bytes)
  await uploadFile(client, config, path, releaseKey(digest), { digest })
  return digest
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, path] = process.argv.slice(2)
  if (command !== 'upload' || !path) throw new Error('Usage: pro-model-release.ts upload <pro.json>')
  const config = bucketConfigFromEnv()
  const client = createBucketClient(config)
  if (!config.enabled || !client) throw new Error('The ranking bucket is not configured')
  console.log(`${PRO_MODEL_ENV}=${await uploadProModel(resolve(path), { config, client })}`)
}
