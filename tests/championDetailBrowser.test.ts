import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { analyzeChampions } from '../src/domains/champions/analyze.ts'
import { demoDataset } from '../tools/champions/demo.ts'
import { buildPublishedArtifacts } from '../tools/champions/publish.ts'
import { startBrowserFixture } from './fixtures/browserFixture'

test('champion detail caches only valid shards and blind picks render from the index alone', async () => {
  const { index, details } = buildPublishedArtifacts({
    analysis: analyzeChampions(demoDataset), champions: {}, caveat: 'Synthetic example.',
    samplingFrame: null, minRoleGames: 2, validation: null,
  })
  const top = index.tierRows.filter(row => row.role === 'TOP')
  for (const [i, row] of top.entries()) {
    row.blindPick = {
      ...row.blindPick, status: 'estimated', includedGames: 100,
      matchups: { typical: .5, tough: .45 + i * .01, hardestId: top[(i + 1) % top.length].championId },
    }
  }
  let requests = 0
  let detailRequests = 0
  const server = await startBrowserFixture({
    name: 'champion-detail',
    configureServer({ middlewares }) {
      middlewares.use((request, response, next) => {
        const path = request.url
        if (path?.startsWith(index.detailBaseUrl + '/')) detailRequests++
        if (path === '/data/champions/index.json') response.end(JSON.stringify(index))
        else if (path === index.detailBaseUrl + '/1.json') {
          requests++
          response.end(JSON.stringify(details.get(requests === 1 ? 6 : 1)))
        } else if (path?.startsWith('/data/')) {
          response.statusCode = 404
          response.end()
        } else next()
      })
    },
  })
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
  try {
    const address = server.httpServer?.address()
    assert.ok(address && typeof address !== 'string')
    browser = await chromium.launch(existsSync(chromium.executablePath()) ? {} : { channel: 'chrome' })
    const page = await browser.newPage()
    page.setDefaultTimeout(10_000)
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    await page.route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort())
    const url = 'http://127.0.0.1:' + address.port + '/coach/champions?role=TOP&champion=1'
    const mismatch = page.getByText(/mismatch: expected 1, got 6/)
    await page.goto(url)
    await mismatch.waitFor()
    await page.getByRole('button', { name: 'Retry', exact: true }).click()
    const detail = page.getByRole('group', { name: 'Observed roles for champion' })
    await detail.waitFor()
    const tier = await page.locator('.setup-top [data-tier]').innerText()
    assert.match(tier, /^(S\+|S|A|B|C|D)$/)
    const role = details.get(1)!.roles.find(row => row.role === 'TOP')!
    const chart = page.getByRole('region', { name: 'Results by completed game length' })
    const buckets = chart.getByRole('button')
    assert.equal(await buckets.count(), role.durationResults.length)
    for (const [i, row] of role.durationResults.entries()) {
      const bucket = buckets.nth(i)
      await bucket.focus()
      const rate = row.winRate === null ? '—' : (row.winRate * 100).toFixed(1) + '%'
      assert.equal(await bucket.getAttribute('aria-pressed'), 'true')
      assert.equal(await bucket.getAttribute('aria-label'), `${row.window}, ${rate}, ${row.distinctGames} games`)
      assert.equal(await bucket.locator('b').count(), row.winRate === null ? 0 : 1)
      assert.ok((await chart.locator('[aria-live]').innerText()).includes(`${row.window} · ${rate}`))
    }
    await page.getByRole('button', { name: 'Blind pick', exact: true }).click()
    const spread = page.getByRole('region', { name: 'Matchup spread by enemy role' })
    assert.equal(await spread.locator('.ch-spread').count(), role.matchupSpread.length)
    assert.equal(await spread.getByRole('link').getAttribute('href'), '/coach/champions?role=TOP&view=blind')
    await page.getByRole('button', { name: 'Matchups', exact: true }).click()
    const back = page.getByRole('button', { name: 'Back', exact: true })
    await back.click()
    await page.getByRole('group', { name: 'Role filter' }).waitFor()
    assert.equal(page.url(), url.split('&')[0])
    await page.setViewportSize({ width: 360, height: 800 })
    const list = page.locator('.ch-table-scroll')
    const champion = list.getByRole('row').filter({ has: page.getByText('Champion #1', { exact: true }) })
    assert.equal(await champion.locator('[data-tier]').innerText(), tier)
    await list.getByRole('button', { name: 'Tier', exact: true }).click()
    assert.equal(await champion.locator('[data-tier]').innerText(), tier)
    await list.getByRole('button', { name: 'Tier', exact: true }).click()
    assert.ok(await list.evaluate(node => node.scrollWidth <= node.clientWidth))
    await page.getByRole('button', { name: 'More stats' }).click()
    assert.ok(await list.evaluate(node => node.scrollWidth <= node.clientWidth), 'More stats fits the phone')
    await page.getByRole('button', { name: 'Blind-pick risk' }).click()
    await page.getByRole('button', { name: 'More stats' }).click()
    const visit = (target: string) => page.evaluate(href => {
      const link = document.createElement('a')
      link.href = href
      document.body.append(link)
      link.click()
      link.remove()
    }, target)
    await visit(url)
    await detail.waitFor()
    assert.equal(requests, 2)
    const beforeBlind = detailRequests
    await visit(url.split('&')[0] + '&view=blind')
    await page.locator('button.blind-line').first().waitFor()
    assert.equal(await page.locator('button.blind-line').count(), top.length)
    assert.equal(detailRequests, beforeBlind)
    const opener = new URL(url).origin + '/coach/scaling?role=JUNGLE'
    await page.goto(opener)
    await page.goto(url)
    await detail.waitFor()
    await back.click()
    await page.waitForURL(opener)
    await page.goto('http://127.0.0.1:' + address.port + '/coach/pool')
    const id = page.getByLabel('Riot ID', { exact: true })
    const save = page.getByRole('button', { name: 'Add summoner' })
    let lookups = 0
    page.on('request', request => { if (request.url().includes('/api/pool/lookup')) lookups++ })
    await id.fill('In progress')
    await page.reload()
    assert.equal(await id.inputValue(), 'In progress')
    await id.fill('Sample')
    await save.click()
    await page.getByRole('alert').filter({ hasText: 'name#tag' }).waitFor()
    await id.fill('Sample#EUW')
    await save.click()
    await save.click()
    await page.reload()
    const saved = page.getByRole('list', { name: 'Saved summoners' })
    assert.equal(await id.inputValue(), 'Sample#EUW')
    await id.fill('')
    await saved.getByText('Sample#EUW').click()
    assert.equal(await id.inputValue(), 'Sample#EUW')
    assert.equal(await saved.getByRole('listitem').count(), 1)
    await saved.getByRole('button', { name: 'Remove Sample#EUW' }).click()
    assert.equal(await saved.getByRole('listitem').count(), 0)
    const pro = page.getByRole('link', { name: 'Pro', exact: true })
    const poolUrl = page.url()
    const [newTab] = await Promise.all([
      page.context().waitForEvent('page'),
      pro.click({ modifiers: ['ControlOrMeta'] }),
    ])
    await newTab.waitForURL(/\/pro\/rankings/)
    await newTab.close()
    assert.equal(page.url(), poolUrl)
    const playersUrl = new URL(url).origin + '/pro/players?scope=all&role=Mid'
    await page.goto(playersUrl)
    const [request] = await Promise.all([
      page.waitForRequest(req => req.isNavigationRequest() && new URL(req.url()).pathname === '/coach/champions'),
      page.getByRole('link', { name: 'Coach', exact: true }).click(),
    ])
    assert.equal(request.resourceType(), 'document')
    await page.getByRole('group', { name: 'Role filter' }).waitFor()
    await page.goBack()
    await page.waitForURL(playersUrl)
    await page.goForward()
    await page.getByRole('group', { name: 'Role filter' }).waitFor()
    assert.equal(lookups, 0)
    assert.deepEqual(errors, [])
  } finally {
    await browser?.close()
    await server.close()
  }
})
