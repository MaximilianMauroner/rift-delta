import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { champions } from '../src/domains/coach/catalog'
import { emptyBoard, previewDraft } from '../src/domains/coach/draftPreview'
import { ROLES } from '../src/domains/champions/types'
import { startBrowserFixture } from './fixtures/browserFixture'

const account = { gameName: 'First', tagLine: 'EUW', platform: 'EUW1' }
const history = {
  version: 1, queue: 'Solo', account, requestedGames: 100, listedGames: 1, fetchedAt: '2026-12-10T00:00:00Z',
  excluded: { otherPlatform: 0, otherQueue: 0, remakeOrShort: 0, earlySurrender: 0, malformed: 0 },
  matches: [{ matchId: 'EUW1_123', startedAt: '2026-12-09T00:00:00Z', patch: '16.24',
    durationSeconds: 1800, winnerTeamId: 100, selfIndex: 2, participants: champions.slice(0, 10).map((c, i) =>
      ({ teamId: i < 5 ? 100 : 200, championId: i === 2 ? 103 : c.id, role: ROLES[i % 5], won: i < 5 })) }],
}
const key = (name: string) => JSON.stringify(['coach.pool', 'EUW1', name + '#EUW', 'Solo'])

test('Draft keeps pool edits and recommendations tied to the selected champions', async t => {
  const server = await startBrowserFixture({ name: 'draft-pool', configureServer() {} })
  t.after(() => server.close())
  const address = server.httpServer?.address()
  assert.ok(address && typeof address !== 'string')
  const browser = await chromium.launch(existsSync(chromium.executablePath()) ? {} : { channel: 'chrome' })
  t.after(() => browser.close())
  const url = 'http://127.0.0.1:' + address.port + '/coach/draft'
  const advice = previewDraft(emptyBoard())
  const [first, second] = advice.ranking.map(row => row.championId)
  async function draft(ids: number[]) {
    const page = await browser.newPage()
    page.setDefaultTimeout(25_000)
    await page.route('**/*', route => route.request().url().startsWith('http://127.0.0.1:') ? route.continue() : route.abort())
    await page.route('**/api/**', route => route.fulfill({ json: {} }))
    await page.route('**/api/pool/lookup', route => route.fulfill({ status: 404, json: { error: 'Lookup failed' } }))
    await page.route('**/api/coach/draft/recommend', route => {
      const { pool, personalMatches } = route.request().postDataJSON()
      const eligible = pool.length ? pool : personalMatches ?? []
      const bestPoolPick = [second, first, 103].find(id => eligible.some((p: { championId: number }) => p.championId === id)) ?? null
      return route.fulfill({ json: { ...advice, bestPoolPick } })
    })
    await page.addInitScript(saved => {
      if (!localStorage.getItem('pool.history')) {
        for (const [name, value] of Object.entries(saved)) localStorage.setItem(name, JSON.stringify(value))
      }
    }, { 'pool.history': history, [key('First')]: ids, [key('Second')]: [86] })
    await page.goto(url)
    return page
  }

  await t.test('a failed account switch never copies the previous list to the new account', async () => {
    const page = await draft([103])
    await page.getByRole('button', { name: 'Switch', exact: true }).click()
    await page.getByPlaceholder('gameName#tagLine').fill('Second#EUW')
    await page.getByRole('button', { name: 'Link account' }).click()
    await page.getByText('Lookup failed').waitFor()
    await page.getByRole('button', { name: /Edit pool/ }).click()
    await page.locator('button[aria-pressed]').filter({ hasText: 'Annie' }).first().click()
    await page.reload()
    const saved = await page.evaluate(k => JSON.parse(localStorage.getItem(k)!), key('Second'))
    assert.deepEqual(saved, [86])
    await page.getByRole('button', { name: /Edit pool/ }).click()
    await page.locator('button[aria-pressed=true]').filter({ hasText: 'Annie' }).waitFor()
  })

  await t.test('removing the last champion keeps history from rebuilding the pool on reload', async () => {
    const page = await draft([103])
    await page.getByRole('button', { name: /Edit pool/ }).click()
    const request = () => page.waitForRequest(r => r.url().endsWith('/draft/recommend') && !r.postDataJSON().pool.length)
    const edited = request()
    await page.locator('button[aria-pressed]').filter({ hasText: 'Ahri' }).first().click()
    const cleared = (await edited).postDataJSON()
    const restored = request()
    await page.reload()
    const reloaded = (await restored).postDataJSON()
    assert.deepEqual([cleared.personalMatches, reloaded.personalMatches], [undefined, undefined])
  })

  await t.test('overall and personalized winners can both belong to the pool', async () => {
    for (const ids of [[second], [first, second]]) {
      const page = await draft(ids)
      const cards = page.locator('#draft-recommendations')
      await cards.getByText('Best overall pick', { exact: true }).waitFor()
      assert.equal(await cards.getByText('Outside pool').count(), ids.includes(first) ? 0 : 1)
      await page.close()
    }
  })
})
