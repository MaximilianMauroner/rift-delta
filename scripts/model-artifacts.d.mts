import type { S3Client } from '@aws-sdk/client-s3'

export const DEFAULT_MODEL_PATCH: string
export const DEFAULT_MODEL_BUCKET_PREFIX: string
export const DEFAULT_MODEL_RELEASE_POINTER: string

export interface MlBucketConfig {
  enabled: boolean
  requested: boolean
  bucket?: string
  endpoint?: string
  region?: string
  accessKeyId?: string
  secretAccessKey?: string
  prefix: string
  pointer: string
  forcePathStyle?: boolean
  missing: string[]
}

export interface ModelReleaseFile {
  path: string
  key: string
  sha256: string
  bytes: number
}

export interface ModelReleaseManifest {
  release: string
  runtimeVersion: string
  checkpointDigest: string
  catalogDigest: string
  supportedPatches: string[]
  defaultPatch: string
  review: {
    enabled: boolean
    lakeDigest?: string
  }
  files: ModelReleaseFile[]
}

export interface ActiveModelPointer {
  release: string
  manifestKey: string
  updatedAt: string | null
}

export interface ModelGeneration {
  source: 'local' | 'bucket'
  release: string
  runtimeVersion: string
  checkpointDigest?: string
  catalogDigest?: string
  modelsDir: string | null
  kitCatalogDir: string | null
  lakeDir: string | null
  reviewRoot?: string
  reviewIndex?: string
  defaultPatch: string
  supportedPatches: string[]
  reviewEnabled: boolean
  stagedAt: string | null
}

export interface ModelCapabilities {
  defaultPatch: string
  supportedPatches: string[]
  reviewEnabled: boolean
  release: string
  runtimeVersion: string
  source: 'local' | 'bucket'
  staged: boolean
  lastCheckedAt: string | null
  lastError: string | null
}

export interface ModelObjectReader {
  readJson(relativeKey: string): Promise<unknown>
  readStream(relativeKey: string): Promise<NodeJS.ReadableStream | AsyncIterable<Uint8Array | Buffer> | Buffer | Uint8Array | string>
}

export interface ModelArtifactManager {
  bucketEnabled: boolean
  stagingRoot: string
  sync(): Promise<ModelGeneration | null>
  rollback(): ModelGeneration | null
  activeGeneration(): ModelGeneration | null
  previousGeneration(): ModelGeneration | null
  capabilities(): ModelCapabilities
}

export interface CandidateValidation {
  ok: boolean
  reason?: string | null
  checks?: Array<{ route: string; status: number; ok: boolean }>
}

export function isSafeRelativePath(relativePath: string): boolean
export function mlBucketConfigFromEnv(env?: NodeJS.ProcessEnv): MlBucketConfig
export function createMlBucketClient(config?: MlBucketConfig): S3Client | null
export function parseActiveModelPointer(raw: unknown): ActiveModelPointer
export function parseModelReleaseManifest(raw: unknown): ModelReleaseManifest
export function createModelArtifactManager(options?: {
  env?: NodeJS.ProcessEnv
  bucketConfig?: MlBucketConfig
  bucketClient?: S3Client | null
  objectReader?: ModelObjectReader
  stagingRoot?: string
  downloadConcurrency?: number
  expectedRuntimeVersion?: string | null
  validateCandidate?: (generation: ModelGeneration, manifest: ModelReleaseManifest) => Promise<CandidateValidation>
  rejectionRetryMs?: number
  retainReleases?: () => string[]
  now?: () => number
  logger?: Pick<Console, 'warn'>
}): ModelArtifactManager
export function defaultValidationPayloads(patch?: string): {
  draftPayload: Record<string, unknown>
  buildsPayload: Record<string, unknown>
}
export function validateCandidateRelease(options: {
  origin: string
  defaultPatch?: string
  draftPayload?: Record<string, unknown>
  buildsPayload?: Record<string, unknown>
  timeoutMs?: number
  fetchImpl?: typeof fetch
}): Promise<{
  ok: boolean
  defaultPatch: string
  reason: string | null
  checks: Array<{ route: string; status: number; ok: boolean }>
  readyBody: unknown
}>
