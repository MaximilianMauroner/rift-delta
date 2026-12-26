import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { startBrowserFixture } from './fixtures/browserFixture'

test('advice for an earlier board cannot be used while the new advice loads', { timeout: 120_000 }, async t => {
  let hold: Promise<void> | undefined
  const server = await startBrowserFixture({
    name: 'draft',
    configureServer({ middlewares }) {
      middlewares.use(async (request, response, next) => {
        if (!request.url?.startsWith('/api/') && !request.url?.startsWith('/data/')) return next()
        // Without a model the page answers with its built-in preview. That is enough to make an answer slow.
        if (request.url === '/api/coach/draft/recommend') await hold
        response.statusCode = 404
        response.end()
      })
    },
  })
  t.after(() => server.close())
  const address = server.httpServer?.address()
  assert.ok(address && typeof address !== 'string')
  const browser = await chromium.launch(existsSync(chromium.executablePath()) ? {} : { channel: 'chrome' })
  t.after(() => browser.close())

  for (const width of [390, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } })
    page.setDefaultTimeout(10_000)
    await page.route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort())
    await page.goto(`http://127.0.0.1:${address.port}/coach/draft`)
    const summary = page.locator('summary').filter({ hasText: 'Full pick ranking' })
    await summary.click()
    const table = page.locator('table.draft-ranking')
    // Without its icon a champion shows two letters above the name.
    const first = async () => (await table.locator('tbody th').first().innerText()).split('\n').at(-1)!.trim()
    const best = await first()
    // Icons cannot load here and give way to letters, which changes the height of a row.
    await page.waitForLoadState('networkidle')
    const height = (await table.boundingBox())!.height

    let finish = () => {}
    hold = new Promise(resolve => { finish = resolve })
    await page.getByRole('button', { name: /^Blue ban 1/ }).click()
    await page.getByRole('dialog').getByRole('button', { name: new RegExp(best) }).click()
    const updating = page.getByRole('status').filter({ hasText: 'Updating…' })
    await updating.waitFor()
    assert.equal(await updating.evaluate(node => node.closest('[aria-busy="true"]')), null, 'the message is outside the part marked busy, so it is announced')
    // The old table keeps its place, but can be neither read nor used as current advice.
    assert.equal(await first(), best)
    assert.equal((await table.boundingBox())!.height, height, `the page does not jump at ${width}px`)
    assert.ok(await table.evaluate(node => !!node.closest('[inert]') && !!node.closest('[aria-busy="true"]')), `the old ranking is out of use at ${width}px`)
    assert.match(await summary.innerText(), /Updating…/)
    const locks = await page.locator('button').filter({ hasText: /^Lock/ }).evaluateAll(nodes => nodes.map(node => !!node.closest('[inert]')))
    assert.ok(locks.length && locks.every(Boolean), 'no Lock button works for the old advice')
    // The heading of the ranking still opens and closes it.
    await summary.press('Enter')
    assert.ok(await table.isHidden())
    await summary.press('Enter')
    assert.ok(await table.isVisible())

    finish()
    hold = undefined
    await page.waitForFunction(() => !document.querySelector('table.draft-ranking')?.closest('[inert]'))
    assert.notEqual(await first(), best, 'the banned champion leaves the ranking')
    assert.equal(await updating.count(), 0)
    assert.doesNotMatch(await summary.innerText(), /Updating…/)
    await page.close()
  }
})
