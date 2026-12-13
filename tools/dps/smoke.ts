import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import { once } from 'node:events'
import { chromium, type Page } from 'playwright-core'
import { ensureReferencePublicData, referencePublicDataDir } from '../../scripts/reference-public-data.mjs'
import { analyzeChampions } from '../../src/domains/champions/analyze.ts'
import { demoDataset } from '../champions/demo.ts'
import { buildPublishedArtifacts } from '../champions/publish.ts'

await ensureReferencePublicData()
const portServer = createServer()
portServer.listen(0, '127.0.0.1')
await once(portServer, 'listening')
const address = portServer.address()
assert.ok(address && typeof address !== 'string')
const port = address.port
await new Promise<void>((done) => portServer.close(() => done()))
const base = `http://127.0.0.1:${port}`
const password = randomUUID()
const scratch = await mkdtemp(join(tmpdir(), 'rift-delta-smoke-'))
const data = join(scratch, 'data')
await cp(referencePublicDataDir, data, { recursive: true })
const { index } = buildPublishedArtifacts({
  analysis: analyzeChampions(demoDataset), champions: {}, caveat: 'Synthetic example.',
  samplingFrame: null, minRoleGames: 2, validation: null,
})
await mkdir(join(data, 'champions'), { recursive: true })
await writeFile(join(data, 'champions/index.json'), JSON.stringify(index))
await mkdir(join(scratch, 'tournament-data'))
await writeFile(join(scratch, 'tournament-data/feed.json'), JSON.stringify({ version: 1, source: 'leaguepedia-cargo', dataMode: 'synthetic-fixture', events: [], coverage: { complete: true, warnings: [] } }))
const child = spawn(process.execPath, ['scripts/railway-server.mjs'], {
  env: {
    PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: 'test',
    PORT: String(port), HOST: '127.0.0.1', RAILWAY_DIST_DIR: resolve('dist'),
    RANKING_PUBLIC_DATA_DIR: data,
    TOURNAMENT_PUBLIC_DATA_DIR: join(scratch, 'tournament-data'),
    PROTOTYPE_ACCESS_PASSWORD: password, PROTOTYPE_SESSION_SECRET: randomUUID(),
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let output = ''
child.stdout.on('data', (data) => { output += String(data) })
child.stderr.on('data', (data) => { output += String(data) })
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
let debugPage: Page | undefined
const pageErrors: string[] = []
const failures: string[] = []
const cancelledRankingPreloads: string[] = []
let completedRankingManifests = 0
try {
  const deadline = Date.now() + 20_000
  while (true) {
    if ((await fetch(`${base}/api/live`).catch(() => null))?.ok) break
    if (child.exitCode !== null || Date.now() > deadline) throw new Error(`Server did not start. ${output}`)
    await new Promise((done) => setTimeout(done, 50))
  }
  for (const [path, method] of [['cohort', 'POST'], ['progression', 'GET'], ['simulate', 'POST']]) {
    assert.equal((await fetch(`${base}/api/dps/${path}`, { method })).status, 404)
  }
  const unauthenticated = await fetch(`${base}/coach/champions`, { redirect: 'manual' })
  assert.equal(unauthenticated.status, 302)
  assert.equal(unauthenticated.headers.get('location'), '/login?next=%2Fcoach%2Fchampions')
  assert.match(await (await fetch(`${base}/licenses/archivo-OFL.txt`)).text(), /Copyright 2020 The Archivo Project Authors[\s\S]*SIL OPEN FONT LICENSE Version 1.1/)
  const login = await fetch(`${base}/api/dps/auth/login`, { method: 'POST', body: JSON.stringify({ password }) })
  assert.equal(login.status, 200)
  const setCookie = login.headers.get('set-cookie') ?? ''
  assert.match(setCookie, /HttpOnly/)
  assert.match(setCookie, /SameSite=Lax/)
  const cookie = setCookie.split(';')[0]
  assert.equal((await fetch(`${base}/api/dps/auth/login`, { method: 'POST', headers: { cookie }, body: 'x'.repeat(4097) })).status, 413)
  assert.equal((await fetch(`${base}/api/dps/auth/login`, { method: 'POST', headers: { origin: 'https://other.invalid' }, body: JSON.stringify({ password }) })).status, 403)

  const executablePath = chromium.executablePath()
  browser = await chromium.launch(existsSync(executablePath) ? { headless: true } : { headless: true, channel: 'chrome' })
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } })
  debugPage = page
  page.on('response', (response) => { if (response.status() >= 400) failures.push(`${response.status()} ${response.url()}`) })
  page.on('requestfailed', (request) => {
    const failure = `${request.failure()?.errorText} ${request.url()}`
    if (request.url() === `${base}/data/ranking-summary.json`
      && request.failure()?.errorText === 'net::ERR_ABORTED'
      && request.resourceType() === 'other') cancelledRankingPreloads.push(failure)
    else failures.push(failure)
  })
  page.on('requestfinished', (request) => {
    if (request.url() === `${base}/data/ranking-summary.json`) completedRankingManifests++
  })
  page.on('console', (message) => {
    if (message.type() === 'error') pageErrors.push(message.text())
  })
  page.on('pageerror', (error) => pageErrors.push(error.message))
  await page.route('**/*', (route) => route.request().url().startsWith(base) ? route.continue() : route.abort())
  await page.goto(`${base}/coach/champions`)
  await page.getByLabel('Access password', { exact: true }).fill(password)
  await page.getByRole('button', { name: 'Enter', exact: true }).click()
  await page.waitForURL(`${base}/coach/champions`)
  await page.getByRole('heading', { name: 'Champion stats', exact: true }).waitFor()
  assert.equal(await page.locator('a[href="/lab"]').count(), 0)
  await mkdir('.agents/artifacts/rift-delta', { recursive: true })
  await page.screenshot({ path: '.agents/artifacts/rift-delta/champions.png', fullPage: true })
  await page.getByRole('link', { name: 'Pro', exact: true }).click()
  await page.getByRole('heading', { name: 'Team rankings', exact: true }).waitFor()
  await page.locator('table tbody tr').first().waitFor()
  await page.locator('[data-slot="chart"]').first().waitFor()
  const search = page.getByPlaceholder('Find a team')
  await search.fill('T1')
  await page.waitForURL(/T1/)
  await page.screenshot({ path: '.agents/artifacts/rift-delta/rankings.png', fullPage: true })
  await page.setViewportSize({ width: 390, height: 844 })
  const mobileLayout = await page.evaluate('({ viewport: innerWidth, document: document.documentElement.scrollWidth })') as { viewport: number; document: number }
  assert.ok(mobileLayout.document <= mobileLayout.viewport + 1, JSON.stringify(mobileLayout))
  await page.screenshot({ path: '.agents/artifacts/rift-delta/rankings-mobile.png', fullPage: true })
  assert.equal(await page.getByRole('navigation', { name: 'Primary', exact: true }).filter({ visible: true }).getByRole('link', { name: 'Rankings', exact: true }).isVisible(), true)
  assert.ok(completedRankingManifests > 0)
  assert.deepEqual(pageErrors, [])
  assert.deepEqual(failures, [])
  const logout = await fetch(`${base}/api/dps/auth/logout`, { method: 'POST', headers: { cookie } })
  assert.equal(logout.status, 200)
  assert.match(logout.headers.get('set-cookie') ?? '', /Max-Age=0/)
  await writeFile('.agents/artifacts/rift-delta/smoke.json', JSON.stringify({ rankingSource: 'frozen reference corpus', pageErrors, cancelledRankingPreloads, completedRankingManifests, mobileLayout, checks: ['login', 'request limits', 'cross-origin rejection', 'champions', 'shared navigation', 'ranking search', 'mobile navigation', 'logout'] }, null, 2))
  console.log('Production browser and authentication smoke passed with reference rankings')
} catch (error) {
  if (debugPage) {
    await debugPage.screenshot({ path: '.agents/artifacts/rift-delta/smoke-failure.png', fullPage: true })
    await writeFile('.agents/artifacts/rift-delta/smoke-failure.json', JSON.stringify({ url: debugPage.url(), text: await debugPage.locator('body').innerText(), pageErrors, failures, cancelledRankingPreloads, completedRankingManifests }, null, 2))
  }
  throw error
} finally {
  await browser?.close()
  if (child.exitCode === null) {
    const exited = once(child, 'exit')
    child.kill('SIGTERM')
    await exited
  }
  await rm(scratch, { recursive: true, force: true })
}
