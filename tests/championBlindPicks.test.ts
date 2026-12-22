import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { createBlindPicksService, isBlindPicksPath } from '../scripts/champion-blind-picks.ts'
import { analyzeChampions } from '../src/domains/champions/analyze.ts'
import { blindPickEstimate, buildBlindPicks, parsePublishedBlindPicks, parsePublishedChampionsIndex, replyEstimate, type PublishedBlindPicks } from '../src/domains/champions/published.ts'
import { demoDataset } from '../tools/champions/demo.ts'
import { buildPublishedArtifacts, publishChampions } from '../tools/champions/publish.ts'

const PATH = '/data/champions/EUW1/16.23/champions/blind-picks.json'

/** A set in the older format: estimated rows without blind-pick rates in the index. */
function publishedSet() {
  const { index, details } = buildPublishedArtifacts({
    analysis: analyzeChampions(demoDataset), champions: {}, caveat: 'Synthetic example.',
    samplingFrame: null, minRoleGames: 2, validation: null,
  })
  index.detailBaseUrl = '/data/champions/EUW1/16.23/champions'
  for (const row of index.tierRows) {
    const lane = details.get(row.championId)!.roles.find(entry => entry.role === row.role)!.enemySupported.filter(cell => cell.otherRole === row.role)
    row.blindPick = { ...row.blindPick, status: lane.length ? 'estimated' : 'unresolved', opponents: lane.length,
      includedGames: lane.reduce((sum, cell) => sum + cell.distinctGames, 0), matchups: undefined }
  }
  const files = new Map([['champions/EUW1/16.23/index.json', JSON.stringify(index)]])
  for (const [id, detail] of details) files.set(`champions/EUW1/16.23/champions/${id}.json`, JSON.stringify(detail))
  return { index, details, files }
}

test('the blind-pick summary equals the estimates from every detail file', () => {
  const { index, details } = publishedSet()
  const { rows } = buildBlindPicks(index, details.values())
  assert.ok(rows.length > 0)
  assert.equal(rows.length, index.tierRows.filter(row => row.supported && row.blindPick.status === 'estimated').length)
  for (const row of rows) {
    const tierRow = index.tierRows.find(entry => entry.role === row.role && entry.championId === row.championId)!
    const cells = details.get(row.championId)!.roles.find(entry => entry.role === row.role)!.enemySupported
    assert.deepEqual(row.matchups, blindPickEstimate(tierRow, cells))
    assert.deepEqual(row.crossRole, replyEstimate(cells.filter(cell => cell.otherRole !== row.role)))
  }
  const other = [...details.values()].map(detail => ({ ...detail, scope: { ...detail.scope, patch: 'other' } }))
  assert.deepEqual(buildBlindPicks(index, other).rows, [])
})

test('the blind-pick service reads a set once and rebuilds only for a new index', async () => {
  const { index, files } = publishedSet()
  let clock = 0
  let reads: string[] = []
  const summaryFor = createBlindPicksService(async path => { reads.push(path); return files.get(path) }, () => clock)
  const [first, shared] = await Promise.all([summaryFor(PATH), summaryFor(PATH)])
  assert.equal(first, shared)
  assert.equal(new Set(reads).size, reads.length, 'concurrent requests share one build')
  const { rows } = JSON.parse(first!.body) as PublishedBlindPicks
  assert.ok(rows.length > 0)

  reads = []
  assert.equal(await summaryFor(PATH), first)
  assert.deepEqual(reads, [])
  clock = 61_000
  assert.equal(await summaryFor(PATH), first)
  assert.deepEqual(reads, ['champions/EUW1/16.23/index.json'])

  clock = 122_000
  const dropped = rows[0]!
  files.set('champions/EUW1/16.23/index.json', JSON.stringify({ ...index,
    tierRows: index.tierRows.filter(row => row.championId !== dropped.championId) }))
  const rebuilt = await summaryFor(PATH)
  assert.notEqual(rebuilt!.etag, first!.etag)
  assert.ok(!(JSON.parse(rebuilt!.body) as PublishedBlindPicks).rows.some(row => row.championId === dropped.championId))
})

test('a failed detail read is retried instead of cached', async () => {
  const { files, index } = publishedSet()
  let broken = true
  const id = buildBlindPicks(index, publishedSet().details.values()).rows[0]!.championId
  const summaryFor = createBlindPicksService(async path => {
    if (broken && path.endsWith(`/${id}.json`)) throw new Error('offline')
    return files.get(path)
  })
  const has = async () => (JSON.parse((await summaryFor(PATH))!.body) as PublishedBlindPicks).rows.some(row => row.championId === id)
  assert.equal(await has(), false)
  broken = false
  assert.equal(await has(), true)
})

test('only blind-pick paths of published sets are built', async () => {
  for (const path of ['champions', 'details', 'KR/7d/champions', 'EUW1/16.23/champions']) {
    assert.ok(isBlindPicksPath(`/data/champions/${path}/blind-picks.json`), path)
  }
  for (const path of ['/data/champions/blind-picks.json', '/data/champions/../champions/blind-picks.json', '/data/champions/a/b/champions/blind-picks.json']) {
    assert.ok(!isBlindPicksPath(path), path)
  }
  const summaryFor = createBlindPicksService(async () => undefined)
  assert.equal(await summaryFor(PATH), undefined)
  // The index must name the directory that was asked for.
  const { files } = publishedSet()
  const moved = createBlindPicksService(async path => files.get(path.replace('champions/KR/', 'champions/EUW1/')))
  assert.equal(await moved(PATH.replace('EUW1', 'KR')), undefined)
})

test('the publisher writes the summary next to the detail files', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rift-blind-picks-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { source, scope, window, analysis, matches } = demoDataset
  const normalizedInput = join(dir, 'games.ndjson')
  await writeFile(normalizedInput, [
    { kind: 'header', version: 1, scope, analysis },
    ...matches.map(match => ({ kind: 'match', match })),
    { kind: 'meta', version: 1, source, scope, window, analysis, caveat: 'Synthetic example.', champions: {} },
  ].map(line => JSON.stringify(line)).join('\n'))
  const { indexPath, outputDir } = await publishChampions({
    normalizedInput, outputDir: join(dir, 'out'), platform: scope.platform, patch: scope.patch, minRoleGames: 2, validationPermutations: 0,
  })
  const index = parsePublishedChampionsIndex(JSON.parse(await readFile(indexPath, 'utf8')))
  const summary = JSON.parse(await readFile(join(outputDir, 'champions/blind-picks.json'), 'utf8'))
  assert.deepEqual(parsePublishedBlindPicks(summary, index).rows.map(row => [row.role, row.championId, row.matchups]),
    index.tierRows.filter(row => row.blindPick.matchups).map(row => [row.role, row.championId, row.blindPick.matchups]))
  assert.throws(() => parsePublishedBlindPicks({ ...summary, scope: { platform: scope.platform, patch: 'other' } }, index), /do not match/)
})

test('the production server builds the summary from the native data service for signed-in visitors', { timeout: 30_000 }, async t => {
  const { files } = publishedSet()
  const root = await mkdtemp(join(tmpdir(), 'rift-blind-server-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  let reads = 0
  const native = createServer((request, response) => {
    reads++
    const body = files.get(request.url!.slice('/data/'.length))
    response.writeHead(body === undefined ? 404 : 200, { 'content-type': 'application/json' }).end(body)
  })
  native.listen(0, '127.0.0.1')
  await once(native, 'listening')
  t.after(() => { native.closeAllConnections(); native.close() })
  const child = spawn(process.execPath, ['--import', 'tsx', 'scripts/railway-server.mjs'], {
    env: { ...process.env, HOST: '127.0.0.1', PORT: '0', MODEL_ARTIFACTS_DIR: root, RANKING_BUCKET_NAME: '',
      RANKING_NATIVE_DATA_PORT: String((native.address() as AddressInfo).port),
      PROTOTYPE_SESSION_SECRET: 'test-secret', PROTOTYPE_ACCESS_PASSWORD: 'fixture' },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill()
      await once(child, 'exit')
    }
  })
  const [line] = await once(createInterface({ input: child.stdout }), 'line')
  const base = 'http://' + line.split('listening on ')[1]
  assert.equal((await fetch(base + PATH)).status, 401)
  assert.equal(reads, 0)
  const login = await fetch(base + '/api/dps/auth/login', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"password":"fixture"}',
  })
  const headers = { cookie: login.headers.get('set-cookie')!.split(';')[0]! }
  const response = await fetch(base + PATH, { headers })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'private, no-cache')
  assert.ok(((await response.json()) as PublishedBlindPicks).rows.length > 0)
  const built = reads
  const again = await fetch(base + PATH, { headers: { ...headers, 'if-none-match': response.headers.get('etag')! } })
  assert.equal(again.status, 304)
  assert.equal(reads, built)
  assert.equal((await fetch(base + PATH.replace('EUW1', 'KR'), { headers })).status, 404)
})
