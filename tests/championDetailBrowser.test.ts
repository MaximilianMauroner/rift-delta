import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { analyzeChampions } from '../src/domains/champions/analyze.ts'
import { demoDataset } from '../tools/champions/demo.ts'
import { buildPublishedArtifacts } from '../tools/champions/publish.ts'
import { startBrowserFixture } from './fixtures/browserFixture'

test('champion detail rejects a mismatched shard, retries and caches only valid data', async () => {
  const { index, details } = buildPublishedArtifacts({
    analysis: analyzeChampions(demoDataset), champions: {}, caveat: 'Synthetic example.',
    samplingFrame: null, minRoleGames: 2, validation: null,
  })
  let requests = 0
  const server = await startBrowserFixture({
    name: 'champion-detail',
    configureServer({ middlewares }) {
      middlewares.use((request, response, next) => {
        const path = request.url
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
    const url = 'http://127.0.0.1:' + address.port + '/champions#champions?role=TOP&champion=1'
    const mismatch = page.getByText(/mismatch: expected 1, got 6/)
    await page.goto(url)
    await mismatch.waitFor()
    await page.getByRole('button', { name: 'Retry', exact: true }).click()
    const detail = page.getByRole('group', { name: 'Observed roles for champion' })
    await detail.waitFor()
    await page.goto(url.split('&')[0]!)
    await page.getByRole('group', { name: 'Role filter' }).waitFor()
    await page.goto(url)
    await detail.waitFor()
    assert.equal(requests, 2)
    assert.deepEqual(errors, [])
  } finally {
    await browser?.close()
    await server.close()
  }
})
