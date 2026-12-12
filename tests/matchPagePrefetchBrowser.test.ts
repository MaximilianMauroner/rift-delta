import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { startBrowserFixture, type BrowserFixture } from './fixtures/browserFixture'
import { createStaticRankingData } from '../src/domains/rankings/internal/projections/snapshot.ts'
import { createPublicArtifactWritePlan, publicMatchHistoryShardPath } from '../src/domains/rankings/internal/published/writePlan.ts'
import { parsePublicMatchHistoryCatalog } from '../src/domains/rankings/internal/published/schema.ts'
import type { MatchRecord } from '../src/domains/rankings/types.ts'

test('match history retains visible series across filters and page prefetches', { timeout: 60_000 }, async () => {
  const matches: MatchRecord[] = Array.from({ length: 450 }, (_, index) => {
    const datetimeUtc = new Date(Date.UTC(2026, 0, 1) + index * 60_000).toISOString()
    // Gamma's 25 series span 16 stored pages and exclude the default first page.
    const teamB = index < 400 && index % 16 === 0 ? 'Gamma' : 'Beta'
    return {
      id: `prefetch-game-${index}`, officialMatchId: `prefetch-series-${index}`, sourceProvider: 'seed',
      date: datetimeUtc.slice(0, 10), datetimeUtc, season: 2026, event: 'Synthetic page retention',
      phase: 'Regular season', region: 'LCK', league: 'LCK', patch: '',
      teamAKills: 10, teamBKills: 5, teamAGold: 60_000, teamBGold: 55_000,
      bestOf: 1, bestOfBasis: 'provider', tier: 'regional-regular',
      teamA: 'Alpha', teamB, winner: index % 2 ? 'Alpha' : teamB,
    }
  })
  const data = createStaticRankingData({
    matches, teams: {
      Alpha: { name: 'Alpha', code: 'ALP', league: 'LCK', region: 'LCK' },
      Beta: { name: 'Beta', code: 'BET', league: 'LCK', region: 'LCK' },
      Gamma: { name: 'Gamma', code: 'GAM', league: 'LCK', region: 'LCK' },
    }, rosters: {}, generatedAt: '2026-01-02T00:00:00.000Z', dataMode: 'seeded-sample',
    materializeSnapshotKeys: new Set(['All__All__All']), materializeTournamentIds: new Set(),
  })
  const plan = createPublicArtifactWritePlan(data)
  const catalogWrite = plan.writes.find((write) => write.relativePath === publicMatchHistoryShardPath('All__All__All'))
  assert.ok(catalogWrite)
  const catalog = parsePublicMatchHistoryCatalog(catalogWrite.value)
  assert.equal(catalog.seriesCount, 450)
  assert.equal(catalog.pages.length, 18)
  const oldestPage = catalog.pages.find((page) => page.page === catalog.series.at(-1)?.page)
  assert.ok(oldestPage)
  const oldestPath = new URL(oldestPage.url, 'http://fixture.invalid').pathname
  const bodies = new Map(plan.writes.map((write) => [`/data/${write.relativePath}`, write.contents]))
  const fixture: BrowserFixture = { name: 'match-page-prefetch-fixture', configureServer(server) {
    server.middlewares.use((request, response, next) => {
      const path = new URL(request.url ?? '/', 'http://fixture.invalid').pathname
      if (!path.startsWith('/data/')) return next()
      const body = bodies.get(path)
      response.setHeader('content-type', 'application/json')
      response.statusCode = body ? 200 : 404
      response.end(body ?? '{}')
    })
  } }
  const server = await startBrowserFixture(fixture)
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
  try {
    const address = server.httpServer!.address()
    assert.ok(address && typeof address !== 'string')
    const executablePath = chromium.executablePath()
    browser = await chromium.launch(existsSync(executablePath) ? { headless: true } : { headless: true, channel: 'chrome' })
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
    const connection = { saveData: false, effectiveType: '4g', downlink: 10 }
    await page.addInitScript((settings) => {
      Object.defineProperty(navigator, 'connection', { configurable: true, value: settings })
    }, connection)
    await page.bringToFront()
    const errors: string[] = []
    const requests: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    page.on('request', (request) => {
      const path = new URL(request.url()).pathname
      if (path.startsWith('/data/')) requests.push(path)
    })
    const next = page.getByRole('button', { name: 'Next page', exact: true })
    const rows = page.locator('table tbody tr')
    await page.goto(`http://127.0.0.1:${address.port}/pro/matches?scope=all`)
    assert.equal(await page.evaluate(() => document.visibilityState), 'visible')
    assert.deepEqual(await page.evaluate(() => Object.getOwnPropertyDescriptor(navigator, 'connection')?.value), connection)
    await rows.nth(24).waitFor()
    const rowBackground = () => rows.first().evaluate((node) => getComputedStyle(node).backgroundColor)
    const restingBackground = await rowBackground()
    await rows.first().hover()
    await page.waitForFunction((resting) => getComputedStyle(document.querySelector('table tbody tr')!).backgroundColor !== resting, restingBackground)
    assert.notEqual(await rowBackground(), restingBackground, 'A hovered series row is tinted')
    await page.mouse.move(0, 0)
    for (let currentPage = 2; currentPage <= 16; currentPage++) {
      await next.click()
      await page.getByText(`Page ${currentPage} of 18`, { exact: true }).waitFor()
      await rows.nth(24).waitFor()
      const heading = page.getByRole('heading', { name: 'Series ledger' })
      assert.ok(await heading.evaluate((node) => {
        const { left, top, width, height } = node.getBoundingClientRect()
        const header = document.querySelector('header')?.getBoundingClientRect()
        const headerBottom = header && header.right > left && header.left < left + width ? Math.max(0, header.bottom) : 0
        return node === document.activeElement && width > 1 && height > 1 && top >= headerBottom && top < innerHeight / 2
      }), 'Explicit pagination returns to the results heading clear of the sticky navigation')
    }
    const prefetched = page.waitForResponse((response) => new URL(response.url()).pathname === oldestPath).catch(async (error: unknown) => {
      const eligibility = await page.evaluate(() => ({
        visibility: document.visibilityState,
        connection: Object.getOwnPropertyDescriptor(navigator, 'connection')?.value,
      }))
      console.error('Match page prefetch diagnostics:', JSON.stringify({ oldestPath, requests, eligibility, rows: await rows.count(), errors }))
      throw error
    })
    await next.click()
    await page.getByText('Page 17 of 18', { exact: true }).waitFor()
    assert.equal((await prefetched).status(), 200)
    await rows.nth(24).waitFor({ timeout: 5_000 })
    assert.equal(await rows.count(), 25, 'Next-page prefetch must retain all 25 visible series')
    assert.equal(await page.getByText('Loading matches', { exact: true }).count(), 0)
    await next.click()
    await page.getByText('Page 18 of 18', { exact: true }).waitFor()
    await rows.nth(24).waitFor()
    await page.getByRole('button', { name: 'Previous page', exact: true }).click()
    await page.getByText('Page 17 of 18', { exact: true }).waitFor()
    await rows.nth(24).waitFor()
    const previousPath = new URL(catalog.pages.find(entry => entry.page === catalog.series[400]!.page)!.url, 'http://fixture.invalid').pathname
    for (const path of [previousPath, oldestPath]) {
      assert.equal(requests.filter(request => request === path).length, 1, 'Revisiting a recent page should reuse its loaded series')
    }
    const first = page.getByRole('button', { name: 'First page', exact: true })
    await first.hover()
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    await rows.nth(24).waitFor({ timeout: 5_000 })
    assert.equal(await rows.count(), 25, 'Hover prefetch must retain all 25 visible series')
    await first.focus()
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    await rows.nth(24).waitFor({ timeout: 5_000 })
    assert.equal(await rows.count(), 25, 'Focus prefetch must retain all 25 visible series')
    await page.getByText('Page 17 of 18', { exact: true }).waitFor()
    for (const width of [800, 390]) {
      await page.setViewportSize({ width, height: 900 })
      await page.getByRole('button', { name: 'Previous page', exact: true }).click()
      await page.locator('[data-first-answer="matches"]').nth(24).waitFor()
      const heading = page.getByRole('heading', { name: 'Series ledger' })
      assert.ok(await heading.evaluate((node) => {
        const { left, top, width, height } = node.getBoundingClientRect()
        const header = document.querySelector('header')?.getBoundingClientRect()
        const headerBottom = header && header.right > left && header.left < left + width ? Math.max(0, header.bottom) : 0
        return node === document.activeElement && width > 1 && height > 1 && top >= headerBottom && top < innerHeight / 2
      }), `Pagination reveals and focuses the ledger heading at ${width}px`)
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    }
    await page.goto('about:blank')
    await page.setViewportSize({ width: 1280, height: 800 })
    requests.length = 0
    await page.goto(`http://127.0.0.1:${address.port}/pro/matches?scope=all&team=Gamma`)
    await rows.nth(24).waitFor({ timeout: 5_000 })
    assert.equal(await rows.filter({ hasText: 'Gamma' }).count(), 25)
    assert.equal(requests.filter(path => path.startsWith('/data/matches/pages/')).length, 16)
    assert.deepEqual(errors, [])
  } finally { await browser?.close(); await server.close() }
})
