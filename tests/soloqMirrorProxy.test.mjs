import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { createMirrorProxy, parseMatchIds } from '../tools/soloq/mirror-proxy.mjs'

let base
let server
let origin

before(async () => {
  base = await mkdtemp(join(tmpdir(), 'mirror-proxy-'))
  const matches = join(base, 'mirror', 'EUW1', 'matches')
  await mkdir(matches, { recursive: true })
  await writeFile(join(matches, 'EUW1_1000001.json.gz'), 'first archive')
  await writeFile(join(matches, 'EUW1_1000002.json.gz'), 'second archive')
  await writeFile(join(base, 'mirror', 'EUW1', 'seen_matches.txt'), 'EUW1_1000001\n')
  await writeFile(join(base, 'secret.txt'), 'outside the mirror')
  await symlink(join(base, 'secret.txt'), join(base, 'mirror', 'EUW1', 'escape.txt'))
  server = await createMirrorProxy({ root: join(base, 'mirror') })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${server.address().port}`
})

after(async () => {
  await new Promise((resolve) => server.close(resolve))
  await rm(base, { recursive: true, force: true })
})

test('mirror proxy lists platforms and match IDs', async () => {
  assert.deepEqual(await (await fetch(`${origin}/health`)).json(), { ok: true, platforms: ['EUW1'] })
  assert.equal(await (await fetch(`${origin}/v1/list/EUW1`)).text(), 'EUW1_1000001\nEUW1_1000002\n')
  assert.equal((await fetch(`${origin}/v1/list/KR`)).status, 404)
})

test('mirror proxy serves one file below the root and nothing outside it', async () => {
  assert.equal(await (await fetch(`${origin}/v1/file/EUW1/matches/EUW1_1000001.json.gz`)).text(), 'first archive')
  assert.equal(await (await fetch(`${origin}/v1/file/EUW1/seen_matches.txt`)).text(), 'EUW1_1000001\n')
  for (const path of ['/v1/file/%2e%2e/secret.txt', '/v1/file/EUW1/escape.txt', '/v1/file/EUW1', '/v1/file/EUW1/matches/missing.json.gz']) {
    assert.equal((await fetch(origin + path)).status, 404, path)
  }
})

test('mirror proxy streams the requested archives as one tar', async () => {
  const response = await fetch(`${origin}/v1/tar/EUW1`, { method: 'POST', body: 'EUW1_1000002\nEUW1_1000001\n' })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('x-archive-count'), '2')
  const listing = spawnSync('tar', ['-tf', '-'], { input: Buffer.from(await response.arrayBuffer()), encoding: 'utf8' })
  assert.deepEqual(listing.stdout.trim().split('\n'), ['EUW1_1000002.json.gz', 'EUW1_1000001.json.gz'])
})

test('mirror proxy refuses bad tar requests and every write method', async () => {
  const post = (body) => fetch(`${origin}/v1/tar/EUW1`, { method: 'POST', body })
  assert.equal((await post('NA1_1000001\n')).status, 400)
  assert.equal((await post('../EUW1_1000001\n')).status, 400)
  assert.equal((await post('EUW1_1000001\nEUW1_1000001\n')).status, 400)
  assert.equal((await post('EUW1_9999999\n')).status, 404)
  assert.equal((await post('')).status, 400)
  for (const method of ['PUT', 'DELETE', 'PATCH']) {
    assert.equal((await fetch(`${origin}/v1/file/EUW1/seen_matches.txt`, { method })).status, 405, method)
  }
})

test('parseMatchIds accepts only IDs of the requested platform', () => {
  assert.deepEqual(parseMatchIds('EUW1_1000001\n\nEUW1_1000002\n', 'EUW1'), { ids: ['EUW1_1000001', 'EUW1_1000002'] })
  assert.ok(parseMatchIds('EUW1_1000001.json.gz\n', 'EUW1').error)
  assert.ok(parseMatchIds(Array.from({ length: 5001 }, (_, index) => `EUW1_${1000000 + index}`).join('\n'), 'EUW1').error)
})
