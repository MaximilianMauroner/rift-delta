import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import type { Manifest } from 'vite'
import { startBrowserFixture, type BrowserFixture } from './fixtures/browserFixture'
import { frontendResilienceFixture } from './fixtures/frontendResilienceFixture'

test('Regions and Matches recover and follow addressed state', { timeout: 60_000 }, async (t) => {
  const { bodies, pagePaths } = frontendResilienceFixture()
  assert.ok(pagePaths.size > 0)
  const outDir = process.env.RIFT_BROWSER_TEST_BUILD_DIR
  const manifest: Manifest | undefined = outDir
    ? JSON.parse(await readFile(join(outDir, '.vite', 'manifest.json'), 'utf8'))
    : undefined
  let failPages = false
  const fixture: BrowserFixture = { name: 'frontend-resilience-fixture', configureServer(server) {
    server.middlewares.use((request, response, next) => {
      const path = new URL(request.url ?? '/', 'http://fixture.invalid').pathname
      if (!path.startsWith('/data/')) return next()
      const body = failPages && pagePaths.has(path) ? undefined : bodies.get(path)
      response.setHeader('content-type', 'application/json')
      response.statusCode = body ? 200 : 503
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
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } })
    page.setDefaultTimeout(5_000)
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'connection', { configurable: true, value: { saveData: true } })
    })
    // The dev server compiles the app and the Regions view on the first load,
    // which can outlast a 5 s step on a busy machine. Save-Data stops preloading.
    await page.goto(`${base}/pro/regions?scope=all`, { timeout: 60_000 })
    await page.getByTitle('Open LCK region detail', { exact: true }).waitFor({ timeout: 60_000 })

    await t.test('an international Bo2 draw retains half-win credits in the record', async () => {
      await page.goto(`${base}/pro/regions?scope=all`)
      const region = page.getByTitle('Open LCK region detail', { exact: true })
      await region.waitFor()
      const facts = region.locator('..').locator('details')
      await facts.locator('summary').click()
      assert.match(await facts.innerText(), /International record\s+0\.5–0\.5/)
      assert.equal(await page.getByText(/0\.5–0\.5 intl$/).count(), 2, 'both chart captions must keep the half-win record')
    })

    await t.test('an international Bo2 draw has a draw label for either region', async () => {
      await page.goto(`${base}/pro/regions?draw=1&scope=all&regionDetail=LCK`)
      await page.getByText('Matches and score history', { exact: true }).click()
      const draw = page.getByRole('article').filter({ hasText: 'Synthetic international draw' })
      await draw.waitFor()
      assert.ok((await draw.innerText()).includes('Region draw'), 'the region must show a draw for a 1-1 series')
      assert.ok(!(await draw.innerText()).includes('Region loss'))
      await page.goto(`${base}/pro/regions?draw=2&scope=all&regionDetail=LEC`)
      await page.getByText('Matches and score history', { exact: true }).click()
      await draw.waitFor()
      assert.ok((await draw.innerText()).includes('Region draw'))
    })

    await t.test('changing the Matches address updates the team filter and visible series without reload', async () => {
      await page.goto(`${base}/pro/matches?scope=all&team=T1`)
      const rows = page.locator('table tbody tr')
      await rows.nth(1).waitFor()
      const documentTime = await page.evaluate(() => performance.timeOrigin)
      await page.evaluate(() => { history.pushState(null, '', '/pro/matches?scope=all&team=G2'); window.dispatchEvent(new Event('routevisit')) })
      await page.waitForFunction(() => document.querySelector<HTMLInputElement>('input[type="search"]')?.value === 'G2')
      assert.equal(await rows.count(), 1)
      assert.match(await rows.first().innerText(), /G2/)
      assert.equal(await page.evaluate(() => performance.timeOrigin), documentTime)
      await page.goBack()
      await rows.nth(1).waitFor()
      assert.equal(await page.getByRole('searchbox', { name: 'Find a team' }).inputValue(), 'T1')
    })

    await t.test('a failed match page can be retried without losing the filters', async () => {
      failPages = true
      await page.goto(`${base}/pro/matches?retry=1&scope=all&team=G2`)
      const alert = page.getByRole('alert').filter({ hasText: /503/ })
      await alert.waitFor()
      failPages = false
      await alert.getByRole('button', { name: 'Retry', exact: true }).click()
      await page.locator('table tbody tr').waitFor()
      assert.equal(await page.getByRole('searchbox', { name: 'Find a team' }).inputValue(), 'G2')
      assert.equal(await alert.count(), 0)
    })

    await t.test('the league plates keep minor league filters reachable by keyboard and pointer', async () => {
      await page.goto(`${base}/pro/matches?scope=all`)
      const leagues = page.getByRole('navigation', { name: 'League filter' })
      const more = leagues.locator('summary')
      await more.focus()
      await more.press('Enter')
      await leagues.getByRole('link', { name: 'MSI', exact: true }).click()
      await page.waitForFunction(() => new URLSearchParams(location.search).get('league') === 'MSI')
      await page.waitForFunction(() => document.querySelectorAll('table tbody tr').length === 1)
      assert.match(await page.locator('table tbody tr').innerText(), /G2/)
      await page.reload()
      const selected = leagues.getByRole('link', { name: 'MSI', exact: true })
      await selected.waitFor()
      assert.equal(await selected.getAttribute('aria-current'), 'true')
      assert.equal(await selected.evaluate((plate) => getComputedStyle(plate).color), 'rgb(244, 247, 253)')
      assert.equal(await selected.evaluate((plate) => getComputedStyle(plate).backgroundColor), 'rgb(83, 65, 126)')
      await more.click()
      assert.equal(await selected.isVisible(), false)
      await more.click()
      await selected.waitFor()
      await leagues.getByRole('link', { name: 'All leagues', exact: true }).click()
      await page.waitForFunction(() => document.querySelectorAll('table tbody tr').length === 2)
      const touchPage = await browser!.newPage({ viewport: { width: 1280, height: 900 }, hasTouch: true })
      try {
        await touchPage.goto(`${base}/pro/matches?scope=all`)
        const touchLeagues = touchPage.getByRole('navigation', { name: 'League filter' })
        await touchLeagues.locator('summary').tap()
        await touchLeagues.getByRole('link', { name: 'MSI', exact: true }).tap()
        await touchPage.waitForFunction(() => new URLSearchParams(location.search).get('league') === 'MSI')
      } finally {
        await touchPage.close()
      }
    })

    for (const [mode, module] of [
      ['matches', 'matches/MatchesView'],
      ['regions', 'regions/RegionsView'],
      ['tournaments', 'tournaments/TournamentsView'],
    ]) {
      await t.test(`a failed ${mode} chunk keeps the shell and other routes usable`, async () => {
        const source = `src/views/${module}.tsx`
        const chunk = manifest ? manifest[source]?.file : source
        assert.ok(chunk, `No browser build chunk for ${source}`)
        const isolated = await browser!.newPage()
        try {
          await isolated.route((url) => url.pathname === `/${chunk}`, (route) => route.fulfill({ status: 503, body: 'Synthetic local chunk failure' }))
          await isolated.goto(`${base}/pro/${mode}?scope=all`)
          await isolated.getByRole('button', { name: 'Reload page', exact: true }).waitFor()
          assert.equal(await isolated.getByRole('banner').count(), 1, 'a view failure must keep navigation')
          const navigation = isolated.getByRole('navigation', { name: 'Primary', exact: true }).filter({ visible: true })
          await navigation.getByRole('link', { name: 'Rankings', exact: true }).click()
          await isolated.getByRole('heading', { name: 'Team rankings', exact: true }).waitFor()
          assert.equal(await isolated.getByRole('button', { name: 'Reload page', exact: true }).count(), 0)
          await navigation.getByRole('link', { name: mode === 'regions' ? 'Matches' : 'Regions', exact: true }).click()
          await isolated.getByText(mode === 'regions' ? 'Series ledger' : 'Regional standings', { exact: true }).waitFor()
          await isolated.goto(`${base}/privacy`)
          await isolated.getByRole('heading', { name: 'Privacy policy', exact: true }).waitFor()
          await isolated.getByText(/public tournament feed in your browser's local storage/).waitFor()
        } finally { await isolated.close() }
      })
    }
  } finally {
    await browser?.close()
    await server.close()
  }
})
