/* global document, requestAnimationFrame */
// Offline end point for train_to_client.py. Build the fixture before timing.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { chromium } from 'playwright-core'
import { createSessionToken, SESSION_COOKIE } from '../../../scripts/dps/auth/session.ts'

const [dist, binary, models, catalog, patch] = process.argv.slice(2)
const digest = value => createHash('sha256').update(value).digest('hex')

if (!binary) {
  const { build } = await import('vite')
  await build({
    configFile: false, publicDir: false,
    resolve: { alias: { '@': resolve('src') } },
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
    build: {
      outDir: dist, emptyOutDir: false,
      lib: { entry: resolve('tests/fixtures/coach/pro-panel.mjs'), formats: ['es'], fileName: () => 'panel.js' },
    },
  })
} else {
  await measure()
}

async function measure() {
  process.env.PROTOTYPE_SESSION_SECRET = randomBytes(32).toString('hex')
  const cookie = await createSessionToken()
  const server = spawn(process.execPath, ['scripts/railway-server.mjs'], {
    env: {
      PATH: process.env.PATH, HOST: '127.0.0.1', PORT: '0',
      PROTOTYPE_SESSION_SECRET: process.env.PROTOTYPE_SESSION_SECRET,
      MODEL_INFERENCE_MODE: 'lazy', MODEL_INFERENCE_BINARY: binary,
      RIFT_MODELS: models, RIFT_KIT_CATALOG: catalog, MODEL_DEFAULT_PATCH: patch,
      ORT_DYLIB_PATH: process.env.ORT_DYLIB_PATH, MODEL_REVIEW_ENABLED: 'false',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  const exit = once(server, 'close')
  const lines = createInterface({ input: server.stdout })
  let browser
  try {
    const [line] = await Promise.race([once(lines, 'line'), exit])
    const origin = String(line).match(/127\.0\.0\.1:\d+/)?.[0]
    assert.ok(origin, 'Gateway failed to start on loopback')
    const host = 'http://' + origin
    const api = host + '/api/pro/draft/grade'
    const health = async () => (await fetch(host + '/api/models/health')).json()
    assert.equal((await fetch(api, { method: 'POST', body: '{}', redirect: 'manual' })).status, 401)
    assert.equal((await health()).spawnCount, 0)
    browser = await chromium.launch()
    const page = await browser.newPage()
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    await page.context().addCookies([{ name: SESSION_COOKIE, value: cookie, url: host, httpOnly: true }])
    await page.route('**/*', route => {
      const url = route.request().url()
      if (url === api) return route.continue()
      if (url === host + '/panel.js') return route.fulfill({ path: resolve(dist, 'panel.js') })
      if (url === host + '/') return route.fulfill({ contentType: 'text/html',
        body: '<!doctype html><div id="panel"></div><script type="module" src="/panel.js"></script>' })
      return route.abort()
    })
    const start = performance.now()
    await page.goto(host)
    await page.locator('summary').click()
    await page.getByLabel('Blue team').selectOption('blue')
    const button = page.getByRole('button', { name: 'Grade draft' })
    let deadlineMisses = 0
    for (;;) {
      const [request] = await Promise.all([page.waitForRequest(api), button.click()])
      const issued = performance.now()
      const response = await request.response()
      if (!response) {
        assert.match(request.failure()?.errorText ?? '', /ERR_ABORTED/)
        assert.ok(performance.now() - issued >= 9500 && ++deadlineMisses <= 3)
        continue
      }
      const received = performance.now()
      assert.equal(response.status(), 200)
      const bytes = await response.body()
      const grade = JSON.parse(bytes)
      const picks = request.postDataJSON().picks
      assert.equal(picks.length, 10)
      assert.equal(grade.draftGrades.length, picks.length)
      await page.getByText('Live estimate', { exact: true }).waitFor()
      const { frameMs, text, rows } = await page.evaluate(() => new Promise(resolve => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve({
          frameMs: performance.timeOrigin + performance.now(), text: document.body.innerText,
          rows: [...document.querySelectorAll('ol li')].map(row => row.innerText),
        })))
      }))
      const rendered = performance.now()
      assert.equal(rows.length, picks.length)
      for (const [i, row] of grade.draftGrades.entries()) {
        assert.equal(row.side, picks[i].side)
        assert.ok(rows[i].includes(row.champion) && rows[i].includes(row.grade))
      }
      for (const p of [grade.preDraftWinProbability, grade.postDraftWinProbability]) {
        assert.ok(p >= 0 && p <= 1 && text.includes((100 * p).toFixed(1) + '%'))
      }
      assert.doesNotMatch(text, /NaN|Infinity|Published estimate/)
      assert.deepEqual(errors, [])
      assert.equal((await health()).spawnCount, 1)
      console.log(JSON.stringify({ wire: digest(bytes), render: digest(text), turns: rows.length, frameMs,
        deadlineMisses, fetchMs: received - start, renderMs: rendered - received }))
      break
    }
  } finally {
    lines.close()
    await browser?.close()
    if (server.exitCode === null) server.kill('SIGTERM')
    await exit
  }
}
