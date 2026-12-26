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
  const pick = (id: number, group: string, value: number) => ({
    id, group, games: 4000, points: Array.from({ length: 34 }, (_, i) => (i < 17 ? -value : value)), margin: Array(34).fill(.2),
  })
  const other = { champions: [], unclear: [] }
  const curves = {
    version: 1, createdAt: '2026-12-24T18:00:00Z', games: 12345, patches: ['16.23', '16.24'],
    roles: { TOP: { champions: [pick(1, 'Late-game monster', 1.5), pick(2, 'Early bully', -1)], unclear: [3, 4] },
      JUNGLE: other, MIDDLE: other, BOTTOM: other, UTILITY: other },
  }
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
    await page.route('**/api/champion-setup/**', route => route.fulfill({ status: 404 }))
    await page.route('**/data/champions/setup/*/setup.json', route => route.fulfill({ json: {
      items: { 3111: { name: 'Mercury’s Treads' } },
    } }))
    const skills = [[1, 60], [3, 40]].map(([second, games]) => ({ order: [second === 1 ? 2 : 1, second], games, wins: 0 }))
    await page.route('**/data/champions/setup/skills.json', route => route.fulfill({ json: {
      version: 1, platform: 'EUW1', patch: '16.23', queueId: 420, matches: 100, minGames: 20, window: { start: '', end: '' },
      champions: { 1: { TOP: { games: 100, startGames: 100, maxedGames: 100, starts: [{ order: [1, 2, 3], games: 100, wins: 0 }], maxed: skills,
        path: [1, 2, 3, 2, 2, 4, 2, 1, 2, 1, 4, 1, 1, 3, 3, 4, 3, 3] } } },
    } }))
    let compared = true
    await page.route('**/data/champions/setup/skill-values.json', route => route.fulfill({ json: {
      version: 1, queueId: 420, games: 100, patches: ['16.22', '16.23'], champions: !compared ? {} : { 1: { TOP: [
        { kind: 'first', given: [], order: [2], than: [1], games: 60, thanGames: 40, verdict: 'clear', points: -1.8, low: -3.2, high: -.4 }] } },
    } }))
    await page.route('**/api/coach/builds/evaluate', route => {
      const { fedThreat } = route.request().postDataJSON()
      return route.fulfill({ json: { modelBest: { items: [3111] }, decisions: [{
        slot: 1, coldStart: true, analogs: [{ name: 'Poppy' }, { name: 'Ornn' }],
        modelBest: { optionName: fedThreat ? 'Spirit Visage' : 'Sunfire Aegis',
          confidenceTier: 'Transferred', adjustedPp: 1.1, ci90: [-.2, 2.4], effectiveN: 123 },
      }] } })
    })
    const url = 'http://127.0.0.1:' + address.port + '/coach/champions?role=TOP&champion=1'
    const mismatch = page.getByText('The data came back in a form this page cannot read. Retry in a moment.')
    await page.goto(url)
    await mismatch.waitFor()
    await page.getByRole('button', { name: 'Retry', exact: true }).click()
    const detail = page.getByRole('group', { name: 'Observed roles for champion' })
    await detail.waitFor()
    await page.getByText('Estimated from similar champions · Poppy, Ornn').waitFor()
    const planner = page.locator('#build')
    await planner.getByLabel('Pin Boots').locator('option', { hasText: 'Mercury’s Treads' }).waitFor({ state: 'attached' })
    const state = page.getByRole('group', { name: 'Game state' })
    await state.getByRole('button', { name: 'Fed AP mage' }).click()
    await planner.locator('[data-changed=true]').filter({ hasText: 'Spirit Visage' }).waitFor()
    // A fed enemy is an in-game change: the locked choices keep their pick.
    const pregame = page.getByRole('region', { name: 'Before the game' })
    assert.equal(await pregame.locator('[data-slot-kind]').count(), 3)
    assert.equal(await pregame.locator('[data-changed=true]').count(), 0)
    assert.equal(await page.getByRole('region', { name: 'In game' }).locator('[data-slot-kind]').count(), 5)
    await page.getByLabel('Pin Core slot 1').selectOption('Spirit Visage')
    await state.getByRole('button', { name: 'Even game' }).click()
    await planner.getByText('Your pick').first().waitFor()
    assert.equal(await page.getByLabel('Pin Core slot 1').inputValue(), 'Spirit Visage')
    // The reset buttons disappear when used, so focus moves to their section's heading.
    const focused = (text: string) => page.waitForFunction(name => document.activeElement?.textContent === name, text)
    await page.getByRole('button', { name: 'Reset swaps' }).press('Enter')
    await focused('In game')
    await state.getByRole('button', { name: 'Fed AP mage' }).click()
    await page.getByRole('button', { name: 'Reset context' }).press('Enter')
    await focused('Builds and runes')
    // One switch covers the build and the skill order beside it.
    const order = page.getByRole('region', { name: 'Skill order' })
    const steps = order.getByRole('group', { name: 'Max order' }).getByRole('listitem')
    const switches = page.getByRole('button', { name: 'Alternatives', exact: true })
    assert.deepEqual(await steps.allInnerTexts().then(texts => texts.map(text => text.replace(/\s+/g, ' ').trim())), ['W by 9 · 60%', 'Q by 13', 'E by 18', 'or Q 40%', 'E', 'W last'])
    assert.equal(await switches.count(), 1)
    const wins = order.getByRole('group', { name: 'Which order wins more' })
    assert.equal((await wins.locator('dl').innerText()).replace(/\s+/g, ' ').trim(), 'Max first Q over W +1.8 pp likely 0.4 to 3.2 · 100 games')
    await switches.click()
    assert.equal(await steps.count(), 3)
    assert.equal(await wins.count(), 0)
    assert.equal(await planner.locator('.build-swaps').count(), 0)
    await switches.click()
    const tier = await page.locator('.ch-hero [data-tier]').innerText()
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
    // On narrow screens the section links lead to a part of the page: it keeps its state and gains no Back step.
    await page.setViewportSize({ width: 900, height: 800 })
    const atTop = (id: string) => page.waitForFunction(name => Math.abs((document.getElementById(name)?.getBoundingClientRect().top ?? 0) - 16) < 2, id)
    await state.getByRole('button', { name: 'Fed tank' }).click()
    const entries = await page.evaluate(() => window.history.length)
    await page.getByRole('navigation', { name: 'Champion sections' }).getByRole('link', { name: 'Skills' }).click()
    await focused('Skill order')
    await atTop('skills')
    assert.equal(await state.getByRole('button', { name: 'Fed tank' }).getAttribute('aria-pressed'), 'true')
    assert.equal(await page.evaluate(() => window.history.length), entries)
    assert.ok(page.url().endsWith('#skills'))
    // A shared link lands on its section, and stays there when something above it loads late.
    await page.reload()
    await atTop('skills')
    await page.evaluate(() => {
      const late = document.createElement('div')
      late.style.height = '400px'
      document.getElementById('build')!.prepend(late)
    })
    await atTop('skills')
    await page.setViewportSize({ width: 1280, height: 720 })
    await page.getByRole('button', { name: 'Blind pick', exact: true }).click()
    const spread = page.getByRole('region', { name: 'Matchup spread by enemy role' })
    assert.equal(await spread.locator('.ch-spread').count(), role.matchupSpread.length)
    assert.equal(await spread.getByRole('link').getAttribute('href'), '/coach/champions?role=TOP&view=blind')
    await page.getByRole('button', { name: 'Matchups', exact: true }).click()
    const back = page.getByRole('button', { name: 'Back', exact: true })
    await back.click()
    await page.getByRole('group', { name: 'Role filter' }).waitFor()
    assert.equal(page.url(), url.split('&')[0])
    // Back returns a keyboard reader to the row they opened, not to the top of the page.
    await page.waitForFunction(() => document.activeElement?.closest('.ch-table-scroll') && document.activeElement.textContent?.includes('Champion #1'))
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
    // Phones drop the win-rate and games columns and turn More stats rows into
    // cards, so the Sort by select offers every sort the column heads do.
    const sortBy = page.getByLabel('Sort by', { exact: true })
    const sortKeys = new Set((await sortBy.locator('option').evaluateAll(options => options.map(option => (option as HTMLOptionElement).value))).map(value => value.split(':')[0]))
    for (const key of ['winRate', 'games', 'pickShare', 'banRate', 'blindRisk', 'name']) assert.ok(sortKeys.has(key), `Sort by offers ${key}`)
    await sortBy.selectOption('blindRisk:asc')
    await page.getByRole('status').filter({ hasText: 'Lower means steadier matchups' }).waitFor()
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
    // The rejected file, its retry and the reload above. This visit adds none.
    assert.equal(requests, 3)
    const beforeBlind = detailRequests
    await visit(url.split('&')[0] + '&view=blind')
    await page.locator('button.blind-line').first().waitFor()
    assert.equal(await page.locator('button.blind-line').count(), top.length)
    assert.equal(detailRequests, beforeBlind)
    const questions = page.getByRole('group', { name: 'Patch tier lists' })
    assert.equal(await questions.getByRole('button').count(), 6)
    for (const label of ['Lane bullies', 'First-time or main?', 'Worth the grind']) {
      await questions.getByRole('button', { name: label }).click()
      await page.getByRole('heading', { name: label, exact: true }).waitFor()
      await page.getByRole('status').filter({ hasText: /enough games in this selection|rank this fairly/ }).waitFor()
    }
    // No file yet: the tab says so instead of failing.
    await questions.getByRole('button', { name: 'Early or late?' }).click()
    await page.getByRole('status').filter({ hasText: 'not published yet' }).waitFor()
    await page.route('**/data/champions/early-or-late.json', route => route.fulfill({ json: curves }))
    await questions.getByRole('button', { name: 'Lane bullies' }).click()
    await questions.getByRole('button', { name: 'Early or late?' }).click()
    const card = page.getByRole('region', { name: /strength by minute/ })
    assert.match(await card.innerText(), /Champion #1\s+Late-game monster\s+4,000 games/)
    await page.getByRole('status').filter({ hasText: '2 more top picks have no clear pattern yet' }).waitFor()
    const slider = card.getByRole('slider')
    await slider.focus()
    await slider.press('End')
    assert.equal(await slider.getAttribute('aria-valuetext'), 'Minute 34: +1.50 points')
    await card.getByText('Minute 34: +1.50 points').waitFor()
    const early = page.getByRole('region', { name: 'Early bully' })
    await early.getByRole('button', { name: 'Champion #2' }).click()
    assert.match(await card.innerText(), /Champion #2\s+Early bully/)
    assert.ok(await card.evaluate(node => node.getBoundingClientRect().top >= 0), 'picking a champion brings its chart into view')
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'the curves fit a phone')
    const opener = new URL(url).origin + '/coach/scaling?role=JUNGLE'
    const entry = { championId: 1, championName: 'Annie', role: 'JUNGLE', matches: 50, win: [] }
    const curve = (value: number) => [{ ...entry, strength: [{ minute: 1, value, low: -1, high: 1, games: 50 }] }]
    await page.route('**/preview-strength.json', route => route.fulfill({ json: {
      version: 'strength-2', platform: 'EUW1', patch: '16.23', status: 'published', games: 50,
      entries: curve(0), strata: { behind: curve(-.5), ahead: curve(.75) },
    } }))
    await page.goto(opener)
    const band = page.getByRole('group', { name: 'Game state' })
    for (const [label, expected] of [['Behind', '−0.50'], ['Ahead', '+0.75'], ['Even', '0.00']]) {
      await band.getByRole('button', { name: label }).click()
      await page.locator('.scale-reading strong').filter({ hasText: expected }).first().waitFor()
    }
    await page.goto(url)
    await detail.waitFor()
    await back.click()
    await page.waitForURL(opener)
    // Older visits saved summoners without a draft. Check the first render before
    // clicking a saved name can populate the input and mask a restore failure.
    await page.evaluate(() => localStorage.setItem('pool.summoners', JSON.stringify([{ riotId: 'Sample#EUW', platform: 'EUW1' }])))
    let lookups = 0
    const lookupUrl = '**/api/pool/lookup'
    await page.route(lookupUrl, route => {
      lookups++
      return route.abort()
    })
    await page.goto('http://127.0.0.1:' + address.port + '/coach/pool')
    const id = page.getByLabel('Riot ID', { exact: true })
    const save = page.getByRole('button', { name: 'Save for later' })
    const saved = page.getByRole('list', { name: 'Saved summoners' })
    assert.equal(await id.inputValue(), 'Sample#EUW')
    assert.equal(await saved.locator('small').innerText(), 'EUW')
    await id.fill('In progress')
    await page.getByLabel('Load up to').selectOption('20')
    await page.reload()
    assert.equal(await id.inputValue(), 'In progress')
    assert.equal(await page.getByLabel('Load up to').inputValue(), '20')
    await id.fill('Sample')
    await save.click()
    await page.getByRole('alert').filter({ hasText: 'name#tag' }).waitFor()
    await id.fill('Sample#EUW')
    await save.click()
    await save.click()
    await page.reload()
    assert.equal(await id.inputValue(), 'Sample#EUW')
    await id.fill('')
    await saved.getByText('Sample#EUW').click()
    assert.equal(await id.inputValue(), 'Sample#EUW')
    assert.equal(await saved.getByRole('listitem').count(), 1)
    await saved.getByRole('button', { name: 'Remove Sample#EUW' }).click()
    assert.equal(await saved.getByRole('listitem').count(), 0)
    assert.equal(lookups, 0)

    // A clean EOF after progress must allow a retry. The retry ends without a newline.
    await page.route(lookupUrl, route => {
      lookups++
      return route.fulfill({ contentType: 'application/x-ndjson', body: JSON.stringify({ type: 'progress', stage: 'account' }) + '\n' })
    }, { times: 1 })
    await id.fill('player#euw')
    await page.getByRole('button', { name: 'Load games', exact: true }).click()
    await page.locator('.pool-callout[role="alert"]').waitFor()

    // Allow just the explicit retry. A reload must restore both the canonical
    // account and its actual results while the endpoint is blocked.
    const now = new Date().toISOString()
    const history = {
      version: 1, queue: 'Solo', fetchedAt: now, requestedGames: 20, listedGames: 1,
      account: { gameName: 'Player', tagLine: 'EUW', platform: 'EUW1' },
      matches: [{ ...demoDataset.matches[1], selfIndex: 0, patch: '16.23', startedAt: now }],
      excluded: { otherPlatform: 0, otherQueue: 0, remakeOrShort: 0, earlySurrender: 0, malformed: 0 },
    }
    await page.route(lookupUrl, route => {
      lookups++
      return route.fulfill({ contentType: 'application/x-ndjson', body: JSON.stringify({ type: 'result', history }) })
    }, { times: 1 })
    await id.fill('player#euw')
    await page.getByRole('button', { name: 'Load games', exact: true }).click()
    const report = page.getByRole('region', { name: 'Champions played' })
    await report.getByText('1W · 0L').waitFor()
    await page.reload()
    await report.getByText('1W · 0L').waitFor()
    const account = page.locator('.pool-switch summary')
    assert.match(await account.innerText(), /Player#EUW\s+EUW · Updated/)
    await account.click()
    assert.equal(await id.inputValue(), 'Player#EUW')
    assert.equal(await page.getByLabel('Load up to').inputValue(), '20')
    const pro = page.getByRole('link', { name: 'Pro', exact: true })
    const poolUrl = page.url()
    // Ask Chromium for its tabs. On a slow machine it can omit the frameNavigated event of a
    // new tab, and Playwright then never emits 'page' for a tab that opened and loaded.
    const tabs = await browser.newBrowserCDPSession()
    const openTabs = async () => (await tabs.send('Target.getTargets')).targetInfos.filter(target => target.type === 'page')
    const before = new Set((await openTabs()).map(target => target.targetId))
    await pro.click({ modifiers: ['ControlOrMeta'] })
    const findNewTab = async () => (await openTabs()).find(target => !before.has(target.targetId)
      && new URL(target.url || 'about:blank').pathname === '/pro/rankings' && target.title.startsWith('Team rankings'))
    const deadline = Date.now() + 10_000
    let newTab = await findNewTab()
    while (!newTab && Date.now() < deadline) {
      await page.waitForTimeout(50)
      newTab = await findNewTab()
    }
    assert.ok(newTab, `Pro did not open in a new tab: ${JSON.stringify(await openTabs())}`)
    await tabs.send('Target.closeTarget', { targetId: newTab.targetId })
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
    // An order the model never compared is not reported as a tie.
    compared = false
    await page.goto(url)
    await order.getByText('No fair comparison between these orders yet, patches 16.22–16.23.').waitFor()
    assert.equal(lookups, 2)
    assert.deepEqual(errors, [])
  } finally {
    await browser?.close()
    await server.close()
  }
})
