/* global document, requestAnimationFrame */
// One private, authenticated tab. Only the local application can answer a request.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { chromium } from 'playwright-core'
import { createSessionToken, SESSION_COOKIE } from '../../../scripts/dps/auth/session.ts'
import { coachClient } from '../../../src/domains/coach/client.ts'

const config = JSON.parse(readFileSync(0, 'utf8'))
const digest = value => createHash('sha256').update(value).digest('hex')
const paths = { pro: '/api/pro/draft/grade', coach: '/api/coach/review/match' }
const grade = '.sl-game-grade'

async function open(page, product, origin) {
  const url = product === 'pro' ? '/pro/matches' : '/coach/review/' + encodeURIComponent(config.lookup)
  const response = await page.goto(origin + url, { waitUntil: 'domcontentloaded' })
  assert.equal(response.status(), 200)
  if (product === 'coach') return
  await page.getByRole('button', { name: /^Show games in / }).first().click()
  const panel = page.locator(grade).first()
  await panel.locator('summary').click()
  await panel.getByLabel('Blue team').selectOption({ index: 1 })
  await panel.getByRole('button', { name: 'Grade draft' }).click()
}

async function verifyGrade(page, request, body) {
  const { picks, gameId, seriesId, patch, blueTeam, redTeam, bans, fearlessRestricted } = request.postDataJSON()
  assert.equal(picks.length, 10)
  assert.ok(picks.every(row => row.action === 'pick') && !bans.length && !fearlessRestricted.length)
  const turns = picks.map(row => [row.turn, row.side, row.role, row.champion])
  const draftSha256 = digest(JSON.stringify([gameId, seriesId, patch, blueTeam.id, redTeam.id, turns]))
  assert.equal(draftSha256, config.draftSha256)
  const result = JSON.parse(body)
  assert.equal(result.draftGrades.length, 10)
  const panel = page.locator(grade).first()
  await panel.getByText('Live estimate', { exact: true }).waitFor()
  const lines = await panel.locator('ol li').allInnerTexts()
  assert.equal(lines.length, 10)
  for (const [i, turn] of result.draftGrades.entries()) {
    assert.equal(turn.side, picks[i].side)
    assert.ok(lines[i].includes(turn.champion) && lines[i].includes(turn.grade))
  }
  const text = await panel.innerText()
  for (const value of [result.preDraftWinProbability, result.postDraftWinProbability]) {
    assert.ok(value >= 0 && value <= 1 && text.includes((value * 100).toFixed(1) + '%'))
  }
  assert.doesNotMatch(text, /NaN|Infinity|Published estimate/)
  return { turns: lines.length, render: digest(text), draftSha256 }
}

async function verifyReview(page, request, body) {
  assert.equal(request.postDataJSON().matchId, config.lookup)
  const answer = await coachClient(async () => new Response(body)).review({ lookup: config.lookup })
  assert.equal(answer.source, 'Live model')
  assert.equal(answer.data.matchId, config.lookup)
  const series = answer.data.timelineCurve
  const end = series.at(-1).second
  const points = series.map(p => 1000 * p.second / end + ',' + 240 * (1 - p.blueProb)).join(' ')
  await page.waitForFunction(({ points, lookup }) => {
    const text = document.body.innerText
    const curve = document.querySelector('svg[aria-label*="reconstructed win probability"] polyline')
    return text.includes(lookup) && text.includes('Live model') && text.includes('Player ratings')
      && text.includes('Three decisive moments') && curve?.getAttribute('points') === points
  }, { points, lookup: config.lookup })
  return { points: series.length, curve: digest(points), typed: digest(JSON.stringify(answer.data)) }
}

async function visit(page, product, origin, start) {
  let deadlineMisses = 0
  let attempt = start
  for (;;) {
    const [{ request, issued }] = await Promise.all([
      page.waitForRequest(r => r.url() === origin + paths[product] && r.method() === 'POST')
        .then(request => ({ request, issued: performance.now() })),
      open(page, product, origin),
    ])
    const response = await request.response()
    if (!response) {
      assert.match(request.failure()?.errorText ?? '', /ERR_ABORTED/)
      assert.ok(performance.now() - issued >= (product === 'coach' ? 5500 : 9500))
      assert.ok(++deadlineMisses <= 6)
      attempt = performance.now()
      continue
    }
    assert.equal(response.status(), 200)
    const body = await response.body()
    const received = performance.now()
    const evidence = await (product === 'pro' ? verifyGrade : verifyReview)(page, request, body)
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    const finish = performance.now()
    return { product, wire: digest(body), ...evidence, deadlineMisses, retryMs: attempt - start,
      throughRequestMs: issued - attempt, responseMs: received - issued, verifyAndRenderMs: finish - received, finish }
  }
}

process.env.PROTOTYPE_SESSION_SECRET = randomBytes(32).toString('hex')
const cookie = await createSessionToken()
const server = spawn(process.execPath, ['scripts/railway-server.mjs'], {
  env: {
    PATH: process.env.PATH, HOST: '127.0.0.1', PORT: '0',
    PROTOTYPE_SESSION_SECRET: process.env.PROTOTYPE_SESSION_SECRET,
    MODEL_INFERENCE_MODE: 'lazy', MODEL_INFERENCE_BINARY: config.binary,
    MODEL_REVIEW_ENABLED: 'true', MODEL_DEFAULT_PATCH: '16.24',
    RIFT_MODELS: config.models, RIFT_KIT_CATALOG: config.catalog,
    RIFT_LAKE: config.lake, ...(config.index ? { RIFT_REVIEW_INDEX: config.index } : {}),
    RAILWAY_DIST_DIR: config.dist, RANKING_PUBLIC_DATA_DIR: config.data,
    ORT_DYLIB_PATH: process.env.ORT_DYLIB_PATH,
  },
  stdio: ['ignore', 'pipe', 'inherit'],
})
const exit = once(server, 'close')
const lines = createInterface({ input: server.stdout })
let browser
try {
  const [line] = await Promise.race([once(lines, 'line'), exit])
  const address = String(line).match(/127\.0\.0\.1:\d+/)?.[0]
  assert.ok(address)
  const origin = 'http://' + address
  const spawns = async () => (await (await fetch(origin + '/api/models/health')).json()).spawnCount
  for (const path of Object.values(paths)) {
    assert.equal((await fetch(origin + path, { method: 'POST', body: '{}', redirect: 'manual' })).status, 401)
  }
  assert.equal(await spawns(), 0)
  browser = await chromium.launch()
  const page = await browser.newPage({ serviceWorkers: 'block' })
  const errors = []
  const dataFiles = new Set()
  page.on('pageerror', err => errors.push(err.name))
  page.on('response', r => {
    const path = new URL(r.url()).pathname
    if ((path.startsWith('/data/') || path.startsWith('/assets/')) && !r.ok()) errors.push(path)
    if (path.startsWith('/data/') && path.endsWith('.json')) dataFiles.add(path.slice(6))
  })
  await page.context().addCookies([{ name: SESSION_COOKIE, value: cookie, url: origin, httpOnly: true }])
  await page.route('**/*', route =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
  const start = performance.now()
  let boundary = start
  const stages = []
  for (const product of config.order) {
    const { finish, ...stage } = await visit(page, product, origin, boundary)
    stages.push(stage)
    boundary = finish
  }
  assert.deepEqual(errors, [])
  const workers = await spawns()
  assert.equal(workers, 1)
  console.log(JSON.stringify({ mode: config.index ? 'indexed' : 'flat', stages, workers,
    dataFiles: [...dataFiles].sort(), totalMs: boundary - start }))
} finally {
  lines.close()
  await browser?.close()
  if (server.exitCode === null) server.kill('SIGTERM')
  await exit
}
