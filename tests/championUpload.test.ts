import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { gunzipSync } from 'node:zlib'
import type { GetObjectCommandInput, ListObjectsV2CommandInput, PutObjectCommandInput } from '@aws-sdk/client-s3'
import { analyzeChampions } from '../src/domains/champions/analyze.ts'
import { loadWindow } from '../src/browser/champions/windows.ts'
import { parseInventory } from '../src/domains/champions/inventory.ts'
import { demoDataset } from '../tools/champions/demo.ts'
import { buildPublishedArtifacts } from '../tools/champions/publish.ts'
import { uploadEarlyOrLate } from '../tools/champions/upload-early-or-late.ts'
import { upload, uploadProblems } from '../tools/champions/upload.ts'

const PREFIX = 'rankings/data/champions/'
const etag = (body: Buffer) => `"${createHash('md5').update(body).digest('hex')}"`

/** The few bucket operations that the upload uses, including conditional writes. */
function fakeBucket() {
  const objects = new Map<string, Buffer>()
  const writes: string[] = []
  const state = { damage: '', loseResponse: false }
  const send = async (command: { constructor: { name: string }; input: unknown }) => {
    if (command.constructor.name === 'ListObjectsV2Command') {
      const { Prefix } = command.input as ListObjectsV2CommandInput
      return { Contents: [...objects].filter(([key]) => key.startsWith(Prefix!)).map(([Key, body]) => ({ Key, ETag: etag(body) })) }
    }
    if (command.constructor.name === 'GetObjectCommand') {
      const body = objects.get((command.input as GetObjectCommandInput).Key!)
      if (!body) throw Object.assign(new Error('missing'), { name: 'NoSuchKey' })
      return { ETag: etag(body), Body: { transformToString: async () => body.toString() } }
    }
    const { Key, Body, IfMatch, IfNoneMatch } = command.input as PutObjectCommandInput
    const existing = objects.get(Key!)
    if ((IfNoneMatch && existing) || (IfMatch && (!existing || etag(existing) !== IfMatch))) throw new Error('PreconditionFailed')
    writes.push(Key!)
    objects.set(Key!, state.damage && Key!.endsWith(state.damage) ? Buffer.from('damaged') : Body as Buffer)
    if (state.loseResponse && Key!.endsWith('inventory.json')) {
      state.loseResponse = false
      throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
    }
    return {}
  }
  return { objects, writes, state, bucket: { client: { send } as never, name: 'test', prefix: PREFIX } }
}

async function makeBuild(dir: string, asOf: string) {
  const scope = { ...demoDataset.scope, platform: 'EUW1', patch: '16.24' }
  const analysis = analyzeChampions({ ...demoDataset, scope, matches: demoDataset.matches.map(match => ({ ...match, scope })) })
  const ids = new Set(demoDataset.matches.flatMap(match => match.participants.map(player => player.championId)))
  const { index, details } = buildPublishedArtifacts({
    analysis, caveat: 'Test', samplingFrame: null, minRoleGames: 10, validation: null, generatedAt: asOf,
    champions: Object.fromEntries([...ids].map(id => [id, { id, name: `Champion ${id}`, ddragonId: `Champion${id}` }])),
  })
  const root = join(dir, 'EUW1/30d')
  await mkdir(join(root, 'champions'), { recursive: true })
  await writeFile(join(root, 'index.json'), JSON.stringify({ ...index, detailBaseUrl: '/data/champions/EUW1/30d/champions' }))
  for (const [id, detail] of details) await writeFile(join(root, `champions/${id}.json`), JSON.stringify(detail))
  const start = new Date(Date.parse(asOf) - 86_400_000).toISOString()
  await writeFile(join(dir, 'inventory.json'), JSON.stringify({ asOf, minGames: 1, sets: [{
    platform: 'EUW1', kind: '30d', patch: null, asOf, patches: ['16.24'], firstStart: start, lastStart: start,
    eligibleGames: index.meta.coverage.distinctGames, heldOutGames: 0, available: true, reason: null,
    indexUrl: '/data/champions/EUW1/30d/index.json',
  }] }))
}

test('each upload fills the copy that is not live and the page reads it through the inventory', async t => {
  const work = await mkdtemp(join(tmpdir(), 'champ-upload-'))
  t.after(() => rm(work, { recursive: true, force: true }))
  const build = join(work, 'build')
  await mkdir(build)
  await makeBuild(build, '2026-12-24T02:00:00.000Z')
  const { objects, writes, state, bucket } = fakeBucket()
  objects.set(PREFIX + 'index.json', Buffer.from('legacy'))

  assert.equal((await upload(bucket, build, { dryRun: true })).published, false)
  assert.equal(writes.length, 0)

  const first = await upload(bucket, build)
  assert.equal(first.slot, 'a')
  assert.equal(writes.at(-1), PREFIX + 'inventory.json', 'the inventory goes last')
  assert.equal(objects.get(PREFIX + 'index.json')!.toString(), 'legacy')

  const inventory = objects.get(PREFIX + 'inventory.json')!
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const body = objects.get('rankings' + url)
    return body ? Response.json(JSON.parse(gunzipSync(body).toString())) : new Response(null, { status: 404 })
  })
  const [set] = parseInventory(JSON.parse(inventory.toString()))
  const index = await loadWindow(set!, new AbortController().signal)
  assert.equal(index!.detailBaseUrl, '/data/champions/a/EUW1/30d/champions')

  await assert.rejects(upload(bucket, build), /not newer/)

  await makeBuild(build, '2026-12-25T02:00:00.000Z')
  state.damage = 'b/EUW1/30d/index.json'
  await assert.rejects(upload(bucket, build), /differ from the build/)
  assert.equal(objects.get(PREFIX + 'inventory.json'), inventory, 'a damaged upload never goes live')

  state.damage = ''
  state.loseResponse = true
  const copyA = [...objects].filter(([key]) => key.startsWith(PREFIX + 'a/'))
  const second = await upload(bucket, build)
  assert.deepEqual([second.slot, second.sent], ['b', 1], 'files that already match are not sent again')
  assert.ok(copyA.every(([key, body]) => objects.get(key) === body), 'the previous copy stays for a rollback')
  assert.equal(await readFile(join(work, 'previous-inventory.json'), 'utf8'), inventory.toString())
})

test('an upload stops when a region loses many games, its weights or disappears', () => {
  const set = (platform: string, eligibleGames: number) => ({ platform, kind: '30d' as const, available: true, eligibleGames })
  const make = (asOf: string, ...sets: object[]) => ({ asOf, minGames: 1000, sets }) as never
  const live = make('2026-12-24T02:00:00Z', set('EUW1', 100_000), set('KR', 80_000))
  assert.deepEqual(uploadProblems(make('2026-12-25T02:00:00Z', set('EUW1', 90_000), set('KR', 80_000)), live), [])
  assert.match(uploadProblems(make('2026-12-25T02:00:00Z', set('EUW1', 60_000), set('KR', 80_000)), live).join(), /EUW1 would drop/)
  assert.match(uploadProblems(make('2026-12-25T02:00:00Z', set('EUW1', 100_000)), live).join(), /KR would drop from 80000 to 0/)
  assert.match(uploadProblems(make('2026-12-25T02:00:00Z'), null).join(), /no period/)
  const weighted = (value: boolean) => ({ ...set('EUW1', 100_000), patch: null, weighted: value })
  const weightedLive = make('2026-12-24T02:00:00Z', weighted(true))
  assert.deepEqual(uploadProblems(make('2026-12-25T02:00:00Z', weighted(true)), weightedLive), [])
  assert.match(uploadProblems(make('2026-12-25T02:00:00Z', weighted(false)), weightedLive).join(), /EUW1 30d would lose its rank weights/)
})

test('early-or-late curves replace only older ones and reject a malformed file', async t => {
  const { objects, bucket, state } = fakeBucket()
  const work = await mkdtemp(join(tmpdir(), 'early-or-late-'))
  t.after(() => rm(work, { recursive: true, force: true }))
  const file = join(work, 'early-or-late.json')
  const entry = { id: 1, group: 'Early bully', games: 500, points: Array(34).fill(1), margin: Array(34).fill(.5) }
  const write = (createdAt: string, top: object) => {
    const none = { champions: [], unclear: [] }
    return writeFile(file, JSON.stringify({ version: 1, createdAt, games: 1000, patches: ['16.24'],
      roles: { TOP: top, JUNGLE: none, MIDDLE: none, BOTTOM: none, UTILITY: none } }))
  }
  const key = PREFIX + 'early-or-late.json'
  await write('2026-12-24T18:00:00Z', { champions: [entry], unclear: [2] })
  assert.equal((await uploadEarlyOrLate(bucket, file, { dryRun: true })).published, false)
  assert.equal(objects.size, 0)
  await uploadEarlyOrLate(bucket, file)
  const first = objects.get(key)!.toString()
  await assert.rejects(uploadEarlyOrLate(bucket, file), /not newer/)

  await write('2027-01-10T18:00:00Z', { champions: [entry], unclear: [1] })
  await assert.rejects(uploadEarlyOrLate(bucket, file), /listed twice/)
  await write('2027-01-10T18:00:00Z', { champions: [{ ...entry, points: [1] }], unclear: [] })
  await assert.rejects(uploadEarlyOrLate(bucket, file))
  assert.equal(objects.get(key)!.toString(), first)

  await write('2027-01-10T18:00:00Z', { champions: [entry], unclear: [] })
  assert.equal((await uploadEarlyOrLate(bucket, file)).replaces, '2026-12-24T18:00:00Z')
  assert.equal(await readFile(file + '.previous', 'utf8'), first)
  await write('2027-01-24T18:00:00Z', { champions: [entry], unclear: [] })
  state.damage = 'early-or-late.json'
  await assert.rejects(uploadEarlyOrLate(bucket, file), /could not be written/)
})
