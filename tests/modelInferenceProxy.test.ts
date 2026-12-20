import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { createServer as createVite } from 'vite'

test('Railway authenticates private routes before proxying or reading artifacts', { timeout: 30_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'rift-inference-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const routes = ['champions/detail.json', 'game-state/scaling.json', 'champions/setup/regions.json', 'pro/summary.json']
  for (const route of routes) {
    await mkdir(join(root, route, '..'), { recursive: true })
    await writeFile(join(root, route), JSON.stringify({ route }))
  }
  const requests: string[] = []
  const backend = createServer(async (req, res) => {
    requests.push(req.url ?? '')
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    res.writeHead(req.url?.includes('invalid') ? 400 : 200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ url: req.url, body: Buffer.concat(chunks).toString(), method: req.method,
      cookie: req.headers.cookie, auth: req.headers.authorization }))
  })
  backend.listen(0, '127.0.0.1')
  await once(backend, 'listening')
  t.after(() => { if (backend.listening) backend.close() })
  const origin = 'http://127.0.0.1:' + (backend.address() as AddressInfo).port
  const child = spawn(process.execPath, ['--import', 'tsx', 'scripts/railway-server.mjs'], {
    env: { ...process.env, HOST: '127.0.0.1', PORT: '0', MODEL_ARTIFACTS_DIR: root,
      MODEL_INFERENCE_ORIGIN: origin, PROTOTYPE_SESSION_SECRET: 'test-secret', PROTOTYPE_ACCESS_PASSWORD: 'fixture' },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill()
      await once(child, 'exit')
    }
  })
  const lines = createInterface({ input: child.stdout })
  const [line] = await once(lines, 'line')
  const base = 'http://' + line.split('listening on ')[1]
  const post = { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"password":"fixture"}' }
  const coach = '/api/coach/draft/recommend'
  for (const path of [coach, '/api/champion-setup/regions.json', '/data/champions/detail.json', '/data/game-state/scaling.json']) {
    assert.equal((await fetch(base + path, { headers: { cookie: 'rift_delta_session=forged' } })).status, 401)
  }
  assert.equal((await fetch(base + coach, post)).status, 401)
  // Anonymous draft grading must not reach (or wake) inference.
  const anonymousGrade = await fetch(base + '/api/pro/draft/grade', post)
  assert.equal(anonymousGrade.status, 401)
  assert.equal((await anonymousGrade.json()).error.code, 'unauthorized')
  assert.equal((await fetch(base + '/api/pro/draft/grade', { ...post, headers: { ...post.headers, cookie: 'rift_delta_session=forged' } })).status, 401)
  assert.deepEqual(requests, [])
  const login = await fetch(base + '/api/dps/auth/login', post)
  assert.equal(login.status, 200)
  const cookie = login.headers.get('set-cookie')!.split(';')[0]
  const headers = { ...post.headers, cookie, authorization: 'private' }
  const payload = { ...post, headers, body: '{"role":"TOP"}' }
  assert.equal((await fetch(base + coach, { ...payload, headers: { ...headers, origin: 'https://other.invalid' } })).status, 403)
  const proxied = await fetch(base + coach + '?x=2', payload)
  assert.equal(proxied.status, 200)
  assert.match(proxied.headers.get('cache-control')!, /no-store/)
  assert.deepEqual(await proxied.json(), { url: coach + '?x=2', method: 'POST', body: payload.body })
  assert.equal((await fetch(base + '/api/models/health')).status, 200)
  assert.equal((await fetch(base + '/api/pro/draft/grade', payload)).status, 200)
  // Unknown inference routes are refused by the allowlist before any upstream call.
  const upstreamBefore = requests.length
  assert.equal((await fetch(base + '/api/pro/invalid', post)).status, 404)
  assert.equal(requests.length, upstreamBefore)
  for (const route of routes) {
    const path = route.replace(/^champions\/setup\//, '/api/champion-setup/')
    const asset = await fetch(base + (path.startsWith('/') ? path : '/data/' + path), { headers })
    assert.deepEqual(await asset.json(), { route })
    // These URLs are reused across releases. A shared cache must never replay
    // an older schema, and browsers must revalidate their private copy.
    if (!route.startsWith('pro/')) assert.equal(asset.headers.get('cache-control'), 'private, no-cache')
  }
  assert.equal((await fetch(base + '/api/champion-setup/does-not-exist', { headers })).status, 404)
  assert.equal((await fetch(base + '/api/live')).status, 200)
  await new Promise<void>(resolve => backend.close(() => resolve()))
  for (const path of [coach, '/api/pro/draft/grade', '/api/models/health']) {
    const result = await fetch(base + path, path.includes('health') ? {} : payload)
    assert.equal(result.status, 503)
    assert.equal((await result.json()).error.code, 'unavailable')
  }
  assert.equal((await fetch(base + coach, post)).status, 401)
})

test('Vite authenticates private Coach APIs before proxying and returns the JSON outage envelope', async t => {
  const prevOrigin = process.env.MODEL_INFERENCE_ORIGIN
  const prevSecret = process.env.PROTOTYPE_SESSION_SECRET
  const prevPassword = process.env.PROTOTYPE_ACCESS_PASSWORD
  t.after(() => {
    if (prevOrigin === undefined) delete process.env.MODEL_INFERENCE_ORIGIN
    else process.env.MODEL_INFERENCE_ORIGIN = prevOrigin
    if (prevSecret === undefined) delete process.env.PROTOTYPE_SESSION_SECRET
    else process.env.PROTOTYPE_SESSION_SECRET = prevSecret
    if (prevPassword === undefined) delete process.env.PROTOTYPE_ACCESS_PASSWORD
    else process.env.PROTOTYPE_ACCESS_PASSWORD = prevPassword
  })
  process.env.PROTOTYPE_SESSION_SECRET = 'vite-test-secret'
  process.env.PROTOTYPE_ACCESS_PASSWORD = 'fixture'

  const upstreamHits: string[] = []
  const backend = createServer((req, res) => {
    upstreamHits.push(req.url ?? '')
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, proxied: req.url }))
  })
  backend.listen(0, '127.0.0.1')
  await once(backend, 'listening')
  t.after(() => { if (backend.listening) backend.close() })
  process.env.MODEL_INFERENCE_ORIGIN = 'http://127.0.0.1:' + (backend.address() as AddressInfo).port

  const vite = await createVite({
    mode: 'development',
    server: { host: '127.0.0.1', port: 0 },
    logLevel: 'silent',
    optimizeDeps: { noDiscovery: true },
  })
  t.after(() => vite.close())
  await vite.listen()
  const base = 'http://127.0.0.1:' + (vite.httpServer!.address() as AddressInfo).port

  // Unauthenticated private Coach API call MUST be rejected with 401 before hitting upstream.
  const rejected = await fetch(base + '/api/coach/profile/analyze', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"matches":[]}',
  })
  assert.equal(rejected.status, 401)
  assert.equal((await rejected.json()).error.code, 'unauthorized')
  assert.deepEqual(upstreamHits, [])

  // Sign in and verify authenticated Coach API reaches upstream proxy.
  const login = await fetch(base + '/api/dps/auth/login', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"password":"fixture"}',
  })
  assert.equal(login.status, 200)
  const cookie = login.headers.get('set-cookie')!.split(';')[0]
  const authed = await fetch(base + '/api/coach/profile/analyze', {
    method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: '{"matches":[]}',
  })
  assert.equal(authed.status, 200)
  assert.deepEqual(upstreamHits, ['/api/coach/profile/analyze'])

  // When upstream is closed, authenticated Coach API returns the standard 503 outage envelope.
  await new Promise<void>(resolve => backend.close(() => resolve()))
  const outage = await fetch(base + '/api/coach/builds/evaluate', {
    method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: '{}',
  })
  assert.equal(outage.status, 503)
  assert.equal((await outage.json()).error.code, 'unavailable')
})
