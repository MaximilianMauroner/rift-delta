import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import test from 'node:test'
import { chromium, type Page } from 'playwright-core'
import { analyzeChampions } from '../src/domains/champions/analyze.ts'
import { blindPickEstimate, buildBlindPicks } from '../src/domains/champions/published.ts'
import { demoDataset } from '../tools/champions/demo.ts'
import { buildPublishedArtifacts } from '../tools/champions/publish.ts'
import { startBrowserFixture } from './fixtures/browserFixture'

/** What holds focus: the champion it opens, and the label or text that tells two controls for one champion apart. */
const focused = (page: Page) => page.evaluate(() => {
  const node = document.activeElement as HTMLElement
  return [node.dataset.champion ?? node.tagName, node.getAttribute('aria-label') ?? node.innerText.replace(/\s+/g, ' ').trim()]
})
const waitForFocus = async (page: Page, expected: string[], message: string) => {
  await page.waitForFunction(champion => (document.activeElement as HTMLElement).dataset.champion === champion, expected[0], { timeout: 5_000 }).catch(() => {})
  assert.deepEqual(await focused(page), expected, message)
}

test('Back returns a keyboard reader to the control that opened the champion', { timeout: 120_000 }, async t => {
  const { index, details } = buildPublishedArtifacts({
    analysis: analyzeChampions(demoDataset), champions: {}, caveat: 'Synthetic example.',
    samplingFrame: null, minRoleGames: 2, validation: null,
  })
  for (const row of index.tierRows) {
    const lane = details.get(row.championId)!.roles.find(entry => entry.role === row.role)!.enemySupported.filter(cell => cell.otherRole === row.role)
    row.blindPick = { ...row.blindPick, status: lane.length ? 'estimated' : 'unresolved', opponents: lane.length,
      includedGames: lane.reduce((sum, cell) => sum + cell.distinctGames, 0), matchups: undefined }
  }
  const summary = JSON.stringify(buildBlindPicks(index, details.values()))
  const older = JSON.stringify(index)
  for (const row of index.tierRows) {
    row.blindPick.matchups = blindPickEstimate(row, details.get(row.championId)!.roles.find(entry => entry.role === row.role)!.enemySupported)
  }
  const current = JSON.stringify(index)
  const pick = (id: number, group: string, value: number) => ({
    id, group, games: 4000, points: Array.from({ length: 34 }, (_, i) => (i < 17 ? -value : value)), margin: Array(34).fill(.2),
  })
  const other = { champions: [], unclear: [] }
  const curves = JSON.stringify({
    version: 1, createdAt: '2026-12-24T18:00:00Z', games: 12345, patches: ['16.23', '16.24'],
    roles: { TOP: { champions: [pick(1, 'Late-game monster', 1.5), pick(2, 'Early bully', -1)], unclear: [3, 4] },
      JUNGLE: other, MIDDLE: other, BOTTOM: other, UTILITY: other },
  })

  let served = current
  let detailStatus = 200
  let hold: Promise<void> | undefined
  let detailHold: Promise<void> | undefined
  const server = await startBrowserFixture({
    name: 'champion-focus',
    configureServer({ middlewares }) {
      middlewares.use(async (request, response, next) => {
        const path = request.url ?? ''
        if (path === '/data/champions/index.json') return void response.end(served)
        if (path === '/data/champions/early-or-late.json') {
          await hold
          return void response.end(curves)
        }
        if (path === index.detailBaseUrl + '/blind-picks.json') {
          await hold
          return void response.end(summary)
        }
        if (path.startsWith(index.detailBaseUrl + '/')) {
          await detailHold
          response.statusCode = detailStatus
          return void response.end(detailStatus === 200 ? JSON.stringify(details.get(parseInt(path.slice(index.detailBaseUrl.length + 1)))) : '')
        }
        if (path.startsWith('/data/')) {
          response.statusCode = 404
          return void response.end()
        }
        next()
      })
    },
  })
  t.after(() => server.close())
  const address = server.httpServer?.address()
  assert.ok(address && typeof address !== 'string')
  const browser = await chromium.launch(existsSync(chromium.executablePath()) ? {} : { channel: 'chrome' })
  t.after(() => browser.close())
  const list = `http://127.0.0.1:${address.port}/coach/champions?role=TOP`

  const open = async (path: string) => {
    const page = await browser.newPage()
    page.setDefaultTimeout(10_000)
    await page.route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort())
    await page.goto(path)
    return page
  }
  const back = (page: Page) => page.getByRole('button', { name: 'Back', exact: true })
  const openByKeyboard = async (page: Page, control: ReturnType<Page['locator']>) => {
    await control.focus()
    const opener = await focused(page)
    await page.keyboard.press('Enter')
    await back(page).waitFor()
    return opener
  }

  await t.test('from the tier list, with the page button and the browser', async () => {
    const page = await open(list)
    const row = page.locator('.ch-table-scroll button[data-champion]').nth(1)
    for (const leave of [() => back(page).press('Enter'), () => page.goBack()]) {
      const opener = await openByKeyboard(page, row)
      await page.waitForFunction(() => document.activeElement?.tagName === 'H1')
      await leave()
      await waitForFocus(page, opener, 'the row that was opened')
    }
    await page.close()
  })

  await t.test('from a direct link, to the row of that champion', async () => {
    const page = await open(list + '&champion=1')
    await back(page).press('Enter')
    await page.waitForFunction(() => (document.activeElement as HTMLElement).dataset.champion === 'TOP-1')
    await page.close()
  })

  await t.test('from a chosen champion in Early or late', async () => {
    const page = await open(list + '&view=timing')
    // Champion 1 is shown at first, so a lost choice would be visible.
    await page.getByRole('region', { name: 'Champion #1, strength by minute' }).waitFor()
    await page.getByRole('button', { name: 'Champion #2', exact: true }).click()
    const card = page.getByRole('region', { name: 'Champion #2, strength by minute' })
    for (const leave of [() => back(page).press('Enter'), () => page.goBack()]) {
      const opener = await openByKeyboard(page, card.getByRole('button', { name: 'Open Champion #2' }))
      await leave()
      await card.waitFor()
      await waitForFocus(page, opener, 'the Open button of the chosen champion')
      assert.equal(opener[1], 'Open Champion #2')
    }
    // The choice belongs to one role.
    await page.getByRole('group', { name: 'Role filter' }).getByRole('button', { name: 'Jungle' }).click()
    assert.equal(new URL(page.url()).searchParams.get('pick'), null)
    await page.close()
  })

  await t.test('from a highlighted blind pick', async () => {
    const page = await open(list + '&view=blind')
    const opener = await openByKeyboard(page, page.locator('.blind-highlights button').first())
    assert.match(opener[1], /Safest blind pick/i)
    await page.goBack()
    await waitForFocus(page, opener, 'the highlight, not the same champion in the list')
    await page.close()
  })

  await t.test('after a reload on the champion page', async () => {
    const cases: [string, string][] = [
      ['blind', '.blind-highlights button >> nth=0'], ['blind', '.blind-highlights button >> nth=1'], ['blind', 'button.blind-line >> nth=0'],
      ['timing', '.ch-timing-card footer > button'], ['games', '.ch-table-scroll button[data-champion] >> nth=1'],
    ]
    for (const [view, control] of cases) for (const [leave, width] of [['page', 1440], ['browser', 390], ['browser', 768], ['browser', 1440]] as const) {
      const page = await open(`${list}&view=${view}`)
      await page.setViewportSize({ width, height: 844 })
      const opener = await openByKeyboard(page, page.locator(control))
      await page.reload()
      await back(page).waitFor()
      if (leave === 'page') await back(page).press('Enter')
      else await page.goBack()
      await waitForFocus(page, opener, `${control} after a reload and ${leave} Back at ${width}px`)
      await page.close()
    }
  })

  await t.test('from a list that is still loading after Back', async () => {
    for (const leave of ['page', 'browser']) for (const moves of [false, true]) {
      served = older
      let finish = () => {}
      const page = await open(list + '&view=blind')
      const opener = await openByKeyboard(page, page.locator('button.blind-line').first())
      // A reload on the champion's page drops the loaded list, so Back has to fetch it again.
      await page.reload()
      await back(page).waitFor()
      hold = new Promise(resolve => { finish = resolve })
      if (leave === 'page') await back(page).press('Enter')
      else await page.goBack()
      await page.getByRole('status').filter({ hasText: 'Comparing' }).waitFor()
      const role = page.getByRole('group', { name: 'Role filter' }).getByRole('button', { name: 'Top' })
      if (moves) await role.focus()
      finish()
      await page.locator('button.blind-line').first().waitFor()
      if (moves) {
        await page.waitForTimeout(200)
        assert.ok(await role.evaluate(node => node === document.activeElement), 'focus the reader moved stays where it is')
      } else await waitForFocus(page, opener, 'the opened row, once the list is there')
      hold = undefined
      served = current
      await page.close()
    }
  })

  await t.test('from a champion page that is still loading', async () => {
    const page = await open(list)
    let finish = () => {}
    detailHold = new Promise(resolve => { finish = resolve })
    const row = page.locator('.ch-table-scroll button[data-champion]').nth(1)
    await row.focus()
    const opener = await focused(page)
    await page.keyboard.press('Enter')
    await page.getByText('Loading champion evidence').waitFor({ state: 'attached' })
    await page.goBack()
    await waitForFocus(page, opener, 'the row that was opened')
    detailHold = undefined
    finish()
    await page.close()
  })

  await t.test('from a champion page that could not load', async () => {
    const page = await open(list)
    detailStatus = 500
    const opener = await openByKeyboard(page, page.locator('.ch-table-scroll button[data-champion]').nth(1))
    await page.waitForFunction(() => document.activeElement?.matches('[role="alert"]'))
    await back(page).press('Enter')
    await waitForFocus(page, opener, 'the row that was opened')
    detailStatus = 200
    await page.close()
  })

  await t.test('and the chosen view stays in sight when the window narrows', async () => {
    const page = await open(list + '&view=timing')
    await page.setViewportSize({ width: 1440, height: 900 })
    const views = page.getByRole('group', { name: 'Patch tier lists' })
    const inSight = () => views.evaluate(track => {
      const item = track.querySelector('[aria-pressed="true"]')!.getBoundingClientRect(), box = track.getBoundingClientRect()
      return item.left >= box.left - 1 && item.right <= box.right + 1
    })
    await views.waitFor()
    assert.ok(await inSight())
    await page.setViewportSize({ width: 390, height: 844 })
    await page.waitForTimeout(200)
    assert.ok(await views.evaluate(track => track.scrollWidth > track.clientWidth), 'the row scrolls on a phone')
    assert.ok(await inSight(), 'the chosen view is in sight after the resize')
    await page.close()
  })
})
