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

  for (const width of [390, 768, 1440]) {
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
    // Rows are taller until their icons have loaded or failed.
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

    // An unfinished Riot ID, a pick made with it, a slow answer and Lock, one after the other.
    const teammate = page.locator('.draft-team[data-own="true"] .draft-slot[data-own="false"]').last()
    hold = new Promise(resolve => { finish = resolve })
    await teammate.locator('.draft-pick').click()
    const sheet = page.getByRole('dialog')
    await sheet.getByLabel('Teammate Riot ID (optional)').fill('Sample')
    await sheet.getByRole('alert').waitFor()
    assert.ok(await sheet.getByRole('button', { name: 'Save slot' }).isDisabled())
    await sheet.getByRole('button', { name: /Jinx/ }).click()
    await sheet.waitFor({ state: 'detached' })
    await updating.waitFor()
    assert.match(await teammate.innerText(), /Jinx/)
    assert.doesNotMatch(await teammate.innerText(), /Sample/, 'the unfinished Riot ID is not saved')
    const own = page.locator('.draft-slot[data-own="true"]')
    for (const lock of await page.locator('button').filter({ hasText: /^Lock/ }).all()) {
      assert.ok(await lock.evaluate(node => !!node.closest('[inert]')), 'every Lock is out of use')
    }
    assert.match(await own.innerText(), /Choose/)
    finish()
    hold = undefined
    await page.waitForFunction(() => !document.querySelector('table.draft-ranking')?.closest('[inert]'))
    const next = await first()
    // On phones the last Lock is the bar at the bottom, far from the advice.
    await page.locator('button:visible').filter({ hasText: /^Lock/ }).last().press('Enter')
    assert.match(await own.innerText(), new RegExp(next))
    assert.match(await own.innerText(), /Locked/)
    const heading = page.getByRole('heading', { name: 'Recommendations', exact: true })
    await page.waitForFunction(() => document.activeElement?.textContent === 'Recommendations' && !document.querySelector('table.draft-ranking')?.closest('[inert]'))
    await page.waitForLoadState('networkidle')
    const top = await heading.evaluate(node => node.getBoundingClientRect().top)
    assert.ok(top >= 0 && top < 450, `the heading of the new advice is in the upper half at ${width}px, not at ${top}`)
    assert.ok(await heading.evaluate(node => {
      const { left, top, height } = node.getBoundingClientRect()
      return node.contains(document.elementFromPoint(left + 4, top + height / 2))
    }), 'nothing covers it')

    // A champion taken out of the pool again keeps its place, and so does focus.
    await page.getByRole('button', { name: /Edit pool/ }).click()
    const last = sheet.locator('button[aria-pressed]').last()
    // Letters stand in for an icon that could not load, so only the lines after them count.
    const label = async () => (await last.innerText()).split('\n').slice(-2).join(' ')
    const name = await label()
    for (const pressed of ['true', 'false']) {
      await last.press('Enter')
      assert.equal(await label(), name, 'the list keeps its order while it is open')
      assert.equal(await last.getAttribute('aria-pressed'), pressed)
      assert.ok(await last.evaluate(node => {
        const { top, bottom } = node.getBoundingClientRect()
        return node === document.activeElement && top >= 0 && bottom <= innerHeight
      }), 'the pressed champion is in sight')
    }
    await page.close()
  }
})
