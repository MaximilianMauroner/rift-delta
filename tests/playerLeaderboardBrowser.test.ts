import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import test from 'node:test'
import { chromium, type Page } from 'playwright-core'
import { closedSelectKeysChangeValue } from './fixtures/nativeSelect'
import { startBrowserFixture, type BrowserFixture } from './fixtures/browserFixture'
import { createStaticRankingData } from '../src/domains/rankings/internal/projections/snapshot.ts'
import { createPublicArtifactWritePlan } from '../src/domains/rankings/internal/published/writePlan.ts'
import { statsPowerPolicy } from '../src/domains/rankings/internal/policy/statsPowerPolicy.ts'
import type { CompactPlayer, MatchRecord, PublicPlayerDirectory, PublicRankingManifest, PublicRankingShard } from '../src/domains/rankings/types.ts'

const playerPath = '/data/entities/players.json'
const manifestPath = '/data/ranking-summary.json'
const playersAddress = '/pro/players?scope=season%3A2026'

function player(name: string, team: string, role: CompactPlayer['role'], rating: number, rank: number): CompactPlayer {
  return {
    id: `synthetic-${name}`, name, team, region: team === 'Legacy Team' ? 'LEC' : 'LCK', role, rating, rank, games: 30 + rank,
    delta: 0, impactMultiplier: 1, ratingBasis: 'sourced-player-stats', sourceProvider: 'synthetic-fixture',
  }
}

function withStatsPower(row: CompactPlayer, score: number, sampleGames: number): CompactPlayer {
  const evidence = { observed: sampleGames, missing: row.games - sampleGames, effectiveGames: sampleGames }
  return {
    ...row,
    teamGames: 10 + row.rank,
    statsPower: {
      version: statsPowerPolicy.version, score, role: row.role, sampleGames, eligibleGames: row.games, priorOnly: sampleGames === 0,
      leagueAnchor: 100, evidenceThrough: '2025-07-01',
      metrics: Object.fromEntries(statsPowerPolicy.roleMetrics[row.role].map((metric) => [metric, evidence])),
    },
  }
}

function fixtureBodies(includeCheckpointPlayers = false) {
  const matches: MatchRecord[] = [2024, 2025, 2026].map((season) => ({
    id: `synthetic-${season}`, sourceProvider: 'seed', date: `${season}-07-01`,
    datetimeUtc: `${season}-07-01T12:00:00.000Z`, season, event: season === 2026 ? 'MSI 2026' : `Synthetic ${season}`,
    phase: 'Regular season', region: season === 2026 ? 'International' : 'LCK', league: season === 2026 ? 'MSI' : 'LCK', patch: '', bestOf: 1, bestOfBasis: 'provider',
    tier: 'regional-regular', teamA: 'Fixture Alpha', teamB: 'Fixture Beta', winner: 'Fixture Alpha',
    teamAKills: 10, teamBKills: 5, teamAGold: 60_000, teamBGold: 55_000,
  }))
  const data = createStaticRankingData({
    matches, teams: {
      'Fixture Alpha': { name: 'Fixture Alpha', code: 'FXA', league: 'LCK', region: 'LCK' },
      'Fixture Beta': { name: 'Fixture Beta', code: 'FXB', league: 'LCK', region: 'LCK' },
    }, rosters: {}, generatedAt: '2026-07-02T00:00:00.000Z', dataMode: 'seeded-sample',
    materializeSnapshotKeys: new Set(['All__All__All', '2026__All__All', '2026__All__All__split-2', '2025__All__All', '2024__All__All']),
    materializeTournamentIds: new Set(),
  })
  if (includeCheckpointPlayers) {
    data.snapshots['2026__All__All__split-2'].players = [{
      id: 'window', name: 'Window only', team: 'Fixture Beta', role: 'Mid', rating: 220, rank: 1,
      games: 30, ratingBasis: 'sourced-player-stats', delta: 1, baseShare: 0.2, playerShare: 0.2,
      impactMultiplier: 1, availability: 1, roleCertainty: 1, history: [], form: ['W'],
      impactDrivers: { objectiveImpactZ: 0, awardResidualZ: 0, recentFormZ: 0 },
    }]
  }
  const bodies = new Map(createPublicArtifactWritePlan(data).writes.map((write) => [`/data/${write.relativePath}`, write.contents]))
  const original = bodies.get(playerPath)
  assert.ok(original, 'The fixture must use the normal published player artifact')
  const seasonPlayers = [
    { ...player('Cedar', 'Fixture Beta', 'Mid', 230, 3), league: 'LPL' },
    player('Aster', 'Fixture Alpha', 'Mid', 320, 1),
    player('Beacon', 'Fixture Alpha', 'Support', 260, 2),
  ]
  const legacy = player('Other-season only', 'Legacy Team', 'Top', 900, 1)
  const statsSeason = [
    withStatsPower(player('Delta', 'Legacy Team', 'Top', 400, 1), 101.2, 18),
    withStatsPower(player('Echo', 'Legacy Team', 'Mid', 300, 2), 104.54, 22),
    withStatsPower(player('Foxtrot', 'Legacy Team', 'Support', 200, 3), 104.5, 25),
  ]
  const directory: PublicPlayerDirectory = {
    ...JSON.parse(original) as PublicPlayerDirectory,
    sourceProvider: 'synthetic-fixture', ratedPlayerCount: 7, ratedTeamCount: 3,
    roles: ['Top', 'Mid', 'Support'], currentLineups: {},
    players: [legacy, ...seasonPlayers.map((row) => ({ ...row, rank: row.rank + 1 }))],
    scopedPlayers: { '2026__All__All': seasonPlayers, '2025__All__All': statsSeason, '2024__All__All': [] },
  }
  bodies.set(playerPath, JSON.stringify(directory))
  return bodies
}

async function expectPlayers(page: Page, names: string[]) {
  await page.waitForFunction((expected) => {
    const table = document.querySelector('table[aria-label="Player statistics"]')
    if (!table?.getClientRects().length) return false
    const actual = [...document.querySelectorAll('table[aria-label="Player statistics"] tbody tr [data-player-profile]')]
      .map((cell) => cell.textContent)
    return JSON.stringify(actual) === JSON.stringify(expected)
  }, names, { timeout: 5_000 })
  assert.deepEqual(await page.getByRole('table', { name: 'Player statistics' }).locator('tbody tr [data-player-profile]').allTextContents(), names)
}

async function withMobileRankings(name: string, bodies: ReturnType<typeof fixtureBodies>, check: (page: Page, base: string) => Promise<void>) {
  const server = await startBrowserFixture({ name, configureServer(server) {
    server.middlewares.use((request, response, next) => {
      const path = new URL(request.url ?? '/', 'http://fixture.invalid').pathname
      if (!path.startsWith('/data/') && !path.startsWith('/tournament-data/')) return next()
      response.statusCode = bodies.has(path) ? 200 : 404
      response.setHeader('content-type', 'application/json')
      response.end(bodies.get(path) ?? '{}')
    })
  } })
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
  try {
    const address = server.httpServer?.address()
    assert.ok(address && typeof address !== 'string')
    browser = await chromium.launch(existsSync(chromium.executablePath()) ? { headless: true } : { headless: true, channel: 'chrome' })
    const page = await browser.newPage({ viewport: { width: 375, height: 900 } })
    await check(page, `http://127.0.0.1:${address.port}`)
  } finally {
    await browser?.close()
    await server.close()
  }
}

test('Players reveals further results without losing filters or profile navigation', { timeout: 60_000 }, async () => {
  const bodies = fixtureBodies()
  const directory = JSON.parse(bodies.get(playerPath)!) as PublicPlayerDirectory
  assert.ok(directory.scopedPlayers)
  directory.scopedPlayers['2026__All__All'] = Array.from({ length: 30 }, (_, index) =>
    player(`Player ${String(index + 1).padStart(2, '0')}`, 'Fixture Alpha', 'Mid', 500 - index, index + 1))
  bodies.set(playerPath, JSON.stringify(directory))
  await withMobileRankings('player-batches', bodies, async (page, base) => {
    await page.goto(`${base}${playersAddress}`)
    const rows = page.getByRole('table', { name: 'Player statistics' }).locator('tbody tr')
    await rows.first().waitFor()
    assert.equal(await rows.count(), 25)
    await page.getByRole('button', { name: /Show more players/ }).click()
    assert.equal(await rows.count(), 30)
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Open profile for Player 26')
    await rows.last().getByRole('button', { name: 'Open profile for Player 30' }).click()
    await page.getByRole('heading', { name: 'Player 30', exact: true }).waitFor()
    await page.getByRole('button', { name: 'Back', exact: true }).click()
    await page.getByRole('searchbox', { name: 'Find a player or team' }).fill('Player 30')
    assert.equal(await rows.count(), 1)
    assert.equal(await page.getByRole('button', { name: /Show more players/ }).count(), 0)
  })
})

test('Players supports navigation, exact seasons, alphabetical order, addressed filters and explicit artifact states', { timeout: 90_000 }, async () => {
  const bodies = fixtureBodies()
  const requests: string[] = []
  let holdPlayers = true
  let playerStatus = 200
  const pendingPlayers: Array<() => void> = []
  const fixture: BrowserFixture = { name: 'synthetic-player-leaderboard-fixture', configureServer(server) {
    server.middlewares.use((request, response, next) => {
      const path = new URL(request.url ?? '/', 'http://fixture.invalid').pathname
      if (path.startsWith('/tournament-data/')) {
        response.statusCode = 503
        response.end('{}')
        return
      }
      if (!path.startsWith('/data/')) return next()
      requests.push(path)
      const respond = () => {
        response.statusCode = path === playerPath ? playerStatus : bodies.has(path) ? 200 : 404
        response.setHeader('content-type', 'application/json')
        response.setHeader('cache-control', 'no-store')
        response.end(response.statusCode === 200 ? bodies.get(path) : '{}')
      }
      if (path === playerPath && holdPlayers) pendingPlayers.push(respond)
      else respond()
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
    await page.addInitScript(() => {
      window.IntersectionObserver = class extends window.IntersectionObserver { observe() {} }
    })
    const navigation = page.getByRole('navigation', { name: 'Primary', exact: true }).filter({ visible: true })
    const rows = page.getByRole('table', { name: 'Player statistics' }).locator('tbody tr')
    const setAddress = (addressText: string) => page.evaluate((next) => { history.pushState(null, '', next); window.dispatchEvent(new Event('routevisit')) }, addressText)

    await page.goto(`${base}/pro/rankings?scope=season%3A2026&eligibility=all`)
    await page.locator('table tbody tr').first().waitFor()
    await page.getByRole('button', { name: 'Season and checkpoints' }).click()
    await page.getByRole('group', { name: '2026 period', exact: true }).waitFor()
    await page.getByRole('group', { name: '2026 period', exact: true }).getByRole('button', { name: 'MSI', exact: true }).click()
    await page.waitForFunction(() => new URLSearchParams(location.search).get('scope') === 'season:2026:checkpoint:split-2')
    assert.equal(requests.includes(playerPath), false, 'The team board must keep player artifacts lazy')
    await navigation.getByRole('link', { name: 'Players', exact: true }).click()
    await page.getByRole('heading', { name: 'Player statistics', exact: true }).waitFor()
    await page.waitForFunction(() => new URLSearchParams(location.search).get('scope') === 'season:2026', null, { timeout: 5_000 })
    await page.getByRole('status').filter({ hasText: 'Loading player statistics' }).waitFor()
    assert.equal(await page.getByRole('group', { name: '2026 period', exact: true }).count(), 0, 'Players must not offer unpublished checkpoint scopes')
    assert.equal(await rows.count(), 0, 'Pending player data must not show another scope')
    assert.equal(await navigation.getByRole('link', { name: 'Players', exact: true }).getAttribute('aria-current'), 'page')
    await navigation.getByRole('link', { name: 'Rankings', exact: true }).click()
    await page.getByRole('heading', { name: 'Team rankings', exact: true }).waitFor()
    const directoryLoaded = page.waitForResponse((response) => new URL(response.url()).pathname === playerPath, { timeout: 5_000 })
    holdPlayers = false
    pendingPlayers.splice(0).forEach((respond) => respond())
    await directoryLoaded
    await navigation.getByRole('link', { name: 'Players', exact: true }).click()
    await expectPlayers(page, ['Aster', 'Beacon', 'Cedar'])
    assert.equal(requests.filter((path) => path === playerPath).length, 1, 'Leaving Players must keep its pending directory load')
    const leagueFilter = page.getByRole('navigation', { name: 'League filter' })
    await leagueFilter.getByRole('link', { name: 'LEC', exact: true }).click()
    await page.waitForFunction(() => new URLSearchParams(location.search).get('region') === 'LEC')
    await page.waitForFunction(() => document.querySelectorAll('table[aria-label="Player statistics"] tbody tr').length === 0)
    await leagueFilter.getByRole('link', { name: 'LCK', exact: true }).click()
    await expectPlayers(page, ['Aster', 'Beacon'])
    await page.reload()
    await expectPlayers(page, ['Aster', 'Beacon'])
    assert.equal(await leagueFilter.getByRole('link', { name: 'LCK', exact: true }).getAttribute('aria-current'), 'true')
    await leagueFilter.getByRole('link', { name: 'LPL', exact: true }).click()
    await expectPlayers(page, ['Cedar'])
    await page.reload()
    await expectPlayers(page, ['Cedar'])
    await page.goBack()
    await expectPlayers(page, ['Aster', 'Beacon'])
    await page.goForward()
    await expectPlayers(page, ['Cedar'])
    await leagueFilter.getByRole('link', { name: 'All leagues', exact: true }).click()
    await expectPlayers(page, ['Aster', 'Beacon', 'Cedar'])
    await setAddress(playersAddress)
    await expectPlayers(page, ['Aster', 'Beacon', 'Cedar'])

    await setAddress('/pro/players?scope=season%3A2025')
    await expectPlayers(page, ['Delta', 'Echo', 'Foxtrot'])
    assert.doesNotMatch(await page.locator('main').innerText(), /Stats Power|Role Power|Unranked|Rank 1/)
    await setAddress('/pro/players?scope=season%3A2024')
    await page.getByText('No players in this scope').waitFor()
    await setAddress(playersAddress)
    await expectPlayers(page, ['Aster', 'Beacon', 'Cedar'])
    playerStatus = 503
    await page.reload()
    const error = page.getByRole('alert').filter({ hasText: 'Player statistics unavailable' })
    await error.waitFor()
    assert.equal(await rows.count(), 0)
    assert.equal(await navigation.getByRole('link', { name: 'Rankings', exact: true }).isVisible(), true)
    playerStatus = 200
    await error.getByRole('button', { name: 'Retry', exact: true }).click()
    await expectPlayers(page, ['Aster', 'Beacon', 'Cedar'])
    playerStatus = 404
    await page.reload()
    await error.waitFor()
    assert.equal(await rows.count(), 0)

    playerStatus = 200
    const manifest = JSON.parse(bodies.get(manifestPath)!) as PublicRankingManifest
    manifest.dataMode = 'scheduled-public-data'
    manifest.coverage.seededSample = false
    manifest.playerData.status = 'sourced-player-stats'
    manifest.generatedAt = '2026-11-15T12:00:00.000Z'
    manifest.coverage.coverageEnd = '2026-11-14'
    manifest.sources = [{
      name: "Oracle's Elixir CSV: synthetic-browser-fixture.csv", kind: 'game-stats',
      description: 'Synthetic source freshness fixture', status: 'active', coverageEnd: '2026-11-13',
      refreshReceipt: { status: 'failed', attemptedAt: '2026-11-15T10:00:00.000Z', downloadedCount: 0, reusedCount: 1, failedCount: 1 },
    }, {
      name: 'Leaguepedia Cargo: synthetic-browser-fixture', kind: 'match-data',
      description: 'Synthetic later match coverage', status: 'active', coverageEnd: '2026-11-14',
    }]
    for (const updateStatus of ['failed', 'partial']) {
      manifest.sources[0].refreshReceipt!.status = updateStatus
      bodies.set(manifestPath, JSON.stringify(manifest))
      await page.reload()
      await expectPlayers(page, ['Aster', 'Beacon', 'Cedar'])
      const freshness = page.getByRole('status', { name: 'Player-stat freshness', exact: true })
      assert.match(await freshness.innerText(), /Oracle's Elixir source coverage through Nov 13, 2026/)
      assert.match(await freshness.innerText(), updateStatus === 'failed' ? /Latest Oracle's Elixir update failed/ : /Latest Oracle's Elixir update was partial/)
      assert.doesNotMatch(await freshness.innerText(), /Nov 14|Nov 15|quota/i, 'Player-stat freshness must use source coverage and public receipt status')
    }
    manifest.dataMode = 'seeded-sample'
    bodies.set(manifestPath, JSON.stringify(manifest))
    await page.reload()
    await expectPlayers(page, ['Aster', 'Beacon', 'Cedar'])
    const seededFreshness = page.getByRole('status', { name: 'Player-stat freshness', exact: true })
    assert.match(await seededFreshness.innerText(), /Seeded sample data. Player-stat freshness is unavailable/)
    assert.doesNotMatch(await seededFreshness.innerText(), /Nov 13|through/)
    manifest.dataMode = 'scheduled-public-data'
    manifest.sources[0].kind = 'seed'
    bodies.set(manifestPath, JSON.stringify(manifest))
    await page.reload()
    await expectPlayers(page, ['Aster', 'Beacon', 'Cedar'])
    await page.getByRole('status', { name: 'Player-stat freshness', exact: true }).getByText(/Oracle's Elixir player-stat coverage is unavailable/).waitFor()
    manifest.sources = []
    bodies.set(manifestPath, JSON.stringify(manifest))
    await page.reload()
    await expectPlayers(page, ['Aster', 'Beacon', 'Cedar'])
    await page.getByRole('status', { name: 'Player-stat freshness', exact: true }).getByText(/Oracle's Elixir player-stat coverage is unavailable/).waitFor()
  } finally {
    pendingPlayers.splice(0).forEach((respond) => respond())
    await browser?.close()
    await server.close()
  }
})


test('Players profile navigation keeps focus, addressed history and responsive layouts', { timeout: 90_000 }, async () => {
  const bodies = fixtureBodies()
  const fixture: BrowserFixture = { name: 'synthetic-player-profile-fixture', configureServer(server) {
    server.middlewares.use((request, response, next) => {
      const path = new URL(request.url ?? '/', 'http://fixture.invalid').pathname
      if (!path.startsWith('/data/') && !path.startsWith('/tournament-data/')) return next()
      response.statusCode = bodies.has(path) ? 200 : 404
      response.setHeader('content-type', 'application/json')
      response.setHeader('cache-control', 'no-store')
      response.end(bodies.get(path) ?? '{}')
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
    await page.addInitScript(() => {
      window.IntersectionObserver = class extends window.IntersectionObserver { observe() {} }
    })
    const navigation = page.getByRole('navigation', { name: 'Primary', exact: true }).filter({ visible: true })
    const search = page.getByRole('searchbox', { name: 'Find a player or team', exact: true })
    const role = page.getByRole('radio', { name: 'Mid', exact: true, checked: true })
    const rows = page.getByRole('table', { name: 'Player statistics' }).locator('tbody tr')
    await page.goto('about:blank')
    await page.goto(`${base}${playersAddress}&player=Fixture&role=Mid`)
    await expectPlayers(page, ['Aster', 'Cedar'])
    assert.equal(await page.getByRole('region', { name: 'Role profile' }).count(), 0, 'No player is preselected on desktop')
    assert.equal(await search.inputValue(), 'Fixture')
    for (const width of [320, 375, 768, 1280]) {
      await page.setViewportSize({ width, height: 900 })
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `The page must fit at ${width}px`)
      await role.focus()
      await role.press('Tab')
      assert.equal(await search.evaluate((input) => input === document.activeElement), true, 'Role comes before search in keyboard order')
    }
    await page.setViewportSize({ width: 320, height: 900 })
    const table = page.getByRole('table', { name: 'Player statistics' })
    assert.equal(await table.evaluate(element => element.scrollWidth <= element.clientWidth), true, 'The table has no horizontal overflow at 320px')
    assert.equal(await table.getAttribute('tabindex'), null, 'The table adds no keyboard stop')
    const opener = rows.first().getByRole('button', { name: 'Open profile for Aster', exact: true })
    await opener.click()
    const playerProfile = page.getByRole('region', { name: 'Role profile', exact: true })
    await playerProfile.getByRole('heading', { name: 'Aster', exact: true }).waitFor()
    assert.equal(await playerProfile.getByRole('heading', { name: 'Aster', exact: true }).evaluate((heading) => heading === document.activeElement), true, 'Opening a profile moves focus to its heading')
    assert.equal(await table.isVisible(), false, 'A phone profile replaces the list')
    assert.equal(await page.locator('[data-player-profile="synthetic-Aster"]').getAttribute('aria-current'), 'true')
    assert.equal(await page.locator('[data-player-profile="synthetic-Aster"]').getAttribute('aria-pressed'), null)
    await page.goBack()
    await opener.waitFor()
    assert.equal(await opener.evaluate(button => button === document.activeElement), true, 'Browser Back restores the profile opener')
    await opener.click()
    await playerProfile.getByRole('heading', { name: 'Aster', exact: true }).waitFor()
    await page.reload()
    await playerProfile.getByRole('heading', { name: 'Aster', exact: true }).waitFor()
    await playerProfile.getByRole('button', { name: 'Next player', exact: true }).click()
    await playerProfile.getByRole('heading', { name: 'Cedar', exact: true }).waitFor()
    assert.equal(await playerProfile.getByRole('heading', { name: 'Cedar', exact: true }).evaluate(heading => heading === document.activeElement), false, 'Next does not focus the heading')
    await playerProfile.getByText('2 of 2', { exact: true }).waitFor()
    await page.waitForFunction(() => new URLSearchParams(location.search).get('profile') === 'synthetic-Cedar')
    await page.goBack()
    await expectPlayers(page, ['Aster', 'Cedar'])
    assert.equal(await playerProfile.isVisible(), false)
    await page.goForward()
    await playerProfile.getByRole('heading', { name: 'Cedar', exact: true }).waitFor()
    await playerProfile.getByRole('button', { name: 'Back', exact: true }).click()
    await expectPlayers(page, ['Aster', 'Cedar'])
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Open profile for Cedar')
    await rows.last().getByRole('button', { name: 'Open profile for Cedar', exact: true }).click()
    await playerProfile.getByRole('heading', { name: 'Cedar', exact: true }).waitFor()
    await page.getByRole('link', { name: 'Pro', exact: true }).filter({ visible: true }).focus()
    await page.keyboard.press('Escape')
    await expectPlayers(page, ['Aster', 'Cedar'])
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Open profile for Cedar')
    await page.goto(`${base}/pro/rankings?scope=season%3A2026&eligibility=all`)
    await page.getByRole('heading', { name: 'Team rankings', exact: true }).waitFor()
    await navigation.getByRole('link', { name: 'Players', exact: true }).click()
    await expectPlayers(page, ['Aster', 'Beacon', 'Cedar'])
    await rows.last().getByRole('button', { name: 'Open profile for Cedar', exact: true }).click()
    await playerProfile.getByRole('button', { name: 'Back', exact: true }).click()
    await expectPlayers(page, ['Aster', 'Beacon', 'Cedar'])
    await page.goBack()
    await page.getByRole('heading', { name: 'Team rankings', exact: true }).waitFor()
    await page.goto(`${base}${playersAddress}&profile=synthetic-Cedar`)
    await playerProfile.getByRole('heading', { name: 'Cedar', exact: true }).waitFor()
    await playerProfile.getByRole('button', { name: 'Back', exact: true }).click()
    await page.getByRole('heading', { name: 'Team rankings', exact: true }).waitFor()
    await page.goto('about:blank')
    await page.goto(`${base}${playersAddress}&profile=synthetic-Cedar`)
    await playerProfile.getByRole('heading', { name: 'Cedar', exact: true }).waitFor()
    await playerProfile.getByRole('button', { name: 'Back', exact: true }).click()
    await expectPlayers(page, ['Aster', 'Beacon', 'Cedar'])
    await page.waitForFunction(() => !new URLSearchParams(location.search).has('profile'))
    await page.setViewportSize({ width: 800, height: 900 })
    await page.getByRole('combobox', { name: 'League', exact: true }).selectOption('LPL')
    await expectPlayers(page, ['Cedar'])
    await page.reload()
    await expectPlayers(page, ['Cedar'])
    await page.getByRole('button', { name: 'Clear filters', exact: true }).click()
    await expectPlayers(page, ['Aster', 'Beacon', 'Cedar'])
    await navigation.getByRole('link', { name: 'Rankings', exact: true }).click()
    await page.getByRole('heading', { name: 'Team rankings', exact: true }).waitFor()
    await navigation.getByRole('link', { name: 'Players', exact: true }).click()
    await expectPlayers(page, ['Aster', 'Beacon', 'Cedar'])

    await page.setViewportSize({ width: 1280, height: 900 })
    await rows.last().locator('td:last-child').click()
    await playerProfile.getByRole('heading', { name: 'Cedar', exact: true }).waitFor()
    await rows.first().locator('td:last-child').click()
    await playerProfile.getByRole('heading', { name: 'Aster', exact: true }).waitFor()
    assert.equal(await playerProfile.getByRole('button', { name: 'Back', exact: true }).count(), 0, 'The desktop profile has no back button')
    const picker = playerProfile.getByRole('combobox', { name: 'Profile player', exact: true })
    await picker.focus()
    if (closedSelectKeysChangeValue) await picker.press('ArrowDown')
    else await picker.selectOption('synthetic-Beacon')
    await playerProfile.getByRole('heading', { name: 'Beacon', exact: true }).waitFor()
    assert.equal(await picker.evaluate(element => element === document.activeElement), true, 'ArrowDown keeps focus in the profile picker')
    await playerProfile.getByRole('button', { name: 'Previous player', exact: true }).click()
    await playerProfile.getByRole('heading', { name: 'Aster', exact: true }).waitFor()
    assert.equal(await playerProfile.getByRole('heading', { name: 'Aster', exact: true }).evaluate(element => element === document.activeElement), false, 'Previous does not focus the heading')
    await picker.focus()
    await page.keyboard.press('Escape')
    assert.equal(await picker.inputValue(), 'synthetic-Aster')
    assert.equal(await page.evaluate(() => new URLSearchParams(location.search).get('profile')), 'synthetic-Aster', 'Desktop Escape keeps the selected profile')
    await page.goto(`${base}/pro/players?scope=season%3A2025&profile=synthetic-Echo`)
    await playerProfile.getByRole('heading', { name: 'Echo', exact: true }).waitFor()
    assert.equal(await playerProfile.getByText('Games', { exact: true }).count(), 1)
  } finally {
    await browser?.close()
    await server.close()
  }
})

test('Checkpoint comparison keeps tournament boundaries and the season-only player link distinct', { timeout: 45_000 }, async () => {
  const bodies = fixtureBodies()
  const manifest = JSON.parse(bodies.get(manifestPath)!) as PublicRankingManifest
  for (const [key, entry] of Object.entries(manifest.snapshotIndex)) {
    const path = new URL(entry.url, 'http://fixture.invalid/data/ranking-summary.json').pathname
    const shard = JSON.parse(bodies.get(path)!) as PublicRankingShard
    for (const team of shard.standings) {
      team.eligibility = key === '2024__All__All' && team.team === 'Fixture Beta'
        ? { eligible: false, reasons: ['low-current-volume'] }
        : { eligible: true, reasons: [] }
      team.rating = (team.team === 'Fixture Alpha' ? 2100 : 2000) + (key.endsWith('__split-2') ? 19 : 0)
    }
    bodies.set(path, JSON.stringify(shard))
  }
  await withMobileRankings('checkpoint-comparison', bodies, async (page, base) => {
    await page.goto(`${base}/pro/tournaments?view=checkpoints&scope=season:2026:checkpoint:split-2`)
    const to = page.getByRole('combobox', { name: 'To', exact: true })
    const from = page.getByRole('combobox', { name: 'From', exact: true })
    const table = page.getByRole('table', { name: 'Checkpoint ranking changes' })
    await table.waitFor()
    assert.equal(await from.inputValue(), 'season:2025')
    assert.equal(await to.inputValue(), 'season:2026:checkpoint:split-2')
    assert.equal(await table.getByText('+19', { exact: true }).count(), 2)
    assert.equal(await page.getByRole('link', { name: 'Players · 2026' }).getAttribute('href'), '/pro/players?scope=season%3A2026')
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
    await from.selectOption('season:2024')
    await page.waitForURL(/compareScope=season%3A2024/)
    await page.reload()
    await table.waitFor()
    assert.equal(await from.inputValue(), 'season:2024')
    assert.equal(await table.getByText('+19', { exact: true }).count(), 1)
    assert.equal(await table.getByTitle('No earlier eligible ranking').count(), 1)
    await page.goBack()
    await page.waitForFunction(() => document.querySelector('select')?.value === 'season:2025')
    await page.getByRole('link', { name: 'Team rankings · 2026 · MSI' }).click()
    await page.getByRole('button', { name: 'Season and checkpoints' }).click()
    await page.getByRole('button', { name: 'MSI', pressed: true, exact: true }).waitFor()
    assert.equal(await page.getByRole('button', { name: 'Worlds', disabled: true, exact: true }).count(), 1)
  })
})

test('Published checkpoint players stay separate from the season on entry and reload', { timeout: 45_000 }, async () => {
  const bodies = fixtureBodies(true)
  const manifest = JSON.parse(bodies.get(manifestPath)!) as PublicRankingManifest
  assert.equal(manifest.snapshotIndex['2026__All__All__split-2'].checkpointPlayerCount, 1)
  await withMobileRankings('checkpoint-players', bodies, async (page, base) => {
    await page.goto(`${base}/pro/tournaments?view=checkpoints&scope=season:2026:checkpoint:split-2`)
    await page.getByRole('link', { name: 'Players · 2026 · MSI' }).click()
    await expectPlayers(page, ['Window only'])
    await page.reload()
    await expectPlayers(page, ['Window only'])
    await page.locator('[aria-controls="compact-scope"]').click()
    await page.getByRole('button', { name: 'MSI', pressed: true, exact: true }).waitFor()
    await page.getByRole('button', { name: 'Full year', exact: true }).click()
    await expectPlayers(page, ['Aster', 'Beacon', 'Cedar'])
  })
})
