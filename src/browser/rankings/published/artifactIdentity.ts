import { PUBLIC_ARTIFACT_SCHEMA_VERSION } from '../../../domains/rankings/published-read'
import type { PublicRankingManifest } from '../../../domains/rankings/types'
import { assertCanonicalPublicLogicalPath, canonicalPublicLogicalPath } from '../../../domains/rankings/internal/published/logicalPath.mjs'
import { artifactReferences, mapArtifactReferences, normalizeLogicalArtifactUrl } from '../../../domains/rankings/internal/published/logicalReferences.mjs'
import {
  publicArtifactProxyFallbackUrl,
  publicArtifactResponseFollowedRedirect,
  resolvePublicArtifactUrl,
} from './urlResolver'
import { hydrateArchive, projectArchiveView, type ArchiveSelection } from '../../../domains/rankings/internal/published/archive.mjs'
import { withAuditedTeamCodes } from '../../../data/teamBranding'
import { SemanticArtifactCache } from './semanticCache'

export const PUBLIC_GENERATION_MANIFEST_SCHEMA_VERSION = 2 as const
export const PUBLIC_SEMANTIC_ARTIFACT_SCHEMA_VERSION = 1 as const

export type PublicArtifactEncoding = 'identity' | 'gzip'
type PublicArtifactCacheMode = 'default' | 'no-store' | 'reload' | 'no-cache' | 'force-cache' | 'only-if-cached'

export type PublicGenerationArtifactEntry = {
  logicalPath: string
  objectUrl: string
  generationId: string
  sha256: string
  /** Canonical UTF-8 byte length of the uncompressed semantic JSON. */
  bytes: number
  encoding: PublicArtifactEncoding
  /** Encoding of the immutable object stored in the bucket. */
  storageEncoding: PublicArtifactEncoding
  /** HTTP encodings the serving layer may use after reading the stored object. */
  transportEncodings: PublicArtifactEncoding[]
}

export type PublicArtifactGenerationManifest = {
  artifactKind: 'public-artifact-generation-manifest'
  schemaVersion: typeof PUBLIC_GENERATION_MANIFEST_SCHEMA_VERSION
  generationId: string
  runId: string
  generatedAt: string
  model: {
    version: string
    configHash: string
  }
  provenance: {
    source: string
    dataMode: PublicRankingManifest['dataMode']
    sourceProviders: string[]
  }
  rootArtifact: string
  artifactDirectory?: { sha256: string; bytes: number; encoding: 'gzip' }
  artifacts: Record<string, PublicGenerationArtifactEntry>
}

export type PublicSemanticArtifact = {
  artifactKind: 'public-semantic-artifact'
  schemaVersion: typeof PUBLIC_SEMANTIC_ARTIFACT_SCHEMA_VERSION
  content: Record<string, unknown>
}

type GenerationContext = {
  manifest: PublicArtifactGenerationManifest
  manifestUrl: string
}

const generationContexts = new WeakMap<object, GenerationContext>()
const directoryEntries = new WeakMap<object, Map<string, PublicGenerationArtifactEntry>>()
const semanticCaches = new WeakMap<typeof fetch, SemanticArtifactCache>()
const volatileArtifactKeys = new Set(['artifactMeta', 'generatedAt', 'modelVersion', 'modelConfigHash', 'schemaVersion'])

export class PublicArtifactRequestError extends Error {
  readonly status: number

  constructor(status: number) {
    super(`Public artifact request failed with ${status}`)
    this.status = status
  }
}

export function parsePublicArtifactGenerationManifest(value: unknown): PublicArtifactGenerationManifest {
  assertRecord(value, 'generation manifest')
  assertEqual(value.artifactKind, 'public-artifact-generation-manifest', 'generation manifest artifactKind')
  assertEqual(value.schemaVersion, PUBLIC_GENERATION_MANIFEST_SCHEMA_VERSION, 'generation manifest schemaVersion')
  assertSafeIdentifier(value.generationId, 'generation manifest generationId')
  assertSafeIdentifier(value.runId, 'generation manifest runId')
  assertString(value.generatedAt, 'generation manifest generatedAt')
  assertRecord(value.model, 'generation manifest model')
  assertString(value.model.version, 'generation manifest model version')
  assertString(value.model.configHash, 'generation manifest model configHash')
  assertRecord(value.provenance, 'generation manifest provenance')
  assertString(value.provenance.source, 'generation manifest provenance source')
  assertOneOf(value.provenance.dataMode, ['no-data', 'seeded-sample', 'scheduled-public-data'], 'generation manifest provenance dataMode')
  assertStringArray(value.provenance.sourceProviders, 'generation manifest provenance sourceProviders')
  assertCanonicalPublicLogicalPath(value.rootArtifact, 'generation manifest rootArtifact')
  assertRecord(value.artifacts, 'generation manifest artifacts')

  if (value.artifactDirectory !== undefined) {
    assertRecord(value.artifactDirectory, 'generation artifact directory')
    assertSha256(value.artifactDirectory.sha256, 'generation artifact directory digest')
    assertNonNegativeInteger(value.artifactDirectory.bytes, 'generation artifact directory bytes')
    if (value.artifactDirectory.bytes <= 0 || value.artifactDirectory.bytes > 512_000) throw new Error('Invalid public artifact directory byte budget')
    assertEqual(value.artifactDirectory.encoding, 'gzip', 'generation artifact directory encoding')
  }
  const entries = Object.entries(value.artifacts)
  if (entries.length === 0) throw new Error('Invalid public artifact: generation manifest artifacts must not be empty')
  for (const [logicalPath, candidate] of entries) {
    assertCanonicalPublicLogicalPath(logicalPath, `generation manifest artifact key ${logicalPath}`)
    assertRecord(candidate, `generation manifest artifact ${logicalPath}`)
    assertEqual(candidate.logicalPath, logicalPath, `generation manifest artifact ${logicalPath} logicalPath`)
    assertEqual(candidate.generationId, value.generationId, `generation manifest artifact ${logicalPath} generationId`)
    assertSafeObjectUrl(candidate.objectUrl, `generation manifest artifact ${logicalPath} objectUrl`)
    assertSha256(candidate.sha256, `generation manifest artifact ${logicalPath} sha256`)
    assertObjectUrlDigest(candidate.objectUrl, candidate.sha256, `generation manifest artifact ${logicalPath} objectUrl`)
    assertNonNegativeInteger(candidate.bytes, `generation manifest artifact ${logicalPath} bytes`)
    assertOneOf(candidate.encoding, ['identity', 'gzip'], `generation manifest artifact ${logicalPath} encoding`)
    assertOneOf(candidate.storageEncoding, ['identity', 'gzip'], `generation manifest artifact ${logicalPath} storageEncoding`)
    assertArtifactTransportEncodings(candidate.transportEncodings, `generation manifest artifact ${logicalPath} transportEncodings`)
  }
  if (!Object.hasOwn(value.artifacts, value.rootArtifact)) {
    throw new Error('Invalid public artifact: generation manifest rootArtifact mapping is incomplete')
  }

  return value as PublicArtifactGenerationManifest
}

export function createPublicSemanticArtifact(value: unknown): PublicSemanticArtifact {
  assertRecord(value, 'semantic artifact source')
  const withoutVolatileMetadata = Object.fromEntries(Object.entries(value).filter(([key]) => !volatileArtifactKeys.has(key)))
  const content = mapArtifactReferences(withoutVolatileMetadata, normalizeLogicalArtifactUrl)
  return {
    artifactKind: 'public-semantic-artifact',
    schemaVersion: PUBLIC_SEMANTIC_ARTIFACT_SCHEMA_VERSION,
    content,
  }
}

export function parsePublicSemanticArtifact(value: unknown): PublicSemanticArtifact {
  assertRecord(value, 'semantic artifact')
  assertEqual(value.artifactKind, 'public-semantic-artifact', 'semantic artifact artifactKind')
  assertEqual(value.schemaVersion, PUBLIC_SEMANTIC_ARTIFACT_SCHEMA_VERSION, 'semantic artifact schemaVersion')
  assertRecord(value.content, 'semantic artifact content')
  for (const key of volatileArtifactKeys) {
    if (Object.hasOwn(value.content, key)) {
      throw new Error(`Invalid public artifact: semantic artifact content must not contain volatile ${key}`)
    }
  }
  assertString(value.content.artifactKind, 'semantic artifact content artifactKind')
  return value as PublicSemanticArtifact
}

export function canonicalSemanticJson(value: PublicSemanticArtifact) {
  return canonicalJson(value)
}

export async function semanticArtifactIdentity(value: PublicSemanticArtifact) {
  const contents = canonicalSemanticJson(value)
  const bytes = new TextEncoder().encode(contents)
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return {
    sha256: [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join(''),
    bytes: bytes.byteLength,
  }
}

export function registerGenerationContext(
  artifact: object,
  manifest: PublicArtifactGenerationManifest,
  manifestUrl: string,
) {
  generationContexts.set(artifact, { manifest, manifestUrl })
}

export function generationContextFor(artifact: object) {
  return generationContexts.get(artifact)
}

export async function fetchPublicArtifact<T extends object>(
  owner: object,
  logicalUrl: string,
  fallbackBaseUrl: string,
  parse: (value: unknown) => T,
  {
    fetcher = fetch,
    signal,
    cache,
    archiveSelection,
  }: {
    archiveSelection?: ArchiveSelection
    fetcher?: typeof fetch
    signal?: AbortSignal
    cache?: PublicArtifactCacheMode
  } = {},
): Promise<T> {
  const context = generationContexts.get(owner)
  if (!context) {
    const response = await fetcher(resolvePublicArtifactUrl(logicalUrl, fallbackBaseUrl), {
      signal,
      cache,
      headers: { Accept: 'application/json' },
    })
    if (!response.ok) throw new PublicArtifactRequestError(response.status)
    return withAuditedTeamCodes(parse(projectArchiveView(await response.json(), archiveSelection)))
  }

  const logicalPath = canonicalPublicLogicalPath(logicalUrl)
  const entry = await resolveGenerationEntry(context, logicalPath, fetcher, { signal, cache })
  if (!entry) throw new Error(`Invalid public artifact: generation mapping is incomplete for ${logicalPath}`)
  if (entry.generationId !== context.manifest.generationId) {
    throw new Error(`Invalid public artifact: mixed generation mapping for ${logicalPath}`)
  }
  const objectUrl = resolvePublicArtifactUrl(entry.objectUrl, context.manifestUrl)
  const requestInit: RequestInit = {
    signal,
    cache,
    headers: { Accept: 'application/json' },
  }
  const semanticArtifact = await loadSemanticArtifact(entry, objectUrl, context.manifestUrl, fetcher, requestInit, logicalPath)

  const content = await hydrateArchive(semanticArtifact.content,
    (reference) => fetchArchiveNode(reference, context.manifestUrl, fetcher, requestInit), archiveSelection)
  const projected = projectArchiveView(content, archiveSelection)
  assertRecord(projected, 'public archive content')
  // Archive projections can still share nested rows with the immutable cache.
  const safeContent = structuredClone(projected)
  const hydrated = hydrateSemanticArtifact({ ...semanticArtifact, content: safeContent }, context.manifest)
  const parsed = withAuditedTeamCodes(parse(hydrated))
  assertArtifactModelIdentity(parsed, context.manifest, logicalPath)
  signal?.throwIfAborted()
  registerGenerationContext(parsed, context.manifest, context.manifestUrl)
  return parsed
}

async function fetchArchiveNode(reference: { sha256: string; bytes: number }, manifestUrl: string, fetcher: typeof fetch, requestInit: RequestInit) {
  if (reference.bytes > 512_000) throw new Error('Public archive node digest or byte budget mismatch')
  const objectUrl = resolvePublicArtifactUrl(`/data/objects/sha256/${reference.sha256}`, manifestUrl)
  const child = await loadSemanticArtifact({ ...reference, transportEncodings: ['identity', 'gzip'] }, objectUrl, manifestUrl, fetcher, requestInit, objectUrl)
  return child.content
}

function loadSemanticArtifact(
  expected: { sha256: string; bytes: number; transportEncodings: PublicArtifactEncoding[] },
  objectUrl: string,
  manifestUrl: string,
  fetcher: typeof fetch,
  requestInit: RequestInit,
  logicalPath: string,
) {
  async function load(signal?: AbortSignal) {
    const response = await fetchArtifactResponse(fetcher, objectUrl, manifestUrl, { ...requestInit, signal })
    if (!response.ok) throw new PublicArtifactRequestError(response.status)
    assertTransportEncoding(response, expected, logicalPath)
    const { parsed, buffer } = await parseSemanticResponse(response, logicalPath)
    const artifact = parsePublicSemanticArtifact(parsed)
    let matched = false
    if (buffer && buffer.byteLength === expected.bytes) {
      const digest = await crypto.subtle.digest('SHA-256', buffer)
      const hex = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
      matched = hex === expected.sha256
    }
    if (!matched) {
      const identity = await semanticArtifactIdentity(artifact)
      if (identity.sha256 !== expected.sha256 || identity.bytes !== expected.bytes) {
        throw new Error(`Invalid public artifact: semantic digest mismatch for ${logicalPath}`)
      }
    }
    return artifact
  }
  const signal = requestInit.signal ?? undefined
  if (requestInit.cache === 'reload' || requestInit.cache === 'no-store') return load(signal)
  let cache = semanticCaches.get(fetcher)
  if (!cache) { cache = new SemanticArtifactCache(); semanticCaches.set(fetcher, cache) }
  const key = JSON.stringify([objectUrl, expected.sha256, expected.bytes, expected.transportEncodings])
  return cache.load(key, expected.bytes, load, signal)
}

async function resolveGenerationEntry(context: GenerationContext, logicalPath: string, fetcher: typeof fetch, requestInit: RequestInit) {
  const direct = context.manifest.artifacts[logicalPath]
  if (direct) return direct
  const reference = context.manifest.artifactDirectory
  if (!reference) return undefined
  let cache = directoryEntries.get(context.manifest)
  if (!cache) { cache = new Map(); directoryEntries.set(context.manifest, cache) }
  const cached = cache.get(logicalPath)
  if (cached) return cached
  const content = await fetchArchiveNode(reference, context.manifestUrl, fetcher, requestInit)
  const directory = await hydrateArchive(content,
    (ref) => fetchArchiveNode(ref, context.manifestUrl, fetcher, requestInit), { records: { '/artifacts': [logicalPath] } })
  assertRecord(directory, 'public artifact directory')
  assertEqual(directory.artifactKind, 'public-artifact-directory', 'public artifact directory kind')
  assertEqual(directory.formatVersion, 1, 'public artifact directory version')
  assertRecord(directory.artifacts, 'public artifact directory mappings')
  const candidate = directory.artifacts[logicalPath]
  if (!candidate) return undefined
  assertRecord(candidate, 'public artifact directory entry')
  const entry = { ...candidate, generationId: context.manifest.generationId }
  // Validate the new entry alongside the required root mapping in constant space.
  const root = context.manifest.rootArtifact
  const validated = parsePublicArtifactGenerationManifest({
    ...context.manifest,
    artifacts: { [root]: context.manifest.artifacts[root], [logicalPath]: entry },
  })
  if (cache.size >= 128) cache.delete(cache.keys().next().value!)
  cache.set(logicalPath, validated.artifacts[logicalPath])
  return validated.artifacts[logicalPath]
}

async function fetchArtifactResponse(
  fetcher: typeof fetch,
  objectUrl: string,
  manifestUrl: string,
  requestInit: RequestInit,
) {
  const proxyUrl = publicArtifactProxyFallbackUrl(objectUrl, manifestUrl)
  let response: Response
  try {
    response = await fetcher(objectUrl, requestInit)
  } catch (error) {
    if (!proxyUrl || isAbortError(error, requestInit.signal) || !isNetworkError(error)) throw error
    return fetcher(proxyUrl, requestInit)
  }
  if (!response.ok && proxyUrl && requestInit.signal?.aborted !== true
    && publicArtifactResponseFollowedRedirect(response, objectUrl, manifestUrl)) {
    return fetcher(proxyUrl, requestInit)
  }
  return response
}

function isAbortError(error: unknown, signal: AbortSignal | null | undefined) {
  return signal?.aborted === true
    || (error instanceof Error && error.name === 'AbortError')
    || (typeof error === 'object' && error !== null && 'name' in error && error.name === 'AbortError')
}

function isNetworkError(error: unknown) {
  return error instanceof TypeError
    || (typeof error === 'object' && error !== null && 'name' in error && error.name === 'TypeError')
}

function withGenerationVersion(value: string, runId: string) {
  const url = new URL(value, 'https://public-artifacts.invalid')
  if (!url.pathname.startsWith('/data/')) return value
  url.searchParams.set('v', runId)
  url.searchParams.sort()
  const query = url.searchParams.toString()
  return `${url.pathname}?${query}`
}

function assertTransportEncoding(
  response: Response,
  entry: Pick<PublicGenerationArtifactEntry, 'transportEncodings'>,
  logicalPath: string,
) {
  const header = response.headers.get('content-encoding')?.trim().toLowerCase()
  const actual = !header || header === 'identity' ? 'identity' : header
  if (actual !== 'identity' && actual !== 'gzip') {
    throw new Error(`Invalid public artifact: unsupported Content-Encoding ${actual} for ${logicalPath}`)
  }
  const allowed = entry.transportEncodings
  if (!allowed.includes(actual)) {
    throw new Error(`Invalid public artifact: ${actual} transport is not allowed for ${logicalPath}`)
  }
}

async function parseSemanticResponse(
  response: Response,
  logicalPath: string,
): Promise<{ parsed: unknown; buffer: ArrayBuffer | null }> {
  let buffer: ArrayBuffer | null = null
  let text: string
  if (typeof response.arrayBuffer === 'function') {
    buffer = await response.arrayBuffer()
    text = new TextDecoder().decode(buffer)
  } else {
    text = await response.text()
  }
  try {
    return { parsed: JSON.parse(text) as unknown, buffer }
  } catch (error) {
    if (response.headers.get('content-encoding')?.trim().toLowerCase() === 'gzip') {
      throw new Error(`Invalid public artifact: gzip transport was not decoded by fetch for ${logicalPath}`, { cause: error })
    }
    throw new Error(`Invalid public artifact: identity transport is not valid JSON for ${logicalPath}`, { cause: error })
  }
}

function assertArtifactTransportEncodings(value: unknown, label: string): asserts value is PublicArtifactEncoding[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`Invalid public artifact: ${label} must be a non-empty array`)
  }
  const seen = new Set<PublicArtifactEncoding>()
  for (const encoding of value) {
    assertOneOf(encoding, ['identity', 'gzip'], `${label} entry`)
    if (seen.has(encoding)) throw new Error(`Invalid public artifact: ${label} must not contain duplicates`)
    seen.add(encoding)
  }
}

export function validateGenerationRankingManifest(
  rankingManifest: PublicRankingManifest,
  generationManifest: PublicArtifactGenerationManifest,
) {
  if (
    rankingManifest.model.version !== generationManifest.model.version
    || rankingManifest.model.configHash !== generationManifest.model.configHash
  ) {
    throw new Error('Invalid public artifact: ranking manifest model identity mismatch')
  }
  if (
    rankingManifest.source !== generationManifest.provenance.source
    || rankingManifest.dataMode !== generationManifest.provenance.dataMode
  ) {
    throw new Error('Invalid public artifact: ranking manifest provenance mismatch')
  }
  const sourceProviders = [...new Set(rankingManifest.sources.map((source) => source.name))].sort()
  const expectedProviders = [...new Set(generationManifest.provenance.sourceProviders)].sort()
  if (canonicalJson(sourceProviders) !== canonicalJson(expectedProviders)) {
    throw new Error('Invalid public artifact: ranking manifest source provenance mismatch')
  }

  for (const logicalPath of artifactReferences(rankingManifest)) {
    if (!generationManifest.artifacts[logicalPath] && !generationManifest.artifactDirectory) {
      throw new Error(`Invalid public artifact: generation mapping is incomplete for ${logicalPath}`)
    }
  }
}

export function assertGenerationMapping(owner: object, logicalUrl: string) {
  const context = generationContexts.get(owner)
  if (!context) return
  const logicalPath = canonicalPublicLogicalPath(logicalUrl)
  if (!context.manifest.artifacts[logicalPath] && !context.manifest.artifactDirectory) {
    throw new Error(`Invalid public artifact: generation mapping is incomplete for ${logicalPath}`)
  }
}

function hydrateSemanticArtifact(
  artifact: PublicSemanticArtifact,
  manifest: PublicArtifactGenerationManifest,
): Record<string, unknown> {
  const content = mapArtifactReferences(artifact.content, (value) => withGenerationVersion(value, manifest.runId))
  return {
    ...content,
    schemaVersion: PUBLIC_ARTIFACT_SCHEMA_VERSION,
    generatedAt: manifest.generatedAt,
    modelVersion: manifest.model.version,
    modelConfigHash: manifest.model.configHash,
    artifactMeta: {
      schemaVersion: PUBLIC_ARTIFACT_SCHEMA_VERSION,
      runId: manifest.runId,
      generatedAt: manifest.generatedAt,
      modelVersion: manifest.model.version,
      modelConfigHash: manifest.model.configHash,
    },
  }
}

function assertArtifactModelIdentity(
  artifact: object,
  manifest: PublicArtifactGenerationManifest,
  logicalPath: string,
) {
  const candidate = artifact as Record<string, unknown>
  if (candidate.modelVersion !== undefined && candidate.modelVersion !== manifest.model.version) {
    throw new Error(`Invalid public artifact: modelVersion mismatch for ${logicalPath}`)
  }
  if (candidate.modelConfigHash !== undefined && candidate.modelConfigHash !== manifest.model.configHash) {
    throw new Error(`Invalid public artifact: modelConfigHash mismatch for ${logicalPath}`)
  }
}

function assertSafeObjectUrl(value: unknown, label: string): asserts value is string {
  assertString(value, label)
  if (value.includes('\\')) throw new Error(`Invalid public artifact: ${label} must not contain backslashes`)
  const decodedValue = decodeURIComponent(value)
  if (/(?:^|\/)\.\.?(?:\/|$)/.test(decodedValue) || decodedValue.includes('\\')) {
    throw new Error(`Invalid public artifact: ${label} contains path traversal`)
  }
  const url = new URL(value, 'https://public-artifacts.invalid')
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error(`Invalid public artifact: ${label} must use HTTP(S)`)
  if (url.username || url.password) throw new Error(`Invalid public artifact: ${label} must not contain credentials`)
  const decodedPath = decodeURIComponent(url.pathname)
  if (/(?:^|\/)\.\.?(?:\/|$)/.test(decodedPath) || decodedPath.includes('\\')) {
    throw new Error(`Invalid public artifact: ${label} contains path traversal`)
  }
}

function assertObjectUrlDigest(value: string, digest: string, label: string) {
  const url = new URL(value, 'https://public-artifacts.invalid')
  if (!decodeURIComponent(url.pathname).includes(digest)) {
    throw new Error(`Invalid public artifact: ${label} must contain its semantic digest`)
  }
}

function canonicalJson(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map((entry) => entry === undefined ? 'null' : canonicalJson(entry)).join(',')}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(',')}}`
}

function assertRecord(value: unknown, label: string): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Invalid public artifact: ${label} must be an object`)
  }
}

function assertString(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`Invalid public artifact: ${label} must be a non-empty string`)
  }
}

function assertSafeIdentifier(value: unknown, label: string): asserts value is string {
  assertString(value, label)
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)) {
    throw new Error(`Invalid public artifact: ${label} must be a safe identifier`)
  }
}

function assertStringArray(value: unknown, label: string): asserts value is string[] {
  if (!Array.isArray(value)) throw new Error(`Invalid public artifact: ${label} must be an array`)
  value.forEach((entry, index) => assertString(entry, `${label}[${index}]`))
}

function assertNonNegativeInteger(value: unknown, label: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error(`Invalid public artifact: ${label} must be a non-negative integer`)
  }
}

function assertSha256(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) {
    throw new Error(`Invalid public artifact: ${label} must be a lowercase SHA-256 digest`)
  }
}

function assertOneOf<T extends string>(value: unknown, options: readonly T[], label: string): asserts value is T {
  if (typeof value !== 'string' || !options.includes(value as T)) {
    throw new Error(`Invalid public artifact: ${label} must be one of ${options.join(', ')}`)
  }
}

function assertEqual<T>(value: unknown, expected: T, label: string): asserts value is T {
  if (value !== expected) throw new Error(`Invalid public artifact: ${label} must be ${String(expected)}`)
}
