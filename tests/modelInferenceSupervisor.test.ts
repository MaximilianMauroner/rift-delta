import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest, type ServerResponse, type IncomingHttpHeaders } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { createSessionToken, SESSION_COOKIE } from '../scripts/dps/auth/session.ts'
import {
  buildChildEnv,
  classifyInferenceRoute,
  createModelInferenceSupervisor,
  DEFAULT_STARTUP_TIMEOUT_MS,
} from '../scripts/model-inference-supervisor.mjs'
import { createModelArtifactManager, type ModelArtifactManager, type ModelGeneration } from '../scripts/model-artifacts.mjs'
import { createHash } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { coachClient } from '../src/domains/coach/client.ts'
import { emptyBoard } from '../src/domains/coach/draftPreview.ts'

async function writeFakeInferenceScript(dir: string, { readyDelayMs = 20, failStartup = false } = {}) {
  const scriptPath = join(dir, 'fake-ml-serve.mjs')
  await writeFile(scriptPath, `
import { createServer } from 'node:http'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
const args = process.argv.slice(2)
// A staged release may declare which patch its catalog covers; other patches get a Rust-style 422.
let coveredPatch = null
try { coveredPatch = readFileSync(join(process.env.RIFT_MODELS ?? '/nonexistent', 'covered-patch.txt'), 'utf8').trim() } catch {}
let host = '127.0.0.1'
let port = 0
for (let i = 0; i < args.length; i += 2) {
  if (args[i] === '--host') host = args[i + 1]
  if (args[i] === '--port') port = Number(args[i + 1])
}
if (${JSON.stringify(failStartup)}) {
  console.error('simulated startup failure')
  process.exit(1)
}
let ready = false
setTimeout(() => { ready = true }, ${readyDelayMs})
const server = createServer(async (req, res) => {
  if (req.url === '/api/models/ready') {
    res.writeHead(ready ? 200 : 503, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: ready, ready, pid: process.pid, reviewGraphReady: existsSync(join(process.env.RIFT_MODELS ?? '.', 'branches.onnx')) }))
    return
  }
  const chunks = []
  for await (const chunk of req) chunks.push(Buffer.from(chunk))
  const raw = Buffer.concat(chunks).toString('utf8')
  const parsed = raw ? JSON.parse(raw) : {}
  console.error('handled ' + req.url)
  if (coveredPatch && parsed.patch !== coveredPatch) {
    res.writeHead(422, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ detail: 'Unsupported patch ' + parsed.patch }))
    return
  }
  if (parsed.gate) await fetch(parsed.gate)
  if (parsed.delayMs) await new Promise((r) => setTimeout(r, parsed.delayMs))
  if (parsed.crashSelf) {
    res.destroy()
    process.kill(process.pid, 'SIGKILL')
    return
  }
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({
    ok: true,
    route: req.url,
    pid: process.pid,
    envKeys: Object.keys(process.env).sort(),
    body: parsed,
  }))
})
server.listen(port, host, () => {
  const addr = server.address()
  console.error(\`rift-ml-serve: listening on http://\${host}:\${addr.port}\`)
})
const shutdown = () => {
  server.close(() => process.exit(0))
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
`, 'utf8')
  return scriptPath
}

// The fake child calls back only after reading the full inference request.
// Hold its response until shutdown has started, or until the child is killed.
async function requestGate(t: TestContext) {
  let pending: ServerResponse | undefined
  const gate = createServer((_request, response) => { pending = response })
  await new Promise<void>((resolve) => gate.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    gate.close()
    gate.closeAllConnections()
  })
  const address = gate.address()
  assert.ok(address && typeof address !== 'string')
  return {
    body: JSON.stringify({ gate: `http://127.0.0.1:${address.port}/` }),
    entered: () => t.waitFor(() => assert.ok(pending), { timeout: 10_000 }),
    release: () => pending!.end(),
  }
}

function sendHttp(
  port: number,
  path: string,
  {
    method = 'GET',
    headers = {},
    body,
  }: { method?: string; headers?: IncomingHttpHeaders; body?: string } = {},
): Promise<{ statusCode: number; headers: IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ hostname: '127.0.0.1', port, path, method, headers }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
      res.on('end', () => resolve({
        statusCode: res.statusCode ?? 0,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }))
    })
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

async function startRailwayServer(env: Record<string, string>) {
  const child: ChildProcess = spawn(process.execPath, ['scripts/railway-server.mjs'], {
    env: { ...process.env, PORT: '0', HOST: '127.0.0.1', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  const port = await new Promise<number>((resolve, reject) => {
    let stderr = ''
    const onExit = (code: number | null) => reject(new Error(`railway-server exited early (${code}): ${stderr}`))
    child.once('exit', onExit)
    child.stderr?.on('data', (chunk) => { stderr += String(chunk) })
    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk)
      const match = /listening on [^:]+:(\d+)/.exec(stdout)
      if (match) {
        child.off('exit', onExit)
        resolve(Number(match[1]))
      }
    })
  })
  return {
    port,
    child,
    shuttingDown: () => stdout.includes('Railway server received SIGTERM, shutting down'),
    async close() {
      if (child.exitCode !== null) return
      const exitPromise = new Promise<void>((resolve) => child.once('exit', () => resolve()))
      child.kill('SIGTERM')
      await exitPromise
    },
  }
}

test('classifyInferenceRoute enforces exact allowlist, review disablement, and zero-wake status endpoints', () => {
  assert.deepEqual(classifyInferenceRoute('/api/models/health', 'GET'), { action: 'health' })
  assert.deepEqual(classifyInferenceRoute('/api/models/capabilities', 'GET'), { action: 'capabilities' })
  assert.deepEqual(classifyInferenceRoute('/api/models/ready', 'GET'), { action: 'ready' })
  assert.equal(classifyInferenceRoute('/api/models/unknown', 'GET').action, 'reject')
  assert.equal(classifyInferenceRoute('/api/coach/draft/recommend', 'GET').action, 'reject')
  assert.deepEqual(classifyInferenceRoute('/api/coach/draft/recommend', 'POST'), {
    action: 'proxy', route: 'coach_draft', rateLimited: false,
  })
  assert.deepEqual(classifyInferenceRoute('/api/pro/draft/grade', 'POST'), {
    action: 'proxy', route: 'pro_grade', rateLimited: true,
  })
  const disabledReview = classifyInferenceRoute('/api/coach/review/match', 'POST', { reviewEnabled: false })
  assert.equal(disabledReview.action, 'reject')
  if (disabledReview.action === 'reject') {
    assert.equal(disabledReview.status, 503)
    assert.equal(disabledReview.code, 'data_unavailable')
  }
  assert.deepEqual(classifyInferenceRoute('/api/coach/review/match', 'POST', { reviewEnabled: true }), {
    action: 'proxy', route: 'coach_review', rateLimited: false,
  })
})

test('buildChildEnv strips host PORT and secrets from inference child environment', () => {
  const childEnv = buildChildEnv({
    env: {
      PATH: '/usr/bin',
      PORT: '8080',
      HOST: '0.0.0.0',
      DPS_SESSION_SECRET: 'super-secret',
      AWS_SECRET_ACCESS_KEY: 'secret-key',
    },
    generation: {
      source: 'local',
      release: 'local',
      runtimeVersion: '1.0.0',
      modelsDir: '/tmp/models',
      kitCatalogDir: '/tmp/catalog',
      lakeDir: '/tmp/lake',
      defaultPatch: '16.24',
      supportedPatches: ['16.24'],
      reviewEnabled: false,
      stagedAt: null,
    },
    ortDylibPath: '/opt/rift-ml/lib/libonnxruntime.so',
    maxConcurrency: 2,
    ortThreads: 1,
  })
  assert.equal(childEnv.PORT, undefined)
  assert.equal(childEnv.HOST, undefined)
  assert.equal(childEnv.DPS_SESSION_SECRET, undefined)
  assert.equal(childEnv.AWS_SECRET_ACCESS_KEY, undefined)
  assert.equal(childEnv.RIFT_LAKE, undefined, 'RIFT_LAKE must not be passed when reviewEnabled is false')
  assert.equal(childEnv.RIFT_MODELS, '/tmp/models')
  assert.equal(childEnv.RIFT_KIT_CATALOG, '/tmp/catalog')
  assert.equal(childEnv.RIFT_ML_MAX_CONCURRENCY, '2')
  assert.equal(childEnv.RIFT_ML_ORT_THREADS, '1')
  assert.equal(childEnv.ORT_DYLIB_PATH, '/opt/rift-ml/lib/libonnxruntime.so')
})

test('lazy supervisor enforces single-flight startup across 20 concurrent cold requests, idle SIGTERM shutdown, restart, crash recovery, and rate limits', async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), 'rift-ml-sup-'))
  t.after(() => rm(tempDir, { recursive: true, force: true }))
  const scriptPath = await writeFakeInferenceScript(tempDir, { readyDelayMs: 40 })

  const supervisor = createModelInferenceSupervisor({
    mode: 'lazy',
    binaryPath: process.execPath,
    binaryArgs: [scriptPath, '--host', '127.0.0.1', '--port', '0'],
    env: {
      PATH: process.env.PATH,
      PORT: '9999',
      DPS_SESSION_SECRET: 'should-not-leak',
      RIFT_MODELS: join(tempDir, 'models'),
      MODEL_DEFAULT_PATCH: '16.24',
    },
    idleTimeoutMs: 250,
    startupTimeoutMs: 5_000,
    drainTimeoutMs: 2_000,
    failureCooldownMs: 200,
    maxConcurrency: 4,
    maxQueueSize: 32,
    proRateLimitPerMinute: 2,
    logger: { info: () => {}, warn: () => {} },
  })
  t.after(() => supervisor.shutdown())

  // Health, capabilities, unknown routes, and disabled review must NOT wake the child.
  const health0 = await supervisor.forwardRequest({ pathname: '/api/models/health', method: 'GET' })
  assert.equal(health0.status, 200)
  assert.equal((health0.body as Record<string, unknown>).state, 'STOPPED')
  const caps = await supervisor.forwardRequest({ pathname: '/api/models/capabilities', method: 'GET' })
  assert.equal(caps.status, 200)
  assert.equal((caps.body as Record<string, unknown>).defaultPatch, '16.24')
  const reviewDisabled = await supervisor.forwardRequest({
    pathname: '/api/coach/review/match',
    method: 'POST',
    bodyBuffer: Buffer.from('{"matchId":"KR_1"}'),
  })
  assert.equal(reviewDisabled.status, 503)
  assert.equal((reviewDisabled.body as { error: { code: string } }).error.code, 'data_unavailable')
  const unknown = await supervisor.forwardRequest({ pathname: '/api/models/does-not-exist', method: 'GET' })
  assert.equal(unknown.status, 404)
  assert.equal(supervisor.status().spawnCount, 0)

  // 20 simultaneous cold requests must spawn exactly 1 child process.
  const coldResponses = await Promise.all(Array.from({ length: 20 }, (_, i) => supervisor.forwardRequest({
    pathname: '/api/coach/draft/recommend',
    method: 'POST',
    bodyBuffer: Buffer.from(JSON.stringify({ idx: i })),
  })))
  assert.equal(supervisor.status().spawnCount, 1)
  assert.equal(supervisor.status().state, 'READY')
  const pids = new Set<number>()
  for (const res of coldResponses) {
    assert.equal(res.status, 200)
    const parsed = JSON.parse(res.rawBody!.toString('utf8'))
    pids.add(parsed.pid)
    assert.ok(!parsed.envKeys.includes('PORT'), 'Child must not inherit web PORT')
    assert.ok(!parsed.envKeys.includes('DPS_SESSION_SECRET'), 'Child must not inherit DPS_SESSION_SECRET')
  }
  assert.equal(pids.size, 1, 'All 20 concurrent cold requests must hit the same single child')
  const firstPid = [...pids][0]

  // Public /api/pro/draft/grade rate limit returns 429 on 3rd request from same IP.
  const pro1 = await supervisor.forwardRequest({
    pathname: '/api/pro/draft/grade', method: 'POST', bodyBuffer: Buffer.from('{}'), clientIp: '203.0.113.10',
  })
  const pro2 = await supervisor.forwardRequest({
    pathname: '/api/pro/draft/grade', method: 'POST', bodyBuffer: Buffer.from('{}'), clientIp: '203.0.113.10',
  })
  const pro3 = await supervisor.forwardRequest({
    pathname: '/api/pro/draft/grade', method: 'POST', bodyBuffer: Buffer.from('{}'), clientIp: '203.0.113.10',
  })
  assert.equal(pro1.status, 200)
  assert.equal(pro2.status, 200)
  assert.equal(pro3.status, 429)
  assert.ok(Number(pro3.headers?.['retry-after']) >= 1)

  await t.waitFor(() => assert.equal(supervisor.status().state, 'STOPPED'), { timeout: 10_000 })
  assert.ok(supervisor.status().lastStoppedAt)

  // Next eligible request cleanly restarts a fresh child process.
  const restarted = await supervisor.forwardRequest({
    pathname: '/api/coach/builds/evaluate',
    method: 'POST',
    bodyBuffer: Buffer.from('{"patch":"16.24"}'),
  })
  assert.equal(restarted.status, 200)
  assert.equal(supervisor.status().spawnCount, 2)
  const secondPid = JSON.parse(restarted.rawBody!.toString('utf8')).pid
  assert.notEqual(secondPid, firstPid)

  // Deliberate child crash returns temporary 503 without crashing parent, then recovers on next request.
  const crashed = await supervisor.forwardRequest({
    pathname: '/api/coach/profile/analyze',
    method: 'POST',
    bodyBuffer: Buffer.from('{"crashSelf":true}'),
  })
  assert.equal(crashed.status, 503)
  await t.waitFor(() => assert.equal(supervisor.status().state, 'STOPPED'), { timeout: 10_000 })

  const recovered = await supervisor.forwardRequest({
    pathname: '/api/coach/draft/recommend',
    method: 'POST',
    bodyBuffer: Buffer.from('{"recovered":true}'),
  })
  assert.equal(recovered.status, 200)
  assert.equal(supervisor.status().spawnCount, 3)
})

test('lazy supervisor enforces startup failure cooldown and bounded queue backpressure', async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), 'rift-ml-fail-'))
  t.after(() => rm(tempDir, { recursive: true, force: true }))
  const failScript = await writeFakeInferenceScript(tempDir, { failStartup: true })

  let clock = 1_000
  const failing = createModelInferenceSupervisor({
    mode: 'lazy',
    binaryPath: process.execPath,
    binaryArgs: [failScript, '--host', '127.0.0.1', '--port', '0'],
    failureCooldownMs: 5_000,
    startupTimeoutMs: 2_000,
    now: () => clock,
    logger: { info: () => {}, warn: () => {} },
  })
  t.after(() => failing.shutdown())

  const r1 = await failing.forwardRequest({ pathname: '/api/coach/draft/recommend', method: 'POST', bodyBuffer: Buffer.from('{}') })
  assert.equal(r1.status, 503)
  assert.equal(failing.status().state, 'FAILED')
  assert.equal(failing.status().spawnCount, 1)

  // During cooldown, second request fails fast without spawning another child.
  clock += 1_000
  const r2 = await failing.forwardRequest({ pathname: '/api/coach/draft/recommend', method: 'POST', bodyBuffer: Buffer.from('{}') })
  assert.equal(r2.status, 503)
  assert.equal(failing.status().spawnCount, 1)

  // Queue overflow returns 503 overloaded immediately.
  const slowScript = await writeFakeInferenceScript(tempDir, { readyDelayMs: 10 })
  const bounded = createModelInferenceSupervisor({
    mode: 'lazy',
    binaryPath: process.execPath,
    binaryArgs: [slowScript, '--host', '127.0.0.1', '--port', '0'],
    maxConcurrency: 1,
    maxQueueSize: 1,
    idleTimeoutMs: 60_000,
    logger: { info: () => {}, warn: () => {} },
  })
  t.after(() => bounded.shutdown())

  const p1 = bounded.forwardRequest({ pathname: '/api/coach/draft/recommend', method: 'POST', bodyBuffer: Buffer.from('{"delayMs":150}') })
  const p2 = bounded.forwardRequest({ pathname: '/api/coach/draft/recommend', method: 'POST', bodyBuffer: Buffer.from('{"delayMs":150}') })
  const p3 = bounded.forwardRequest({ pathname: '/api/coach/draft/recommend', method: 'POST', bodyBuffer: Buffer.from('{"delayMs":150}') })
  const [res1, res2, res3] = await Promise.all([p1, p2, p3])
  assert.equal(res1.status, 200)
  assert.equal(res2.status, 200)
  assert.equal(res3.status, 503)
  assert.equal((res3.body as { error: { code: string } }).error.code, 'overloaded')
})

test('railway-server integrates lazy ML supervisor with auth, zero-wake health/capabilities, review 503, and crash isolation', async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), 'rift-railway-ml-'))
  t.after(() => rm(tempDir, { recursive: true, force: true }))
  const distDir = join(tempDir, 'dist')
  const dataDir = join(tempDir, 'data')
  await mkdir(distDir, { recursive: true })
  await mkdir(dataDir, { recursive: true })
  await writeFile(join(distDir, 'index.html'), '<!doctype html><div id="root">ok</div>\n')
  const fakeBin = join(tempDir, 'fake-rift-ml-serve')
  const scriptPath = await writeFakeInferenceScript(tempDir, { readyDelayMs: 20 })
  await writeFile(fakeBin, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, { mode: 0o755 })

  const secret = 'test-session-secret-for-lazy-ml-supervisor'
  const originalSecret = process.env.PROTOTYPE_SESSION_SECRET
  process.env.PROTOTYPE_SESSION_SECRET = secret
  t.after(() => {
    if (originalSecret === undefined) delete process.env.PROTOTYPE_SESSION_SECRET
    else process.env.PROTOTYPE_SESSION_SECRET = originalSecret
  })
  const token = await createSessionToken()
  const cookie = `${SESSION_COOKIE}=${token}`

  const server = await startRailwayServer({
    RAILWAY_DIST_DIR: distDir,
    RANKING_PUBLIC_DATA_DIR: dataDir,
    PROTOTYPE_SESSION_SECRET: secret,
    MODEL_INFERENCE_MODE: 'lazy',
    MODEL_INFERENCE_BINARY: fakeBin,
    MODEL_DEFAULT_PATCH: '16.25',
    MODEL_SUPPORTED_PATCHES: '16.24,16.25',
    MODEL_IDLE_TIMEOUT_MS: '5000',
    MODEL_PRO_RATE_LIMIT_PER_MINUTE: '2',
  })
  t.after(() => server.close())

  // 1. Live, health, capabilities, unauthenticated Coach, and disabled review must NOT spawn ML.
  assert.equal((await sendHttp(server.port, '/api/live')).statusCode, 200)
  const healthBefore = await sendHttp(server.port, '/api/models/health')
  assert.equal(healthBefore.statusCode, 200)
  assert.equal(JSON.parse(healthBefore.body).state, 'STOPPED')
  assert.equal(JSON.parse(healthBefore.body).spawnCount, 0)

  const caps = await sendHttp(server.port, '/api/models/capabilities')
  assert.equal(caps.statusCode, 200)
  assert.equal(JSON.parse(caps.body).defaultPatch, '16.25')
  assert.equal(JSON.parse(caps.body).reviewEnabled, false)

  const unauth = await sendHttp(server.port, '/api/coach/draft/recommend', { method: 'POST', body: '{}' })
  assert.equal(unauth.statusCode, 401)

  const disabledReview = await sendHttp(server.port, '/api/coach/review/match', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: '{"matchId":"KR_1"}',
  })
  assert.equal(disabledReview.statusCode, 503)
  assert.equal(JSON.parse(disabledReview.body).error.code, 'data_unavailable')
  assert.equal(JSON.parse((await sendHttp(server.port, '/api/models/health')).body).spawnCount, 0)

  // Anonymous draft grading is refused before it can wake inference, with or without a forged cookie.
  for (const headers of [{ 'content-type': 'application/json' }, { 'content-type': 'application/json', cookie: `${SESSION_COOKIE}=forged` }]) {
    const anonymousGrade = await sendHttp(server.port, '/api/pro/draft/grade', { method: 'POST', headers, body: '{}' })
    assert.equal(anonymousGrade.statusCode, 401)
    assert.equal(JSON.parse(anonymousGrade.body).error.code, 'unauthorized')
  }
  assert.equal(JSON.parse((await sendHttp(server.port, '/api/models/health')).body).spawnCount, 0)

  // 2. Authenticated Coach request wakes ML once and succeeds.
  const draft = await sendHttp(server.port, '/api/coach/draft/recommend', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: '{"patch":"16.25"}',
  })
  assert.equal(draft.statusCode, 200)
  assert.equal(JSON.parse(draft.body).route, '/api/coach/draft/recommend')
  assert.equal(JSON.parse((await sendHttp(server.port, '/api/models/health')).body).spawnCount, 1)

  // Rotating a spoofed X-Forwarded-For prefix does not escape the per-client draft-grade limit (2/min).
  const gradeStatuses = []
  for (const spoof of ['1.1.1.1', '2.2.2.2', '3.3.3.3']) {
    const grade = await sendHttp(server.port, '/api/pro/draft/grade', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', 'x-forwarded-for': `${spoof}, 198.51.100.7` },
      body: '{}',
    })
    gradeStatuses.push(grade.statusCode)
  }
  assert.deepEqual(gradeStatuses, [200, 200, 429])
  // A different real client (rightmost, proxy-appended entry) has its own budget.
  const otherClient = await sendHttp(server.port, '/api/pro/draft/grade', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.7, 198.51.100.8' },
    body: '{}',
  })
  assert.equal(otherClient.statusCode, 200)

  // 3. Crashing the ML child leaves /api/live healthy (200) and server recovers on next request.
  const crashRes = await sendHttp(server.port, '/api/coach/builds/evaluate', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: '{"crashSelf":true}',
  })
  assert.equal(crashRes.statusCode, 503)
  assert.equal((await sendHttp(server.port, '/api/live')).statusCode, 200)

  await t.waitFor(async () => {
    const health = await sendHttp(server.port, '/api/models/health')
    assert.equal(JSON.parse(health.body).state, 'STOPPED')
  }, { timeout: 10_000 })
  const afterCrash = await sendHttp(server.port, '/api/coach/builds/evaluate', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: '{"patch":"16.25"}',
  })
  assert.equal(afterCrash.statusCode, 200)
  assert.equal(JSON.parse((await sendHttp(server.port, '/api/models/health')).body).spawnCount, 2)
})

test('coachClient reads /api/models/capabilities to resolve defaultPatch and preserves data_unavailable code on 503', async () => {
  const seen: Array<{ url: string; body?: Record<string, unknown> }> = []
  const client = coachClient(async (url, init) => {
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
    seen.push({ url, body })
    if (url === '/api/models/capabilities') {
      return Response.json({
        ok: true,
        mode: 'lazy',
        defaultPatch: '16.25',
        supportedPatches: ['16.24', '16.25'],
        reviewEnabled: false,
        release: 'release-002',
      })
    }
    if (url === '/api/coach/review/match') {
      return new Response(JSON.stringify({
        ok: false,
        error: { code: 'data_unavailable', message: 'Match review data is unavailable.' },
      }), { status: 503, headers: { 'content-type': 'application/json' } })
    }
    return new Response(null, { status: 503 })
  })

  const caps = await client.capabilities()
  assert.equal(caps.defaultPatch, '16.25')
  assert.equal(caps.reviewEnabled, false)

  await client.recommend(emptyBoard())
  assert.equal(seen[1]?.url, '/api/coach/draft/recommend')
  assert.equal(seen[1]?.body?.patch, '16.25')

  const review = await client.review({ lookup: 'DEMO_01' })
  assert.equal(review.source, 'Local preview')
  assert.equal(review.unavailableCode, 'data_unavailable')
})

function staticArtifactManager(generation: ModelGeneration | null, { syncDelayMs = 0 } = {}): ModelArtifactManager & { syncCalls: number } {
  let active: ModelGeneration | null = null
  const manager = {
    bucketEnabled: true,
    stagingRoot: '/unused',
    syncCalls: 0,
    async sync() {
      manager.syncCalls += 1
      await new Promise((r) => setTimeout(r, syncDelayMs))
      active = generation
      return active
    },
    rollback: () => null,
    activeGeneration: () => active,
    previousGeneration: () => null,
    capabilities: () => ({
      defaultPatch: generation?.defaultPatch ?? '16.24', supportedPatches: generation?.supportedPatches ?? ['16.24'],
      reviewEnabled: false, release: generation?.release ?? 'local', runtimeVersion: 'test', source: 'bucket' as const,
      staged: Boolean(active), lastCheckedAt: null, lastError: null,
    }),
  }
  return manager
}

function fakeGeneration(release: string, modelsDir: string | null = null): ModelGeneration {
  return {
    source: 'bucket', release, runtimeVersion: 'test', modelsDir, kitCatalogDir: null, lakeDir: null,
    defaultPatch: '16.25', supportedPatches: ['16.25'], reviewEnabled: false, stagedAt: null,
  }
}

function captureLogger() {
  const info: string[] = []
  const warn: string[] = []
  return { info, warn, logger: { info: (line: string) => { info.push(line) }, warn: (line: string) => { warn.push(line) } } }
}

test('cold start deadline begins after artifact sync, and the default allows a 30s model load', async (t) => {
  assert.equal(DEFAULT_STARTUP_TIMEOUT_MS, 30_000)
  const tempDir = await mkdtemp(join(tmpdir(), 'rift-ml-deadline-'))
  t.after(() => rm(tempDir, { recursive: true, force: true }))
  const scriptPath = await writeFakeInferenceScript(tempDir, { readyDelayMs: 20 })
  const artifactManager = staticArtifactManager(fakeGeneration('release-slow-sync'), { syncDelayMs: 8_500 })
  const supervisor = createModelInferenceSupervisor({
    mode: 'lazy',
    binaryPath: process.execPath,
    binaryArgs: [scriptPath, '--host', '127.0.0.1', '--port', '0'],
    artifactManager,
    // Shorter than the sync: a deadline started before sync would expire before the child spawns.
    startupTimeoutMs: 8_000,
    idleTimeoutMs: 60_000,
    logger: captureLogger().logger,
  })
  t.after(() => supervisor.shutdown())
  const response = await supervisor.forwardRequest({ pathname: '/api/coach/draft/recommend', method: 'POST', bodyBuffer: Buffer.from('{}') })
  assert.equal(response.status, 200, JSON.stringify(response.body))
  assert.equal(artifactManager.syncCalls, 1)
  assert.equal(supervisor.status().state, 'READY')
  assert.equal(supervisor.status().activeRelease, 'release-slow-sync')
})

test('child stderr keeps reaching the supervisor log after startup', async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), 'rift-ml-stderr-'))
  t.after(() => rm(tempDir, { recursive: true, force: true }))
  const scriptPath = await writeFakeInferenceScript(tempDir, { readyDelayMs: 10 })
  const capture = captureLogger()
  const supervisor = createModelInferenceSupervisor({
    mode: 'lazy',
    binaryPath: process.execPath,
    binaryArgs: [scriptPath, '--host', '127.0.0.1', '--port', '0'],
    idleTimeoutMs: 60_000,
    logger: capture.logger,
  })
  t.after(() => supervisor.shutdown())
  for (const route of ['/api/coach/draft/recommend', '/api/coach/builds/evaluate']) {
    assert.equal((await supervisor.forwardRequest({ pathname: route, method: 'POST', bodyBuffer: Buffer.from('{}') })).status, 200)
  }
  await t.waitFor(() => assert.ok(capture.info.includes('[rift-ml] handled /api/coach/builds/evaluate')), { timeout: 10_000 })
  assert.ok(capture.info.some((line) => /^\[rift-ml\] rift-ml-serve: listening on http:\/\/127\.0\.0\.1:\d+$/.test(line)), capture.info.join('\n'))
  assert.ok(capture.info.includes('[rift-ml] handled /api/coach/draft/recommend'), capture.info.join('\n'))
})

test('repeated child error events are logged instead of crashing the web process', async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), 'rift-ml-error-'))
  t.after(() => rm(tempDir, { recursive: true, force: true }))
  const scriptPath = await writeFakeInferenceScript(tempDir, { readyDelayMs: 10 })
  const capture = captureLogger()
  let spawned: ChildProcess | undefined
  const supervisor = createModelInferenceSupervisor({
    mode: 'lazy',
    binaryPath: process.execPath,
    binaryArgs: [scriptPath, '--host', '127.0.0.1', '--port', '0'],
    idleTimeoutMs: 60_000,
    spawnImpl: (command, args, options) => {
      spawned = spawn(command, args, options)
      return spawned
    },
    logger: capture.logger,
  })
  t.after(() => supervisor.shutdown())
  assert.equal((await supervisor.forwardRequest({ pathname: '/api/coach/draft/recommend', method: 'POST', bodyBuffer: Buffer.from('{}') })).status, 200)
  assert.ok(spawned)
  // With a once() listener the second emit has no handler and throws ERR_UNHANDLED_ERROR.
  assert.doesNotThrow(() => {
    spawned!.emit('error', new Error('kill EPERM (first)'))
    spawned!.emit('error', new Error('kill EPERM (second)'))
  })
  assert.equal(capture.warn.filter((line) => line.includes('child process error')).length, 2)
  assert.equal((await supervisor.forwardRequest({ pathname: '/api/coach/builds/evaluate', method: 'POST', bodyBuffer: Buffer.from('{}') })).status, 200)
})

test('shutdown waits for in-flight inference before it stops the child', async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), 'rift-ml-drain-'))
  t.after(() => rm(tempDir, { recursive: true, force: true }))
  const scriptPath = await writeFakeInferenceScript(tempDir, { readyDelayMs: 10 })
  const supervisor = createModelInferenceSupervisor({
    mode: 'lazy',
    binaryPath: process.execPath,
    binaryArgs: [scriptPath, '--host', '127.0.0.1', '--port', '0'],
    idleTimeoutMs: 60_000,
    requestTimeoutMs: 5_000,
    logger: captureLogger().logger,
  })
  // Warm the child so the slow request below is purely in flight, not starting.
  assert.equal((await supervisor.forwardRequest({ pathname: '/api/coach/draft/recommend', method: 'POST', bodyBuffer: Buffer.from('{}') })).status, 200)
  const events: string[] = []
  const gate = await requestGate(t)
  const slow = supervisor.forwardRequest({
    pathname: '/api/coach/draft/recommend', method: 'POST', bodyBuffer: Buffer.from(gate.body),
  }).then((result) => {
    events.push('response')
    return result
  })
  await gate.entered()
  assert.equal(supervisor.status().inFlight, 1)
  const shutdown = supervisor.shutdown().then(() => events.push('shutdown'))
  gate.release()
  await shutdown
  const result = await slow
  assert.equal(result.status, 200, 'The in-flight request must finish before SIGTERM reaches the child')
  assert.deepEqual(events, ['response', 'shutdown'])
  assert.equal(supervisor.status().state, 'STOPPED')
  // New work is refused once shutdown has begun.
  assert.equal((await supervisor.forwardRequest({ pathname: '/api/coach/draft/recommend', method: 'POST', bodyBuffer: Buffer.from('{}') })).status, 503)
})

test('shutdown drain is bounded when an in-flight request outlives it', async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), 'rift-ml-drain-bound-'))
  t.after(() => rm(tempDir, { recursive: true, force: true }))
  const scriptPath = await writeFakeInferenceScript(tempDir, { readyDelayMs: 10 })
  const capture = captureLogger()
  const supervisor = createModelInferenceSupervisor({
    mode: 'lazy',
    binaryPath: process.execPath,
    binaryArgs: [scriptPath, '--host', '127.0.0.1', '--port', '0'],
    idleTimeoutMs: 60_000,
    shutdownDrainTimeoutMs: 150,
    // The fake child holds SIGTERM until its open request ends, so SIGKILL follows after this.
    drainTimeoutMs: 200,
    logger: capture.logger,
  })
  assert.equal((await supervisor.forwardRequest({ pathname: '/api/coach/draft/recommend', method: 'POST', bodyBuffer: Buffer.from('{}') })).status, 200)
  const gate = await requestGate(t)
  const slow = supervisor.forwardRequest({ pathname: '/api/coach/draft/recommend', method: 'POST', bodyBuffer: Buffer.from(gate.body) })
  await gate.entered()
  const started = Date.now()
  await supervisor.shutdown()
  assert.ok(Date.now() - started < 3_000, 'shutdown must not wait for the whole request')
  assert.equal((await slow).status, 503)
  assert.ok(capture.warn.some((line) => /drain exceeded 150ms with 1 request/.test(line)), capture.warn.join('\n'))
})

test('a candidate release whose default patch returns 422 never replaces the active release', async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), 'rift-ml-validate-'))
  t.after(() => rm(tempDir, { recursive: true, force: true }))
  const scriptPath = await writeFakeInferenceScript(tempDir, { readyDelayMs: 10 })
  const capture = captureLogger()
  const supervisor = createModelInferenceSupervisor({
    mode: 'lazy',
    binaryPath: process.execPath,
    binaryArgs: [scriptPath, '--host', '127.0.0.1', '--port', '0'],
    idleTimeoutMs: 60_000,
    logger: capture.logger,
  })
  t.after(() => supervisor.shutdown())

  const sha = (content: string) => createHash('sha256').update(content).digest('hex')
  const objects = new Map<string, string>()
  const publish = (release: string, defaultPatch: string, coveredPatch: string) => {
    const covered = `${coveredPatch}\n`
    const key = `checkpoints/${release}/covered-patch.txt`
    objects.set(key, covered)
    objects.set(`releases/${release}.json`, JSON.stringify({
      release, runtimeVersion: '1.0.0', checkpointDigest: sha(covered), catalogDigest: sha(covered),
      supportedPatches: [defaultPatch], defaultPatch, review: { enabled: false },
      files: [{ path: 'models/covered-patch.txt', key, sha256: sha(covered), bytes: Buffer.byteLength(covered) }],
    }))
    objects.set('active.json', JSON.stringify({ release }))
  }
  const stagingRoot = join(tempDir, 'staging-root')
  const manager = createModelArtifactManager({
    env: {},
    stagingRoot,
    objectReader: {
      async readJson(key) {
        const value = objects.get(key)
        if (value === undefined) throw new Error(`Missing object: ${key}`)
        return JSON.parse(value)
      },
      async readStream(key) {
        const value = objects.get(key)
        if (value === undefined) throw new Error(`Missing object: ${key}`)
        return Buffer.from(value)
      },
    },
    validateCandidate: (generation) => supervisor.validateGeneration(generation),
    logger: capture.logger,
  })

  publish('release-001', '16.24', '16.24')
  assert.equal((await manager.sync())?.release, 'release-001')

  // The catalog covers 16.24 only, but the manifest advertises 16.25: ready is 200, draft is 422.
  publish('release-002', '16.25', '16.24')
  const kept = await manager.sync()
  assert.equal(kept?.release, 'release-001', 'A 422 candidate must not go live')
  assert.equal(manager.capabilities().defaultPatch, '16.24')
  assert.match(manager.capabilities().lastError ?? '', /release-002 failed validation: Patch 16\.25 validation failed at \/api\/coach\/draft\/recommend \(HTTP 422\)/)
  assert.deepEqual((await readdir(join(stagingRoot, 'releases'))).sort(), ['release-001'], 'The rejected release is not left on disk')
  assert.ok(capture.info.some((line) => line.startsWith('[rift-ml validate] ')), 'validation child output is logged with its own prefix')
})

test('railway-server drains an open inference response on SIGTERM before it exits', async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), 'rift-railway-drain-'))
  t.after(() => rm(tempDir, { recursive: true, force: true }))
  const distDir = join(tempDir, 'dist')
  const dataDir = join(tempDir, 'data')
  await mkdir(distDir, { recursive: true })
  await mkdir(dataDir, { recursive: true })
  await writeFile(join(distDir, 'index.html'), '<!doctype html><div id="root">ok</div>\n')
  const fakeBin = join(tempDir, 'fake-rift-ml-serve')
  const scriptPath = await writeFakeInferenceScript(tempDir, { readyDelayMs: 10 })
  await writeFile(fakeBin, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, { mode: 0o755 })
  const secret = 'test-session-secret-for-railway-drain'
  const originalSecret = process.env.PROTOTYPE_SESSION_SECRET
  process.env.PROTOTYPE_SESSION_SECRET = secret
  t.after(() => {
    if (originalSecret === undefined) delete process.env.PROTOTYPE_SESSION_SECRET
    else process.env.PROTOTYPE_SESSION_SECRET = originalSecret
  })
  const cookie = `${SESSION_COOKIE}=${await createSessionToken()}`
  const server = await startRailwayServer({
    RAILWAY_DIST_DIR: distDir,
    RANKING_PUBLIC_DATA_DIR: dataDir,
    PROTOTYPE_SESSION_SECRET: secret,
    MODEL_INFERENCE_MODE: 'lazy',
    MODEL_INFERENCE_BINARY: fakeBin,
    MODEL_IDLE_TIMEOUT_MS: '60000',
    // The fake child holds SIGTERM while the supervisor's keep-alive socket is open; bound its SIGKILL fallback.
    MODEL_DRAIN_TIMEOUT_MS: '500',
  })
  t.after(() => server.close())
  const headers = { cookie, 'content-type': 'application/json' }
  // Warm the child so the drained request is purely in flight.
  assert.equal((await sendHttp(server.port, '/api/coach/draft/recommend', { method: 'POST', headers, body: '{}' })).statusCode, 200)

  const exited = new Promise<number | null>((resolve) => server.child.once('exit', (code) => resolve(code)))
  const gate = await requestGate(t)
  const slow = sendHttp(server.port, '/api/coach/draft/recommend', { method: 'POST', headers, body: gate.body })
  await gate.entered()
  server.child.kill('SIGTERM')
  await t.waitFor(() => assert.ok(server.shuttingDown()), { timeout: 10_000 })
  gate.release()
  const response = await slow
  const respondedAt = Date.now()
  assert.equal(response.statusCode, 200, 'SIGTERM must not cut an open response short')
  assert.deepEqual(JSON.parse(response.body).body, JSON.parse(gate.body))
  assert.equal(await exited, 0)
  // An idle keep-alive socket must not hold the exit for the 5s keep-alive timeout.
  assert.ok(Date.now() - respondedAt < 2_500, `exited ${Date.now() - respondedAt}ms after the response`)
})


test('review activation requires the loaded C2 branches graph', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rift-ml-review-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const script = await writeFakeInferenceScript(dir)
  const supervisor = createModelInferenceSupervisor({
    mode: 'lazy',
    binaryPath: process.execPath,
    binaryArgs: [script, '--host', '127.0.0.1', '--port', '0'],
    logger: captureLogger().logger,
  })
  t.after(() => supervisor.shutdown())
  const candidate = { ...fakeGeneration('review'), modelsDir: dir, lakeDir: dir, reviewEnabled: true }
  assert.equal((await supervisor.validateGeneration({ ...candidate, reviewEnabled: false })).ok, true)
  const incomplete = await supervisor.validateGeneration(candidate)
  assert.equal(incomplete.ok, false)
  assert.match(incomplete.reason ?? '', /branches/)
  await writeFile(join(dir, 'branches.onnx'), 'fixture')
  assert.equal((await supervisor.validateGeneration(candidate)).ok, true)
})
