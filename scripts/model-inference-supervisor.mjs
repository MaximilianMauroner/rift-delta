import { spawn as nodeSpawn } from 'node:child_process'
import { accessSync, constants as fsConstants, watch } from 'node:fs'
import { createModelArtifactManager, validateCandidateRelease } from './model-artifacts.mjs'
import { followReviews, launchReview } from './review-refresh.mjs'
import { isGeneration, reviewTarget } from './review-store.mjs'

export const DEFAULT_ML_BINARY_PATH = '/opt/rift-ml/bin/rift-ml-serve'
export const DEFAULT_ORT_DYLIB_PATH = '/opt/rift-ml/lib/libonnxruntime.so'
export const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60 * 1000
// Counted from the moment the child is spawned, after artifacts are staged.
export const DEFAULT_STARTUP_TIMEOUT_MS = 30_000
export const DEFAULT_DRAIN_TIMEOUT_MS = 5_000
export const DEFAULT_FAILURE_COOLDOWN_MS = 10_000
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000
export const DEFAULT_MAX_CONCURRENCY = 2
export const DEFAULT_MAX_QUEUE_SIZE = 16
export const DEFAULT_ORT_THREADS = 1
export const DEFAULT_PRO_RATE_LIMIT_PER_MINUTE = 30

const LISTENING_URL_PATTERN = /http:\/\/(127\.0\.0\.1|localhost):(\d+)/

function positiveInt(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ''), 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

function nonNegativeInt(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ''), 10)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback
}

function fileExecutable(filePath) {
  if (!filePath) return false
  try {
    accessSync(filePath, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

function fileReadable(filePath) {
  if (!filePath) return false
  try {
    accessSync(filePath, fsConstants.R_OK)
    return true
  } catch {
    return false
  }
}

export function classifyInferenceRoute(pathname, method, { reviewEnabled = false } = {}) {
  const upperMethod = String(method ?? 'GET').toUpperCase()
  const isRead = upperMethod === 'GET' || upperMethod === 'HEAD'

  if (pathname === '/api/models/health') {
    if (!isRead) return { action: 'reject', status: 405, code: 'method_not_allowed', message: 'Method not allowed.' }
    return { action: 'health' }
  }
  if (pathname === '/api/models/capabilities') {
    if (!isRead) return { action: 'reject', status: 405, code: 'method_not_allowed', message: 'Method not allowed.' }
    return { action: 'capabilities' }
  }
  if (pathname === '/api/models/ready') {
    if (!isRead) return { action: 'reject', status: 405, code: 'method_not_allowed', message: 'Method not allowed.' }
    return { action: 'ready' }
  }
  if (pathname === '/api/coach/draft/recommend') {
    if (upperMethod !== 'POST') return { action: 'reject', status: 405, code: 'method_not_allowed', message: 'Method not allowed.' }
    return { action: 'proxy', route: 'coach_draft', rateLimited: false }
  }
  if (pathname === '/api/coach/builds/evaluate') {
    if (upperMethod !== 'POST') return { action: 'reject', status: 405, code: 'method_not_allowed', message: 'Method not allowed.' }
    return { action: 'proxy', route: 'coach_builds', rateLimited: false }
  }
  if (pathname === '/api/coach/profile/analyze') {
    if (upperMethod !== 'POST') return { action: 'reject', status: 405, code: 'method_not_allowed', message: 'Method not allowed.' }
    return { action: 'proxy', route: 'coach_profile', rateLimited: false }
  }
  if (pathname === '/api/coach/review/match') {
    if (upperMethod !== 'POST') return { action: 'reject', status: 405, code: 'method_not_allowed', message: 'Method not allowed.' }
    if (!reviewEnabled) {
      return { action: 'reject', status: 503, code: 'data_unavailable', message: 'Match review data is unavailable.' }
    }
    return { action: 'proxy', route: 'coach_review', rateLimited: false }
  }
  if (pathname === '/api/coach/review/updates' && reviewEnabled) {
    if (upperMethod !== 'GET') return { action: 'reject', status: 405, code: 'method_not_allowed', message: 'Method not allowed.' }
    return { action: 'reviewUpdate' }
  }
  if (pathname === '/api/pro/draft/grade') {
    if (upperMethod !== 'POST') return { action: 'reject', status: 405, code: 'method_not_allowed', message: 'Method not allowed.' }
    return { action: 'proxy', route: 'pro_grade', rateLimited: true }
  }
  return { action: 'reject', status: 404, code: 'not_found', message: 'Unknown inference endpoint.' }
}

export function createSlidingWindowRateLimiter({
  maxRequests = DEFAULT_PRO_RATE_LIMIT_PER_MINUTE,
  windowMs = 60_000,
  maxKeys = 4_096,
  now = () => Date.now(),
} = {}) {
  const buckets = new Map()

  function check(key) {
    if (maxRequests <= 0) return { allowed: true, retryAfterSeconds: 0, remaining: Infinity }
    const currentTime = now()
    const cutoff = currentTime - windowMs
    const bucketKey = String(key || 'unknown')
    let timestamps = buckets.get(bucketKey)
    if (timestamps) {
      let trim = 0
      while (trim < timestamps.length && timestamps[trim] <= cutoff) trim += 1
      if (trim > 0) timestamps.splice(0, trim)
      if (timestamps.length === 0) buckets.delete(bucketKey)
    }
    if (!timestamps || timestamps.length === 0) {
      if (buckets.size >= maxKeys) {
        const oldestKey = buckets.keys().next().value
        if (oldestKey !== undefined) buckets.delete(oldestKey)
      }
      timestamps = [currentTime]
      buckets.set(bucketKey, timestamps)
      return { allowed: true, retryAfterSeconds: 0, remaining: Math.max(0, maxRequests - 1) }
    }
    if (timestamps.length >= maxRequests) {
      const retryAfterMs = Math.max(1_000, (timestamps[0] + windowMs) - currentTime)
      return {
        allowed: false,
        retryAfterSeconds: Math.ceil(retryAfterMs / 1_000),
        remaining: 0,
      }
    }
    timestamps.push(currentTime)
    // Refresh insertion order for bounded LRU eviction.
    buckets.delete(bucketKey)
    buckets.set(bucketKey, timestamps)
    return { allowed: true, retryAfterSeconds: 0, remaining: Math.max(0, maxRequests - timestamps.length) }
  }

  return { check }
}

export function buildChildEnv({
  env = process.env,
  generation,
  ortDylibPath,
  maxConcurrency = DEFAULT_MAX_CONCURRENCY,
  ortThreads = DEFAULT_ORT_THREADS,
  extraEnv,
}) {
  const allowed = {
    PATH: env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    RIFT_ML_MAX_CONCURRENCY: String(Math.max(1, maxConcurrency)),
    RIFT_ML_ORT_THREADS: String(Math.min(2, Math.max(1, ortThreads))),
  }
  if (env.RIFT_ML_QUEUE_TIMEOUT_MS) allowed.RIFT_ML_QUEUE_TIMEOUT_MS = String(env.RIFT_ML_QUEUE_TIMEOUT_MS)
  if (env.RIFT_ML_DRAIN_TIMEOUT_MS) allowed.RIFT_ML_DRAIN_TIMEOUT_MS = String(env.RIFT_ML_DRAIN_TIMEOUT_MS)
  if (generation?.modelsDir) allowed.RIFT_MODELS = generation.modelsDir
  if (generation?.kitCatalogDir) allowed.RIFT_KIT_CATALOG = generation.kitCatalogDir
  if (generation?.reviewEnabled && generation?.lakeDir) {
    allowed.RIFT_LAKE = generation.lakeDir
    if (generation.reviewRoot) allowed.RIFT_REVIEW_ROOT = generation.reviewRoot
    if (generation.reviewIndex) allowed.RIFT_REVIEW_INDEX = generation.reviewIndex
  }
  if (ortDylibPath) allowed.ORT_DYLIB_PATH = ortDylibPath
  if (extraEnv) {
    for (const [key, value] of Object.entries(extraEnv)) {
      if (value !== undefined && value !== null) allowed[key] = String(value)
    }
  }
  return allowed
}

function resolveMode(env, explicitMode, binaryPath) {
  const mode = String(explicitMode ?? env.MODEL_INFERENCE_MODE ?? '').trim().toLowerCase()
  if (mode === 'lazy' || mode === 'external') return mode
  if (env.MODEL_INFERENCE_BINARY) return 'lazy'
  if (env.MODEL_INFERENCE_ORIGIN) return 'external'
  if (fileExecutable(binaryPath)) return 'lazy'
  return 'external'
}

export function createModelInferenceSupervisor({
  env = process.env,
  mode: explicitMode,
  externalOrigin = env.MODEL_INFERENCE_ORIGIN ?? 'http://127.0.0.1:4175',
  binaryPath = env.MODEL_INFERENCE_BINARY ?? DEFAULT_ML_BINARY_PATH,
  binaryArgs,
  ortDylibPath = env.ORT_DYLIB_PATH ?? (fileReadable(DEFAULT_ORT_DYLIB_PATH) ? DEFAULT_ORT_DYLIB_PATH : undefined),
  bindHost = '127.0.0.1',
  bindPort = nonNegativeInt(env.MODEL_INFERENCE_PORT, 0),
  readinessPath = '/api/models/ready',
  idleTimeoutMs = positiveInt(env.MODEL_IDLE_TIMEOUT_MS, DEFAULT_IDLE_TIMEOUT_MS),
  startupTimeoutMs = positiveInt(env.MODEL_STARTUP_TIMEOUT_MS, DEFAULT_STARTUP_TIMEOUT_MS),
  drainTimeoutMs = positiveInt(env.MODEL_DRAIN_TIMEOUT_MS, DEFAULT_DRAIN_TIMEOUT_MS),
  failureCooldownMs = nonNegativeInt(env.MODEL_FAILURE_COOLDOWN_MS, DEFAULT_FAILURE_COOLDOWN_MS),
  requestTimeoutMs = positiveInt(env.MODEL_REQUEST_TIMEOUT_MS, DEFAULT_REQUEST_TIMEOUT_MS),
  // How long shutdown waits for in-flight requests before it stops the child. Defaults to the request timeout,
  // so any request that can still succeed gets to finish.
  shutdownDrainTimeoutMs = positiveInt(env.MODEL_SHUTDOWN_DRAIN_TIMEOUT_MS, requestTimeoutMs),
  readinessPollIntervalMs = 50,
  maxConcurrency = positiveInt(env.RIFT_ML_MAX_CONCURRENCY, DEFAULT_MAX_CONCURRENCY),
  maxQueueSize = nonNegativeInt(env.MODEL_MAX_QUEUE_SIZE, DEFAULT_MAX_QUEUE_SIZE),
  ortThreads = positiveInt(env.RIFT_ML_ORT_THREADS, DEFAULT_ORT_THREADS),
  proRateLimitPerMinute = nonNegativeInt(env.MODEL_PRO_RATE_LIMIT_PER_MINUTE, DEFAULT_PRO_RATE_LIMIT_PER_MINUTE),
  artifactManager: providedArtifactManager,
  // Boot each new release in a throwaway child and grade it before it can go live (lazy mode only).
  validateReleases = true,
  extraChildEnv,
  spawnImpl = nodeSpawn,
  fetchImpl = fetch,
  now = () => Date.now(),
  logger = console,
} = {}) {
  const mode = resolveMode(env, explicitMode, binaryPath)
  const artifactManager = providedArtifactManager ?? createModelArtifactManager({
    env,
    logger,
    validateCandidate: mode === 'lazy' && validateReleases ? validateGeneration : undefined,
    // The running child keeps its release until it restarts, and loads catalog files lazily from it.
    retainReleases: () => (activeRelease ? [activeRelease] : []),
  })
  const { reviewRoot, reviewIndex } = artifactManager.activeGeneration() ?? {}
  if ((reviewRoot || reviewIndex) && mode !== 'lazy') throw new Error('Local review stores require the lazy native supervisor')
  const reviewTimeoutMs = Math.min(6_000, requestTimeoutMs)
  let reviewFollower = null
  let reviewGeneration = null
  const reviewWaiters = new Set()
  let idleWatcher = null

  function watchIdleReviews() {
    if (idleWatcher || !reviewRoot || reviewGeneration || !reviewWaiters.size || shuttingDown) return
    try {
      idleWatcher = watch(reviewRoot, { persistent: false }, (_event, file) => {
        if (!file || file === 'head.json' || file === 'pin.json') {
          for (const notify of reviewWaiters) notify()
        }
      })
      idleWatcher.on('error', () => {
        idleWatcher?.close()
        idleWatcher = null
      })
    } catch {
      // The end of each long poll also reconciles the pointer.
    }
  }

  function activateReview(generation) {
    reviewGeneration = generation
    for (const notify of reviewWaiters) notify()
  }

  // Only authenticated review pages subscribe. A waiting tab holds no
  // inference permit and does not keep a lazy child alive or wake a cold one.
  async function reviewUpdate(search, signal) {
    if (!reviewRoot) return { status: 404, body: { ok: false } }
    const previous = new URLSearchParams(search).get('after')
    if (!isGeneration(previous)) return { status: 400, body: { ok: false } }
    // A failed cold start stays FAILED until another request retries. An
    // already open tab must be able to issue that request after cooldown.
    const canRetry = () => !shuttingDown && !signal?.aborted && !reviewGeneration
      && (state === 'STOPPED' || (state === 'FAILED' && now() >= cooldownUntil))
    const pending = async () => {
      if (!canRetry()) return false
      const target = await reviewTarget(reviewRoot).catch(() => null)
      return target !== null && target !== previous && canRetry()
    }
    if (!shuttingDown && !signal?.aborted && (!reviewGeneration || reviewGeneration === previous)) {
      if (reviewWaiters.size >= 1024) return { status: 429, body: { ok: false } }
      await new Promise(resolve => {
        function finish() {
          clearTimeout(timer)
          signal?.removeEventListener('abort', finish)
          reviewWaiters.delete(finish)
          if (!reviewWaiters.size) {
            idleWatcher?.close()
            idleWatcher = null
          }
          resolve()
        }
        const cooldown = state === 'FAILED' ? cooldownUntil - now() : 0
        const timer = setTimeout(finish, cooldown > 0 ? Math.min(20_000, cooldown) : 20_000)
        timer.unref()
        signal?.addEventListener('abort', finish, { once: true })
        reviewWaiters.add(finish)
        watchIdleReviews()
        if (!reviewGeneration) void pending().then(changed => { if (changed) finish() })
      })
    }
    // A stopped child cannot validate a release. Return only a hint, never a
    // candidate digest. A normal authenticated review request validates it.
    if (!reviewGeneration && await pending()) return { status: 200, body: { reviewGeneration: null, refreshPending: true } }
    return { status: 200, body: { reviewGeneration } }
  }

  function stopFollowingReviews() {
    reviewFollower?.stop()
    reviewFollower = null
    reviewGeneration = null
    watchIdleReviews()
  }
  const proLimiter = createSlidingWindowRateLimiter({
    maxRequests: proRateLimitPerMinute,
    windowMs: 60_000,
    now,
  })

  let state = 'STOPPED'
  let child = null
  let activeOrigin = null
  let activeRelease = null
  let startPromise = null
  let drainPromise = null
  let idleTimer = null
  let inFlight = 0
  let spawnCount = 0
  let lastStartedAt = null
  let lastStoppedAt = null
  let lastReadyPayload = null
  let lastError = null
  let cooldownUntil = 0
  let shuttingDown = false
  const idleWaiters = new Set()

  function notifyIfIdle() {
    if (inFlight !== 0) return
    for (const resolveIdle of idleWaiters) resolveIdle()
    idleWaiters.clear()
  }

  function waitForInFlight(timeoutMs) {
    if (inFlight === 0) return Promise.resolve(true)
    return new Promise((resolveWait) => {
      const done = () => {
        clearTimeout(timer)
        resolveWait(true)
      }
      const timer = setTimeout(() => {
        idleWaiters.delete(done)
        resolveWait(false)
      }, timeoutMs)
      timer.unref?.()
      idleWaiters.add(done)
    })
  }

  // Bounded concurrency semaphore + queue in front of upstream calls.
  let activePermits = 0
  const waitQueue = []

  function acquirePermit() {
    if (shuttingDown) {
      return Promise.reject(Object.assign(new Error('Model inference is shutting down.'), { status: 503, code: 'unavailable' }))
    }
    if (activePermits < maxConcurrency) {
      activePermits += 1
      return Promise.resolve(releasePermit)
    }
    if (waitQueue.length >= maxQueueSize) {
      return Promise.reject(Object.assign(new Error('Model inference queue is full.'), { status: 503, code: 'overloaded' }))
    }
    return new Promise((resolvePromise, rejectPromise) => {
      waitQueue.push({ resolve: resolvePromise, reject: rejectPromise })
    })
  }

  function releasePermit() {
    if (waitQueue.length > 0 && !shuttingDown) {
      const next = waitQueue.shift()
      next.resolve(releasePermit)
      return
    }
    activePermits = Math.max(0, activePermits - 1)
  }

  function clearIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer)
      idleTimer = null
    }
  }

  function scheduleIdleShutdown() {
    clearIdleTimer()
    if (mode !== 'lazy' || shuttingDown || state !== 'READY' || inFlight > 0 || !child) return
    if (idleTimeoutMs <= 0) return
    idleTimer = setTimeout(() => {
      idleTimer = null
      if (state === 'READY' && inFlight === 0 && child) {
        void drainChild('idle')
      }
    }, idleTimeoutMs)
    idleTimer.unref?.()
  }

  async function terminateChildProcess(proc, reason) {
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return
    await new Promise((resolveExit) => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        clearTimeout(killTimer)
        proc.off('close', done)
        proc.off('exit', done)
        resolveExit()
      }
      proc.once('close', done)
      proc.once('exit', done)
      const killTimer = setTimeout(() => {
        try {
          proc.kill('SIGKILL')
        } catch {
          // Process already exited.
        }
        done()
      }, drainTimeoutMs)
      killTimer.unref?.()
      try {
        proc.kill('SIGTERM')
      } catch {
        done()
      }
    })
    logger.info?.(`Model inference child stopped (${reason})`)
  }

  async function drainChild(reason) {
    if (drainPromise) return drainPromise
    const proc = child
    if (!proc) {
      state = 'STOPPED'
      activeOrigin = null
      return
    }
    clearIdleTimer()
    stopFollowingReviews()
    state = 'DRAINING'
    const currentDrain = (async () => {
      try {
        await terminateChildProcess(proc, reason)
      } finally {
        if (child === proc) {
          child = null
          activeOrigin = null
          activeRelease = null
        }
        lastStoppedAt = new Date(now()).toISOString()
        if (state === 'DRAINING') state = 'STOPPED'
        drainPromise = null
      }
    })()
    drainPromise = currentDrain
    return currentDrain
  }

  async function waitForReadiness(origin, proc, deadlineMs, getStderr) {
    let lastStatus = null
    while (now() < deadlineMs) {
      if (shuttingDown) throw new Error('Supervisor shutting down during startup')
      if (proc.exitCode !== null || proc.signalCode !== null) {
        const detail = getStderr().trim()
        throw new Error(`Model inference exited before ready (code=${proc.exitCode}, signal=${proc.signalCode})${detail ? `: ${detail}` : ''}`)
      }
      const remainingMs = Math.max(50, deadlineMs - now())
      try {
        const res = await fetchImpl(new URL(readinessPath, origin), {
          method: 'GET',
          signal: AbortSignal.timeout(Math.min(1_000, remainingMs)),
        })
        lastStatus = res.status
        const body = await res.json().catch(() => null)
        if (res.status === 200) {
          return body
        }
      } catch {
        // Server still binding or loading checkpoints.
      }
      await new Promise((r) => setTimeout(r, Math.min(readinessPollIntervalMs, Math.max(10, deadlineMs - now()))))
    }
    throw new Error(`Model inference did not become ready within ${startupTimeoutMs}ms (last status=${lastStatus ?? 'unreachable'})`)
  }

  // Spawns the inference binary for `generation` and resolves once it is listening and ready.
  // The startup deadline starts here, after artifacts are staged, so a slow bucket sync cannot eat it.
  async function launchChild(generation, { label, onSpawn }) {
    const deadlineMs = now() + startupTimeoutMs
    let stderrTail = ''
    let stderrLine = ''
    const args = Array.isArray(binaryArgs)
      ? [...binaryArgs]
      : ['--host', bindHost, '--port', String(label === 'validate' ? 0 : bindPort)]
    const childEnv = buildChildEnv({
      env,
      generation,
      ortDylibPath,
      maxConcurrency,
      ortThreads,
      extraEnv: extraChildEnv,
    })

    const proc = spawnImpl(binaryPath, args, {
      env: childEnv,
      stdio: [generation?.reviewRoot ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    })
    onSpawn?.(proc)
    const prefix = `[rift-ml${label === 'validate' ? ' validate' : ''}]`

    // The validation child binds an ephemeral port next to the live child and reports it on stderr.
    let resolvedPort = bindPort > 0 && label !== 'validate' ? bindPort : null
    let resolvePortWaiter = null
    let rejectPortWaiter = null
    const portWaiter = resolvedPort
      ? Promise.resolve(resolvedPort)
      : new Promise((res, rej) => {
          resolvePortWaiter = res
          rejectPortWaiter = rej
        })

    const inspectOutput = (chunk) => {
      const text = String(chunk)
      stderrTail = (stderrTail + text).slice(-4096)
      if (!resolvedPort) {
        const match = LISTENING_URL_PATTERN.exec(stderrTail)
        if (match) {
          const parsedPort = Number(match[2])
          if (Number.isInteger(parsedPort) && parsedPort > 0) {
            resolvedPort = parsedPort
            resolvePortWaiter?.(parsedPort)
            resolvePortWaiter = null
            rejectPortWaiter = null
          }
        }
      }
    }
    // Child stderr stays visible for the child's whole life, not only during startup.
    const forwardStderr = (chunk) => {
      inspectOutput(chunk)
      const lines = (stderrLine + String(chunk)).split(/\r?\n/)
      stderrLine = lines.pop() ?? ''
      if (stderrLine.length > 8192) {
        lines.push(stderrLine)
        stderrLine = ''
      }
      for (const line of lines) if (line.trim()) logger.info?.(`${prefix} ${line}`)
    }

    if (!generation?.reviewRoot) proc.stdout?.on('data', inspectOutput)
    proc.stderr?.on('data', forwardStderr)

    let spawnError = null
    // `.on`, not `.once`: a second 'error' event without a listener would crash the web process.
    proc.on('error', (error) => {
      spawnError = error
      logger.warn?.(`${prefix} child process error: ${error instanceof Error ? error.message : String(error)}`)
      rejectPortWaiter?.(error)
      resolvePortWaiter = null
      rejectPortWaiter = null
    })

    proc.once('close', (code, signal) => {
      if (stderrLine.trim()) logger.info?.(`${prefix} ${stderrLine}`)
      stderrLine = ''
      rejectPortWaiter?.(new Error(`Model inference exited before listening (code=${code}, signal=${signal})${stderrTail.trim() ? `: ${stderrTail.trim()}` : ''}`))
      resolvePortWaiter = null
      rejectPortWaiter = null
    })

    try {
      if (spawnError) throw spawnError

      const portTimer = setTimeout(() => {
        rejectPortWaiter?.(new Error(`Model inference did not report a listening port within ${startupTimeoutMs}ms`))
      }, Math.max(50, deadlineMs - now()))
      portTimer.unref?.()

      let listeningPort
      try {
        listeningPort = await portWaiter
      } finally {
        clearTimeout(portTimer)
      }

      const origin = `http://${bindHost}:${listeningPort}`
      const readyPayload = await waitForReadiness(origin, proc, deadlineMs, () => stderrTail)
      if (generation?.reviewEnabled && readyPayload?.reviewGraphReady !== true) {
        throw new Error('Review requires the C2 branches graph')
      }
      return { proc, origin, readyPayload }
    } catch (error) {
      await terminateChildProcess(proc, label === 'validate' ? 'validation-startup-failure' : 'startup-failure')
      throw error
    }
  }

  // Release gate used by the artifact manager: boot the candidate on its own port and require the
  // ready probe plus draft and builds requests at its default patch to succeed.
  async function validateGeneration(generation) {
    if (shuttingDown) return { ok: false, reason: 'Supervisor shutting down' }
    let launched = null
    try {
      launched = await launchChild(generation, { label: 'validate' })
      const result = await validateCandidateRelease({
        origin: launched.origin,
        defaultPatch: generation.defaultPatch,
        timeoutMs: requestTimeoutMs,
        fetchImpl,
        readyBody: launched.readyPayload,
      })
      return { ok: result.ok, reason: result.reason, checks: result.checks }
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) }
    } finally {
      if (launched) await terminateChildProcess(launched.proc, 'validation-complete')
    }
  }

  async function spawnAndWait() {
    if (drainPromise) {
      await drainPromise
    }
    if (state === 'FAILED' && now() < cooldownUntil) {
      throw Object.assign(
        new Error(`Model inference is in startup cooldown: ${lastError ?? 'previous startup failed'}`),
        { status: 503, code: 'unavailable' },
      )
    }

    state = 'STARTING'
    lastError = null
    clearIdleTimer()

    let spawnedProc = null

    try {
      const generation = artifactManager.bucketEnabled
        ? (artifactManager.activeGeneration() ?? await artifactManager.sync())
        : artifactManager.activeGeneration()
      if (shuttingDown) throw new Error('Supervisor shutting down during startup')

      const launch = candidate => launchChild(candidate, {
        label: 'serve',
        onSpawn(proc) {
          spawnCount += 1
          spawnedProc = proc
          child = proc
          proc.once('close', (code, signal) => {
            if (child !== proc) return
            stopFollowingReviews()
            child = null
            activeOrigin = null
            activeRelease = null
            clearIdleTimer()
            lastStoppedAt = new Date(now()).toISOString()
            if (state === 'READY') {
              lastError = `Model inference exited unexpectedly (code=${code}, signal=${signal})`
              state = 'STOPPED'
              logger.warn?.(lastError)
            }
          })
        },
      })
      const launched = reviewRoot
        ? await launchReview({
            release: generation, launch, terminate: terminateChildProcess, fetchImpl,
            timeoutMs: reviewTimeoutMs, logger, cancelled: () => shuttingDown,
          })
        : await launch(generation)
      if (child !== spawnedProc || shuttingDown) {
        await terminateChildProcess(spawnedProc, 'aborted-startup')
        throw new Error('Model inference startup superseded')
      }

      activeOrigin = launched.origin
      activeRelease = generation?.release ?? 'local'
      lastReadyPayload = launched.readyPayload
      lastStartedAt = new Date(now()).toISOString()
      lastError = null
      cooldownUntil = 0
      state = 'READY'
      if (launched.activation) {
        activateReview(launched.activation.generation)
        reviewFollower = followReviews({
          release: generation, launched, logger, timeoutMs: reviewTimeoutMs, stageTimeoutMs: startupTimeoutMs,
          onLost() {
            if (child === launched.proc && state === 'READY') void drainChild('review-control-lost')
          },
          onActivated(activation) {
            if (child === launched.proc && state === 'READY') activateReview(activation.generation)
          },
        })
      }
      scheduleIdleShutdown()
      return launched.origin
    } catch (error) {
      const message = reviewRoot ? 'Review startup validation failed' : error instanceof Error ? error.message : String(error)
      if (reviewRoot) logger.warn?.(message + ': ' + error.message)
      lastError = message
      if (spawnedProc) {
        await terminateChildProcess(spawnedProc, 'startup-failure')
        if (child === spawnedProc) {
          child = null
          activeOrigin = null
          activeRelease = null
        }
      }
      state = 'FAILED'
      cooldownUntil = now() + failureCooldownMs
      throw Object.assign(new Error(message), { status: 503, code: 'unavailable' })
    }
  }

  async function ensureReady() {
    if (mode === 'external') return externalOrigin
    if (shuttingDown) {
      throw Object.assign(new Error('Model inference is shutting down.'), { status: 503, code: 'unavailable' })
    }
    if (state === 'READY' && activeOrigin && child && child.exitCode === null) {
      clearIdleTimer()
      return activeOrigin
    }
    if (startPromise) return startPromise
    const promise = spawnAndWait().finally(() => {
      if (startPromise === promise) startPromise = null
    })
    startPromise = promise
    return promise
  }

  function cachedHealthPayload() {
    const caps = artifactManager.capabilities()
    return {
      ok: state !== 'FAILED',
      mode,
      state,
      ready: mode === 'external' ? true : state === 'READY',
      activeRequests: inFlight,
      queuedRequests: waitQueue.length,
      spawnCount,
      idleTimeoutMs,
      release: activeRelease ?? caps.release,
      lastStartedAt,
      lastStoppedAt,
      lastError,
      capabilities: {
        defaultPatch: caps.defaultPatch,
        supportedPatches: caps.supportedPatches,
        reviewEnabled: caps.reviewEnabled,
        ...(reviewRoot ? { reviewGeneration } : {}),
      },
      ...(lastReadyPayload && typeof lastReadyPayload === 'object' ? { lastReady: lastReadyPayload } : {}),
    }
  }

  function capabilitiesPayload() {
    const caps = artifactManager.capabilities()
    return {
      ok: true,
      mode,
      defaultPatch: caps.defaultPatch,
      supportedPatches: caps.supportedPatches,
      reviewEnabled: caps.reviewEnabled,
      ...(reviewRoot ? { reviewGeneration } : {}),
      release: caps.release,
      runtimeVersion: caps.runtimeVersion,
    }
  }

  async function forwardRequest({ pathname, search = '', method, contentType, bodyBuffer, clientIp, signal }) {
    const caps = artifactManager.capabilities()
    const decision = classifyInferenceRoute(pathname, method, { reviewEnabled: caps.reviewEnabled })

    if (decision.action === 'capabilities') {
      return { status: 200, body: capabilitiesPayload() }
    }
    if (decision.action === 'reviewUpdate') return reviewUpdate(search, signal)

    if (decision.action === 'health') {
      if (mode === 'external') {
        try {
          const upstream = await fetchImpl(new URL(pathname + search, externalOrigin), {
            method,
            signal: AbortSignal.timeout(Math.min(5_000, requestTimeoutMs)),
            redirect: 'error',
          })
          return {
            status: upstream.status,
            rawBody: Buffer.from(await upstream.arrayBuffer()),
            contentType: upstream.headers.get('content-type') ?? 'application/json; charset=utf-8',
          }
        } catch {
          return { status: 503, body: { ok: false, error: { code: 'unavailable', message: 'Model inference unavailable.' } } }
        }
      }
      return { status: 200, body: cachedHealthPayload() }
    }

    if (decision.action === 'ready') {
      if (mode === 'external') {
        try {
          const upstream = await fetchImpl(new URL(pathname + search, externalOrigin), {
            method,
            signal: AbortSignal.timeout(Math.min(5_000, requestTimeoutMs)),
            redirect: 'error',
          })
          return {
            status: upstream.status,
            rawBody: Buffer.from(await upstream.arrayBuffer()),
            contentType: upstream.headers.get('content-type') ?? 'application/json; charset=utf-8',
          }
        } catch {
          return { status: 503, body: { ok: false, ready: false, state: 'UNREACHABLE' } }
        }
      }
      const isReady = state === 'READY' && Boolean(activeOrigin)
      return { status: isReady ? 200 : 503, body: cachedHealthPayload() }
    }

    if (decision.action === 'reject') {
      return {
        status: decision.status,
        body: { ok: false, error: { code: decision.code, message: decision.message } },
      }
    }

    if (decision.rateLimited) {
      const rate = proLimiter.check(clientIp)
      if (!rate.allowed) {
        return {
          status: 429,
          headers: { 'retry-after': String(rate.retryAfterSeconds) },
          body: { ok: false, error: { code: 'rate_limited', message: 'Too many draft grade requests. Please retry shortly.' } },
        }
      }
    }

    let release
    try {
      release = await acquirePermit()
    } catch (error) {
      return {
        status: error.status ?? 503,
        body: { ok: false, error: { code: error.code ?? 'unavailable', message: error.message } },
      }
    }

    inFlight += 1
    clearIdleTimer()
    try {
      const targetOrigin = await ensureReady()
      const upstream = await fetchImpl(new URL(pathname + search, targetOrigin), {
        method,
        headers: { 'content-type': contentType ?? 'application/json' },
        body: method === 'POST' ? bodyBuffer : undefined,
        signal: AbortSignal.timeout(requestTimeoutMs),
        redirect: 'error',
      })
      // The response can belong to a request admitted before an atomic swap.
      // Forward the worker's snapshot identity, never the latest pointer.
      const served = decision.route === 'coach_review' ? upstream.headers.get('x-rift-review-generation') : null
      if (reviewRoot && decision.route === 'coach_review' && upstream.ok && !isGeneration(served)) {
        await upstream.body?.cancel()
        throw new Error('Missing review generation')
      }
      return {
        status: upstream.status,
        ...(isGeneration(served) ? { headers: { 'x-rift-review-generation': served } } : {}),
        rawBody: Buffer.from(await upstream.arrayBuffer()),
        contentType: upstream.headers.get('content-type') ?? 'application/json; charset=utf-8',
      }
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
        ? error.code
        : 'unavailable'
      return {
        status: 503,
        body: { ok: false, error: { code, message: 'Model inference unavailable.' } },
      }
    } finally {
      inFlight = Math.max(0, inFlight - 1)
      release()
      if (inFlight === 0) {
        notifyIfIdle()
        scheduleIdleShutdown()
      }
    }
  }

  async function shutdown() {
    shuttingDown = true
    stopFollowingReviews()
    for (const notify of reviewWaiters) notify()
    clearIdleTimer()
    while (waitQueue.length > 0) {
      const entry = waitQueue.shift()
      entry.reject(Object.assign(new Error('Model inference is shutting down.'), { status: 503, code: 'unavailable' }))
    }
    // Let running requests finish before SIGTERM reaches the child.
    if (inFlight > 0 && !await waitForInFlight(shutdownDrainTimeoutMs)) {
      logger.warn?.(`Model inference shutdown drain exceeded ${shutdownDrainTimeoutMs}ms with ${inFlight} request(s) in flight`)
    }
    if (startPromise) {
      await startPromise.catch(() => {})
    }
    await drainChild('shutdown')
  }

  function status() {
    return {
      mode,
      state,
      activeOrigin,
      activeRelease,
      inFlight,
      queued: waitQueue.length,
      spawnCount,
      lastStartedAt,
      lastStoppedAt,
      lastError,
      cooldownUntil,
    }
  }

  return {
    mode,
    artifactManager,
    ensureReady,
    forwardRequest,
    cachedHealthPayload,
    capabilitiesPayload,
    drainChild,
    shutdown,
    status,
    validateGeneration,
    refreshReview: async () => { await reviewFollower?.refresh() },
  }
}
