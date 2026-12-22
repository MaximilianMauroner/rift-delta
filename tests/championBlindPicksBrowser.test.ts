import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { analyzeChampions } from '../src/domains/champions/analyze.ts'
import { blindPickEstimate, buildBlindPicks } from '../src/domains/champions/published.ts'
import { demoDataset } from '../tools/champions/demo.ts'
import { buildPublishedArtifacts } from '../tools/champions/publish.ts'
import { startBrowserFixture } from './fixtures/browserFixture'

test('blind picks load from one summary, keep the lane list during cross-role loading and fall back to details', async () => {
  const { index, details } = buildPublishedArtifacts({
    analysis: analyzeChampions(demoDataset), champions: {}, caveat: 'Synthetic example.',
    samplingFrame: null, minRoleGames: 2, validation: null,
  })
  for (const row of index.tierRows) {
    const lane = details.get(row.championId)!.roles.find(entry => entry.role === row.role)!.enemySupported.filter(cell => cell.otherRole === row.role)
    row.blindPick = { ...row.blindPick, status: lane.length ? 'estimated' : 'unresolved', opponents: lane.length,
      includedGames: lane.reduce((sum, cell) => sum + cell.distinctGames, 0), matchups: undefined }
  }
  const older = JSON.stringify(index)
  const summary = JSON.stringify(buildBlindPicks(index, details.values()))
  for (const row of index.tierRows) {
    row.blindPick.matchups = blindPickEstimate(row, details.get(row.championId)!.roles.find(entry => entry.role === row.role)!.enemySupported)
  }
  const current = JSON.stringify(index)

  let served = older
  let summaryStatus = 200
  let release: Promise<void> | undefined
  let requests: string[] = []
  const server = await startBrowserFixture({
    name: 'champion-blind-picks',
    configureServer({ middlewares }) {
      middlewares.use(async (request, response, next) => {
        const path = request.url ?? ''
        if (path === '/data/champions/index.json') return void response.end(served)
        if (path.startsWith(index.detailBaseUrl + '/')) {
          requests.push(path)
          const file = path.slice(index.detailBaseUrl.length + 1)
          await release
          if (file === 'blind-picks.json') {
            response.statusCode = summaryStatus
            return void response.end(summaryStatus === 200 ? summary : '')
          }
          return void response.end(JSON.stringify(details.get(parseInt(file))))
        }
        if (path.startsWith('/data/')) {
          response.statusCode = 404
          return void response.end()
        }
        next()
      })
    },
  })
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
  try {
    const address = server.httpServer?.address()
    assert.ok(address && typeof address !== 'string')
    browser = await chromium.launch(existsSync(chromium.executablePath()) ? {} : { channel: 'chrome' })
    const url = `http://127.0.0.1:${address.port}/coach/champions?role=TOP`
    const summaryUrl = index.detailBaseUrl + '/blind-picks.json'
    const open = async (path: string) => {
      requests = []
      const page = await browser!.newPage()
      page.setDefaultTimeout(10_000)
      await page.route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort())
      await page.goto(path)
      return page
    }
    const rows = 'button.blind-line'

    const page = await open(url + '&view=blind')
    await page.locator(rows).first().waitFor()
    const fromSummary = await page.locator(rows).allInnerTexts()
    await page.getByRole('group', { name: 'Role filter' }).getByRole('button', { name: 'Mid' }).click()
    await page.getByRole('heading', { name: /^Mid blind picks/ }).waitFor()
    assert.deepEqual(requests, [summaryUrl], 'every role shares one request')
    await page.close()

    summaryStatus = 503
    const fallback = await open(url + '&view=blind')
    await fallback.locator(rows).first().waitFor()
    assert.deepEqual(await fallback.locator(rows).allInnerTexts(), fromSummary)
    assert.ok(requests.length > 1)
    await fallback.close()

    summaryStatus = 200
    const warm = await open(url)
    await warm.waitForResponse(response => response.url().endsWith(summaryUrl))
    await warm.getByRole('button', { name: 'Who is best to pick blind?' }).click()
    await warm.locator(rows).first().waitFor()
    assert.deepEqual(requests, [summaryUrl], 'the tier list fetches the summary before the ranking is opened')
    await warm.close()

    served = current
    let finish = () => {}
    release = new Promise(resolve => { finish = resolve })
    const lane = await open(url + '&view=blind')
    await lane.locator(rows).first().waitFor()
    assert.deepEqual(requests, [])
    const laneRows = await lane.locator(rows).count()
    await lane.getByRole('button', { name: 'Compare cross-role counters' }).click()
    await lane.getByRole('button', { name: 'Comparing cross-role counters…' }).waitFor()
    assert.equal(await lane.locator(rows).count(), laneRows, 'the lane list stays on screen')
    finish()
    await lane.locator(rows).filter({ hasText: 'All roles' }).first().waitFor()
    assert.deepEqual(requests, [summaryUrl])
    assert.deepEqual(await lane.locator(rows).allInnerTexts(), fromSummary)
  } finally {
    await browser?.close()
    await server.close()
  }
})
