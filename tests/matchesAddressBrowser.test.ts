import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { startBrowserFixture, type BrowserFixture } from './fixtures/browserFixture'
import { createStaticRankingData } from '../src/domains/rankings/internal/projections/snapshot.ts'
import { createPublicArtifactWritePlan, publicMatchHistoryShardPath } from '../src/domains/rankings/internal/published/writePlan.ts'
import { createGenerationManifest, prepareSemanticArtifact } from '../scripts/public-artifact-storage.mjs'
import { archiveReferences } from '../src/domains/rankings/internal/published/archive.mjs'
import type { MatchRecord } from '../src/domains/rankings/types.ts'

test('Match year controls publish reloadable addresses before archive nodes arrive', { timeout: 60_000 }, async (t) => {
  const matches: MatchRecord[] = Array.from({ length: 120 }, (_, index) => {
    const year = index < 60 ? 2025 : 2026
    const date = `${year}-01-${String(index % 28 + 1).padStart(2, '0')}`
    return {
      id: `sample-game-${index}`, officialMatchId: `sample-series-${index}-${'s'.repeat(6000)}`, sourceProvider: 'seed',
      date, datetimeUtc: `${date}T12:00:00.000Z`, season: year, event: 'Sample season', phase: 'Regular season', region: 'LCK', league: 'LCK',
      teamAKills: 10, teamBKills: 5, teamAGold: 60_000, teamBGold: 55_000, patch: '', bestOf: 1, bestOfBasis: 'provider', tier: 'regional-regular',
      teamA: 'Alpha', teamB: 'Beta', winner: index % 2 ? 'Alpha' : 'Beta',
    }
  })
  const data = createStaticRankingData({
    matches, teams: { Alpha: { name: 'Alpha', code: 'ALP', league: 'LCK', region: 'LCK' }, Beta: { name: 'Beta', code: 'BET', league: 'LCK', region: 'LCK' } },
    rosters: {}, generatedAt: '2026-10-02T00:00:00.000Z', dataMode: 'seeded-sample', source: 'Synthetic archive navigation fixture',
  })
  const plan = createPublicArtifactWritePlan(data)
  const entries: Array<{ logicalPath: string; digest: string; bytes: number }> = []
  const objects = new Map<string, string>()
  const nodes2025 = new Set<string>()
  for (const write of plan.writes) {
    const prepared = prepareSemanticArtifact(write.value)
    entries.push({ logicalPath: `/data/${write.relativePath}`, digest: prepared.digest, bytes: prepared.bytes })
    for (const object of [...(prepared.children ?? []), prepared]) {
      objects.set(`/data/objects/sha256/${object.digest}`, object.canonicalJson)
      for (const ref of archiveReferences(object.semantic.content)) if (ref.year === '2025') nodes2025.add(`/data/objects/sha256/${ref.sha256}`)
    }
  }
  assert.ok(nodes2025.size)
  const meta = plan.manifest.artifactMeta
  assert.ok(meta)
  const manifest = createGenerationManifest({ generationId: meta.runId, rootManifest: plan.manifest, entries })
  let hold2025 = false
  const pending: Array<() => void> = []
  const release = () => { hold2025 = false; pending.splice(0).forEach((respond) => respond()) }
  const fixture: BrowserFixture = { name: 'matches-year-address-fixture', configureServer(server) {
    server.middlewares.use((request, response, next) => {
      const path = new URL(request.url ?? '/', 'http://fixture.invalid').pathname
      if (!path.startsWith('/data/')) return next()
      const body = path === '/data/ranking-summary.json' ? JSON.stringify(manifest) : objects.get(path)
      response.setHeader('content-type', 'application/json')
      response.statusCode = body ? 200 : 404
      if (hold2025 && nodes2025.has(path)) { pending.push(() => response.end(body)); return }
      response.end(body ?? '{}')
    })
  } }
  const server = await startBrowserFixture(fixture)
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
  try {
    const address = server.httpServer!.address()
    assert.ok(address && typeof address !== 'string')
    const base = `http://127.0.0.1:${address.port}`
    const executablePath = chromium.executablePath()
    browser = await chromium.launch(existsSync(executablePath) ? { headless: true } : { headless: true, channel: 'chrome' })
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
    page.setDefaultTimeout(5_000)
    page.setDefaultNavigationTimeout(30_000)
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    const filters = 'scope=all&team=Alpha&league=LCK&event=Sample+season&size=50'
    const addressText2026 = `/pro/matches?${filters}&matchesYear=2026&page=2`
    const addressText2025 = `/pro/matches?${filters}&matchesYear=2025&page=2`
    const rows = page.locator('table tbody tr')
    const pager = page.getByLabel('Match history pagination', { exact: true })
    const year = page.getByLabel('Calendar year played')
    const query = () => new URLSearchParams(new URL(page.url()).search)
    const request2025 = () => page.waitForRequest((request) => nodes2025.has(new URL(request.url()).pathname))
    async function expectHeld(expected: string) {
      await page.getByText('Loading match history', { exact: true }).waitFor()
      await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
      assert.equal(await rows.count(), 0, 'the old year must not remain visible')
      assert.deepEqual([...query()].sort(), [...new URLSearchParams(expected)].sort())
    }

    await t.test('a year control resets page two before loading and reload keeps the requested filters', async () => {
      await page.goto(`${base}${addressText2026}`)
      await pager.getByText('Page 2 of 2', { exact: true }).waitFor({ timeout: 10_000 })
      await rows.nth(9).waitFor()
      await year.selectOption('2026')
      assert.equal(query().get('page'), '2', 'selecting the effective year must keep the page')
      hold2025 = true
      const requested = request2025()
      await year.selectOption('2025')
      await requested
      await expectHeld(`${filters}&matchesYear=2025`)
      const reloaded = request2025()
      await page.reload()
      await reloaded
      await expectHeld(`${filters}&matchesYear=2025`)
      release()
      await pager.getByText('Page 1 of 2', { exact: true }).waitFor()
      await rows.nth(49).waitFor()
      assert.equal(await year.inputValue(), '2025')
      assert.equal(await rows.count(), 50)
      assert.ok((await rows.allTextContents()).every((row) => row.includes('2025')))
      assert.deepEqual([...query()].sort(), [...new URLSearchParams(`${filters}&matchesYear=2025`)].sort())
    })

    await t.test('All clears the year and page while preserving the other filters', async () => {
      release()
      await page.goto(`${base}${addressText2025}`)
      await pager.getByText('Page 2 of 2', { exact: true }).waitFor()
      await rows.nth(9).waitFor()
      await year.selectOption('All')
      await pager.getByText('Page 1 of 3', { exact: true }).waitFor()
      await rows.nth(49).waitFor()
      await page.waitForFunction(() => !new URLSearchParams(location.search).has('matchesYear'))
      assert.deepEqual([...query()].sort(), [...new URLSearchParams(filters)].sort())
    })

    await t.test('back and forward retain the addressed year and page while its catalog is held', async () => {
      release()
      await page.goto(`${base}${addressText2026}&freshHistory`)
      await pager.getByText('Page 2 of 2', { exact: true }).waitFor()
      await rows.nth(9).waitFor()
      hold2025 = true
      const requested = request2025()
      await page.evaluate((addressText) => { history.pushState(null, '', addressText); window.dispatchEvent(new Event('routevisit')) }, addressText2025)
      await requested
      await expectHeld(`${filters}&matchesYear=2025&page=2`)
      await page.goBack()
      await pager.getByText('Page 2 of 2', { exact: true }).waitFor()
      await rows.nth(9).waitFor()
      assert.equal(await year.inputValue(), '2026')
      assert.equal(query().get('page'), '2')
      await page.goForward()
      await expectHeld(`${filters}&matchesYear=2025&page=2`)
      assert.ok(pending.length > 0)
      release()
      await pager.getByText('Page 2 of 2', { exact: true }).waitFor()
      await rows.nth(9).waitFor()
      assert.equal(await year.inputValue(), '2025')
      assert.equal(await rows.count(), 10)
      assert.equal(query().get('page'), '2')
    })
    assert.deepEqual(errors, [])
  } finally { release(); await browser?.close(); await server.close() }
})

test('Matches event choices and addressed pages survive catalog loading and real document reloads', { timeout: 90_000 }, async (t) => {
  const matches: MatchRecord[] = Array.from({ length: 66 }, (_, index) => {
    const year = index < 31 ? 2025 : 2026
    const event = index < 27 ? 'DCup 2025' : index === 27 ? 'Demacia Cup 2025' : index < 31 ? 'Unknown Invitational 2025' : index === 65 ? 'First Stand 2026' : 'LCK 2026 Spring'
    const league = index < 28 ? 'LPL' : index < 31 ? 'LEC' : index === 65 ? 'FST' : 'LCK'
    const region = index < 28 ? 'LPL' : index < 31 ? 'LEC' : index === 65 ? 'International' : 'LCK'
    const datetimeUtc = new Date(Date.UTC(year, 0, 1) + index * 60_000).toISOString()
    return {
      id: `matches-address-game-${index}`, officialMatchId: `matches-address-series-${index}`,
      sourceProvider: index === 27 ? 'leaguepedia-cargo' : 'oracles-elixir',
      date: datetimeUtc.slice(0, 10), datetimeUtc, season: year, event, league, region,
      phase: 'Regular season', patch: '', bestOf: 1, bestOfBasis: 'provider', tier: 'regional-regular',
      teamAKills: 10, teamBKills: 5, teamAGold: 60_000, teamBGold: 55_000,
      teamA: 'Alpha', teamB: 'Beta', winner: index % 2 ? 'Alpha' : 'Beta',
    }
  })
  const data = createStaticRankingData({
    matches, teams: {
      Alpha: { name: 'Alpha', code: 'ALP', league: 'LCK', region: 'LCK' },
      Beta: { name: 'Beta', code: 'BET', league: 'LCK', region: 'LCK' },
    }, rosters: {}, generatedAt: '2026-02-01T00:00:00.000Z', dataMode: 'seeded-sample',
  })
  const plan = createPublicArtifactWritePlan(data)
  const entries: Array<{ logicalPath: string; digest: string; bytes: number }> = []
  const objects = new Map<string, string>()
  for (const write of plan.writes) {
    const prepared = prepareSemanticArtifact(write.value)
    entries.push({ logicalPath: `/data/${write.relativePath}`, digest: prepared.digest, bytes: prepared.bytes })
    for (const object of [...(prepared.children ?? []), prepared]) objects.set(`/data/objects/sha256/${object.digest}`, object.canonicalJson)
  }
  const meta = plan.manifest.artifactMeta
  assert.ok(meta)
  const manifest = createGenerationManifest({ generationId: meta.runId, rootManifest: plan.manifest, entries })
  const catalogEntry = entries.find((entry) => entry.logicalPath === `/data/${publicMatchHistoryShardPath('All__All__All')}`)
  assert.ok(catalogEntry)
  const catalogPath = `/data/objects/sha256/${catalogEntry.digest}`
  const snapshotUrl = new URL(plan.manifest.snapshotIndex['2026__All__All'].url, 'http://fixture.invalid')
  const snapshotEntry = entries.find((entry) => entry.logicalPath === snapshotUrl.pathname)
  assert.ok(snapshotEntry)
  const snapshotPath = `/data/objects/sha256/${snapshotEntry.digest}`
  const checkpointUrl = new URL(plan.manifest.snapshotIndex['2026__All__All__split-1'].url, 'http://fixture.invalid')
  const checkpointEntry = entries.find((entry) => entry.logicalPath === checkpointUrl.pathname)
  assert.ok(checkpointEntry)
  const checkpointPath = `/data/objects/sha256/${checkpointEntry.digest}`
  let holdCatalog = false
  const pendingCatalog: Array<() => void> = []
  let holdSnapshot = false
  const pendingSnapshot: Array<() => void> = []
  const fixture: BrowserFixture = { name: 'matches-address-fixture', configureServer(server) {
    server.middlewares.use((request, response, next) => {
      const path = new URL(request.url ?? '/', 'http://fixture.invalid').pathname
      if (!path.startsWith('/data/')) return next()
      const body = path === '/data/ranking-summary.json' ? JSON.stringify(manifest) : objects.get(path)
      response.setHeader('content-type', 'application/json')
      response.statusCode = body ? 200 : 404
      if (holdCatalog && path === catalogPath) { pendingCatalog.push(() => response.end(body)); return }
      if (holdSnapshot && (path === snapshotPath || path === checkpointPath)) { pendingSnapshot.push(() => response.end(body)); return }
      response.end(body ?? '{}')
    })
  } }
  const server = await startBrowserFixture(fixture)
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
  try {
    const address = server.httpServer!.address()
    assert.ok(address && typeof address !== 'string')
    const base = `http://127.0.0.1:${address.port}`
    const executablePath = chromium.executablePath()
    browser = await chromium.launch(existsSync(executablePath) ? { headless: true } : { headless: true, channel: 'chrome' })
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
    page.setDefaultTimeout(5_000)
    page.setDefaultNavigationTimeout(30_000)
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    const rows = page.locator('table tbody tr')
    const pager = page.getByLabel('Match history pagination', { exact: true })
    const pageTwo = '/pro/matches?scope=all&matchesYear=2025&event=DCup+2025&page=2'
    let documentId = 0
    async function navigate(addressText: string) {
      await page.setViewportSize({ width: 1280, height: 800 })
      await page.goto(`${base}${addressText}&matchesCase=${++documentId}`)
    }

    await t.test('distinct Event labels retain raw filtering and fit narrow layouts', async () => {
      await navigate('/pro/matches?scope=all&matchesYear=2025')
      const event = page.getByRole('combobox', { name: 'Event', exact: true })
      await event.waitFor()
      const options = await event.locator('option').evaluateAll((options) => options.map((option) => ({ value: option.getAttribute('value'), label: option.textContent })))
      assert.ok(options.some((option) => option.value === 'DCup 2025' && option.label === 'Demacia Cup 2025 · 27 series (DCup 2025)'))
      assert.ok(options.some((option) => option.value === 'Demacia Cup 2025' && option.label === 'Demacia Cup 2025 · 1 series (Demacia Cup 2025)'))
      assert.ok(options.some((option) => option.value === 'Unknown Invitational 2025' && option.label === option.value))
      assert.equal(new Set(options.map((option) => option.label)).size, options.length)
      await event.selectOption('Demacia Cup 2025')
      await rows.first().getByText('Demacia Cup 2025', { exact: true }).waitFor()
      assert.equal(await rows.count(), 1)
      await pager.getByText('1–1 of 1', { exact: true }).waitFor()
      await page.waitForFunction(() => new URLSearchParams(location.search).get('event') === 'Demacia Cup 2025')
      await event.selectOption('DCup 2025')
      await rows.nth(24).getByText('Demacia Cup 2025', { exact: true }).waitFor()
      await pager.getByText('1–25 of 27', { exact: true }).waitFor()
      for (const width of [390, 320]) {
        await page.setViewportSize({ width, height: 844 })
        await page.waitForFunction(() => !document.querySelector('[aria-label="Match history results"] table'))
        assert.equal(await event.inputValue(), 'DCup 2025')
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `no overflow at ${width}px`)
        await event.selectOption('Demacia Cup 2025')
        await pager.getByText('1–1 of 1', { exact: true }).waitFor()
        await page.getByLabel('Match history results').getByText('Demacia Cup 2025', { exact: true }).filter({ visible: true }).first().waitFor()
        await event.selectOption('DCup 2025')
        await pager.getByText('1–25 of 27', { exact: true }).waitFor()
      }
      await page.setViewportSize({ width: 1280, height: 800 })
    })

    await t.test('pager links, actual reload and fresh documents retain the two-row final page', async () => {
      await navigate('/pro/matches?scope=all&matchesYear=2025&event=DCup+2025')
      await rows.nth(24).waitFor()
      await page.getByRole('button', { name: 'Next page', exact: true }).click()
      await pager.getByText('26–27 of 27', { exact: true }).waitFor()
      await rows.nth(1).waitFor()
      assert.equal(await rows.count(), 2)
      await page.waitForFunction(() => new URLSearchParams(location.search).get('page') === '2')
      const firstRows = await rows.allTextContents()
      const before = await page.evaluate(() => performance.timeOrigin)
      await page.reload()
      await pager.getByText('Page 2 of 2', { exact: true }).waitFor()
      await rows.nth(1).waitFor()
      assert.equal(await rows.count(), 2)
      assert.notEqual(await page.evaluate(() => performance.timeOrigin), before)
      assert.deepEqual(await rows.allTextContents(), firstRows)
      assert.equal(new URLSearchParams(new URL(page.url()).search).get('page'), '2')
      const fresh = await browser!.newPage()
      try {
        await fresh.goto(`${base}${pageTwo}`)
        await fresh.getByText('Page 2 of 2', { exact: true }).waitFor({ timeout: 5_000 })
        await fresh.locator('table tbody tr').nth(1).waitFor()
        assert.equal(await fresh.locator('table tbody tr').count(), 2)
        assert.equal(new URLSearchParams(new URL(fresh.url()).search).get('page'), '2')
      } finally { await fresh.close() }
    })

    await t.test('delayed catalogs retain valid pages and clamp out-of-range pages only after loading', async () => {
      for (const requested of [2, 99]) {
        holdCatalog = true
        const requestedCatalog = page.waitForRequest((request) => new URL(request.url()).pathname === catalogPath)
        await navigate(pageTwo.replace('page=2', `page=${requested}`))
        await requestedCatalog
        await page.getByText('Loading match history', { exact: true }).waitFor()
        await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
        assert.equal(new URLSearchParams(new URL(page.url()).search).get('page'), String(requested), 'loading must not erase or clamp the addressed page')
        holdCatalog = false
        pendingCatalog.splice(0).forEach((respond) => respond())
        await pager.getByText('Page 2 of 2', { exact: true }).waitFor()
        await rows.nth(1).waitFor()
        assert.equal(await rows.count(), 2)
        await page.waitForFunction(() => new URLSearchParams(location.search).get('page') === '2')
      }
      await navigate('/pro/matches?scope=all&matchesYear=2025&team=Nobody&page=7')
      await page.getByText('No series match these filters', { exact: true }).waitFor()
      assert.equal(await pager.count(), 0, 'an empty result shows no pager')
      await page.waitForFunction(() => !new URLSearchParams(location.search).has('page'))
    })

    await t.test('compatible league changes retain events while filters, years and scopes reset pages', async () => {
      await navigate(pageTwo)
      await pager.getByText('Page 2 of 2', { exact: true }).waitFor()
      await page.getByRole('navigation', { name: 'League filter' }).getByRole('link', { name: 'LPL', exact: true }).click()
      await pager.getByText('Page 1 of 2', { exact: true }).waitFor()
      assert.equal(await page.getByRole('combobox', { name: 'Event', exact: true }).inputValue(), 'DCup 2025')
      await pager.getByText('1–25 of 27', { exact: true }).waitFor()
      await page.getByRole('navigation', { name: 'League filter' }).getByRole('link', { name: 'LEC', exact: true }).click()
      await pager.getByText('1–3 of 3', { exact: true }).waitFor()
      assert.equal(await page.getByRole('combobox', { name: 'Event', exact: true }).inputValue(), 'All')
      await page.getByRole('button', { name: 'Clear filters', exact: true }).click()
      await page.getByRole('button', { name: 'Next page', exact: true }).click()
      await pager.getByText('Page 2 of 2', { exact: true }).waitFor()
      await page.getByLabel('Calendar year played').selectOption('2026')
      await pager.getByText('1–25 of 35', { exact: true }).waitFor()
      await pager.getByText('Page 1 of 2', { exact: true }).waitFor()
      await page.getByLabel('Calendar year played').selectOption('2025')
      await pager.getByText('1–25 of 31', { exact: true }).waitFor()
      await pager.getByText('Page 1 of 2', { exact: true }).waitFor()
      await page.getByRole('button', { name: 'Next page', exact: true }).click()
      await pager.getByText('Page 2 of 2', { exact: true }).waitFor()
      await page.getByRole('group', { name: 'Season', exact: true }).getByRole('button', { name: '2025', exact: true }).click()
      await page.waitForFunction(() => new URLSearchParams(location.search).get('scope') === 'season:2025')
      await pager.getByText('Page 1 of 2', { exact: true }).waitFor()
      await page.getByRole('group', { name: 'Season', exact: true }).getByRole('button', { name: 'All seasons', exact: true }).click()
      await page.waitForFunction(() => new URLSearchParams(location.search).get('scope') === 'all')
      await pager.getByText('Page 1 of 2', { exact: true }).waitFor()
      await page.waitForFunction(() => !new URLSearchParams(location.search).has('page'))
    })

    await t.test('user scope changes reset pages across cold snapshot remounts without changing addressed navigation', async () => {
      await page.addInitScript(() => {
        Object.defineProperty(navigator, 'connection', { configurable: true, value: { saveData: true } })
      })
      holdSnapshot = true
      await navigate('/pro/matches?scope=all')
      await rows.nth(24).waitFor()
      await page.getByRole('button', { name: 'Next page', exact: true }).click()
      await pager.getByText('Page 2 of 3', { exact: true }).waitFor()
      await page.waitForFunction(() => new URLSearchParams(location.search).get('page') === '2')
      const requestedSnapshot = page.waitForRequest((request) => new URL(request.url()).pathname === snapshotPath)
      await page.getByRole('group', { name: 'Season', exact: true }).getByRole('button', { name: '2026', exact: true }).click()
      await requestedSnapshot
      await page.getByText('Loading 2026 source season', { exact: true }).waitFor()
      await page.waitForFunction(() => !document.querySelector('[aria-label="Match history results"]'))
      assert.ok(pendingSnapshot.length > 0, 'the selected scope must require an uncached snapshot')
      holdSnapshot = false
      pendingSnapshot.splice(0).forEach((respond) => respond())
      await pager.getByText(/Page [12] of 2/).waitFor()
      await rows.nth(9).waitFor()
      console.log('Cold scope control receipt:', JSON.stringify({ addressText: (new URL(page.url()).pathname + new URL(page.url()).search), pager: await pager.innerText(), rows: await rows.count(), errors }))
      await pager.getByText('Page 1 of 2', { exact: true }).waitFor()
      await pager.getByText('1–25 of 35', { exact: true }).waitFor()
      assert.equal(await rows.count(), 25)
      await page.waitForFunction(() => !new URLSearchParams(location.search).has('page'))

      await page.getByRole('button', { name: 'Next page', exact: true }).click()
      await pager.getByText('Page 2 of 2', { exact: true }).waitFor()
      await page.getByRole('group', { name: 'Season', exact: true }).getByRole('button', { name: '2026', exact: true }).click()
      await pager.getByText('Page 2 of 2', { exact: true }).waitFor()
      assert.equal(new URLSearchParams(new URL(page.url()).search).get('page'), '2', 'selecting the current scope is a no-op')

      holdSnapshot = true
      const requestedCheckpoint = page.waitForRequest((request) => new URL(request.url()).pathname === checkpointPath)
      await page.getByRole('button', { name: 'First Stand', exact: true }).click()
      await requestedCheckpoint
      await page.waitForFunction(() => !document.querySelector('[aria-label="Match history results"]'))
      assert.ok(pendingSnapshot.length > 0, 'the checkpoint must also require an uncached snapshot')
      holdSnapshot = false
      pendingSnapshot.splice(0).forEach((respond) => respond())
      await pager.getByText('Page 1 of 2', { exact: true }).waitFor()
      await rows.nth(24).waitFor()
      await page.waitForFunction(() => new URLSearchParams(location.search).get('scope') === 'season:2026:checkpoint:split-1' && !new URLSearchParams(location.search).has('page'))
      await page.getByRole('button', { name: 'Next page', exact: true }).click()
      await pager.getByText('Page 2 of 2', { exact: true }).waitFor()
      await page.getByRole('button', { name: 'First Stand', exact: true }).click()
      await pager.getByText('Page 2 of 2', { exact: true }).waitFor()
      await page.getByRole('button', { name: 'Full year', exact: true }).click()
      await pager.getByText('Page 1 of 2', { exact: true }).waitFor()
      await page.getByRole('button', { name: 'Next page', exact: true }).click()
      await pager.getByText('Page 2 of 2', { exact: true }).waitFor()
      await page.getByRole('button', { name: 'First Stand', exact: true }).click()
      await pager.getByText('Page 1 of 2', { exact: true }).waitFor()

      await page.getByRole('group', { name: 'Season', exact: true }).getByRole('button', { name: 'All seasons', exact: true }).click()
      await pager.getByText('Page 1 of 3', { exact: true }).waitFor()
      await rows.nth(24).waitFor()
      await page.getByRole('button', { name: 'Next page', exact: true }).click()
      await pager.getByText('Page 2 of 3', { exact: true }).waitFor()
      await page.getByRole('group', { name: 'Season', exact: true }).getByRole('button', { name: '2026', exact: true }).click()
      await pager.getByText('Page 1 of 2', { exact: true }).waitFor()

      await navigate('/pro/matches?scope=all')
      await pager.getByText('Page 1 of 3', { exact: true }).waitFor()
      await page.evaluate(() => { history.pushState(null, '', '/pro/matches?scope=season:2026&page=2'); window.dispatchEvent(new Event('routevisit')) })
      await pager.getByText('Page 2 of 2', { exact: true }).waitFor()
      await rows.nth(9).waitFor()
      assert.equal(await rows.count(), 10)
      assert.equal(new URLSearchParams(new URL(page.url()).search).get('page'), '2', 'address restoration must keep its explicitly requested page')
    })
    await t.test('an address change keeps page two when both scope snapshots are cached', async () => {
      await navigate('/pro/matches?scope=all')
      await pager.getByText('Page 1 of 3', { exact: true }).waitFor()
      await page.getByRole('group', { name: 'Season', exact: true }).getByRole('button', { name: '2026', exact: true }).click()
      await pager.getByText('Page 1 of 2', { exact: true }).waitFor()
      await rows.nth(24).waitFor()
      await page.getByRole('group', { name: 'Season', exact: true }).getByRole('button', { name: 'All seasons', exact: true }).click()
      await pager.getByText('Page 1 of 3', { exact: true }).waitFor()
      await rows.nth(24).waitFor()
      const documentTime = await page.evaluate(() => performance.timeOrigin)
      await page.evaluate(() => { history.pushState(null, '', '/pro/matches?scope=season:2026&page=2'); window.dispatchEvent(new Event('routevisit')) })
      await pager.getByText('Page 2 of 2', { exact: true }).waitFor()
      await rows.nth(9).waitFor()
      assert.equal(await rows.count(), 10)
      assert.equal(new URLSearchParams(new URL(page.url()).search).get('page'), '2')
      assert.equal(await page.evaluate(() => performance.timeOrigin), documentTime)
    })
    await t.test('an address change waits for the addressed year before clamping its page', async () => {
      await navigate('/pro/matches?scope=all&matchesYear=2025&event=Unknown+Invitational+2025')
      await pager.getByText('1–3 of 3', { exact: true }).waitFor()
      await page.evaluate(() => { history.pushState(null, '', '/pro/matches?scope=all&matchesYear=2026&event=LCK+2026+Spring&page=2'); window.dispatchEvent(new Event('routevisit')) })
      await pager.getByText('Page 2 of 2', { exact: true }).waitFor()
      await rows.nth(8).waitFor()
      assert.equal(await rows.count(), 9)
      assert.equal(await page.getByLabel('Calendar year played').inputValue(), '2026')
      assert.equal(new URLSearchParams(new URL(page.url()).search).get('page'), '2')
    })
    assert.deepEqual(errors, [])
  } finally {
    holdCatalog = false
    pendingCatalog.splice(0).forEach((respond) => respond())
    holdSnapshot = false
    pendingSnapshot.splice(0).forEach((respond) => respond())
    await browser?.close()
    await server.close()
  }
})
