import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import test from 'node:test'
import { chromium, type Page } from 'playwright-core'
import { startBrowserFixture, type BrowserFixture } from './fixtures/browserFixture'
import { createStaticRankingData } from '../src/domains/rankings/internal/projections/snapshot.ts'
import { createPublicArtifactWritePlan } from '../src/domains/rankings/internal/published/writePlan.ts'
import { statsPowerPolicy } from '../src/domains/rankings/internal/policy/statsPowerPolicy.ts'
import type { CompactPlayer, MatchRecord, PublicPlayerDirectory, PublicRankingManifest } from '../src/domains/rankings/types.ts'

const playerPath = '/data/entities/players.json'
const manifestPath = '/data/ranking-summary.json'
const playersAddress = '#players?scope=season%3A2026'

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

function fixtureBodies() {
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
    const table = document.querySelector('table[aria-label="Player rankings"]')
    if (!table?.getClientRects().length) return false
    const actual = [...document.querySelectorAll('table[aria-label="Player rankings"] tbody tr [data-player-profile]')]
      .map((cell) => cell.textContent)
    return JSON.stringify(actual) === JSON.stringify(expected)
  }, names, { timeout: 5_000 })
  assert.deepEqual(await page.getByRole('table', { name: 'Player rankings' }).locator('tbody tr [data-player-profile]').allTextContents(), names)
}

test('Players reveals further results without losing filters or profile navigation', { timeout: 60_000 }, async () => {
  const bodies = fixtureBodies()
  const directory = JSON.parse(bodies.get(playerPath)!) as PublicPlayerDirectory
  assert.ok(directory.scopedPlayers)
  directory.scopedPlayers['2026__All__All'] = Array.from({ length: 30 }, (_, index) =>
    player(`Player ${String(index + 1).padStart(2, '0')}`, 'Fixture Alpha', 'Mid', 500 - index, index + 1))
  bodies.set(playerPath, JSON.stringify(directory))
  const server = await startBrowserFixture({ name: 'player-batches', configureServer(server) {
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
    await page.goto(`http://127.0.0.1:${address.port}/${playersAddress}`)
    const rows = page.getByRole('table', { name: 'Player rankings' }).locator('tbody tr')
    await rows.first().waitFor()
    assert.equal(await rows.count(), 25)
    await page.getByRole('button', { name: /Show more players/ }).click()
    assert.equal(await rows.count(), 30)
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Open profile for Player 26')
    await rows.last().getByRole('button', { name: 'Open profile for Player 30' }).click()
    await page.getByRole('heading', { name: 'Player 30', exact: true }).waitFor()
    await page.getByRole('button', { name: 'Players', exact: true }).click()
    await page.getByRole('searchbox', { name: 'Find a player or team' }).fill('Player 30')
    assert.equal(await rows.count(), 1)
    assert.equal(await page.getByRole('button', { name: /Show more players/ }).count(), 0)
  } finally {
    await browser?.close()
    await server.close()
  }
})

test('Players supports navigation, exact seasons, score order, addressed filters and explicit artifact states', { timeout: 90_000 }, async () => {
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
    const base = `http://127.0.0.1:${address.port}/`
    const executablePath = chromium.executablePath()
    browser = await chromium.launch(existsSync(executablePath) ? { headless: true } : { headless: true, channel: 'chrome' })
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
    await page.addInitScript(() => {
      window.IntersectionObserver = class extends window.IntersectionObserver { observe() {} }
    })
    const navigation = page.getByRole('navigation', { name: 'Primary', exact: true }).filter({ visible: true })
    const search = page.getByRole('searchbox', { name: 'Find a player or team', exact: true })
    const role = page.getByRole('combobox', { name: 'Role', exact: true })
    const rows = page.getByRole('table', { name: 'Player rankings' }).locator('tbody tr')
    const setHash = (hash: string) => page.evaluate((next) => { location.hash = next }, hash)

    await page.goto(`${base}#rankings?scope=season%3A2026&eligibility=all`)
    await page.locator('table tbody tr').first().waitFor()
    await page.getByRole('group', { name: '2026 period', exact: true }).waitFor()
    await page.getByRole('group', { name: '2026 period', exact: true }).getByRole('button', { name: 'Split 2', exact: true }).click()
    await page.waitForFunction(() => new URLSearchParams(location.hash.split('?')[1]).get('scope') === 'season:2026:checkpoint:split-2')
    assert.equal(requests.includes(playerPath), false, 'The team board must keep player artifacts lazy')
    await navigation.getByRole('link', { name: 'Players', exact: true }).click()
    await page.getByRole('heading', { name: 'Player rankings', exact: true }).waitFor()
    await page.waitForFunction(() => new URLSearchParams(location.hash.split('?')[1]).get('scope') === 'season:2026', null, { timeout: 5_000 })
    await page.getByRole('status').filter({ hasText: 'Loading player rankings' }).waitFor()
    assert.equal(await page.getByRole('group', { name: '2026 period', exact: true }).count(), 0, 'Players must not offer unpublished checkpoint scopes')
    assert.equal(await rows.count(), 0, 'Pending player data must not show another scope')
    assert.equal(await navigation.getByRole('link', { name: 'Players', exact: true }).getAttribute('aria-current'), 'page')
    await navigation.getByRole('link', { name: 'Rankings', exact: true }).click()
    await page.getByRole('heading', { name: 'Team Power Index', exact: true }).waitFor()
    const directoryLoaded = page.waitForResponse((response) => new URL(response.url()).pathname === playerPath, { timeout: 5_000 })
    holdPlayers = false
    pendingPlayers.splice(0).forEach((respond) => respond())
    await directoryLoaded
    await navigation.getByRole('link', { name: 'Players', exact: true }).click()
    await expectPlayers(page, ['Aster', 'Beacon', 'Cedar'])
    assert.equal(requests.filter((path) => path === playerPath).length, 1, 'Leaving Players must keep its pending directory load')
    const leagueFilter = page.getByRole('navigation', { name: 'League filter' })
    await leagueFilter.getByRole('link', { name: 'LEC', exact: true }).click()
    await page.waitForFunction(() => new URLSearchParams(location.hash.split('?')[1]).get('region') === 'LEC')
    await page.waitForFunction(() => document.querySelectorAll('table[aria-label="Player rankings"] tbody tr').length === 0)
    await leagueFilter.getByRole('link', { name: 'LCK', exact: true }).click()
    await expectPlayers(page, ['Aster', 'Beacon'])
    await page.reload()
    await expectPlayers(page, ['Aster', 'Beacon'])
    assert.equal(await leagueFilter.getByRole('link', { name: 'LCK', exact: true }).getAttribute('aria-current'), 'true')
    await leagueFilter.getByRole('link', { name: 'LPL', exact: true }).click()
    await expectPlayers(page, ['Cedar'])
    await page.goBack()
    await expectPlayers(page, ['Aster', 'Beacon'])
    await page.goForward()
    await expectPlayers(page, ['Cedar'])
    await leagueFilter.getByRole('link', { name: 'All leagues', exact: true }).click()
    await expectPlayers(page, ['Aster', 'Beacon', 'Cedar'])
    assert.deepEqual(await rows.locator('.player-col-score').allTextContents(), ['320', '260', '230'])
    assert.deepEqual(await rows.locator('[data-player-stat="games"]').allTextContents(), ['31', '32', '33'])
    assert.equal(await page.locator('a[aria-label="Scouting report for Cedar"]').getAttribute('href'), '#scouting?player=synthetic-Cedar%7CMid', 'Each row links to its scouting report by player id and role')
    await page.getByRole('status').filter({ hasText: 'These are not official LoL Esports rankings.' }).waitFor()
    await page.getByText(/Source synthetic-fixture/).waitFor()
    await page.getByText(/Role Power uses model .+ includes individual stats, results, opponent strength and event context/).waitFor()
    assert.equal(await page.getByText(/Stats Power stats-power-v3 scores/).count(), 0, 'Role Power rows must not claim Stats Power')
    await rows.first().locator('summary').click()
    await rows.first().getByText('Season team', { exact: true }).waitFor()
    await rows.first().locator('summary').click()
    assert.equal(await page.getByText(/Stats Power ranks role stats/).count(), 0, 'The shell must not claim Stats Power for a Role Power-only scope')
    await page.getByRole('columnheader', { name: 'Role Power', exact: true }).waitFor()
    await page.getByText(/Seeded sample data. Player-stat freshness is unavailable/).waitFor()

    await setHash('#players?scope=all')
    await expectPlayers(page, ['Other-season only', 'Aster', 'Beacon', 'Cedar'])
    await rows.first().locator('summary').click()
    await rows.first().getByText('Latest team', { exact: true }).waitFor()
    await rows.first().locator('summary').click()
    await setHash(playersAddress)
    await expectPlayers(page, ['Aster', 'Beacon', 'Cedar'])

    await navigation.getByRole('link', { name: 'Rankings', exact: true }).click()
    await page.getByRole('heading', { name: 'Team Power Index', exact: true }).waitFor()
    await page.getByRole('group', { name: '2026 period', exact: true }).getByRole('button', { name: 'Split 2', exact: true }).click()
    await page.waitForFunction(() => new URLSearchParams(location.hash.split('?')[1]).get('scope') === 'season:2026:checkpoint:split-2')
    await navigation.getByRole('link', { name: 'Players', exact: true }).click()
    await expectPlayers(page, ['Aster', 'Beacon', 'Cedar'])
    await page.waitForFunction(() => new URLSearchParams(location.hash.split('?')[1]).get('scope') === 'season:2026')
    {
      const checkpoint = 'split-2'
      await page.goto(`${base}#players?scope=season%3A2026%3A${checkpoint}`)
      await expectPlayers(page, ['Aster', 'Beacon', 'Cedar'])
      await page.waitForFunction(() => new URLSearchParams(location.hash.split('?')[1]).get('scope') === 'season:2026', null, { timeout: 5_000 })
      await page.goBack()
      await expectPlayers(page, ['Aster', 'Beacon', 'Cedar'])
    }
    await page.goBack()
    await page.getByRole('heading', { name: 'Team Power Index', exact: true }).waitFor()
    assert.equal(await page.evaluate(() => new URLSearchParams(location.hash.split('?')[1]).get('scope')), 'season:2026:checkpoint:split-2')
    await page.goForward()
    await expectPlayers(page, ['Aster', 'Beacon', 'Cedar'])
    await page.waitForFunction(() => new URLSearchParams(location.hash.split('?')[1]).get('scope') === 'season:2026')
    await page.reload()
    await expectPlayers(page, ['Aster', 'Beacon', 'Cedar'])
    for (const query of ['?scope=', '?scope=invalid']) {
      await setHash('#rankings?scope=season%3A2026%3Acheckpoint%3Asplit-2&eligibility=all')
      await page.getByRole('heading', { name: 'Team Power Index', exact: true }).waitFor()
      await page.locator('table tbody tr').first().waitFor()
      await setHash(`#players${query}`)
      await expectPlayers(page, ['Aster', 'Beacon', 'Cedar'])
      await page.waitForFunction(() => new URLSearchParams(location.hash.split('?')[1]).get('scope') === 'season:2026', null, { timeout: 5_000 })
    }
    {
      const requested = 'season:2019:checkpoint:split-2'
      await setHash(`${playersAddress}&player=Fixture&role=Mid&keep=untouched`)
      await expectPlayers(page, ['Aster', 'Cedar'])
      await setHash(`#players?scope=${encodeURIComponent(requested)}&player=Fixture&role=Mid&keep=untouched`)
      await expectPlayers(page, ['Aster', 'Cedar'])
      await page.waitForFunction(() => new URLSearchParams(location.hash.split('?')[1]).get('scope') === 'season:2026', null, { timeout: 5_000 })
      assert.equal(await search.inputValue(), 'Fixture')
      assert.equal(await role.inputValue(), 'Mid')
      assert.equal(await page.evaluate(() => new URLSearchParams(location.hash.split('?')[1]).get('keep')), 'untouched')
    }
    await setHash('#players?scope=season%3A2025')
    await expectPlayers(page, ['Echo', 'Foxtrot', 'Delta'])
    await setHash('#players')
    await expectPlayers(page, ['Echo', 'Foxtrot', 'Delta'])
    await page.waitForFunction(() => new URLSearchParams(location.hash.split('?')[1]).get('scope') === 'season:2025', null, { timeout: 5_000 })
    await setHash(playersAddress)
    await expectPlayers(page, ['Aster', 'Beacon', 'Cedar'])

    await page.keyboard.press('/')
    assert.equal(await search.evaluate((input) => input === document.activeElement), true)
    await search.fill('Fixture')
    await role.selectOption('Mid')
    await expectPlayers(page, ['Aster', 'Cedar'])
    assert.deepEqual(await rows.locator('td:first-child').allTextContents(), ['1', '2'], 'A role filter ranks players within that role')
    assert.deepEqual(await page.getByRole('combobox', { name: 'Profile player', exact: true }).locator('option').allTextContents(), [
      'Aster · Mid · Fixture Alpha', 'Cedar · Mid · Fixture Beta',
    ], 'Profile choices follow the selected role')
    const profile = page.getByRole('combobox', { name: 'Profile player', exact: true })
    await profile.selectOption('synthetic-Cedar')
    await page.waitForFunction(() => new URLSearchParams(location.hash.split('?')[1]).get('profile') === 'synthetic-Cedar')
    await search.fill('cEdAr')
    await expectPlayers(page, ['Cedar'])
    await page.waitForFunction(() => {
      const query = new URLSearchParams(location.hash.split('?')[1])
      return location.hash.startsWith('#players?') && query.get('player') === 'cEdAr' && query.get('role') === 'Mid'
    })
    assert.equal(await page.getByRole('searchbox', { name: 'Find a team', exact: true }).count(), 0, 'Players search must not redirect to teams')
    await page.reload()
    await expectPlayers(page, ['Cedar'])
    assert.equal(await search.inputValue(), 'cEdAr')
    assert.equal(await role.inputValue(), 'Mid')
    assert.equal(await profile.inputValue(), 'synthetic-Cedar', 'The addressed profile survives a reload')
    assert.deepEqual(await rows.locator('td:first-child').allTextContents(), ['2'], 'Searching does not change the within-role rank')
    await role.selectOption('All')
    await expectPlayers(page, ['Cedar'])
    assert.deepEqual(await rows.locator('td:first-child').allTextContents(), ['3'], 'Clearing the role restores the all-role rank')

    await setHash(`${playersAddress}&player=Fixture+Alpha&role=Support`)
    await expectPlayers(page, ['Beacon'])
    await setHash(`${playersAddress}&role=Mid`)
    await expectPlayers(page, ['Aster', 'Cedar'])
    await page.goBack()
    await expectPlayers(page, ['Beacon'])
    await page.goForward()
    await expectPlayers(page, ['Aster', 'Cedar'])

    await setHash(`${playersAddress}&role=Mid&profile=synthetic-Cedar`)
    await expectPlayers(page, ['Aster', 'Cedar'])
    await search.fill('No such player')
    await page.getByRole('heading', { name: 'No players match these filters', exact: true }).waitFor()
    await page.getByRole('button', { name: 'Clear filters', exact: true }).click()
    await expectPlayers(page, ['Aster', 'Beacon', 'Cedar'])
    await page.waitForFunction(() => !new URLSearchParams(location.hash.split('?')[1]).has('profile'))
    await role.selectOption('Top')
    await page.getByRole('heading', { name: 'No players match these filters', exact: true }).waitFor()
    await page.getByRole('button', { name: 'Clear filters', exact: true }).click()
    await expectPlayers(page, ['Aster', 'Beacon', 'Cedar'])
    await page.getByRole('group', { name: 'Season', exact: true }).getByRole('button', { name: '2025', exact: true }).click()
    await expectPlayers(page, ['Echo', 'Foxtrot', 'Delta'])
    assert.deepEqual(await rows.locator('td:first-child').allTextContents(), ['1', '2', '3'], 'Different full-precision scores have different ranks even when the displayed scores match')
    assert.deepEqual(await rows.locator('.player-score-figure').allTextContents(), ['104.5', '104.5', '101.2'])
    assert.equal(await rows.first().getByText('Through Jul 1, 2025').count(), 1)
    await rows.first().locator('summary').click()
    await rows.first().locator('summary').click()
    assert.deepEqual(await rows.locator('[data-player-stat="stat-games"]').allTextContents(), ['22', '25', '18'], 'Stat games stay separate from games')
    assert.deepEqual(await rows.locator('[data-player-stat="role-power"]').allTextContents(), ['300', '200', '400'], 'Role Power stays visible')
    assert.deepEqual(await rows.locator('[data-player-stat="games"]').allTextContents(), ['12', '13', '11'], 'Credited-team games stay separate from raw stat games')
    await page.getByRole('columnheader', { name: 'Stats Power', exact: true }).waitFor()
    await page.getByText(/Stats Power stats-power-v3 scores lane leads/).waitFor()
    const statsDirectory = JSON.parse(bodies.get(playerPath)!) as PublicPlayerDirectory
    statsDirectory.scopedPlayers!['2025__All__All'][1].statsPower!.score = 104.5
    bodies.set(playerPath, JSON.stringify(statsDirectory))
    await page.reload()
    await expectPlayers(page, ['Echo', 'Foxtrot', 'Delta'])
    assert.deepEqual(await rows.locator('td:first-child').allTextContents(), ['1', '1', '3'], 'Equal full-precision Stats Power scores share a rank')
    await page.getByRole('group', { name: 'Season', exact: true }).getByRole('button', { name: '2024', exact: true }).click()
    await page.getByRole('heading', { name: 'No ranked players in this scope', exact: true }).waitFor()
    assert.equal(await rows.count(), 0, 'An empty exact season must not borrow all-season players')

    const priorOnlyRow = withStatsPower(player('Hotel', 'Legacy Team', 'Top', 800, 4), 110, 0)
    priorOnlyRow.statsPower!.leagueAnchor = 110
    statsDirectory.scopedPlayers!['2025__All__All'].push(priorOnlyRow, { ...player('Golf', 'Legacy Team', 'Mid', 999, 5), teamGames: 9 })
    bodies.set(playerPath, JSON.stringify(statsDirectory))
    await setHash('#players?scope=season%3A2025')
    await page.reload()
    await expectPlayers(page, ['Echo', 'Foxtrot', 'Delta', 'Hotel', 'Golf'])
    assert.deepEqual(await rows.locator('td:first-child').allTextContents(), ['1', '1', '3', '—Unranked', '—Unranked'], 'Only observed Stats Power gets a rank')
    assert.deepEqual(await rows.locator('.player-score-figure').allTextContents(), ['104.5', '104.5', '101.2', '—', '—'], 'Unavailable scores show a dash, not Role Power or the league anchor')
    assert.deepEqual(await rows.locator('.player-score-unranked').allTextContents(), ['Unranked. No stat games.', 'Unranked. No Stats Power.'])
    assert.deepEqual(await rows.locator('.player-score-evidence').allTextContents(), ['Through Jul 1, 2025', 'Through Jul 1, 2025', 'Through Jul 1, 2025'], 'Only ranked scores carry an evidence date')
    assert.equal(await rows.locator('.power-lane').count(), 3, 'Unranked rows get no score-range marker')
    assert.deepEqual(await rows.evaluateAll(elements => elements.map(row => row.querySelector('.power-lane') !== null)), [true, true, true, false, false], 'Only ranked players get a score-range track')
    assert.deepEqual(await rows.locator('[data-player-stat="stat-games"]').allTextContents(), ['22', '25', '18', '0', '—'])
    assert.deepEqual(await rows.locator('[data-player-stat="role-power"]').allTextContents(), ['300', '200', '400', '800', '999'], 'Role Power stays visible in its own column')
    await page.getByText('3 ranked by Stats Power. 2 unranked without a usable Stats Power score.', { exact: true }).waitFor()
    assert.equal(await page.locator('.player-score-key').innerText(), 'Scores run from 101.2 to 104.5. Filters keep this scale.', 'The score range uses ranked Stats Power only')
    await page.locator('.players-count').getByText(/Ranks across roles are rough\. Pick a role to compare fairly\.$/).waitFor()
    await role.selectOption('Top')
    await expectPlayers(page, ['Delta', 'Hotel'])
    assert.deepEqual(await rows.locator('td:first-child').allTextContents(), ['1', '—Unranked'], 'Role ranks exclude other roles and keep unranked players unranked')
    assert.equal(await page.locator('.player-score-key').innerText(), 'Scores run from 101.2 to 104.5. Filters keep this scale.', 'Role filters keep the full scope score scale')
    await role.selectOption('All')
    await expectPlayers(page, ['Echo', 'Foxtrot', 'Delta', 'Hotel', 'Golf'])
    await page.setViewportSize({ width: 320, height: 900 })
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
    await page.setViewportSize({ width: 1280, height: 900 })

    await setHash(playersAddress)
    await expectPlayers(page, ['Aster', 'Beacon', 'Cedar'])

    playerStatus = 503
    await page.reload()
    const error = page.getByRole('alert').filter({ hasText: 'Player rankings unavailable' })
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
    bodies.set(manifestPath, JSON.stringify(manifest))
    await page.reload()
    await expectPlayers(page, ['Aster', 'Beacon', 'Cedar'])
    const freshness = page.getByRole('status', { name: 'Player-stat freshness', exact: true })
    assert.match(await freshness.innerText(), /Oracle's Elixir source coverage through Nov 13, 2026/)
    assert.match(await freshness.innerText(), /Latest Oracle's Elixir update failed/)
    assert.doesNotMatch(await freshness.innerText(), /Nov 14|Nov 15|quota/i)
    manifest.dataMode = 'seeded-sample'
    bodies.set(manifestPath, JSON.stringify(manifest))
    await page.reload()
    await expectPlayers(page, ['Aster', 'Beacon', 'Cedar'])
    const seededFreshness = page.getByRole('status', { name: 'Player-stat freshness', exact: true })
    assert.match(await seededFreshness.innerText(), /Seeded sample data. Player-stat freshness is unavailable/)
    assert.doesNotMatch(await seededFreshness.innerText(), /Nov 13|through/)
    manifest.dataMode = 'scheduled-public-data'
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
