import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import test from 'node:test'
import { chromium, type Page } from 'playwright-core'
import { startBrowserFixture, type BrowserFixture } from './fixtures/browserFixture'
import { at, mainId, playInId, names, team, fixtureFeed } from './fixtures/swissPreviewFixtures'

test('Swiss manual preview preserves scenarios without ranking artifacts', { timeout: 90_000 }, async () => {
  const feed = fixtureFeed()
  const requests: string[] = []
  const fixturePlugin: BrowserFixture = {
    name: 'swiss-preview-fixture',
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const path = new URL(request.url ?? '/', 'http://localhost').pathname
        if (!path.startsWith('/data/') && !path.startsWith('/tournament-data/')) return next()
        requests.push(`${request.method} ${path}`)
        response.setHeader('content-type', 'application/json')
        if (path === '/tournament-data/feed.json') return response.end(JSON.stringify(feed))
        if (path === '/tournament-data/feed.json.health.json') return response.end(JSON.stringify({ checkedAt: feed.fetchedAt, complete: true, warnings: [] }))
        response.statusCode = 503
        response.end(JSON.stringify({ error: 'ranking artifacts unavailable' }))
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
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, timezoneId: 'Europe/Vienna' })
    const external: string[] = []
    const errors: string[] = []
    await page.route('**/*', (route) => {
      if (route.request().url().startsWith(base)) return route.continue()
      external.push(route.request().url())
      return route.abort()
    })
    page.on('pageerror', (error) => errors.push(String(error)))
    await page.clock.install({ time: new Date(at) })

    await page.goto(`${base}/#tournaments?event=${encodeURIComponent(mainId)}`)
    await page.getByRole('heading', { name: 'Worlds 2026 Main Event' }).waitFor()
    await page.getByRole('link', { name: 'Swiss preview' }).click()
    await page.getByRole('heading', { name: 'Worlds 2026 Swiss preview' }).waitFor()
    assert.match(page.url(), /view=swiss/)
    assert.match(await body(page), /Live draws are not available: The Round 1 draw is not in the schedule yet\./)
    assert.equal(await page.locator('#swiss-start').inputValue(), 'seeds')
    assert.equal(await page.locator('#swiss-start option[value="live"]').isDisabled(), true)
    await page.getByText('Estimates use a uniform legal draw model, not Riot’s official draw probabilities.', { exact: true }).waitFor({ timeout: 5_000 })
    await page.getByRole('button', { name: 'Preview stats', exact: true }).waitFor()
    assert.equal(await page.getByRole('table', { name: 'Team advancement', exact: true }).count(), 0, 'Manual preview waits for a stats request')
    assert.equal(await page.getByRole('region', { name: 'Region odds' }).count(), 0)
    assert.doesNotMatch(await body(page), /\d+(\.\d+)?%/, 'the preview shows no team or region advancement percentages')

    await page.locator('#swiss-playin').selectOption('LCS')
    await fillButton(page, 1).click()
    const roundOne = page.getByRole('region', { name: 'Round 1' })
    await roundOne.getByRole('group').first().waitFor()
    assert.equal(await roundOne.getByRole('group').count(), 8)
    assert.equal(await roundOne.getByRole('group', { name: 'Round 1: Team Liquid against Play-In winner' }).count(), 0)
    const first = roundOne.getByRole('group').first()
    await first.getByRole('button').first().click()
    assert.equal(await first.getByRole('button').first().getAttribute('aria-pressed'), 'true')
    await page.getByRole('button', { name: 'B', exact: true }).click()
    await page.getByRole('button', { name: 'Copy A into B' }).click()
    const standings = page.getByRole('region', { name: 'Standings' })
    assert.match(await standings.innerText(), /Scenarios A and B have the same records/)
    await first.getByRole('button').last().click()
    assert.match(await standings.innerText(), /Scenarios A and B differ for 2 teams/)
    assert.match(page.url(), /scenario=b/)
    await page.reload()
    await first.getByRole('button').last().waitFor()
    assert.equal(await first.getByRole('button').last().getAttribute('aria-pressed'), 'true')
    assert.equal(await page.getByRole('button', { name: 'B', exact: true }).getAttribute('aria-pressed'), 'true')
    assert.equal(await page.locator('#swiss-playin').inputValue(), 'LCS')
    assert.match(await standings.innerText(), /Scenarios A and B differ for 2 teams/)

    // The live draw appears in the schedule. Live results are locked; a live result replaces a pick on the same match.
    const main = feed.events[0]
    main.series.filter((series) => series.stage === 'Round 1').forEach((series, slot) => {
      series.teams = slot < 7 ? [team(names[slot * 2], 1, 'win'), team(names[slot * 2 + 1], 0, 'loss')] : [team(names[14]), team(names[15])]
      series.status = slot < 7 ? 'completed' : 'upcoming'
    })
    feed.fetchedAt = '2026-10-23T20:00:00.000Z'
    await page.getByRole('button', { name: 'Refresh' }).click()
    await page.locator('#swiss-start option[value="live"]:not([disabled])').waitFor({ state: 'attached' })
    assert.equal(await page.locator('#swiss-start').inputValue(), 'seeds', 'new live draws never re-read a seed scenario')
    assert.match(await standings.innerText(), /Scenarios A and B differ for 2 teams/)
    await page.locator('#swiss-start').selectOption('live')
    await page.getByText('Both scenarios were reset for the new starting point.').waitFor()
    const liveRound = page.getByRole('region', { name: 'Round 1' })
    assert.match(await liveRound.innerText(), /Live draw/)
    assert.equal(await liveRound.getByRole('group', { name: 'Round 1: Alpha against Bravo' }).getByRole('button').count(), 0, 'live results cannot be changed')
    const played = liveRound.getByRole('group', { name: 'Round 1: Alpha against Bravo' })
    assert.deepEqual([await played.getByTitle('Alpha', { exact: true }).textContent(), await played.getByTitle('Bravo', { exact: true }).textContent()], ['ALPH, Alpha, won', 'BRAV, Bravo, lost'])
    assert.match(await liveRound.innerText(), /1 to pick/)
    await liveRound.getByRole('button', { name: /^PAPA\W+Papa$/ }).click()
    await fillButton(page, 2).waitFor()

    main.series.find((series) => series.id.endsWith('Round 1_8'))!.teams = [team('Oscar', 1, 'win'), team('Papa', 0, 'loss')]
    main.series.find((series) => series.id.endsWith('Round 1_8'))!.status = 'completed'
    feed.fetchedAt = '2026-10-23T21:00:00.000Z'
    await page.getByRole('button', { name: 'Refresh' }).click()
    await page.getByText('Live results replaced one of your picks.').waitFor()
    assert.equal(await liveRound.getByRole('group', { name: 'Round 1: Oscar against Papa' }).getByTitle('Oscar', { exact: true }).textContent(), 'OSCA, Oscar, won')
    assert.doesNotMatch(await liveRound.innerText(), /to pick/, 'Round 1 is fully played')

    // A later feed breaks the live draw. The live scenario stays in the address, unread, until the user chooses qualified teams.
    await fillButton(page, 2).click()
    await page.getByRole('region', { name: 'Round 2' }).getByRole('group').first().getByRole('button').first().click()
    const keptLive = page.url()
    assert.equal(hashQuery(keptLive).has('b'), true)
    main.series.filter((series) => series.stage === 'Round 2').forEach((series, slot) => { series.teams = [team(names[slot]), team(names[15 - slot])] })
    feed.fetchedAt = '2026-10-23T22:00:00.000Z'
    await page.getByRole('button', { name: 'Refresh' }).click()
    await page.getByText(/Your live picks stay in the page address/).waitFor()
    assert.match(await body(page), /Live draws are not available: Round 2 in the schedule does not follow the Swiss draw rules: Alpha and Papa: different record\./)
    assert.equal(await page.locator('#swiss-start').inputValue(), 'live')
    assert.equal(await page.locator('#swiss-start option[value="live"]').isDisabled(), true)
    assert.equal(await page.getByRole('region', { name: /^(Round \d|Standings)$/ }).count(), 0, 'no seed rounds or standings')
    assert.equal(await page.getByRole('button', { name: /^(Copy|Reset|Fill)/ }).count(), 0, 'no actions that change the kept scenarios')
    assert.equal(page.url(), keptLive, 'the kept live scenarios stay unchanged in the address')
    await page.locator('#swiss-start').selectOption('seeds')
    await page.getByText('Both scenarios were reset for the new starting point.').waitFor()
    assert.equal(await fillButton(page, 1).count(), 1)
    assert.equal(hashQuery(page.url()).has('b'), false)

    // The Play-In is also a Worlds 2026 event, but the Swiss rounds belong to the Main Event.
    await page.locator('#tournament-event').selectOption(playInId)
    await page.getByRole('heading', { name: 'Worlds 2026 Play-In' }).waitFor()
    assert.equal(await page.getByRole('link', { name: 'Swiss preview' }).count(), 0, 'the Play-In has no Swiss preview, even with view=swiss')
    assert.deepEqual(errors, [])
    assert.deepEqual(external, [])
    assert.ok(requests.every((entry) => entry.startsWith('GET ')), `Only reads are sent: ${requests.filter((entry) => !entry.startsWith('GET '))}`)
  } finally {
    await browser?.close()
    await server.close()
  }
})

function fillButton(page: Page, round: number) {
  return page.getByRole('region', { name: `Round ${round}` }).getByRole('button', { name: 'Fill a valid draw', exact: true })
}
async function body(page: Page) {
  return page.locator('body').innerText()
}
function hashQuery(url: string) {
  return new URLSearchParams(new URL(url).hash.split('?')[1] ?? '')
}
