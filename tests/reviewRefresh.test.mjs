import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { buildChildEnv, createModelInferenceSupervisor } from '../scripts/model-inference-supervisor.mjs'
import { pinReview, reviewCandidate, reviewReceipt, reviewTarget } from '../scripts/review-store.mjs'

const review = '/api/coach/review/match'
const json = (path, data) => writeFile(path, JSON.stringify(data))

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'rift-generations-'))
  const models = join(root, 'models')
  const kit = join(root, 'kit')
  const slots = ['c1_entities', 'c2_world', 'c3_choices', 'c4_draft', 'c5_ratings',
    'p1_state_space', 'p2_rapm', 'p3_pro_draft', 'p4_style']
  for (const slot of slots) {
    await mkdir(join(models, slot), { recursive: true })
    await json(join(models, slot, 'manifest.json'), { slot, sha256: {} })
  }
  await mkdir(kit)
  await json(join(kit, 'index.json'), { patches: ['16.24.1'] })
  await json(join(kit, '16.24.1.json'), {})
  const warnings = []
  const env = {
    PATH: process.env.PATH, RIFT_REVIEW_ROOT: root, MODEL_REVIEW_ENABLED: 'true',
    RIFT_MODELS: models, RIFT_KIT_CATALOG: kit, MODEL_DEFAULT_PATCH: '16.24', RIOT_API_KEY: 'never-forward',
  }
  const supervisor = createModelInferenceSupervisor({
    mode: 'lazy', env, binaryPath: process.execPath, binaryArgs: [resolve('tests/fixtures/review-worker.mjs')],
    logger: { info: () => {}, warn: message => warnings.push(message) },
    failureCooldownMs: 0, ...options,
  })
  t.after(async () => {
    await supervisor.shutdown()
    await rm(root, { recursive: true, force: true })
  })
  async function publish(tag, fail, probes = { new: 'NA1_2', changed: 'NA1_1' }) {
    const raw = JSON.stringify({ version: 1, tag, fail, probes })
    const generation = createHash('sha256').update(raw).digest('hex')
    const dir = join(root, 'generations', generation)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'manifest.json'), raw)
    await json(join(root, 'next'), { generation, version: 1 })
    await rename(join(root, 'next'), join(root, 'head.json'))
    return generation
  }
  const request = (delay = false) => supervisor.forwardRequest({
    pathname: review, method: 'POST', bodyBuffer: Buffer.from(JSON.stringify({ matchId: 'NA1_1', delay })),
  })
  const check = async generation => {
    const result = await request()
    assert.equal(result.status, 200, warnings.join('\n'))
    assert.equal(result.headers['x-rift-review-generation'], generation)
    assert.equal(supervisor.capabilitiesPayload().reviewGeneration, generation)
    const parsed = JSON.parse(result.rawBody.toString())
    assert.equal(parsed.generation, generation)
    return parsed.pid
  }
  return { root, models, kit, env, supervisor, publish, request, check, warnings }
}

test('review validation is private, preserves in-flight answers, supports pinned rollback and resumes on restart', async t => {
  const { root, supervisor, publish, request, check } = await fixture(t)
  const initial = await publish('prior')
  await supervisor.refreshReview()
  assert.equal(supervisor.status().spawnCount, 0)
  assert.equal(supervisor.capabilitiesPayload().reviewGeneration, null)
  const pid = await check(initial)
  const updates = (id, signal) => supervisor.forwardRequest({
    pathname: '/api/coach/review/updates', method: 'GET', search: '?after=' + id, signal,
  })
  assert.equal((await updates('invalid')).status, 400)
  const closed = new AbortController()
  const disconnect = updates(initial, closed.signal)
  closed.abort()
  assert.equal((await disconnect).body.reviewGeneration, initial)
  const notification = updates(initial)
  assert.equal(supervisor.status().inFlight, 0)
  const slow = request(true)
  await t.waitFor(() => assert.ok(existsSync(join(root, 'in-flight'))), { timeout: 5000 })
  const next = await publish('next')
  // Await the actual notification, which includes persisting the activation
  // receipt. Polling capabilities with a shorter deadline races directory sync.
  // A request answers "no change" after 20 s, and on a busy disk the receipt can
  // take longer. Ask again as the browser does, up to three times.
  let { reviewGeneration } = (await notification).body
  for (let i = 0; i < 3 && reviewGeneration === initial; i++) {
    reviewGeneration = (await updates(initial)).body.reviewGeneration
  }
  assert.equal(reviewGeneration, next)
  assert.equal(supervisor.capabilitiesPayload().reviewGeneration, next)
  assert.equal((await updates(initial)).body.reviewGeneration, next)
  assert.equal((await reviewReceipt(root)).previous, initial)
  assert.equal(await check(next), pid)
  await writeFile(join(root, 'release'), '')
  const response = await slow
  assert.equal(response.headers['x-rift-review-generation'], initial)
  assert.equal(JSON.parse(response.rawBody.toString()).generation, initial)
  const control = command => JSON.parse(execFileSync(process.execPath, ['scripts/review-control.mjs', command, root], { encoding: 'utf8' }))
  assert.equal(control('rollback').requested, initial)
  await supervisor.refreshReview()
  assert.equal(await check(initial), pid)
  const last = await publish('last', undefined, { new: null, changed: null })
  await supervisor.refreshReview()
  await check(initial)
  assert.equal(control('follow').requested, last)
  await supervisor.refreshReview()
  await check(last)
  await supervisor.drainChild('test')
  assert.equal(supervisor.capabilitiesPayload().reviewGeneration, null)
  const waiting = updates(last)
  assert.equal(supervisor.status().spawnCount, 1)
  assert.notEqual(await check(last), pid)
  assert.equal((await waiting).body.reviewGeneration, last)
  assert.equal(supervisor.status().spawnCount, 2)
})

test('an idle browser sees a pending change without waking inference or advertising an unverified digest', async t => {
  const { supervisor, publish, check } = await fixture(t)
  const first = await publish('prior')
  await check(first)
  const updates = () => supervisor.forwardRequest({
    pathname: '/api/coach/review/updates', method: 'GET', search: '?after=' + first,
  })
  const open = updates()
  await supervisor.drainChild('idle')
  const second = await publish('new')
  const hint = { reviewGeneration: null, refreshPending: true }
  assert.deepEqual((await open).body, hint)
  assert.deepEqual((await updates()).body, hint)
  assert.equal(supervisor.status().spawnCount, 1)
  assert.equal(supervisor.capabilitiesPayload().reviewGeneration, null)
  await check(second)
  assert.equal((await updates()).body.reviewGeneration, second)
  assert.equal(supervisor.status().spawnCount, 2)
})

test('an open review can retry a failed idle restart when the startup cooldown ends', async t => {
  let time = Date.now()
  const { supervisor, publish, check, kit, request } = await fixture(t, {
    failureCooldownMs: 30_000, now: () => time,
  })
  const first = await publish('prior')
  await check(first)
  await supervisor.drainChild('idle')
  const next = await publish('next')
  const index = join(kit, 'index.json')
  await rename(index, index + '.unavailable')
  assert.equal((await request()).status, 503)
  assert.equal(supervisor.status().state, 'FAILED')
  await rename(index + '.unavailable', index)
  assert.equal((await request()).status, 503)
  time += 30_000
  const timeout = new AbortController()
  const timer = setTimeout(() => timeout.abort(), 2_000)
  try {
    const result = await supervisor.forwardRequest({
      pathname: '/api/coach/review/updates', method: 'GET', search: '?after=' + first, signal: timeout.signal,
    })
    assert.deepEqual(result.body, { reviewGeneration: null, refreshPending: true })
  } finally {
    clearTimeout(timer)
  }
  assert.equal(supervisor.status().spawnCount, 1)
  await check(next)
  assert.equal(supervisor.status().spawnCount, 2)
})

test('bad candidate data, changed older answers, draft, build and binding failures do not replace the live reader', async t => {
  const { root, kit, supervisor, publish, check, warnings } = await fixture(t)
  const initial = await publish('prior')
  const pid = await check(initial)
  for (const fail of ['stage', 'commit', 'NA1_2', 'NA1_1', '/api/coach/draft/recommend', '/api/coach/builds/evaluate']) {
    await publish('rejected', fail)
    await supervisor.refreshReview()
    assert.equal(await check(initial), pid)
    assert.equal((await reviewReceipt(root)).generation, initial)
  }
  await json(join(kit, '16.24.1.json'), { changed: true })
  await publish('catalog mismatch')
  await supervisor.refreshReview()
  assert.equal(await check(initial), pid)
  assert.ok(warnings.length >= 6)
  await json(join(kit, '16.24.1.json'), {})
  const valid = await publish('recovered')
  await Promise.all([supervisor.refreshReview(), supervisor.refreshReview()])
  assert.equal(await check(valid), pid)
  await supervisor.drainChild('test')
  await publish('broken while idle', 'NA1_1')
  await check(valid)
  assert.equal((await reviewReceipt(root)).generation, valid)
})

test('review metadata rejects unsafe paths, mismatched manifests and ambiguous model sources', async t => {
  const { root, env, models, publish, request, supervisor } = await fixture(t)
  const generation = await publish('prior')
  await assert.rejects(pinReview(root, '../elsewhere'), /Invalid review generation/)
  await json(join(root, 'pin.json'), { version: 1, generation: '../elsewhere' })
  await assert.rejects(reviewTarget(root), /Invalid review generation/)
  await pinReview(root, null)
  const wrong = 'a'.repeat(64)
  await symlink(join(root, 'generations', generation), join(root, 'generations', wrong))
  await assert.rejects(reviewCandidate(root, wrong), /Unsafe/)
  const manifest = join(root, 'generations', generation, 'manifest.json')
  const original = await readFile(manifest)
  await writeFile(manifest, '{}')
  await assert.rejects(reviewCandidate(root, generation), /digest/)
  assert.equal((await request()).status, 503)
  await writeFile(manifest, original)
  await json(join(models, 'c5_ratings', 'manifest.json'), { slot: 'c5_ratings', sha256: { 'replays.json': wrong } })
  assert.equal((await request()).status, 503)
  assert.equal(supervisor.status().spawnCount, 0)
  assert.throws(() => createModelInferenceSupervisor({ env, mode: 'external' }), /lazy/)
  for (const override of [{ RIFT_LAKE: root }, { MODEL_ARTIFACTS_SOURCE: 'bucket' }]) {
    assert.throws(() => createModelInferenceSupervisor({ env: { ...env, ...override } }), /requires local models/)
  }
})

test('a pinned flat review index is limited to the configured local release', async t => {
  const { root, env } = await fixture(t)
  const index = join(root, 'a'.repeat(64) + '.json')
  const local = { ...env, RIFT_REVIEW_ROOT: undefined, RIFT_LAKE: root, RIFT_REVIEW_INDEX: index }
  for (const override of [{ RIFT_REVIEW_ROOT: root }, { RIFT_LAKE: '' }, { RIFT_MODELS: '' },
    { RIFT_KIT_CATALOG: '' }, { MODEL_ARTIFACTS_SOURCE: 'bucket' }]) {
    assert.throws(() => createModelInferenceSupervisor({ env: { ...local, ...override } }), /fixed local/)
  }
  assert.throws(() => createModelInferenceSupervisor({ env: local, mode: 'external' }), /lazy/)
  const supervisor = createModelInferenceSupervisor({ env: local, mode: 'lazy' })
  t.after(() => supervisor.shutdown())
  const generation = supervisor.artifactManager.activeGeneration()
  const child = buildChildEnv({ env: local, generation })
  assert.equal(child.RIFT_REVIEW_INDEX, index)
  assert.equal(child.RIFT_LAKE, root)
  assert.equal(child.RIFT_REVIEW_ROOT, undefined)
  assert.equal(child.RIOT_API_KEY, undefined)
  assert.equal(supervisor.capabilitiesPayload().reviewGeneration, undefined)
})
