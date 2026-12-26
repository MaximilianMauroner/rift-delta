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
  async function draft(ids: number[] | undefined, initial = {}) {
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
      if (!sessionStorage.getItem('seeded')) {
        sessionStorage.setItem('seeded', 'true')
        for (const [name, value] of Object.entries(saved)) localStorage.setItem(name, JSON.stringify(value))
      }
    }, { 'pool.history': history, ...(ids && { [key('First')]: ids }), [key('Second')]: [86], ...initial })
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

  await t.test('a saved selection takes priority over stale history across failure and reload', async () => {
    const page = await draft([103], { 'pool.draft': { riotId: 'Second#EUW', platform: 'EUW1', queue: 'Solo', games: 100 } })
    assert.equal(await page.getByPlaceholder('gameName#tagLine').inputValue(), 'Second#EUW')
    await page.getByRole('button', { name: 'Link account' }).click()
    await page.getByText('Lookup failed').waitFor()
    await page.getByRole('button', { name: /Edit pool/ }).click()
    await page.locator('button[aria-pressed]').filter({ hasText: 'Annie' }).first().click()
    await page.reload()
    assert.deepEqual(await page.evaluate(keys => keys.map(k => JSON.parse(localStorage.getItem(k)!)),
      [key('First'), key('Second')]), [[103], [86, 1]])
    await page.getByRole('button', { name: /Edit pool/ }).click()
    await page.locator('button[aria-pressed=true]').filter({ hasText: 'Garen' }).waitFor()
    await page.close()
  })

  await t.test('Cancel goes back to the saved games and their own pool', async () => {
    const page = await draft([103], { 'pool.draft': { riotId: 'Second#EUW', platform: 'EUW1', queue: 'Solo', games: 100 } })
    await page.getByRole('button', { name: 'Cancel', exact: true }).click()
    await page.locator('.draft-account-summary').getByText('First#EUW', { exact: true }).waitFor()
    await page.getByRole('button', { name: /Edit pool/ }).click()
    const chosen = page.getByRole('dialog').locator('button[aria-pressed=true]')
    assert.equal(await chosen.count(), 1)
    await chosen.filter({ hasText: 'Ahri' }).waitFor()
    await page.close()
  })

  for (const selected of ['First', 'Second']) {
    await t.test(`unlinking restores the saved pool for ${selected} before edits and reload`, async () => {
      const draftInput = { riotId: 'First#EUW', platform: 'EUW1', queue: 'Solo', games: 100 }
      const page = await draft([103, 22], { 'pool.draft': draftInput })
      await page.getByRole('button', { name: 'Unlink account' }).waitFor()
      await page.evaluate(input => localStorage.setItem('pool.draft', JSON.stringify(input)),
        { ...draftInput, riotId: selected + '#EUW' })
      await page.getByRole('button', { name: 'Unlink account' }).press('Enter')
      assert.equal(await page.getByPlaceholder('gameName#tagLine').inputValue(), selected + '#EUW')
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Riot account', 'focus stays with the account')
      await page.getByRole('button', { name: /Edit pool/ }).click()
      await page.locator('button[aria-pressed]').filter({ hasText: 'Annie' }).first().click()
      await page.reload()
      assert.deepEqual(await page.evaluate(keys => keys.map(k => JSON.parse(localStorage.getItem(k)!)),
        ['pool.history', key('First'), key('Second')]),
      selected === 'First' ? [null, [103, 22, 1], [86]] : [null, [103, 22], [86, 1]])
      assert.equal(await page.getByPlaceholder('gameName#tagLine').inputValue(), selected + '#EUW')
      await page.getByRole('button', { name: /Edit pool/ }).click()
      await page.locator('button[aria-pressed=true]').filter({ hasText: 'Annie' }).waitFor()
      await page.close()
    })
  }

  await t.test('switching and unlinking hide previous advice while the next answer loads', async () => {
    const page = await draft([103])
    const cards = page.locator('#draft-recommendations')
    const pick = cards.getByText('Best pool pick', { exact: true })
    await pick.waitFor()
    await page.route('**/api/pool/lookup', route => route.fulfill({ json: {
      type: 'result', history: { ...history, account: { ...account, gameName: 'Second' } },
    } }))
    await page.getByRole('button', { name: 'Switch', exact: true }).click()
    await page.getByPlaceholder('gameName#tagLine').fill('Second#EUW')
    for (const name of ['Link account', 'Unlink account']) {
      let release!: () => void
      const hold = new Promise<void>(resolve => { release = resolve })
      await page.route('**/api/coach/draft/recommend', async route => {
        await hold
        await route.fallback()
      }, { times: 1 })
      const pending = page.waitForRequest(r => r.url().endsWith('/draft/recommend'))
      await page.getByRole('button', { name, exact: true }).click()
      await pending
      try {
        assert.equal(await pick.count(), 0, name)
        assert.equal(await page.getByText(/Full pick ranking/).count(), 0, name)
        assert.equal(await cards.getByText('Updating advice…').count(), 1, name)
      } finally {
        release()
      }
      await pick.waitFor()
    }
    await page.close()
  })

  await t.test('a late result cannot replace a newer account selection', async () => {
    const page = await draft([103])
    const selected = { riotId: 'Third#EUW', platform: 'EUW1', queue: 'Solo', games: 100 }
    await page.route('**/api/pool/lookup', async route => {
      await page.evaluate(input => localStorage.setItem('pool.draft', JSON.stringify(input)), selected)
      await route.fulfill({ body: JSON.stringify({ type: 'result', history: { ...history, account: { ...account, gameName: 'Second' } } }) })
    })
    await page.getByRole('button', { name: 'Switch', exact: true }).click()
    await page.getByPlaceholder('gameName#tagLine').fill('Second#EUW')
    await page.getByRole('button', { name: 'Link account' }).click()
    await page.getByRole('button', { name: /Link account|Switch/ }).first().waitFor()
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('pool.draft')!)), selected)
    await page.close()
  })

  await t.test('an inferred pool winner is never described as outside the pool', async () => {
    const match = history.matches[0]
    const matches = (ids: number[]) => ids.map((id, n) => ({ ...match, matchId: `EUW1_${200 + n}`,
      participants: match.participants.map((p, i) => i === match.selfIndex ? { ...p, championId: id, role: 'TOP' } : p) }))
    // One champion that is best in both ways gets one card. With two, the best overall pick has its own.
    for (const [ids, label] of [[[first], 'Best pool pick, also best overall'], [[first, second], 'Best overall pick']] as const) {
      const page = await draft(undefined, { 'pool.history': { ...history, matches: matches([...ids]) } })
      const asked = page.waitForRequest(r => {
        if (!r.url().endsWith('/draft/recommend')) return false
        const { userRole, pool } = r.postDataJSON()
        return userRole === 'MIDDLE' && !pool.length
      })
      await page.locator('label').filter({ hasText: 'Your role' }).locator('select').selectOption('MIDDLE')
      await asked
      const cards = page.locator('#draft-recommendations')
      await cards.getByText(label, { exact: true }).waitFor()
      await page.waitForFunction(() => !document.querySelector('.draft-advice')?.closest('[inert]'))
      assert.equal(await cards.getByText('Outside pool').count(), 0)
      await page.close()
    }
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
