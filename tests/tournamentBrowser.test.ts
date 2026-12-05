import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { startBrowserFixture, type BrowserFixture } from './fixtures/browserFixture'
import { eventAddress } from '../src/browser/tournaments/eventAddress'

const at = '2026-09-27T12:00:00.000Z'
const tournamentPath = '/tournament-data/feed.json'
const healthPath = `${tournamentPath}.health.json`
const longWinner = 'Northern Lights International Esports Club'
const worldsId = '2026 Season World Championship/Main Event'
const worldsAddress = eventAddress({ id: worldsId, competition: 'worlds', season: '2026' })
const lcsAddress = eventAddress({ id: 'lcs:2026:fixture-lcs', competition: 'lcs', season: '2026' })
const missingLink = 'This competition link is not in the current schedule. Choose a competition.'

function team(id: string, name: string | null, gameWins: number | null = null, outcome: string | null = null) {
  return { id, name, code: name?.slice(0, 3).toUpperCase() ?? null, gameWins, outcome }
}

function series(id: string, eventId: string, teams: ReturnType<typeof team>[], status: string, sourceState: string) {
  return { id, eventId, startTime: '2026-09-27T13:00:00.000Z', stage: 'Playoffs', status, sourceState, bestOf: 5, teams, vodUrls: [] }
}

function fixtureFeed() {
  return {
    version: 1, source: 'leaguepedia-cargo', unsupportedApi: false, dataMode: 'synthetic-fixture',
    fetchedAt: at, sourceUpdatedAt: null,
    coverage: { start: '2026-09-13T00:00:00.000Z', end: '2026-11-12T23:59:59.999Z', complete: true, warnings: [] as string[] },
    events: [
      { id: 'lcs:2026:fixture-lcs', sourceTournamentId: 'fixture-lcs', competition: 'lcs', label: 'LCS 2026', season: '2026',
        series: [
          series('lcs-series', 'lcs:2026:fixture-lcs', [team('alpha', 'Alpha', 1), team('beta', 'Beta', 0)], 'live', 'inProgress'),
          series('second-wins', 'lcs:2026:fixture-lcs', [team('cloud9', 'Cloud9', 1), team('northern', longWinner, 3)], 'completed', 'completed'),
          series('outcome-only', 'lcs:2026:fixture-lcs', [team('harbor', 'Harbor Wolves', null, 'win'), team('river', 'River Guardians', null, 'loss')], 'completed', 'completed'),
          series('unnamed-winner', 'lcs:2026:fixture-lcs', [team('unnamed', null, null, 'win'), team('valley', 'Valley Vipers', null, 'loss')], 'completed', 'completed'),
          series('tied', 'lcs:2026:fixture-lcs', [team('east', 'Eastern Falcons', 2), team('west', 'Western Ravens', 2)], 'completed', 'completed'),
          series('missing-score', 'lcs:2026:fixture-lcs', [team('coastal', 'Coastal Foxes', 2), team('mountain', 'Mountain Lions')], 'completed', 'completed'),
          series('unknown', 'lcs:2026:fixture-lcs', [team('forest', 'Forest Owls', 3), team('desert', 'Desert Hawks', 1)], 'unknown', 'result-missing'),
          { ...series('tbd', 'lcs:2026:fixture-lcs', [team('island', 'Island Otters'), team('tbd', null)], 'upcoming', 'unstarted'), startTime: '2026-10-15T13:00:00.000Z' },
        ] },
      { id: worldsId, sourceTournamentId: worldsId, competition: 'worlds', label: 'Worlds 2026', season: '2026',
        series: [series('worlds-series', worldsId, [team('gamma', 'Gamma'), team('delta', 'Delta')], 'upcoming', 'unstarted')] },
    ],
  }
}

test('tournament browser follows deep links, updates, stale state, recovery and a narrow layout without provider calls', { timeout: 60_000 }, async () => {
  const feed = fixtureFeed()
  let health = { checkedAt: at, complete: true, warnings: [] as string[] }
  let feedStatus = 200
  let holdHealth = true
  const pendingHealth: Array<() => void> = []
  let holdNextFeed = true
  const pendingFeed: Array<() => void> = []
  const dataRequests: string[] = []
  const fixturePlugin: BrowserFixture = {
    name: 'tournament-browser-fixture',
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const path = new URL(request.url ?? '/', 'http://localhost').pathname
        if (!path.startsWith('/data/') && !path.startsWith('/tournament-data/')) return next()
        dataRequests.push(path)
        response.setHeader('content-type', 'application/json')
        response.statusCode = path === tournamentPath ? feedStatus : path === healthPath ? 200 : 503
        if (path === tournamentPath && holdNextFeed) {
          holdNextFeed = false
          const olderBody = JSON.stringify(feed)
          pendingFeed.push(() => response.end(olderBody))
          return
        }
        if (path === healthPath && holdHealth) {
          pendingHealth.push(() => response.end(JSON.stringify(health)))
          return
        }
        response.end(JSON.stringify(path === tournamentPath ? feed : path === healthPath ? health : { error: 'ranking artifacts unavailable' }))
      })
    },
  }
  const server = await startBrowserFixture(fixturePlugin)
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
  try {
    const address = server.httpServer?.address()
    assert.ok(address && typeof address !== 'string')
    const base = `http://127.0.0.1:${address.port}`
    const executablePath = chromium.executablePath()
    browser = await chromium.launch(existsSync(executablePath) ? { headless: true } : { headless: true, channel: 'chrome' })
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, timezoneId: 'Europe/Vienna' })
    const pageErrors: string[] = []
    page.on('pageerror', (error) => pageErrors.push(error.message))
    const externalRequests: string[] = []
    page.on('request', (request) => { if (!request.url().startsWith(base)) externalRequests.push(request.url()) })
    await page.clock.install({ time: new Date(at) })
    await page.addInitScript((cached) => {
      if (!localStorage.getItem('tournament-feed')) localStorage.setItem('tournament-feed', JSON.stringify(cached))
    }, { ...feed, events: feed.events.slice(0, 1) })

    await page.goto(`${base}/#tournaments?event=${worldsAddress}&view=schedule&scope=season%3A2026&scenario=kept`)
    await page.getByText('Loading tournament schedule', { exact: true }).waitFor()
    await waitForPendingFeed(pendingFeed)
    assert.equal(await page.getByRole('heading', { name: 'LCS 2026', exact: true }).count(), 0, 'A cache without the addressed event must not substitute another competition')
    assert.equal(new URLSearchParams(new URL(page.url()).hash.split('?')[1]).get('event'), worldsAddress)
    pendingFeed.splice(0).forEach((respond) => respond())
    await page.getByRole('heading', { name: 'Worlds 2026' }).waitFor()
    assert.doesNotMatch(await page.locator('body').innerText(), /Schedule may be stale/, 'Pending health is not a stale result')
    holdHealth = false
    pendingHealth.splice(0).forEach((respond) => respond())
    await page.getByRole('button', { name: 'Refresh' }).click()
    await page.getByText(/Schedule may be stale/).waitFor({ state: 'hidden' })
    assert.match(await page.locator('body').innerText(), /Gamma.*Delta/)
    assert.match(await page.locator('body').innerText(), /Test fixture data\. Not official/)
    assert.equal(await page.getByRole('link', { name: 'Leaguepedia' }).getAttribute('href'), 'https://lol.fandom.com/wiki/2026_Season_World_Championship/Main_Event')
    assert.equal(await page.getByRole('link', { name: 'CC BY-SA 3.0' }).getAttribute('href'), 'https://creativecommons.org/licenses/by-sa/3.0/')
    assert.ok(dataRequests.includes(tournamentPath))
    assert.ok(dataRequests.includes('/tournament-data/forecasts/team-ids.json'), 'Forecast inputs load without a build flag')
    assert.ok(dataRequests.every((path) => path === tournamentPath || path === healthPath || path.startsWith('/tournament-data/forecasts/') || path.startsWith('/tournament-data/worlds/')), `Unexpected data requests: ${dataRequests}`)
    assert.deepEqual(externalRequests, [])

    const historyLength = await page.evaluate((id) => {
      const changes: string[] = []
      window.addEventListener('hashchange', (event) => changes.push(event.newURL))
      Object.assign(window, { tournamentHashChanges: changes })
      const query = new URLSearchParams(location.hash.split('?')[1])
      query.set('event', id)
      location.hash = `#tournaments?${query}`
      return history.length
    }, worldsId)
    await page.waitForURL((url) => new URLSearchParams(url.hash.split('?')[1]).get('event') === worldsAddress)
    await page.getByRole('heading', { name: 'Worlds 2026', exact: true }).waitFor()
    const normalized = await page.evaluate(() => ({
      historyLength: history.length,
      changes: Reflect.get(window, 'tournamentHashChanges') as string[],
      query: [...new URLSearchParams(location.hash.split('?')[1])],
    }))
    assert.equal(normalized.historyLength, historyLength, 'Legacy normalization replaces the entry')
    assert.equal(normalized.changes.length, 1, 'Only real navigation emits hashchange; normalization emits none')
    assert.equal(new URLSearchParams(new URL(normalized.changes[0]!).hash.split('?')[1]).get('event'), worldsId)
    assert.deepEqual(normalized.query, [['event', worldsAddress], ['view', 'schedule'], ['scope', 'season:2026'], ['scenario', 'kept']])
    assert.equal(await page.locator('#tournament-event').inputValue(), worldsId)
    await page.locator('#tournament-event').selectOption('lcs:2026:fixture-lcs')
    await page.getByRole('heading', { name: 'LCS 2026', exact: true }).waitFor()
    assert.equal(await page.locator('#tournament-event').inputValue(), 'lcs:2026:fixture-lcs')
    await page.goBack()
    await page.getByRole('heading', { name: 'Worlds 2026', exact: true }).waitFor()
    assert.equal(await page.locator('#tournament-event').inputValue(), worldsId)
    assert.equal((await page.evaluate(() => Reflect.get(window, 'tournamentHashChanges') as string[])).length, 3, 'Picker and Back emit one real hashchange each after normalization')
    const awayHash = `#rankings?${new URLSearchParams({ event: worldsId, view: 'schedule', scope: 'season:2026', scenario: 'kept' })}`
    await page.evaluate((hash) => { location.hash = hash }, awayHash)
    await page.locator('#tournament-event').waitFor({ state: 'hidden' })
    assert.equal(new URL(page.url()).hash, awayHash, 'A departing tournament listener must not normalize another route')
    await page.goBack()
    await page.getByRole('heading', { name: 'Worlds 2026', exact: true }).waitFor()
    assert.equal(new URLSearchParams(new URL(page.url()).hash.split('?')[1]).get('event'), worldsAddress)
    assert.equal(await page.locator('#tournament-event').inputValue(), worldsId)
    holdNextFeed = true
    await page.reload()
    await waitForPendingFeed(pendingFeed)
    await page.getByRole('heading', { name: 'Worlds 2026', exact: true }).waitFor()
    assert.equal(await page.getByText('Loading tournament schedule', { exact: true }).count(), 0, 'A cached address resolves before the fresh response')
    pendingFeed.splice(0).forEach((respond) => respond())

    await page.locator('#tournament-event').selectOption('lcs:2026:fixture-lcs')
    await page.getByRole('heading', { name: 'LCS 2026' }).waitFor()
    assert.equal(new URLSearchParams(new URL(page.url()).hash.split('?')[1]).get('event'), lcsAddress)
    for (const [key, value] of [['view', 'schedule'], ['scope', 'season:2026'], ['scenario', 'kept']]) {
      assert.equal(new URLSearchParams(new URL(page.url()).hash.split('?')[1]).get(key), value)
    }
    assert.match(await page.locator('body').innerText(), /Alpha.*Beta/)
    const live = page.locator('section[aria-label="live"]')
    await live.getByText('Alpha 1–0 Beta', { exact: true }).waitFor()
    assert.doesNotMatch(await live.innerText(), /Winner:/, 'A live lead is not a confirmed winner')
    const results = page.locator('section[aria-label="results"]')
    await results.getByText(`Winner: ${longWinner}`, { exact: true }).waitFor()
    await results.getByText('Winner: Harbor Wolves', { exact: true }).waitFor()
    for (const matchup of ['Eastern Falcons 2–2 Western Ravens', 'Coastal Foxes 2–– Mountain Lions', 'Forest Owls 3–1 Desert Hawks', 'Island Otters vs TBD', 'TBD vs Valley Vipers']) {
      const row = page.locator('li').filter({ has: page.getByText(matchup, { exact: true }) })
      assert.equal(await row.count(), 1)
      assert.doesNotMatch(await row.innerText(), /Winner:/, `${matchup} has no confirmed named winner`)
    }
    await page.locator('li').filter({ hasText: 'Island Otters vs TBD' }).getByText(/^Forecast unavailable:/).waitFor()
    assert.doesNotMatch(await page.locator('#main-content').innerText(), /Game win:|Series win \(Bo/)
    feed.events[0]!.series[0] = series('lcs-series', 'lcs:2026:fixture-lcs', [team('alpha', 'Alpha', 3, 'win'), team('beta', 'Beta', 1, 'loss')], 'completed', 'completed')
    feed.fetchedAt = '2026-09-27T12:01:00.000Z'
    health.checkedAt = feed.fetchedAt
    await page.clock.fastForward(60_000)
    await page.getByText('Alpha 3–1 Beta').waitFor()
    assert.match(await results.innerText(), /Alpha 3–1 Beta/)
    await results.getByText('Winner: Alpha', { exact: true }).waitFor()
    assert.equal(await page.locator('section[aria-label="live"]').count(), 0)

    health = { checkedAt: '2026-09-27T12:02:00.000Z', complete: false, warnings: ['Synthetic provider outage.'] }
    await page.clock.fastForward(60_000)
    await page.getByText(/Schedule may be stale/).waitFor()
    assert.match(await page.locator('body').innerText(), /Synthetic provider outage/)
    assert.match(await page.getByText(/Schedule may be stale/).innerText(), /Feed changed 1 minute ago, last checked less than a minute ago/)
    assert.match(await page.locator('body').innerText(), /Alpha 3–1 Beta/)

    health = { checkedAt: '2026-09-27T12:03:00.000Z', complete: true, warnings: [] }
    await page.clock.fastForward(60_000)
    await page.getByText(/Schedule may be stale/).waitFor({ state: 'hidden' })
    feedStatus = 503
    await page.clock.fastForward(60_000)
    await page.getByText(/Schedule may be stale/).waitFor()
    assert.match(await page.locator('body').innerText(), /Alpha 3–1 Beta/)

    feedStatus = 200
    health = { checkedAt: '2026-09-27T12:04:00.000Z', complete: true, warnings: [] }
    const requestsBeforeRetry = dataRequests.length
    await page.getByRole('button', { name: 'Retry', exact: true }).click()
    await page.getByText(/Schedule may be stale/).waitFor({ state: 'hidden' })
    assert.ok(dataRequests.slice(requestsBeforeRetry).includes(tournamentPath))
    feed.events[0]!.series.push({ ...series('far-lcs', 'lcs:2026:fixture-lcs', [team('alpha', 'Alpha'), team('beta', 'Beta')], 'upcoming', 'unstarted'), startTime: '2026-10-15T13:00:00.000Z' })
    await page.goto(`${base}/#tournaments`)
    await page.getByRole('heading', { name: 'Worlds 2026' }).waitFor()
    assert.equal(await page.locator('#tournament-event').inputValue(), worldsId)
    assert.equal(await page.getByRole('link', { name: 'Bracket', exact: true }).getAttribute('aria-current'), 'page', 'The bracket is the default view')
    assert.equal(await page.getByText(/^Series win \(Bo/).count(), 0, 'Series forecasts stay in the schedule')
    await page.getByRole('heading', { name: /Worlds outlook/ }).waitFor()
    assert.equal(await page.getByRole('region', { name: 'Champion forecast' }).count(), 0, 'An unavailable Worlds companion supplies no champion chances')
    const gamma = page.getByRole('button', { name: 'Gamma' })
    await gamma.click()
    assert.equal(await gamma.getAttribute('aria-pressed'), 'true')
    await page.getByText('Tracing Gamma').waitFor()
    await page.keyboard.press('Escape')
    await page.getByText('Tracing Gamma').waitFor({ state: 'hidden' })
    await page.getByRole('link', { name: 'Schedule', exact: true }).click()
    assert.match(page.url(), /view=schedule/)
    await page.locator('section[aria-label="upcoming"]').waitFor()

    await page.goto(`${base}/#tournaments?event=${worldsAddress}&view=schedule&scope=season%3A2026&scenario=kept`)
    await page.getByRole('heading', { name: 'Worlds 2026' }).waitFor()
    holdNextFeed = true
    await page.getByRole('button', { name: 'Refresh' }).click()
    await waitForPendingFeed(pendingFeed)
    feed.events[1]!.series[0] = series('worlds-series', worldsId, [team('gamma', 'Gamma', 3, 'win'), team('delta', 'Delta', 1, 'loss')], 'completed', 'completed')
    feed.fetchedAt = '2026-09-27T12:08:00.000Z'
    health.checkedAt = feed.fetchedAt
    await page.getByRole('button', { name: 'Refresh' }).click()
    await page.getByText('Gamma 3–1 Delta').waitFor()
    const oldResponse = page.waitForResponse((response) => response.url().endsWith(tournamentPath))
    pendingFeed.splice(0).forEach((respond) => respond())
    await oldResponse
    await page.waitForTimeout(50)
    assert.match(await page.locator('section[aria-label="results"]').innerText(), /Gamma 3–1 Delta/)

    await page.goto(`${base}/tournaments`)
    await page.getByRole('heading', { name: 'Tournaments', exact: true }).waitFor()
    await page.getByRole('heading', { name: 'LCS 2026' }).waitFor()
    await page.getByRole('link', { name: 'Schedule', exact: true }).focus()
    await page.keyboard.press('Enter')
    await page.getByText(`Winner: ${longWinner}`, { exact: true }).waitFor()
    await page.setViewportSize({ width: 390, height: 800 })
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))

    await Promise.all([
      page.waitForResponse((response) => response.url().endsWith(healthPath)),
      page.getByRole('button', { name: 'Refresh' }).click(),
    ])
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
      document.dispatchEvent(new Event('visibilitychange'))
    })
    const requestsWhileHidden = dataRequests.length
    await page.clock.fastForward(180_000)
    assert.equal(dataRequests.length, requestsWhileHidden, 'Hidden tournament pages do not poll')
    const resumed = page.waitForResponse((response) => response.url().endsWith(tournamentPath))
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await resumed
    assert.ok(dataRequests.length > requestsWhileHidden, 'Returning to the tournament page refreshes immediately')

    const unavailableHash = '#tournaments?event=missing-event&view=swiss&scope=season%3A2026&scenario=kept'
    await page.goto(`${base}/${unavailableHash}`)
    await page.getByText(missingLink, { exact: true }).waitFor()
    assert.equal(new URL(page.url()).hash, unavailableHash)
    assert.equal(await page.locator('#tournament-event option:checked').innerText(), 'Choose a competition')
    assert.equal(await page.locator('#tournament-event').inputValue(), '')
    assert.equal(await page.getByRole('heading', { name: /LCS 2026|Worlds 2026/ }).count(), 0)
    assert.equal(await page.getByRole('link', { name: 'Bracket', exact: true }).count(), 0, 'No competition, no competition views')
    await page.locator('#tournament-event').selectOption('lcs:2026:fixture-lcs')
    await page.getByRole('heading', { name: 'LCS 2026', exact: true }).waitFor()
    assert.equal(await page.locator('#tournament-event').inputValue(), 'lcs:2026:fixture-lcs')
    const recoveredQuery = new URLSearchParams(new URL(page.url()).hash.split('?')[1])
    assert.equal(recoveredQuery.get('event'), lcsAddress)
    assert.equal(recoveredQuery.get('view'), 'swiss')
    assert.equal(recoveredQuery.get('scope'), 'season:2026')
    assert.equal(recoveredQuery.get('scenario'), 'kept')

    await page.goto(`${base}/#tournaments?event=${worldsAddress}&view=schedule`)
    await page.getByRole('heading', { name: 'Worlds 2026', exact: true }).waitFor()
    feed.events.push({ ...feed.events[1]!, id: worldsAddress, sourceTournamentId: 'address-overlap', label: 'Overlapping identity', series: [] })
    await page.getByRole('button', { name: 'Refresh', exact: true }).click()
    const ambiguousNotice = 'This competition link matches more than one event.'
    await page.getByText(ambiguousNotice, { exact: true }).waitFor()
    assert.equal(await page.locator('#tournament-event').inputValue(), '')
    assert.equal(await page.getByRole('heading', { name: /LCS 2026|Worlds 2026|Overlapping identity/ }).count(), 0)
    assert.deepEqual(externalRequests, [])
    assert.deepEqual(pageErrors, [])
  } finally {
    pendingHealth.splice(0).forEach((respond) => respond())
    pendingFeed.splice(0).forEach((respond) => respond())
    await browser?.close()
    await server.close()
  }
})

async function waitForPendingFeed(pending: Array<() => void>) {
  const deadline = Date.now() + 5_000
  while (pending.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10))
  assert.ok(pending.length > 0, 'Expected a held tournament feed response')
}
