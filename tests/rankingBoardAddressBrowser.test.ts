import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import test from 'node:test'
import { chromium, type Page } from 'playwright-core'
import { startBrowserFixture, type BrowserFixture } from './fixtures/browserFixture'
import { createStaticRankingData } from '../src/domains/rankings/internal/projections/snapshot.ts'
import { createPublicArtifactWritePlan } from '../src/domains/rankings/internal/published/writePlan.ts'
import type { MatchRecord, TeamProfile } from '../src/domains/rankings/types.ts'

// Ten teams in each of two regions, so region, size and page each change the rows on the board.
const regions = ['LEC', 'LCS'] as const
const prefixes = { LEC: 'Euro', LCS: 'Amer' }
const teams: Record<string, TeamProfile> = Object.fromEntries(regions.flatMap((region) =>
  Array.from({ length: 10 }, (_, index) => {
    const number = String(index + 1).padStart(2, '0')
    const name = `${prefixes[region]} ${number}`
    return [name, { name, code: `${prefixes[region][0]}${number}`, league: region, region }]
  })))

function roundRobin(region: typeof regions[number]): MatchRecord[] {
  const names = Object.values(teams).filter((team) => team.region === region).map((team) => team.name)
  return names.flatMap((teamA, a) => names.slice(a + 1).map((teamB, offset) => {
    const date = `2026-0${1 + (a % 6)}-${String(offset + 1).padStart(2, '0')}`
    return { id: `${region}-${teamA}-${teamB}`, sourceProvider: 'oracles-elixir', date, datetimeUtc: `${date}T12:00:00.000Z`, season: 2026,
      event: `${region} 2026`, phase: 'Regular season', region, league: region, patch: '', bestOf: 1, bestOfBasis: 'provider',
      tier: 'regional-regular', teamA, teamB, winner: teamA, teamAKills: 15, teamBKills: 9, teamAGold: 60_000, teamBGold: 55_000 }
  }))
}

// One MSI series gives the board an `international` tournament option with two teams.
const msi: MatchRecord = { id: 'MSI-Euro 01-Amer 01', sourceProvider: 'oracles-elixir', date: '2026-06-20', datetimeUtc: '2026-06-20T12:00:00.000Z',
  season: 2026, event: 'MSI 2026', phase: 'Bracket', region: 'International', league: 'MSI', patch: '', bestOf: 1, bestOfBasis: 'provider',
  tier: 'msi-bracket', teamA: 'Euro 01', teamB: 'Amer 01', winner: 'Euro 01', teamAKills: 15, teamBKills: 9, teamAGold: 60_000, teamBGold: 55_000 }

// Every address shows unranked teams too, so eligibility rules cannot hide a fixture team.
const board = (params: string) => `/pro/rankings?scope=all&eligibility=all${params ? `&${params}` : ''}`

async function boardRows(page: Page) {
  return page.locator('table tbody tr[data-team-key]').evaluateAll((rows) => rows.map((row) => row.querySelector('td:nth-child(2)')?.textContent ?? ''))
}

/** Waits until the board shows `count` rows whose team cell contains `prefix`, then reports what it shows. */
async function expectBoard(page: Page, count: number, prefix: string, step: string) {
  await page.waitForFunction(({ count, prefix }) => {
    const rows = [...document.querySelectorAll('table tbody tr[data-team-key] td:nth-child(2)')].map((cell) => cell.textContent ?? '')
    return rows.length === count && rows.every((row) => row.includes(prefix))
  }, { count, prefix }, { timeout: 5_000 }).catch(() => undefined)
  const rows = await boardRows(page)
  assert.ok(rows.length === count && rows.every((row) => row.includes(prefix)),
    `${step}: expected ${count} ${prefix || 'any'} rows for ${await page.evaluate(() => (location.pathname + location.search))}, got ${JSON.stringify(rows)}`)
}

test('the Rankings board follows its address after load: typed and linked addresses, Back and Forward', { timeout: 60_000 }, async () => {
  const data = createStaticRankingData({ matches: [...regions.flatMap(roundRobin), msi], teams, rosters: {},
    generatedAt: '2026-07-01T00:00:00.000Z', dataMode: 'seeded-sample' })
  const bodies = new Map(createPublicArtifactWritePlan(data).writes.map((write) => [`/data/${write.relativePath}`, write.contents]))
  const dataRequests: string[] = []
  let holdManifest = false
  const pendingManifest: Array<() => void> = []
  const fixture: BrowserFixture = { name: 'ranking-board-address-fixture', configureServer(server) {
    server.middlewares.use((request, response, next) => {
      const path = new URL(request.url ?? '/', 'http://fixture.invalid').pathname
      if (path.startsWith('/tournament-data/')) {
        response.statusCode = 503
        response.setHeader('content-type', 'application/json')
        response.end('{}')
        return
      }
      if (!path.startsWith('/data/')) return next()
      dataRequests.push(path)
      const body = bodies.get(path)
      response.statusCode = body ? 200 : 404
      response.setHeader('content-type', 'application/json')
      if (holdManifest && path === '/data/ranking-summary.json') {
        pendingManifest.push(() => response.end(body ?? '{}'))
        return
      }
      response.end(body ?? '{}')
    })
  } }
  const server = await startBrowserFixture(fixture)
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
  try {
    const address = server.httpServer?.address()
    assert.ok(address && typeof address !== 'string')
    const base = `http://127.0.0.1:${address.port}`
    const executablePath = chromium.executablePath()
    browser = await chromium.launch(existsSync(executablePath) ? { headless: true } : { headless: true, channel: 'chrome' })
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
    const setAddress = (addressText: string) => page.evaluate((next) => { history.pushState(null, '', next); window.dispatchEvent(new Event('routevisit')) }, addressText)

    await page.goto(`${base}/pro/tournaments?scope=all`)
    await page.getByRole('heading', { name: 'Tournaments', exact: true }).waitFor()
    await page.getByRole('alert').filter({ hasText: 'Tournament schedule unavailable.' }).waitFor()
    assert.equal(dataRequests.length, 0, 'Cold Tournaments must not request ranking data')
    await page.goto(`${base}${board('region=LEC')}`)
    await expectBoard(page, 10, 'Euro', 'first load')
    assert.deepEqual(await page.locator('[aria-label="Rows per page"] option').allTextContents(), ['10', '25', '50', '100'])
    assert.equal(await page.locator('.power-field__mark [data-slot="team-mark"]').count(), 10)


    // Returning to Rankings must not insert the manifest shell, even for one commit.
    await page.getByRole('navigation', { name: 'Primary', exact: true }).getByRole('link', { name: 'Tournaments', exact: true }).click()
    await page.getByRole('heading', { name: 'Tournaments', exact: true }).waitFor()
    await page.getByRole('alert').filter({ hasText: 'Tournament schedule unavailable.' }).waitFor()
    const manifestRequestsBeforeReturn = dataRequests.filter((path) => path === '/data/ranking-summary.json').length
    const manifestShells = await page.evaluateHandle(() => {
      const insertions: string[] = []
      const observer = new MutationObserver((mutations) => {
        for (const mutation of mutations) {
          for (const node of mutation.addedNodes) {
            if (node.textContent?.includes('Requested scope:')) insertions.push(node.textContent)
          }
        }
      })
      observer.observe(document.body, { childList: true, subtree: true })
      return { observer, insertions }
    })
    await setAddress(board('region=LEC'))
    await expectBoard(page, 10, 'Euro', 'warm return from Tournaments')
    assert.deepEqual(await manifestShells.evaluate(({ observer, insertions }) => {
      observer.disconnect()
      return insertions
    }), [], 'A warm ranking route must use its already validated manifest on the first render')
    await manifestShells.dispose()
    assert.equal(dataRequests.filter((path) => path === '/data/ranking-summary.json').length, manifestRequestsBeforeReturn)

    const season = '/pro/rankings?scope=season:2026&eligibility=all&region=LEC'
    // Both periods have the same ten teams. Wait for the new board before checking its rows.
    const period = page.locator('#board-period-label')
    assert.match(await period.textContent() ?? '', /All seasons/)
    await setAddress(season)
    await page.waitForFunction(() => performance.getEntriesByType('resource').some(entry => entry.name.includes('/scopes/season-2026.json')))
    await period.filter({ hasNotText: 'All seasons' }).waitFor({ timeout: 5_000 })
    await expectBoard(page, 10, 'Euro', 'season loaded')
    await setAddress('/pro/tournaments')
    await page.getByRole('heading', { name: 'Tournaments', exact: true }).waitFor()
    await setAddress(season)
    await expectBoard(page, 10, 'Euro', 'season restored')
    assert.equal(dataRequests.filter(path => path.endsWith('/scopes/season-2026.json')).length, 1)

    // A typed address and an in-app link change the address in the open tab.
    await setAddress(board('region=LCS'))
    await expectBoard(page, 10, 'Amer', 'region changed in the address')
    await setAddress(board('size=15'))
    await expectBoard(page, 15, '', 'size changed in the address')
    await setAddress(board('size=15&page=2'))
    await expectBoard(page, 5, '', 'page changed in the address')
    // The field holds every page, so a team opened there can be off this page.
    // Closing it returns focus to its field mark, not to the page body.
    const strongest = page.locator('.power-field button[tabindex="0"]')
    const strongestKey = await strongest.getAttribute('data-field-key')
    assert.equal(await page.locator(`table tbody tr[data-team-key="${strongestKey}"]`).count(), 0, 'the strongest team is on page 1')
    await strongest.click()
    await page.getByRole('region', { name: 'Team details', exact: true }).getByRole('button', { name: 'Close', exact: true }).click()
    await page.waitForFunction((key) => document.activeElement?.getAttribute('data-field-key') === key, strongestKey, { timeout: 2_000 })
    // App owns the search and the board owns the region: both come from the same address.
    await setAddress(board('team=Amer+0&region=LCS'))
    await expectBoard(page, 9, 'Amer 0', 'search and region changed together')

    await page.goBack()
    await expectBoard(page, 5, '', 'Back to page 2')
    await page.goBack()
    await expectBoard(page, 15, '', 'Back to the size address')
    await page.goBack()
    await expectBoard(page, 10, 'Amer', 'Back to the LCS address')
    await page.goForward()
    await expectBoard(page, 15, '', 'Forward to the size address')

    // The board still writes its own filters to the address.
    await setAddress(board('region=LEC'))
    await expectBoard(page, 10, 'Euro', 'region changed after Forward')
    await page.getByRole('navigation', { name: 'League filter' }).getByRole('link', { name: 'World, all leagues', exact: true }).click()
    await page.waitForFunction(() => !new URLSearchParams(location.search).has('region'))
    await expectBoard(page, 20, '', 'All regions chip')

    // App owns the tournament filter, and it follows the address like the board's own filters.
    await setAddress(board('tournament=international'))
    await expectBoard(page, 2, '', 'tournament changed in the address')
    await setAddress(board('tournament=international&size=15'))
    await expectBoard(page, 2, '', 'size changed with a tournament')
    await page.getByRole('combobox', { name: 'Rows per page', exact: true }).locator('option[value="15"]:checked').waitFor({ state: 'attached' })

    // Pro opens the same clean board as the Rankings tab. It is ranked
    // only, and no fixture team is ranked, so the address and chips show it.
    const addressText = () => page.evaluate(() => (location.pathname + location.search))
    const rail = page.getByRole('banner')
    const home = rail.getByRole('link', { name: 'Pro', exact: true })
    const selectedRegion = page.getByRole('navigation', { name: 'League filter' }).locator('[aria-current]')
    await setAddress(board('region=LEC&size=15'))
    await expectBoard(page, 10, 'Euro', 'filters before returning home')
    await home.click()
    await page.waitForFunction(() => (location.pathname + location.search) === '/pro/rankings?scope=all', undefined, { timeout: 5_000 }).catch(() => undefined)
    assert.equal(await addressText(), '/pro/rankings?scope=all')
    // The address changes before React commits the region selection.
    await selectedRegion.locator('span').filter({ hasText: /^World$/ }).waitFor({ state: 'visible', timeout: 5_000 })
    assert.equal(await selectedRegion.locator('span').textContent(), 'World')
    // A second click leaves the address unchanged, so no visit fires.
    await home.click()
    assert.equal(await addressText(), '/pro/rankings?scope=all')
    assert.equal(await selectedRegion.locator('span').textContent(), 'World')

    // A fresh load reads what the board wrote: the page, and a sort whose direction the address omits.
    await page.goto('about:blank')
    await page.goto(`${base}${board('size=15&page=2')}`)
    await expectBoard(page, 5, '', 'page on first load')
    await page.goto('about:blank')
    await page.goto(`${base}${board('sort=rating')}`)
    await expectBoard(page, 20, '', 'sort on first load')
    assert.equal(await page.locator('.board-sort select').inputValue(), 'rating:descending')
    assert.equal(new URLSearchParams((await page.evaluate(() => (location.pathname + location.search))).split('?')[1]).get('dir'), null)
    // Startup presents the app shell before a delayed manifest completes.
    // Keep the off-screen trajectory unobserved so comparison must request its own teams.
    await page.addInitScript(() => {
      window.IntersectionObserver = class extends window.IntersectionObserver {
        observe() {}
      }
    })
    // The old document can still request history from its visible board until the reload commits.
    page.once('framenavigated', () => { dataRequests.length = 0 })
    holdManifest = true
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.getByRole('heading', { name: 'Team rankings', exact: true }).waitFor()
    assert.equal(await page.locator('table tbody tr[data-team-key]').count(), 0)
    holdManifest = false
    pendingManifest.splice(0).forEach((respond) => respond())
    await expectBoard(page, 20, '', 'board after the delayed manifest')

    const rows = page.locator('table tbody tr[data-team-key]')
    const compare = rows.locator('input[type="checkbox"]')
    const comparisonNames = await rows.locator('td:nth-child(2) b').allTextContents()
    const comparisonCodes = comparisonNames.map((name) => teams[name].code ?? name)
    assert.equal(dataRequests.some((path) => path.startsWith('/data/history/team-series/')), false)
    assert.equal(await compare.count(), 0)
    assert.equal(await page.locator('.compare-tray').count(), 0)
    await page.getByRole('button', { name: 'Compare teams', exact: true }).click()
    await compare.nth(5).check()
    await compare.nth(6).check()
    await compare.nth(7).check()
    const beforeComparison = await page.evaluate(() => ({ addressText: (location.pathname + location.search), entries: history.length }))
    await page.getByRole('button', { name: 'Open comparison', exact: true }).click()
    const comparison = page.getByRole('region', { name: 'Team comparison', exact: true })
    assert.equal(await comparison.count(), 1, 'Comparison opens its page without a full-screen module loader')
    const trend = comparison.getByRole('region', { name: 'Compared team power score trend', exact: true })
    await trend.getByRole('application', { name: `Power score over time for ${comparisonCodes.slice(5, 8).join(', ')}`, exact: true }).waitFor()
    const comparedKeys = () => page.evaluate(() => new URLSearchParams(location.search).getAll('compare'))
    const pickedKeys = await comparedKeys()
    assert.equal(pickedKeys.length, 3, 'The comparison address holds every picked team')
    assert.equal(await page.evaluate(() => history.length), beforeComparison.entries + 1, 'Opening the comparison adds one history entry')
    const pairKeys = () => page.evaluate(() => new URLSearchParams(location.search).getAll('pair'))
    const matchupOf = (home: number, away: number) => comparison.getByRole('region', { name: `${comparisonNames[home]} against ${comparisonNames[away]}`, exact: true })
    await matchupOf(5, 6).waitFor()
    await comparison.getByRole('group', { name: 'Who would win', exact: true }).getByLabel('Second team').selectOption(pickedKeys[2])
    await matchupOf(5, 7).waitFor()
    assert.deepEqual(await pairKeys(), [pickedKeys[0], pickedKeys[2]], 'The chosen pair is in the address')
    await page.reload()
    await trend.getByRole('application', { name: `Power score over time for ${comparisonCodes.slice(5, 8).join(', ')}`, exact: true }).waitFor()
    assert.deepEqual(await comparedKeys(), pickedKeys, 'Reload restores the same comparison')
    await matchupOf(5, 7).waitFor()
    await comparison.getByRole('button', { name: `Remove ${comparisonNames[5]} from comparison`, exact: true }).click()
    await trend.getByRole('application', { name: `Power score over time for ${comparisonCodes.slice(6, 8).join(', ')}`, exact: true }).waitFor()
    assert.deepEqual(await comparedKeys(), pickedKeys.slice(1), 'Removing a team updates the address in place')
    assert.deepEqual(await pairKeys(), [], 'A pair without a removed team leaves the address')
    await matchupOf(6, 7).waitFor()
    await page.goBack()
    await expectBoard(page, 20, '', 'Back from the comparison returns to the board')
    assert.equal(await page.evaluate(() => (location.pathname + location.search)), beforeComparison.addressText)
    assert.equal(await comparison.count(), 0)
    await page.goForward()
    await comparison.waitFor()
    await comparison.getByRole('button', { name: 'Back to rankings', exact: true }).click()
    await expectBoard(page, 20, '', 'Back to rankings closes the comparison')
    await page.getByRole('region', { name: 'Compare teams: 2 selected', exact: true }).getByRole('button', { name: 'Clear', exact: true }).click()

    // The closed Players panel must not compete with the selected team's chart.
    await rows.first().getByRole('button').first().click()
    const detail = page.getByRole('region', { name: 'Team details', exact: true })
    await detail.locator('.recharts-surface').first().waitFor()
    assert.equal(dataRequests.includes('/data/entities/players.json'), false)
    const playerResponse = page.waitForResponse((response) => new URL(response.url()).pathname === '/data/entities/players.json')
    await detail.locator('summary').filter({ hasText: /^Players$/ }).click()
    assert.equal((await playerResponse).status(), 200)
    await detail.getByRole('button', { name: 'Close', exact: true }).click()

    // A prior single-team history selection must not leak into another comparison.
    await page.getByRole('button', { name: 'Compare teams', exact: true }).click()
    await compare.nth(8).check()
    await compare.nth(9).check()
    await page.getByRole('button', { name: 'Open comparison', exact: true }).click()
    await trend.getByRole('application', { name: `Power score over time for ${comparisonCodes.slice(8, 10).join(', ')}`, exact: true }).waitFor()
    await comparison.getByRole('button', { name: 'Back to rankings', exact: true }).click()
    await setAddress(board('region=LEC'))
    await expectBoard(page, 10, 'Euro', 'league plates start with the addressed region')
    const pages = rail.getByRole('navigation', { name: 'Primary', exact: true })
    const leagues = page.getByRole('navigation', { name: 'League filter' })
    assert.equal((await rail.boundingBox())?.width, 218, 'the expanded sidebar leaves room for labels')
    await rail.getByRole('button', { name: 'Collapse sidebar' }).click()
    assert.equal((await rail.boundingBox())?.width, 68)
    assert.ok(await pages.getByRole('link', { name: 'Rankings', exact: true }).isVisible())
    await leagues.getByRole('link', { name: 'LCS', exact: true }).click()
    await expectBoard(page, 10, 'Amer', 'league plates change the existing board filter')
    await page.reload()
    await expectBoard(page, 10, 'Amer', 'league plate filter survives reload')
    assert.equal((await rail.boundingBox())?.width, 68, 'the sidebar stays collapsed after reload')
    await rail.getByRole('button', { name: 'Expand sidebar' }).click()

    await page.setViewportSize({ width: 850, height: 900 })
    assert.equal((await rail.boundingBox())?.width, 165, 'the sidebar narrows on a medium screen')
    assert.equal(await leagues.isVisible(), false)
    assert.equal(await pages.getByRole('link', { name: 'Regions', exact: true }).isVisible(), true, 'page links keep their labels')
    await page.getByRole('button', { name: /^Filters/ }).click()
    await page.getByRole('group', { name: 'Region' }).getByRole('button', { name: 'LEC', exact: true }).click()
    await expectBoard(page, 10, 'Euro', 'in-page filter drives the same address')
    await page.setViewportSize({ width: 1280, height: 900 })
    await leagues.locator('a[aria-current="true"]').waitFor()
    assert.equal(await leagues.getByRole('link', { name: 'LEC', exact: true }).getAttribute('aria-current'), 'true')
    assert.ok(await page.locator('table tbody tr[data-team-key] td:nth-child(2) b').first().evaluate((name) => name.getBoundingClientRect().width > 40), 'team names stay visible beside the sidebar')

    await page.setViewportSize({ width: 390, height: 740 })
    assert.equal(await pages.isVisible(), false, 'the page links move to the tab bar on a phone')
    assert.equal(await page.locator('.app-tabbar').isVisible(), true)
    // The toggle is 44px tall on a phone, so measure its label: one line, not two.
    assert.ok((await page.locator('#board-period-label').boundingBox())!.height <= 26, 'the date fits one line')
    await page.getByRole('button', { name: 'Search', exact: true }).click()
    const shellSearch = page.getByRole('searchbox', { name: 'Find a team', exact: true })
    await shellSearch.fill('Euro 01')
    await expectBoard(page, 1, 'Euro 01', 'phone shell search')
    await page.getByRole('button', { name: 'Close search', exact: true }).click()
    await expectBoard(page, 10, 'Euro', 'closing search clears it')
    await page.keyboard.press('/')
    await page.waitForFunction(() => document.activeElement?.getAttribute('type') === 'search')
    await page.getByRole('button', { name: 'Close search', exact: true }).click()
    await page.setViewportSize({ width: 320, height: 640 })
    assert.equal(await page.locator('.app-tabbar a').count(), 5)
    assert.equal(await page.locator('.app-tabbar a').evaluateAll((links) => links.every((link) => {
      const label = link.querySelector('span')!.getBoundingClientRect()
      const box = link.getBoundingClientRect()
      return label.left >= box.left && label.right <= box.right
    })), true, 'every tab label fits at 320px')
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)

    await page.setViewportSize({ width: 1280, height: 900 })
    const focusAfterNavigation = await page.evaluate(async () => {
      const original = window.requestAnimationFrame
      const callbacks: FrameRequestCallback[] = []
      window.requestAnimationFrame = (callback) => { callbacks.push(callback); return callbacks.length }
      try {
        history.pushState(null, '', '/pro/regions?scope=all'); window.dispatchEvent(new Event('routevisit'))
        await new Promise<void>((resolve, reject) => {
          const timeout = setTimeout(() => { observer.disconnect(); reject(new Error('Regions route did not render')) }, 5000)
          const observer = new MutationObserver(() => {
            if (document.querySelector('nav[aria-label="Primary"] a[href*="/pro/regions"][aria-current="page"]')) {
              observer.disconnect()
              clearTimeout(timeout)
              const link = document.querySelector<HTMLElement>('nav[aria-label="Primary"] a[href*="/pro/rankings"]')
              if (!link) { reject(new Error('Rankings navigation link is missing')); return }
              link.focus()
              resolve()
            }
          })
          observer.observe(document.body, { attributes: true, childList: true, subtree: true })
        })
        await new Promise((resolve) => setTimeout(resolve, 50))
        const link = document.querySelector<HTMLElement>('nav[aria-label="Primary"] a[href*="/pro/rankings"]')
        if (!link) throw new Error('Rankings navigation link is missing')
        callbacks.splice(0).forEach((callback) => callback(performance.now()))
        return document.activeElement === link
      } finally {
        window.requestAnimationFrame = original
      }
    })
    assert.equal(focusAfterNavigation, true, 'A delayed navigation frame does not steal focus from a later user action')
  } finally {
    pendingManifest.splice(0).forEach((respond) => respond())
    await browser?.close()
    await server.close()
  }
})


function startRankingFixture(data: ReturnType<typeof createStaticRankingData>) {
  const bodies = new Map(createPublicArtifactWritePlan(data).writes.map((write) => [`/data/${write.relativePath}`, write.contents]))
  return startBrowserFixture({ name: 'ranking-provenance-payload', configureServer(server) {
    server.middlewares.use((request, response, next) => {
      const path = new URL(request.url ?? '/', 'http://fixture.invalid').pathname
      if (!path.startsWith('/data/') && !path.startsWith('/tournament-data/')) return next()
      const body = bodies.get(path)
      response.statusCode = body ? 200 : 404
      response.setHeader('content-type', 'application/json')
      response.end(body ?? '{}')
    })
  } })
}

test('three and four picks stay readable and Pro search stays available at each layout width', { timeout: 120_000 }, async t => {
  const data = createStaticRankingData({
    matches: [...regions.flatMap(roundRobin), msi], teams, rosters: {},
    generatedAt: '2026-07-01T00:00:00.000Z', dataMode: 'seeded-sample',
  })
  const server = await startRankingFixture(data)
  t.after(() => server.close())
  const address = server.httpServer?.address()
  assert.ok(address && typeof address !== 'string')
  const browser = await chromium.launch(existsSync(chromium.executablePath()) ? {} : { channel: 'chrome' })
  t.after(() => browser.close())
  const page = await browser.newPage({ baseURL: `http://127.0.0.1:${address.port}` })
  const widths = [320, 390, 768, 1024, 1280]
  await page.goto(board(''))
  await page.getByRole('button', { name: 'Compare teams', exact: true }).click()
  const picks = page.locator('tr[data-team-key] input[type="checkbox"]')
  for (let count = 1; count <= 4; count++) {
    await picks.nth(count - 1).check()
    if (count < 3) continue
    const tray = page.getByRole('region', { name: `Compare teams: ${count} selected` })
    await tray.waitFor()
    for (const width of widths) {
      await page.setViewportSize({ width, height: 800 })
      const layout = await tray.evaluate(node => {
        const chips = [...node.querySelectorAll('span[title]')]
        const boxes = [...chips, ...node.querySelectorAll('button:not([aria-label])')].map(item => item.getBoundingClientRect())
        const overlaps = boxes.some((a, i) => boxes.slice(i + 1).some(b =>
          a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top))
        const visible = boxes.every(b => b.width > 0 && b.height > 0 && b.left >= 0 && b.right <= innerWidth && b.top >= 0 && b.bottom <= innerHeight)
        const codes = chips.map(chip => chip.querySelector('b')!).filter(code => code.scrollWidth <= code.clientWidth)
        return { visible, overlaps, readable: new Set(codes.map(code => code.textContent)).size }
      })
      assert.deepEqual(layout, { visible: true, overlaps: false, readable: count }, `${count} picks at ${width}px`)
    }
  }

  for (const route of ['/pro/matches?scope=all&matchesYear=2026', '/pro/tournaments?scope=all']) {
    await page.goto(route)
    const matches = route.startsWith('/pro/matches')
    if (matches) {
      await page.locator('.sl-team-name a').first().waitFor()
      await page.getByRole('button', { name: 'Show every calendar year, not only 2026' }).waitFor()
      assert.equal(await page.getByRole('combobox', { name: 'Year', exact: true }).count(), 0)
    } else await page.getByRole('heading', { name: 'Tournaments', exact: true }).waitFor()
    const rail = page.getByRole('banner')
    for (const width of widths) {
      await page.setViewportSize({ width, height: 800 })
      const search = width < 1024 ? rail.getByRole('button', { name: 'Search', exact: true })
        : rail.getByRole(matches ? 'searchbox' : 'button', { name: 'Find a team' })
      await search.waitFor()
      if (matches && width >= 1024) {
        assert.ok(await page.locator('.sl-team-name').evaluateAll(names => names.every(name => name.scrollWidth <= name.clientWidth)))
      }
    }
  }
})

test('the search shortcut waits until an open sheet is closed', { timeout: 120_000 }, async t => {
  const data = createStaticRankingData({
    matches: [...regions.flatMap(roundRobin), msi], teams, rosters: {},
    generatedAt: '2026-07-01T00:00:00.000Z', dataMode: 'seeded-sample',
  })
  const server = await startRankingFixture(data)
  t.after(() => server.close())
  const address = server.httpServer?.address()
  assert.ok(address && typeof address !== 'string')
  const browser = await chromium.launch(existsSync(chromium.executablePath()) ? {} : { channel: 'chrome' })
  t.after(() => browser.close())
  const page = await browser.newPage({ baseURL: `http://127.0.0.1:${address.port}` })
  const sheet = page.getByRole('dialog')
  const close = sheet.getByRole('button', { name: 'Close', exact: true })
  const overlay = page.locator('.app-search-overlay')

  // Rankings pages: the narrow search field covers the page, the wide one sits in the rail.
  await page.goto('/pro/regions?scope=all')
  await page.getByRole('button', { name: 'Compare', exact: true }).click()
  const picks = page.locator('.regions-col-compare input[type="checkbox"]')
  await picks.nth(0).check()
  await picks.nth(1).check()
  for (const width of [768, 1280]) {
    await page.setViewportSize({ width, height: 900 })
    await page.getByRole('button', { name: 'Open comparison', exact: true }).click()
    await close.focus()
    await page.keyboard.press('/')
    await page.waitForTimeout(100)
    assert.ok(await close.evaluate(node => node === document.activeElement), `Close keeps focus at ${width}px`)
    assert.equal(await overlay.count(), 0, `no search opens over the sheet at ${width}px`)
    await close.press('Enter')
    await sheet.waitFor({ state: 'detached' })
    await page.keyboard.press('/')
    await page.waitForFunction(() => document.activeElement?.matches('input[type="search"]'))
    if (width < 1024) {
      // Should a sheet ever open over an open search, the sheet is on top.
      const layer = await overlay.evaluate(node => Number(getComputedStyle(node).zIndex))
      assert.ok(layer < 50, `the search field at ${layer} stays under sheets at 50`)
      await page.keyboard.press('Escape')
      await overlay.waitFor({ state: 'detached' })
    }
  }

  // Solo queue pages have their own champion search with the same shortcut.
  await page.goto('/coach/draft')
  for (const width of [768, 1280]) {
    await page.setViewportSize({ width, height: 900 })
    await page.getByRole('button', { name: /^Blue ban 1/ }).click()
    await close.focus()
    await page.keyboard.press('/')
    await page.waitForTimeout(100)
    assert.ok(await close.evaluate(node => node === document.activeElement), `Close keeps focus in the champion picker at ${width}px`)
    assert.equal(await page.locator('.champion-find-control[data-open]').count(), 0)
    await close.press('Enter')
    await sheet.waitFor({ state: 'detached' })
    await page.keyboard.press('/')
    await page.waitForFunction(() => document.activeElement?.closest('.champion-find-control'))
    await page.keyboard.press('Escape')
  }
})

for (const seeded of [false, true]) {
  test(seeded ? 'sample ranking provenance survives a reload' : 'an empty local ranking payload shows no sample teams or official ranking claim', { timeout: 120_000 }, async () => {
    const data = createStaticRankingData({
      matches: seeded ? roundRobin('LEC') : [],
      teams: seeded ? Object.fromEntries(Object.entries(teams).filter(([, team]) => team.region === 'LEC')) : {},
      rosters: {},
      generatedAt: '2026-07-01T00:00:00.000Z',
    })
    const server = await startRankingFixture(data)
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
    try {
      const address = server.httpServer?.address()
      assert.ok(address && typeof address !== 'string')
      browser = await chromium.launch(existsSync(chromium.executablePath()) ? { headless: true } : { headless: true, channel: 'chrome' })
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
      await page.goto(`http://127.0.0.1:${address.port}${board('')}`)
      if (!seeded) {
        await page.getByText('No teams match these filters', { exact: true }).waitFor()
        assert.deepEqual(await boardRows(page), [])
        assert.equal(await page.getByText(/Seeded sample data is loaded/).count(), 0)
        return
      }
      const sampleNotice = page.getByRole('status').filter({ hasText: 'Seeded sample data is loaded.' })
      const modelTitle = page.locator('b[title^="Model "]')
      const sourceDisclosure = page.locator('details').filter({ has: page.getByText('Data and sources', { exact: true }) })
      await expectBoard(page, 10, 'Euro', 'sample board')
      await sampleNotice.waitFor()
      assert.ok((await modelTitle.getAttribute('title'))?.includes(data.model.configHash))
      await sourceDisclosure.locator('summary').press('Enter')
      assert.equal(await sourceDisclosure.getAttribute('open'), '')
      assert.match(await sourceDisclosure.innerText(), /Seeded sample data is active/)
      const provenance = await sourceDisclosure.innerText()
      await page.reload()
      await expectBoard(page, 10, 'Euro', 'provenance reload')
      await sampleNotice.waitFor()
      await sourceDisclosure.locator('summary').press('Enter')
      assert.equal(await sourceDisclosure.getAttribute('open'), '')
      assert.equal(await sourceDisclosure.innerText(), provenance)
      assert.ok((await modelTitle.getAttribute('title'))?.includes(data.model.configHash))
    } finally {
      await browser?.close()
      await server.close()
    }
  })
}
