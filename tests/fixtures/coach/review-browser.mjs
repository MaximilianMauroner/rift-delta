/* global document, requestAnimationFrame */
// Optional local browser check for review_lifecycle.py. The app talks only to
// the authenticated loopback gateway. Evidence contains digests and durations.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright-core'
import { coachClient } from '../../../src/domains/coach/client.ts'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const path = '/api/coach/review/match'

export async function browserSession(host, name, cookie, health, rejections) {
  const instance = await chromium.launch()
  const tabs = new Map()
  let unavailable = 0
  return {
    async run(command) {
      if (command.tab === 'outage') {
        const deadline = performance.now() + 30_000
        while (performance.now() < deadline) {
          const current = await health()
          if (current.state === 'FAILED' && unavailable) {
            for (const tab of tabs.values()) await tab({ tab: 'unchanged' })
            return { unavailable, spawns: current.spawnCount }
          }
          await delay(100)
        }
        throw new Error('Expected a failed idle restart in the open review tabs')
      }
      if (command.both) {
        const [earlier, incoming] = await Promise.all([
          tabs.get('earlier')({ ...command, missing: false }), tabs.get('incoming')(command),
        ])
        return { earlier, incoming }
      }
      const key = command.incoming ? 'incoming' : 'earlier'
      if (!tabs.has(key)) tabs.set(key, await reviewTab(instance, host, name, cookie, health, rejections, () => unavailable++))
      return tabs.get(key)(command)
    },
    close: () => instance.close(),
  }
}

async function reviewTab(instance, host, name, cookie, health, rejections, onUnavailable) {
  const page = await instance.newPage()
  const errors = []
  page.on('pageerror', err => errors.push(err.message))
  await page.context().addCookies([{ name, value: cookie.slice(name.length + 1), url: host, httpOnly: true }])
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    const local = url.origin === host && (url.pathname.startsWith('/coach/review/')
      || url.pathname.startsWith('/api/coach/review/') || url.pathname.startsWith('/api/models/')
      || url.pathname.startsWith('/assets/') || url.pathname.startsWith('/favicon'))
    return local ? route.continue() : route.abort()
  })
  let armed, selected, running, traffic, displayed
  const responses = new Map()
  function record(generation, bytes) {
    assert.match(generation, /^[a-f0-9]{64}$/)
    const wire = sha(bytes)
    if (responses.has(generation)) assert.equal(wire, responses.get(generation), 'Mixed snapshot response')
    responses.set(generation, wire)
    return wire
  }

  function arm(retry = false) {
    assert.equal(armed, undefined)
    armed = page.waitForResponse(response => {
      if (response.url() !== host + path) return false
      if (retry && response.status() === 503) {
        onUnavailable()
        return false
      }
      return true
    }, { timeout: 180_000 })
    void armed.catch(() => {})
  }

  async function inspect(response, generation, missing) {
    assert.equal(response.headers()['x-rift-review-generation'] ?? null, generation)
    if (missing) {
      assert.equal(response.status(), 404)
      assert.equal((await response.json()).code, 'match_not_found')
      await page.waitForFunction(() => document.querySelector('[role=alert]')?.textContent.includes('Match lookup unavailable')
        && !document.querySelector('svg[aria-label*="reconstructed win probability"]'), null, { timeout: 10_000 })
      assert.deepEqual(errors, [])
      return { generation, missing: true, spawns: (await health()).spawnCount }
    }
    assert.equal(response.status(), 200)
    const bytes = await response.body()
    const wire = generation === null ? sha(bytes) : record(generation, bytes)
    // Decode the very bytes the tab received through the typed client. Check
    // every SVG point, rather than relying on a loading spinner disappearing.
    const decoded = await coachClient(async () => new Response(bytes, { headers: response.headers() }))
      .review({ lookup: selected })
    assert.equal(decoded.source, 'Live model')
    assert.equal(decoded.data.matchId, selected)
    const curve = decoded.data.timelineCurve
    const end = curve.at(-1).second
    const points = curve.map(p => 1_000 * p.second / end + ',' + 240 * (1 - p.blueProb)).join(' ')
    await page.waitForFunction(({ points, selected }) => {
      const text = document.body.innerText
      const line = document.querySelector('svg[aria-label*="reconstructed win probability"] polyline')
      return text.includes(selected) && text.includes('Live model') && text.includes('Three decisive moments')
        && text.includes('Player ratings') && line?.getAttribute('points') === points
    }, { points, selected }, { timeout: 10_000 })
    // Two frame callbacks bracket a browser rendering opportunity. This does
    // not measure monitor scan-out or a remote network.
    const { frameMs, text } = await page.evaluate(() => new Promise(resolve => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve({
        frameMs: performance.timeOrigin + performance.now(), text: document.body.innerText,
      })))
    }))
    assert.deepEqual(errors, [])
    displayed = points
    return { generation, wire, typed: sha(JSON.stringify(decoded.data)), render: sha(JSON.stringify([points, text])),
      curve: sha(points), frameMs }
  }

  async function rendered(generation, missing) {
    const response = await armed
    armed = undefined
    const result = await inspect(response, generation, missing)
    return { ...result, spawns: (await health()).spawnCount }
  }

  // Measure an actual page load on both flat and incremental releases. The
  // page issues the normal client request. A manual retry is counted only if
  // Chromium observed the original request abort at the six-second deadline.
  async function navigate(lookup, generation) {
    selected = lookup
    const start = performance.now()
    let deadlineMisses = 0
    for (;;) {
      const pending = page.waitForRequest(r => r.url() === host + path && r.method() === 'POST')
      void pending.catch(() => {})
      await page.goto(host + '/coach/review/' + encodeURIComponent(lookup), { waitUntil: 'domcontentloaded' })
      const request = await pending
      const issued = performance.now()
      const response = await request.response()
      if (!response) {
        assert.match(request.failure()?.errorText ?? '', /ERR_ABORTED/)
        assert.ok(performance.now() - issued >= 5500, 'Request failed before the client deadline')
        assert.ok(++deadlineMisses <= 3, 'Exceeded browser retry budget')
        continue
      }
      const received = performance.now()
      const result = await inspect(response, generation, false)
      return { ...result, deadlineMisses, fetchMs: received - start, renderMs: performance.now() - received }
    }
  }

  async function requests() {
    const counts = {}
    while (running) {
      const response = await fetch(host + path, {
        method: 'POST', headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ matchId: selected }), signal: AbortSignal.timeout(6000),
      })
      assert.equal(response.status, 200)
      const id = response.headers.get('x-rift-review-generation')
      record(id, Buffer.from(await response.arrayBuffer()))
      counts[id] = (counts[id] ?? 0) + 1
      await delay(80)
    }
    return counts
  }

  return async ({ tab, generation, lookup, count, missing, retry }) => {
    if (tab === 'navigate') return navigate(lookup, generation)
    if (tab === 'open') {
      selected = lookup
      arm()
      await page.goto(host + '/coach/review/' + encodeURIComponent(lookup), { waitUntil: 'domcontentloaded' })
      return rendered(generation, missing)
    }
    if (tab === 'arm') {
      arm(retry)
      return { armed: true }
    }
    if (tab === 'unchanged') {
      assert.ok(displayed)
      const points = await page.locator('svg[aria-label*="reconstructed win probability"] polyline').getAttribute('points')
      assert.equal(points, displayed)
      assert.equal(await page.getByRole('alert').count(), 0)
      assert.deepEqual(errors, [])
      return { unchanged: true }
    }
    if (tab === 'rendered') return rendered(generation, missing)
    if (tab === 'traffic') {
      assert.ok(!running)
      running = true
      traffic = requests()
      void traffic.catch(() => {})
      return { started: true }
    }
    if (tab === 'stopTraffic') {
      running = false
      return { counts: await traffic }
    }
    if (tab === 'idle' || tab === 'rejected') {
      const deadline = performance.now() + 30_000
      while (performance.now() < deadline) {
        const state = await health()
        if (tab === 'idle' ? state.state === 'STOPPED' : rejections() >= count) {
          return { state: state.state, spawns: state.spawnCount, rejections: rejections() }
        }
        await delay(100)
      }
      throw new Error('Timed out waiting for ' + tab)
    }
    throw new Error('Unknown browser command')
  }
}
