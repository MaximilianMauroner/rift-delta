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
    await t.test('a failed match page can be retried without losing the filters', async () => {
      failPages = true
      await page.goto(`${base}/?retry=1#matches?scope=all&team=G2`)
      const alert = page.getByRole('alert').filter({ hasText: /503/ })
      await alert.waitFor({ timeout: 30_000 })
      failPages = false
      await alert.getByRole('button', { name: 'Retry', exact: true }).click()
      await page.locator('table tbody tr').waitFor()
      assert.equal(await page.getByRole('searchbox', { name: 'Find a team' }).inputValue(), 'G2')
      assert.equal(await alert.count(), 0)
    })

    await t.test('the sidebar keeps minor league filters reachable by keyboard and pointer', async () => {
      await page.goto(`${base}/#matches?scope=all`)
      const leagues = page.getByRole('navigation', { name: 'League filter' })
      const more = leagues.locator('summary')
      await more.focus()
      await more.press('Enter')
      await leagues.getByRole('link', { name: 'MSI', exact: true }).click()
      await page.waitForFunction(() => new URLSearchParams(location.hash.split('?')[1]).get('league') === 'MSI')
      await page.waitForFunction(() => document.querySelectorAll('table tbody tr').length === 1)
      assert.match(await page.locator('table tbody tr').innerText(), /G2/)
      await page.reload()
      const selected = leagues.getByRole('link', { name: 'MSI', exact: true })
      await selected.waitFor()
      assert.equal(await selected.getAttribute('aria-current'), 'true')
      await more.click()
      assert.equal(await selected.isVisible(), false)
      await more.click()
      await selected.waitFor()
      await leagues.getByRole('link', { name: 'All leagues', exact: true }).click()
      await page.waitForFunction(() => document.querySelectorAll('table tbody tr').length === 2)
    })

    await t.test('a failed Matches chunk keeps the shell and other routes usable', async () => {
      const source = 'src/views/matches/MatchesView.tsx'
      const chunk = manifest ? manifest[source]?.file : source
      assert.ok(chunk, `No browser build chunk for ${source}`)
      const isolated = await browser!.newPage()
      try {
        await isolated.route((url) => url.pathname === `/${chunk}`, (route) => route.fulfill({ status: 503, body: 'Synthetic local chunk failure' }))
        await isolated.goto(`${base}/#matches?scope=all`)
        await isolated.getByRole('button', { name: 'Reload page', exact: true }).waitFor()
        assert.equal(await isolated.getByRole('complementary', { name: 'Site sidebar' }).count(), 1, 'a view failure must keep navigation')
        const navigation = isolated.getByRole('navigation', { name: 'Primary', exact: true }).filter({ visible: true })
        await navigation.getByRole('link', { name: 'Rankings', exact: true }).click()
        await isolated.getByRole('heading', { name: 'Team Power Index', exact: true }).waitFor()
        assert.equal(await isolated.getByRole('button', { name: 'Reload page', exact: true }).count(), 0)
        await navigation.getByRole('link', { name: 'Regions', exact: true }).click()
        await isolated.getByText('Regional standings', { exact: true }).waitFor()
      } finally { await isolated.close() }
    })
  } finally {
    await browser?.close()
    await server.close()
  }
})
