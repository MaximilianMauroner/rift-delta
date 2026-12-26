import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { startBrowserFixture, type BrowserFixture } from './fixtures/browserFixture'
import { createStaticRankingData } from '../src/domains/rankings/internal/projections/snapshot.ts'
import { createPublicArtifactWritePlan } from '../src/domains/rankings/internal/published/writePlan.ts'
import { scoutingFamily } from '../src/domains/scouting/build.ts'
import { createGenerationManifest, prepareSemanticArtifact } from '../scripts/public-artifact-storage.mjs'
import { FOCAL, focalSeason, scoutingGame } from './scoutingFixtures.ts'

/** The published generation, as the refresh worker writes it: a manifest and content addressed objects. */
function publishedGeneration(extraGames: ReturnType<typeof scoutingGame>[] = []) {
  const matches = [...focalSeason(), ...extraGames, ...Array.from({ length: 3 }, (_, i) => scoutingGame({ id: `rare${i}`, date: '2026-06-05', teams: ['f', 'e'] }))]
  const data = createStaticRankingData({
    matches, teams: { Alpha: { name: 'Alpha', code: 'ALP', league: 'LCK', region: 'LCK' }, Beta: { name: 'Beta', code: 'BET', league: 'LCK', region: 'LCK' } },
    rosters: {}, generatedAt: '2026-06-11T00:00:00.000Z', dataMode: 'seeded-sample', source: 'Scouting browser fixture',
  })
  const plan = createPublicArtifactWritePlan(data, { families: [scoutingFamily(matches)] })
  const entries: Array<{ logicalPath: string; digest: string; bytes: number }> = []
  const objects = new Map<string, string>()
  for (const write of plan.writes) {
    const prepared = prepareSemanticArtifact(write.value)
    entries.push({ logicalPath: `/data/${write.relativePath}`, digest: prepared.digest, bytes: prepared.bytes })
    for (const object of [...(prepared.children ?? []), prepared]) objects.set(`/data/objects/sha256/${object.digest}`, object.canonicalJson)
  }
  const meta = plan.manifest.artifactMeta
  assert.ok(meta)
  assert.ok(plan.manifest.scoutingIndexUrl, 'The manifest links the scouting index')
  objects.set('/data/ranking-summary.json', JSON.stringify(createGenerationManifest({ generationId: meta.runId, rootManifest: plan.manifest, entries })))
  return objects
}

function scoutingFixture(objects: Map<string, string>, requested: string[] = []): BrowserFixture {
  return { name: 'scouting-fixture', configureServer(server) {
    server.middlewares.use((request, response, next) => {
      const path = new URL(request.url ?? '/', 'http://fixture.invalid').pathname
      if (!path.startsWith('/data/') && !path.startsWith('/tournament-data/')) return next()
      requested.push(path)
      const body = objects.get(path)
      response.statusCode = body ? 200 : 404
      response.setHeader('content-type', 'application/json')
      response.end(body ?? '{}')
    })
  } }
}

test('Scouting report loads its index and one player file from the published generation, and explains a link to a player with too few games', { timeout: 90_000 }, async () => {
  const objects = publishedGeneration()
  const requested: string[] = []
  const server = await startBrowserFixture(scoutingFixture(objects, requested))
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
  try {
    const address = server.httpServer?.address()
    assert.ok(address && typeof address !== 'string')
    const executablePath = chromium.executablePath()
    browser = await chromium.launch(existsSync(executablePath) ? { headless: true } : { headless: true, channel: 'chrome' })
    const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } })
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    const heading = (name: string) => page.getByRole('heading', { level: 1, name, exact: true }).waitFor()
    const addressText = () => page.evaluate(() => decodeURIComponent((location.pathname + location.search)))

    await page.goto(`http://127.0.0.1:${address.port}/pro/players?scope=all`)
    await page.getByRole('button', { name: 'Open profile for Focal', exact: true }).waitFor()
    await page.getByRole('button', { name: 'Open profile for Focal', exact: true }).click()
    await page.getByRole('button', { name: 'Scouting report', exact: true }).click()
    await page.getByRole('dialog').getByRole('heading', { name: 'Focal', exact: true }).waitFor()
    await page.keyboard.press('Escape')
    await page.getByRole('dialog').waitFor({ state: 'hidden' })
    assert.match(await addressText(), /\/pro\/players.*profile=/)
    const reportRequests = () => requested.splice(0).flatMap(path => /"content":\{"artifactKind":"(scouting-[a-z]+)"/.exec(objects.get(path) ?? '')?.[1] ?? [])
    assert.deepEqual(reportRequests(), ['scouting-index', 'scouting-player'], 'The profile opens just one report')
    await page.goto(`http://127.0.0.1:${address.port}/pro/scouting?player=${encodeURIComponent(`${FOCAL}|Mid`)}`)
    await heading('Focal')
    assert.equal(await addressText(), `/pro/scouting?role=Mid&player=${FOCAL}|Mid`, 'The address holds exactly the selection')
    // Scouting is a view of Players, so a report keeps the Players item marked.
    assert.equal(await page.getByRole('link', { name: 'Players', exact: true }).first().getAttribute('aria-current'), 'true', 'Players stays the active page')
    const recentChampions = page.getByRole('img', { name: 'Games by champion in the last 90 days: Riser 4, Steady 3, Fresh 2, Fader 1' })
    await recentChampions.waitFor()
    assert.equal(await page.locator('.sc-glist li').first().locator('.sc-axis i').count(), 0, 'A zero lane lead has no positive bar')
    assert.equal(await page.getByText('Middle half').count(), 0, 'A missing comparison field has no chart legend')
    await page.getByText('Ranks need 60 games in the role and 20 with the measure.').waitFor()
    assert.deepEqual(reportRequests(), ['scouting-index', 'scouting-player'], 'The first report needs only the index and one player file')

    const steady = page.getByRole('button', { name: /^Steady\./ })
    assert.equal(await steady.getAttribute('aria-expanded'), 'false')
    await steady.focus()
    await page.keyboard.press('Enter')
    assert.equal(await steady.getAttribute('aria-expanded'), 'true')
    assert.equal(await page.getByRole('region', { name: 'Last 5 games on Steady' }).locator('li').count(), 5)
    await page.keyboard.press('Space')
    assert.equal(await steady.getAttribute('aria-expanded'), 'false')

    await page.getByRole('combobox', { name: 'Player', exact: true }).selectOption('b-2|Mid')
    await heading('b-2')
    await page.goBack()
    await heading('Focal')
    await page.reload()
    await heading('Focal')

    await page.setViewportSize({ width: 390, height: 844 })
    assert.equal(await recentChampions.isVisible(), true, 'The champion pool remains visible on mobile')
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'The report fits the mobile viewport')

    await page.goto(`http://127.0.0.1:${address.port}/pro/scouting?player=${encodeURIComponent('e-2|Mid')}`)
    await heading('e-2')
    await page.getByRole('heading', { level: 2, name: /Too few games for a report on e-2/ }).waitFor()
    await page.getByText(/A report needs 20/).waitFor()

    await page.goto(`http://127.0.0.1:${address.port}/pro/scouting?player=nobody%7CMid`)
    await heading('Scouting report')
    await page.getByText('No report matches this link.').waitFor()
    assert.equal(await addressText(), '/pro/scouting?player=nobody|Mid')
    await page.reload()
    await page.getByText('No report matches this link.').waitFor()
    assert.equal(await addressText(), '/pro/scouting?player=nobody|Mid')
    await page.getByRole('combobox', { name: 'Player', exact: true }).selectOption(`${FOCAL}|Mid`)
    await heading('Focal')
    // The scope line names both ends of the counted data, so a lost start date fails here.
    await page.getByText("Reports use games with complete rosters from Jan 1, 2026 through Jun 10, 2026; a player's sample starts at their own first game. Recent stats cover the 90 days ending then.").waitFor()
    await page.goto(`http://127.0.0.1:${address.port}/pro/scouting?scope=all`)
    await heading('Scouting')
    const directory = page.getByRole('table', { name: 'Player statistics' })
    await directory.waitFor()
    assert.equal(await page.getByRole('combobox', { name: 'Player', exact: true }).count(), 0)
    // The page's search is the app's search: on a phone it sits behind the app bar's Search button.
    const search = page.getByRole('searchbox', { name: 'Find a player or team', exact: true })
    const openSearch = async () => { if (!await search.isVisible()) await page.getByRole('button', { name: 'Search', exact: true }).click() }
    await openSearch()
    await search.fill('Focal')
    await directory.getByRole('button', { name: 'Open profile for Focal' }).click()
    await heading('Focal')
    await page.getByRole('link', { name: 'Back', exact: true }).click()
    await directory.waitFor()
    await openSearch()
    assert.equal(await search.inputValue(), 'Focal')
    assert.deepEqual(errors, [])
  } finally {
    await browser?.close()
    await server.close()
  }
})

test('Lane bars keep small and zero shares accurate and ranked comparisons remain visible on mobile', { timeout: 90_000 }, async () => {
  const games = Array.from({ length: 60 }, (_, i) => scoutingGame({
    id: `uneven${i}`, date: '2026-05-02', teams: ['c', 'd'], lead: i === 0 ? -600 : 600,
  }))
  const server = await startBrowserFixture(scoutingFixture(publishedGeneration(games)))
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
  try {
    const address = server.httpServer?.address()
    assert.ok(address && typeof address !== 'string')
    const executablePath = chromium.executablePath()
    browser = await chromium.launch(existsSync(executablePath) ? { headless: true } : { headless: true, channel: 'chrome' })
    const page = await browser.newPage({ viewport: { width: 320, height: 844 }, reducedMotion: 'reduce' })
    await page.goto(`http://127.0.0.1:${address.port}/pro/scouting?player=c-2%7CMid`)
    const lane = page.getByRole('img', { name: 'Focal: behind by 500 or more 2%, within 500 0%, ahead by 500 or more 98%, over 60 games' })
    await lane.waitFor()
    assert.equal(await lane.locator('[data-part="even"]').count(), 0, 'Zero games occupy no space in the lane bar')
    const total = await lane.boundingBox()
    const behind = await lane.locator('[data-part="behind"]').boundingBox()
    assert.ok(total && behind && Math.abs(behind.width / total.width - 1 / 60) < 0.02, 'The small share keeps its proportion')
    await page.getByText('Middle half').waitFor()
    assert.ok(await page.locator('.sc-ranks [role="img"]').count() > 0, 'Ranked players have visible comparisons')
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'The ranked report fits the mobile viewport')
  } finally {
    await browser?.close()
    await server.close()
  }
})

test('Scouting finds strong players on losing teams, with scores stable through filtering', { timeout: 60_000 }, async () => {
  const games = Array.from({ length: 60 }, (_, i) => scoutingGame({
    id: `upset${i}`, date: '2026-05-02', teams: ['c', 'd'], lead: 700, won: false,
  }))
  const server = await startBrowserFixture(scoutingFixture(publishedGeneration(games)))
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
  try {
    const address = server.httpServer?.address()
    assert.ok(address && typeof address !== 'string')
    browser = await chromium.launch(existsSync(chromium.executablePath()) ? { headless: true } : { headless: true, channel: 'chrome' })
    const page = await browser.newPage({ viewport: { width: 320, height: 844 } })
    const base = `http://127.0.0.1:${address.port}`
    await page.goto(`${base}/pro/scouting?scope=season%3A2026`)
    const losing = page.getByRole('button', { name: 'On losing teams' })
    await losing.waitFor()
    assert.equal(await losing.getAttribute('aria-pressed'), 'true')
    const table = page.getByRole('table', { name: 'Player statistics' })
    const first = table.locator('tbody tr').first()
    assert.equal(await first.locator('[data-player-profile]').getAttribute('data-player-profile'), 'c-2')
    const score = await first.locator('.player-col-score').innerText()
    assert.ok(Number(score) > 50)
    assert.ok(await table.evaluate(element => element.scrollWidth <= element.clientWidth))
    await page.getByRole('button', { name: 'Standouts', exact: true }).click()
    await page.getByRole('radio', { name: 'Mid', exact: true }).press('Space')
    assert.equal(await first.locator('.player-col-score').innerText(), score)
    await page.goto(`${base}/pro/players?scope=season%3A2026&view=losing`)
    await first.locator('[data-player-profile="c-2"]').click()
    const detail = page.getByRole('region', { name: 'Role profile' })
    await detail.getByRole('heading', { name: /Role score/ }).waitFor()
    await detail.getByRole('button', { name: 'Back' }).click()
    await losing.waitFor()
    assert.equal(await losing.getAttribute('aria-pressed'), 'true')
  } finally {
    await browser?.close()
    await server.close()
  }
})
