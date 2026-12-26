import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { previewReview } from '../src/domains/coach/reviewPreview'
import { startBrowserFixture } from './fixtures/browserFixture'

test('the replay selector sends the recorded ID even at the same second with the same label', async t => {
  const server = await startBrowserFixture({ name: 'review-purchases', configureServer() {} })
  t.after(() => server.close())
  const address = server.httpServer?.address()
  assert.ok(address && typeof address !== 'string')
  const browser = await chromium.launch(existsSync(chromium.executablePath()) ? {} : { channel: 'chrome' })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const review = previewReview({ lookup: 'DEMO_01' })
  review.scope = 'C5 · C2 replay'
  review.ledger = { individual: 0, shared: 0, unexplained: 0 }
  const player = review.players[0]
  player.playerId = '1'
  // Rust's recorded_item serializer checks this same wire fixture.
  player.purchases = JSON.parse(readFileSync(new URL('./fixtures/reviewPurchases.json', import.meta.url), 'utf8'))
  await page.route('**/*', route => route.request().url().startsWith('http://127.0.0.1:') ? route.continue() : route.abort())
  await page.route('**/api/**', route => route.fulfill({ json: {} }))
  await page.route('**/api/coach/review/match', route => {
    const { whatIf } = route.request().postDataJSON()
    const purchase = player.purchases.find(p => p.itemId === whatIf?.from)
    const simulation = purchase && { label: 'Simulation', timelineCurve: review.timelineCurve,
      change: { kind: 'item', playerId: '1', ...purchase, replacement: 'Long Sword' } }
    return route.fulfill({ json: { ...review, simulation } })
  })
  await page.goto('http://127.0.0.1:' + address.port + '/coach/review')
  const select = page.getByRole('combobox', { name: 'Change', exact: true })
  for (const [index, purchase] of player.purchases.entries()) {
    await select.selectOption(String(index))
    await page.getByRole('combobox', { name: 'Replace with', exact: true }).selectOption('Long Sword')
    const sent = page.waitForRequest(r => r.url().endsWith('/review/match'))
    await page.getByRole('button', { name: 'Run simulation' }).click()
    assert.deepEqual((await sent).postDataJSON().whatIf, { participantId: 1, minute: 1, from: purchase.itemId, itemId: 1036 })
    await page.getByRole('button', { name: 'Clear simulation' }).waitFor()
    assert.equal(await select.inputValue(), String(index))
  }
})
