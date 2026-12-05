import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { startBrowserFixture, type BrowserFixture } from './fixtures/browserFixture'
import { fixtureFeed, mainId, rankingArtifacts, swissSeries, team } from './fixtures/swissPreviewFixtures'

test('on-demand hypothetical stats load, cancel, retry, and replace changed scenarios without stale estimates', { timeout: 120_000 }, async () => {
  const feed = fixtureFeed()
  const ratings = rankingArtifacts()
  const manifest = JSON.parse(ratings.get('/data/ranking-summary.json')!)
  manifest.model.ratingScale = Object.fromEntries(Object.entries(manifest.model.ratingScale).reverse())
  ratings.set('/data/ranking-summary.json', JSON.stringify(manifest))
  const requests: string[] = []
  let ratingsAvailable = true
  let holdRatings = false
  let releaseRatings: (() => void) | undefined
  const plugin: BrowserFixture = {
    name: 'swiss-stats-fixture',
    configureServer(server) {
      server.middlewares.use(async (request, response, next) => {
        const path = new URL(request.url ?? '/', 'http://localhost').pathname
        if (!path.startsWith('/data/') && !path.startsWith('/tournament-data/')) return next()
        requests.push(`${request.method} ${path}`)
        response.setHeader('content-type', 'application/json')
        if (path === '/tournament-data/feed.json') return response.end(JSON.stringify(feed))
        if (path === '/tournament-data/feed.json.health.json') return response.end(JSON.stringify({ checkedAt: feed.fetchedAt, complete: true, warnings: [] }))
        if (holdRatings && path === '/data/ranking-summary.json') await new Promise<void>((resolve) => { releaseRatings = resolve })
        if (ratingsAvailable && ratings.has(path)) return response.end(ratings.get(path))
        response.statusCode = 503
        response.end('{}')
      })
    },
  }
  const server = await startBrowserFixture(plugin)
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
  try {
    const address = server.httpServer?.address()
    assert.ok(address && typeof address !== 'string')
    const base = `http://127.0.0.1:${address.port}`
    browser = await chromium.launch(existsSync(chromium.executablePath()) ? { headless: true } : { headless: true, channel: 'chrome' })
    const page = await browser.newPage({ viewport: { width: 390, height: 900 }, reducedMotion: 'reduce' })
    const errors: string[] = []
    const external: string[] = []
    page.on('pageerror', (error) => errors.push(String(error)))
    await page.route('**/*', (route) => {
      if (route.request().url().startsWith(base)) return route.continue()
      external.push(route.request().url()); return route.abort()
    })
    await page.goto(`${base}/#tournaments?event=${encodeURIComponent(mainId)}&view=swiss`)
    const panel = page.getByRole('region', { name: 'Swiss stats', exact: true })
    const details = page.getByRole('region', { name: 'Advancement estimates', exact: true })
    const bracket = page.getByRole('region', { name: 'Swiss bracket', exact: true })
    const tables = page.getByRole('table', { name: 'Team advancement', exact: true })
    await panel.getByRole('button', { name: 'Preview stats', exact: true }).waitFor()
    assert.deepEqual(requests.filter((request) => request.includes('/data/')), [])
    assert.doesNotMatch(await panel.innerText(), /\d+(\.\d+)?%/)
    assert.doesNotMatch(await bracket.innerText(), /\d+(\.\d+)?%/)
    await panel.getByRole('button', { name: 'Preview stats', exact: true }).click()
    await panel.getByText(/Choose a named Play-In winner/).waitFor()
    assert.deepEqual(requests.filter((request) => request.includes('/data/')), [], 'unknown identities do not load ratings')

    holdRatings = true
    await page.locator('#swiss-playin').selectOption('LEC')
    await panel.getByText('Loading published Power ratings.').waitFor()
    await bracket.locator('[data-slot="skeleton"]').first().waitFor()
    assert.equal(await tables.count(), 0)
    const releaseHeld = async () => {
      for (let attempt = 0; attempt < 100 && !releaseRatings; attempt++) await new Promise((resolve) => setTimeout(resolve, 5))
      assert.ok(releaseRatings, 'the rating request reached the fixture server')
      const release = releaseRatings; releaseRatings = undefined; holdRatings = false; release()
    }
    await panel.getByRole('button', { name: 'Cancel stats' }).click()
    await panel.getByText('Stats cancelled. No estimates are shown.').waitFor()
    await releaseHeld()
    assert.equal(await tables.count(), 0)

    await panel.getByRole('button', { name: 'Retry stats' }).click()
    await tables.waitFor()
    await details.getByText(/The ratings are sample data/).waitFor()
    assert.equal(await tables.getByRole('row').count(), 17)
    assert.match(await details.innerText(), /sampling error, not model confidence/)
    assert.match(await details.innerText(), /uniform-legal-v1/)
    assert.match(await details.innerText(), /Snapshot .*Model .*Config /)
    const odds = bracket.locator('[data-advance-odds]')
    const oddsTeams = () => odds.evaluateAll((chips) => chips.map((chip) => chip.closest('[data-team-name]')!.getAttribute('data-team-name')))
    const assertOncePerTeam = async (count: number) => {
      const teams = await oddsTeams()
      assert.equal(teams.length, count)
      assert.equal(new Set(teams).size, count, `each team shows its chance once in the bracket: ${teams.join(', ')}`)
    }
    await assertOncePerTeam(16)
    assert.equal(await bracket.locator('[title^="Advances in"]').count(), 0, 'Sampling details are available in the table without hover')
    assert.match(await tables.innerText(), /Advances in [\d,]+ of 4,000 trials/)
    assert.ok((await odds.allTextContents()).every((text) => /^, [<>]?\d+(\.\d)?% to advance$/.test(text)), 'bracket chances are short percentages')

    const ratingRequestsBeforeRefresh = requests.filter((request) => request.includes('/data/')).length
    const refreshed = page.waitForResponse((response) => response.url().endsWith('/tournament-data/feed.json.health.json'))
    await page.getByRole('button', { name: 'Refresh', exact: true }).click()
    await refreshed
    await page.evaluate(() => new Promise(requestAnimationFrame))
    assert.equal(await tables.count(), 1, 'an unchanged feed keeps the ready result')
    assert.equal(requests.filter((request) => request.includes('/data/')).length, ratingRequestsBeforeRefresh, 'an unchanged feed does not reload ratings')

    holdRatings = true
    await page.getByRole('region', { name: 'Round 1', exact: true }).getByRole('button', { name: 'Fill a valid draw', exact: true }).click()
    await panel.getByText('Loading published Power ratings.').waitFor()
    assert.equal(await tables.count(), 0, 'an edit removes old percentages before the next result')
    assert.equal(await odds.count(), 0, 'an edit removes old bracket chances before the next result')
    ratingsAvailable = false
    await releaseHeld()
    await panel.getByRole('alert').filter({ hasText: 'Stats are unavailable.' }).waitFor()
    ratingsAvailable = true
    await panel.getByRole('button', { name: 'Retry stats' }).click()
    await tables.waitFor()

    await panel.getByRole('button', { name: 'Hide stats', exact: true }).click()
    await panel.getByText('Stats cancelled. No estimates are shown.').waitFor()
    assert.equal(await odds.count() + await tables.count(), 0)

    const roundOne = page.getByRole('region', { name: 'Round 1', exact: true })
    const pair = (await roundOne.getByRole('group').first().getAttribute('aria-label'))!.replace('Round 1: ', '').split(' against ')
    feed.events[0].series[0] = swissSeries(1, 0, [team(pair[0], 1), team(pair[1], 0)], 'live')
    await page.getByRole('button', { name: 'Refresh', exact: true }).click()
    await panel.getByText(/Pre-match estimates cannot use that score/).waitFor()
    assert.equal(await panel.getByRole('button', { name: /^(Preview|Retry) stats$/ }).count(), 0)
    assert.equal(await tables.count(), 0)
    assert.deepEqual(errors, [])
    assert.deepEqual(external, [])
    assert.ok(requests.every((request) => request.startsWith('GET ')))
  } finally {
    releaseRatings?.()
    await browser?.close()
    await server.close()
  }
})
