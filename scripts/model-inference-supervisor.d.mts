import type { ChildProcess, SpawnOptions } from 'node:child_process'
import type { CandidateValidation, ModelArtifactManager, ModelGeneration } from './model-artifacts.mjs'

export const DEFAULT_ML_BINARY_PATH: string
export const DEFAULT_ORT_DYLIB_PATH: string
export const DEFAULT_IDLE_TIMEOUT_MS: number
export const DEFAULT_STARTUP_TIMEOUT_MS: number
export const DEFAULT_DRAIN_TIMEOUT_MS: number
export const DEFAULT_FAILURE_COOLDOWN_MS: number
export const DEFAULT_REQUEST_TIMEOUT_MS: number
export const DEFAULT_MAX_CONCURRENCY: number
export const DEFAULT_MAX_QUEUE_SIZE: number
export const DEFAULT_ORT_THREADS: number
export const DEFAULT_PRO_RATE_LIMIT_PER_MINUTE: number

export type SupervisorState = 'STOPPED' | 'STARTING' | 'READY' | 'DRAINING' | 'FAILED'

export type RouteClassification =
  | { action: 'health' }
  | { action: 'capabilities' }
  | { action: 'reviewUpdate' }
  | { action: 'ready' }
  | { action: 'proxy'; route: string; rateLimited: boolean }
  | { action: 'reject'; status: number; code: string; message: string }

export function classifyInferenceRoute(
  pathname: string,
  method: string | undefined,
  options?: { reviewEnabled?: boolean },
): RouteClassification

export function createSlidingWindowRateLimiter(options?: {
  maxRequests?: number
  windowMs?: number
  maxKeys?: number
  now?: () => number
}): {
  check(key: string): { allowed: boolean; retryAfterSeconds: number; remaining: number }
}

export function buildChildEnv(options: {
  env?: NodeJS.ProcessEnv
  generation: ModelGeneration | null
  ortDylibPath?: string
  maxConcurrency?: number
  ortThreads?: number
  extraEnv?: Record<string, string | number | undefined | null>
}): Record<string, string>

export interface ForwardInferenceResponse {
  status: number
  headers?: Record<string, string>
  body?: unknown
  rawBody?: Buffer
  contentType?: string
}

export interface ModelInferenceSupervisor {
  mode: 'lazy' | 'external'
  artifactManager: ModelArtifactManager
  ensureReady(): Promise<string>
  forwardRequest(options: {
    pathname: string
    search?: string
    method: string
    contentType?: string
    bodyBuffer?: Buffer
    clientIp?: string
    signal?: AbortSignal
  }): Promise<ForwardInferenceResponse>
  cachedHealthPayload(): Record<string, unknown>
  capabilitiesPayload(): Record<string, unknown>
  drainChild(reason: string): Promise<void>
  shutdown(): Promise<void>
  /** Boots `generation` in a throwaway child and checks ready, draft and builds at its default patch. */
  validateGeneration(generation: ModelGeneration): Promise<CandidateValidation>
  /** Reconcile local review data when the worker is already running. Never wakes it. */
  refreshReview(): Promise<void>
  status(): {
    mode: 'lazy' | 'external'
    state: SupervisorState
    activeOrigin: string | null
    activeRelease: string | null
    inFlight: number
    queued: number
    spawnCount: number
    lastStartedAt: string | null
    lastStoppedAt: string | null
    lastError: string | null
    cooldownUntil: number
  }
}

export function createModelInferenceSupervisor(options?: {
  env?: NodeJS.ProcessEnv
  mode?: 'lazy' | 'external'
  externalOrigin?: string
  binaryPath?: string
  binaryArgs?: string[]
  ortDylibPath?: string
  bindHost?: string
  bindPort?: number
  readinessPath?: string
  idleTimeoutMs?: number
  startupTimeoutMs?: number
  drainTimeoutMs?: number
  failureCooldownMs?: number
  requestTimeoutMs?: number
  shutdownDrainTimeoutMs?: number
  readinessPollIntervalMs?: number
  maxConcurrency?: number
  maxQueueSize?: number
  ortThreads?: number
  proRateLimitPerMinute?: number
  artifactManager?: ModelArtifactManager
  validateReleases?: boolean
  extraChildEnv?: Record<string, string | number | undefined | null>
  spawnImpl?: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess
  fetchImpl?: typeof fetch
  now?: () => number
  logger?: Pick<Console, 'info' | 'warn'>
}): ModelInferenceSupervisor
