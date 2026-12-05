import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import test, { before, after } from 'node:test'
import { chromium, type Page } from 'playwright-core'
import { startBrowserFixture } from './fixtures/browserFixture'
import { tournamentMovementShardUrlPathForId } from '../src/domains/rankings/internal/published/schema.ts'
import { createTeamDetailFixture, teamIds } from './fixtures/teamDetailAddress.ts'

const board = (season = '2026', extra = '') => `#rankings?scope=season:${season}&eligibility=all${extra ? `&${extra}` : ''}`
const notice = (page: Page) => page.getByRole('status').filter({ hasText: 'This team is not available' })
const drawer = (page: Page) => page.getByRole('region', { name: 'Team details', exact: true })
/** Wide screens close the dossier beside the board; narrow ones go back from the team screen. */
const closeTeam = (page: Page) => drawer(page).getByRole('button', { name: /^(Close|Back to rankings)$/ }).click()
const query = (page: Page) => page.evaluate(() => Object.fromEntries(new URLSearchParams(location.hash.split('?')[1])))

const fixture = createTeamDetailFixture()
let server: Awaited<ReturnType<typeof startBrowserFixture>> | undefined
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
let base: string

before(async () => {
  for (const season of ['2025', '2026']) {
    const snapshot = fixture.plan.writes.find((write) => write.relativePath === `scopes/season-${season}.json`)
    assert.ok(snapshot)
    const members = JSON.parse(snapshot.contents).standings.map((team: { teamId: string }) => team.teamId).sort()
    assert.deepEqual(members, (season === '2025' ? Object.values(teamIds) : [teamIds.alpha, teamIds.beta]).sort())
  }
  server = await startBrowserFixture(fixture.plugin)
  const address = server.httpServer?.address()
  assert.ok(address && typeof address !== 'string')
  base = `http://127.0.0.1:${address.port}/`
  browser = await chromium.launch({ headless: true, ...(existsSync(chromium.executablePath()) ? {} : { channel: 'chrome' }) })
})

after(async () => {
  await browser?.close()
  await server?.close()
})

async function withFixture(run: (page: Page, base: string, fixture: ReturnType<typeof createTeamDetailFixture>) => Promise<void>, width = 1280) {
  assert.ok(browser)
  const page = await browser.newPage({ viewport: { width, height: width === 390 ? 844 : 800 } })
  try {
    page.setDefaultTimeout(5_000)
    page.setDefaultNavigationTimeout(30_000)
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'connection', { value: { saveData: true } })
      const events: Array<{ type: string; trusted: boolean }> = []
      Reflect.set(window, 'teamNavigationEvents', events)
      for (const name of ['hashchange', 'popstate']) window.addEventListener(name, (event) => events.push({ type: event.type, trusted: event.isTrusted }))
    })
    await page.route('**/*', (route) => new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort())
    await run(page, base, fixture)
  } finally {
    for (const path of fixture.held) fixture.release(path)
    await page.close()
    fixture.failed.clear()
    fixture.requests.length = 0
  }
}

const setHash = (page: Page, hash: string) => page.evaluate((next) => { location.hash = next }, hash)
const repaired = (page: Page) => page.waitForFunction(() => !new URLSearchParams(location.hash.split('?')[1]).has('teamDetail'))

async function expectTeam(page: Page, name: string) {
  await drawer(page).getByRole('heading', { name: `Synthetic ${name}`, exact: true }).waitFor()
}

test('an omitted-scope native rejection stays consumed after a cold scope switch and reload', { timeout: 60_000 }, async () => {
  await withFixture(async (page, base, fixture) => {
    fixture.held.add('/data/scopes/season-2025.json')
    await page.goto(`${base}${board()}`)
    await page.getByTitle('Open Synthetic Alpha', { exact: true }).waitFor()
    const before = await page.evaluate(() => ({ entries: history.length, events: Reflect.get(window, 'teamNavigationEvents').length }))
    await setHash(page, `#rankings?eligibility=all&teamDetail=${teamIds.retired}`)
    await notice(page).waitFor()
    assert.equal(await page.getByRole('group', { name: 'Season', exact: true }).getByRole('button', { pressed: true }).textContent(), '2026')
    await repaired(page)
    assert.deepEqual(await query(page), { eligibility: 'all' })
    assert.equal(await drawer(page).count(), 0)
    assert.equal(await page.evaluate(() => history.length), before.entries + 1)
    const events = await page.evaluate(() => Reflect.get(window, 'teamNavigationEvents') as Array<{ type: string; trusted: boolean }>)
    const received = events.slice(before.events)
    assert.equal(received.filter((event) => event.type === 'hashchange').length, 1)
    assert.ok(received.every((event) => event.trusted))
    await page.getByRole('group', { name: 'Season', exact: true }).getByRole('button', { name: '2025', exact: true }).click()
    await page.getByRole('status').filter({ hasText: 'Loading 2025 source season' }).waitFor()
    assert.equal((await query(page)).teamDetail, undefined)
    fixture.release('/data/scopes/season-2025.json')
    await page.getByTitle('Open Synthetic Retired', { exact: true }).waitFor()
    assert.equal(await drawer(page).count(), 0)
    assert.equal(await notice(page).count(), 0)
    await page.reload()
    await page.getByTitle('Open Synthetic Retired', { exact: true }).waitFor()
    assert.equal(await drawer(page).count(), 0)
    assert.equal((await query(page)).teamDetail, undefined)
  })
})

test('valid cold and native links retain filters and use replace-close or push/Back as appropriate', { timeout: 60_000 }, async () => {
  await withFixture(async (page, base) => {
    await page.goto(`${base}${board('2026', `teamDetail=${teamIds.alpha}&keep=safe`)}`)
    await expectTeam(page, 'Alpha')
    const initial = await page.evaluate(() => history.length)
    await closeTeam(page)
    await drawer(page).waitFor({ state: 'hidden' })
    assert.equal(await page.evaluate(() => history.length), initial)
    assert.deepEqual(await query(page), { scope: 'season:2026', eligibility: 'all', keep: 'safe' })
    await page.getByTitle('Open Synthetic Beta', { exact: true }).click()
    await expectTeam(page, 'Beta')
    assert.equal(await page.evaluate(() => history.length), initial + 1)
    await page.goBack()
    await drawer(page).waitFor({ state: 'hidden' })
    await page.goForward()
    await expectTeam(page, 'Beta')
    const forwarded = await page.evaluate(() => history.length)
    await closeTeam(page)
    await drawer(page).waitFor({ state: 'hidden' })
    assert.equal(await page.evaluate(() => history.length), forwarded)
    await setHash(page, `#rankings?eligibility=all&teamDetail=${teamIds.alpha}&team=Hidden&region=LEC&sort=wins&size=15&keep=omitted`)
    await expectTeam(page, 'Alpha')
    assert.equal(await page.getByRole('group', { name: 'Season', exact: true, includeHidden: true }).getByRole('button', { pressed: true, includeHidden: true }).textContent(), '2026')
    assert.deepEqual(await query(page), { eligibility: 'all', teamDetail: teamIds.alpha, team: 'Hidden', region: 'LEC', sort: 'wins', size: '15', keep: 'omitted' })
    assert.equal(await notice(page).count(), 0)
  })
})

{
  const width = 390
  test(`Forward applies the scope and team from one native receipt at ${width}px`, { timeout: 60_000 }, async () => {
    await withFixture(async (page, base) => {
      await page.goto(`${base}${board('2025')}`)
      await page.getByTitle('Open Synthetic Retired', { exact: true }).click()
      await expectTeam(page, 'Retired')
      await page.goBack()
      await drawer(page).waitFor({ state: 'hidden' })
      await page.getByRole('group', { name: 'Season', exact: true }).getByRole('button', { name: '2026', exact: true }).click()
      await page.getByTitle('Open Synthetic Alpha', { exact: true }).waitFor()
      await page.goForward()
      await expectTeam(page, 'Retired')
      assert.equal((await query(page)).scope, 'season:2025')
      assert.equal((await query(page)).teamDetail, teamIds.retired)
      assert.equal(await notice(page).count(), 0)
    }, width)
  })
}

test('normalization and pending or failed data never supply false absence evidence', { timeout: 60_000 }, async () => {
  await withFixture(async (page, base, fixture) => {
    const target = '/data/scopes/season-2026.json'
    const scope = '2026:checkpoint:missing'
    fixture.held.add('/data/ranking-summary.json')
    fixture.held.add(target)
    await page.goto(`${base}?case=${scope}${board(scope, `teamDetail=${teamIds.retired}&keep=normalized`)}`)
    await page.getByRole('heading', { name: 'Team Power Index', exact: true }).waitFor()
    assert.equal((await query(page)).teamDetail, teamIds.retired)
    fixture.release('/data/ranking-summary.json')
    await page.getByRole('status').filter({ hasText: 'Loading 2026 source season' }).waitFor()
    assert.equal((await query(page)).teamDetail, teamIds.retired)
    fixture.release(target)
    await notice(page).waitFor()
    await repaired(page)
    assert.equal((await query(page)).scope, 'season:2026')
    assert.equal((await query(page)).keep, 'normalized')
    const oldScope = '/data/scopes/season-2025.json'
    fixture.held.add(oldScope)
    await page.goto(`${base}?case=valid-pending${board('2025', `teamDetail=${teamIds.retired}`)}`)
    await page.getByRole('status').filter({ hasText: 'Loading 2025 source season' }).waitFor()
    assert.equal((await query(page)).teamDetail, teamIds.retired)
    await setHash(page, board('2026', `teamDetail=${teamIds.alpha}`))
    await expectTeam(page, 'Alpha')
    fixture.release(oldScope)
    assert.equal((await query(page)).teamDetail, teamIds.alpha)
    assert.equal((await query(page)).scope, 'season:2026')
    fixture.failed.add(target)
    await page.goto(`${base}?case=failed${board('2026', `teamDetail=${teamIds.alpha}`)}`)
    await page.getByText('Snapshot unavailable for 2026 source season', { exact: true }).waitFor()
    assert.equal((await query(page)).teamDetail, teamIds.alpha)
    assert.equal(await notice(page).count(), 0)
    fixture.failed.delete(target)
    fixture.held.add(target)
    await page.goto(`${base}?case=depart${board('2026', `teamDetail=${teamIds.retired}`)}`)
    await page.getByRole('status').filter({ hasText: 'Loading 2026 source season' }).waitFor()
    await setHash(page, '#tournaments?scope=season:2026&keep=departed&teamDetail=external')
    await page.getByRole('heading', { name: 'Tournaments', exact: true }).first().waitFor()
    fixture.release(target)
    assert.equal(await page.evaluate(() => location.hash), '#tournaments?scope=season:2026&keep=departed&teamDetail=external')
  })
})

test('a valid team key survives delayed exact tournament projection without a scope-row drawer fallback', { timeout: 60_000 }, async () => {
  await withFixture(async (page, base, fixture) => {
    const path = tournamentMovementShardUrlPathForId('msi:2025')
    assert.ok(fixture.bodies.has(path), 'The fixture contains the exact MSI 2025 projection')
    fixture.held.add(path)
    const requested = page.waitForRequest((request) => new URL(request.url()).pathname === path)
    await page.goto(`${base}${board('2025', `tournament=tournament:msi:2025&teamDetail=${teamIds.retired}&keep=projected`)}`)
    await expectTeam(page, 'Retired')
    assert.equal((await query(page)).teamDetail, teamIds.retired)
    await requested
    fixture.release(path)
    await page.getByRole('heading', { name: 'MSI 2025 standings', exact: true }).waitFor()
    await drawer(page).waitFor({ state: 'hidden' })
    assert.equal((await query(page)).teamDetail, teamIds.retired)
    assert.equal(await notice(page).count(), 0)
    assert.equal(await page.getByTitle('Open Synthetic Retired', { exact: true }).count(), 0)
    await setHash(page, board('2025', `tournament=tournament:msi:2025&teamDetail=${teamIds.alpha}`))
    await expectTeam(page, 'Alpha')
    assert.equal((await query(page)).tournament, 'tournament:msi:2025')
  })
})

test('the phone team screen steps through the board with Previous and Next in one history entry', { timeout: 60_000 }, async () => {
  await withFixture(async (page, base) => {
    await page.goto(`${base}${board('2026')}`)
    const before = await page.evaluate(() => history.length)
    await page.getByTitle('Open Synthetic Alpha', { exact: true }).click()
    await expectTeam(page, 'Alpha')
    assert.equal(await page.getByRole('heading', { name: 'Team Power Index', exact: true }).isVisible(), false, 'The team takes the whole screen')
    const pages = drawer(page).getByRole('navigation', { name: 'Team pages', exact: true })
    const order = await page.locator('[data-team-key]').evaluateAll((rows) => rows.map((row) => row.getAttribute('data-team-key')))
    const [forward, back] = order[0] === teamIds.alpha ? ['Next', 'Previous'] : ['Previous', 'Next']
    await pages.getByRole('button', { name: `${forward} team, Synthetic Beta`, exact: true }).click()
    await expectTeam(page, 'Beta')
    assert.equal((await query(page)).teamDetail, teamIds.beta)
    await pages.getByRole('button', { name: `${back} team, Synthetic Alpha`, exact: true }).click()
    await expectTeam(page, 'Alpha')
    assert.equal(await page.evaluate(() => history.length), before + 1, 'Previous and Next replace the team entry')
    await closeTeam(page)
    await drawer(page).waitFor({ state: 'hidden' })
    assert.equal((await query(page)).teamDetail, undefined)
    await page.waitForFunction(() => document.activeElement?.getAttribute('title') === 'Open Synthetic Alpha', undefined, { timeout: 2_000 })
  }, 390)
})
