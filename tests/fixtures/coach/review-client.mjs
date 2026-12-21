// Private stdin driver for review_refresh.py. Exercise the normal authenticated
// gateway, production client deadline and real components. Emit no response data.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { createElement, Fragment } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createSessionToken, SESSION_COOKIE } from '../../../scripts/dps/auth/session.ts'
import { coachClient } from '../../../src/domains/coach/client.ts'
import { Ratings } from '../../../src/views/review/Ratings.tsx'
import { Moments, Timeline } from '../../../src/views/review/Timeline.tsx'

const digest = value => createHash('sha256').update(value).digest('hex')
const [mode, dir, binary, models, catalog, patch, browserDist] = process.argv.slice(2)
assert.ok(mode === 'flat' || mode === 'generations')
process.env.PROTOTYPE_SESSION_SECRET = randomBytes(32).toString('hex')
const cookie = SESSION_COOKIE + '=' + await createSessionToken()
const server = spawn(process.execPath, ['scripts/railway-server.mjs'], {
  env: {
    PATH: process.env.PATH, HOST: '127.0.0.1', PORT: '0',
    PROTOTYPE_SESSION_SECRET: process.env.PROTOTYPE_SESSION_SECRET,
    MODEL_INFERENCE_MODE: 'lazy', MODEL_INFERENCE_BINARY: binary,
    RIFT_MODELS: models, RIFT_KIT_CATALOG: catalog, MODEL_DEFAULT_PATCH: patch,
    ORT_DYLIB_PATH: process.env.ORT_DYLIB_PATH, MODEL_REVIEW_ENABLED: 'true',
    ...(browserDist ? { RAILWAY_DIST_DIR: browserDist } : {}),
    ...(process.env.BENCH_SHORT_IDLE ? { MODEL_IDLE_TIMEOUT_MS: '5000' } : {}),
    ...(mode === 'flat' ? { RIFT_LAKE: dir } : { RIFT_REVIEW_ROOT: dir }),
    ...(mode === 'flat' && process.env.BENCH_REVIEW_INDEX ? { RIFT_REVIEW_INDEX: process.env.BENCH_REVIEW_INDEX } : {}),
  },
  stdio: ['ignore', 'pipe', browserDist ? 'pipe' : 'inherit'],
})
let rejected = 0
if (browserDist) createInterface({ input: server.stderr }).on('line', line => {
  if (line.includes('Worker rejected review stage')) rejected++
  console.error(line)
})
const exit = once(server, 'close')
const lines = createInterface({ input: server.stdout })
let browser
try {
  const [line] = await Promise.race([once(lines, 'line'), exit])
  const origin = String(line).match(/127\.0\.0\.1:\d+/)?.[0]
  assert.ok(origin, 'Gateway failed to start on loopback')
  lines.on('line', info => console.error(info))
  const host = 'http://' + origin
  const path = '/api/coach/review/match'
  const unauth = await fetch(host + path, { method: 'POST', body: '{}', redirect: 'manual' })
  assert.equal(unauth.status, 401)
  assert.equal((await fetch(host + '/api/coach/review/updates?after=' + 'a'.repeat(64))).status, 401)
  const health = async () => (await fetch(host + '/api/models/health')).json()
  assert.equal((await health()).spawnCount, 0)
  let wire, timedOut = false
  const client = coachClient(async (route, init) => {
    let response, body
    try {
      response = await fetch(host + route, { ...init, headers: { ...init.headers, cookie }, redirect: 'error' })
      body = Buffer.from(await response.arrayBuffer())
    } catch (error) {
      if (route === path && init.signal.aborted && init.signal.reason?.name === 'TimeoutError') timedOut = true
      throw error
    }
    if (route === path) {
      assert.equal(response.status, 200, 'Review failed at gateway')
      wire = digest(body)
    }
    return new Response(body, { status: response.status, headers: response.headers })
  })
  const capabilities = await client.capabilities()
  assert.equal(capabilities.reviewEnabled, true)
  assert.equal((await health()).spawnCount, 0)
  if (browserDist) {
    const { browserSession } = await import('./review-browser.mjs')
    browser = await browserSession(host, SESSION_COOKIE, cookie, health, () => rejected)
  }
  let subscription
  console.log(JSON.stringify({ ready: true, server: server.pid }))
  for await (const input of createInterface({ input: process.stdin })) {
    const command = JSON.parse(input)
    if (command.stop) break
    if (command.tab && browser) {
      console.log(JSON.stringify(await browser.run(command)))
      continue
    }
    if (command.subscribe) {
      assert.equal(subscription, undefined)
      const after = command.subscribe
      const signal = AbortSignal.timeout(command.timeoutMs ?? 120_000)
      subscription = (async () => {
        while (!signal.aborted) {
          const next = await client.waitForReviewUpdate(after, signal)
          if (next) return { next: next.generation, observedMs: performance.timeOrigin + performance.now() }
        }
        throw new Error('Review subscription expired')
      })()
      // The driver can be busy building for longer than a single long poll.
      void subscription.catch(() => {})
      console.log(JSON.stringify({ subscribed: true }))
      continue
    }
    if (command.notification) {
      assert.ok(subscription)
      console.log(JSON.stringify(await subscription))
      subscription = undefined
      continue
    }
    if (command.status) {
      const current = await client.capabilities()
      console.log(JSON.stringify({ generation: current.reviewGeneration, spawns: (await health()).spawnCount }))
      continue
    }
    const start = performance.now()
    const request = { lookup: command.lookup }
    // Keep the normal deadline. A real match ID has no local preview. Count
    // every missed deadline and include explicit retries in elapsed time.
    let result, deadlineMisses = 0
    for (;;) {
      timedOut = false
      try {
        result = await client.review(request)
      } catch (error) {
        if (!timedOut) throw error
      }
      if (!timedOut) break
      assert.ok(++deadlineMisses <= (command.maxRetries ?? 3), 'Exceeded the client deadline retry budget')
      console.error('Client deadline missed, timing another attempt')
    }
    const { data, source, reviewGeneration } = result
    const decoded = performance.now()
    assert.equal(source, 'Live model')
    assert.ok(data.matchId === command.lookup && data.players.length === 10 && data.timelineCurve.length > 1)
    if (mode === 'generations') assert.equal(reviewGeneration, command.generation)
    const html = renderToStaticMarkup(createElement(Fragment, null,
      ...[Timeline, Moments, Ratings].map(View => createElement(View, { review: data }))))
    const end = performance.now()
    for (const label of ['Win probability', 'Three decisive moments', 'Player ratings', 'Shared team impact',
      '<polyline', 'Blue player ratings', 'Red player ratings']) assert.ok(html.includes(label))
    assert.ok(!/NaN|Infinity/.test(html))
    console.log(JSON.stringify({
      wire, typed: digest(JSON.stringify(data)), render: digest(html), generation: reviewGeneration, deadlineMisses,
      fetchMs: decoded - start, renderMs: end - decoded, completedMs: performance.timeOrigin + end,
    }))
  }
} finally {
  lines.close()
  await browser?.close()
  if (server.exitCode === null) server.kill('SIGTERM')
  await exit
}
