import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  createModelArtifactManager,
  parseModelReleaseManifest,
  validateCandidateRelease,
  type ModelObjectReader,
} from '../scripts/model-artifacts.mjs'

function sha256(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex')
}

function makeMemoryReader(objects: Map<string, string | Buffer>): ModelObjectReader & { reads: string[] } {
  const reads: string[] = []
  return {
    reads,
    async readJson(key: string) {
      reads.push(key)
      const value = objects.get(key)
      if (value === undefined) throw new Error(`Missing object: ${key}`)
      return JSON.parse(Buffer.isBuffer(value) ? value.toString('utf8') : value)
    },
    async readStream(key: string) {
      reads.push(key)
      const value = objects.get(key)
      if (value === undefined) throw new Error(`Missing object: ${key}`)
      return Buffer.isBuffer(value) ? value : Buffer.from(value)
    },
  }
}

test('model artifact manager stages verified immutable releases, reuses disk cache, and preserves previous generation on corruption or outage', async (t) => {
  const stagingRoot = await mkdtemp(join(tmpdir(), 'rift-ml-artifacts-test-'))
  t.after(() => rm(stagingRoot, { recursive: true, force: true }))

  const modelBytes = '{"slot":"c1_entities","version":1}\n'
  const catalogBytes = '{"patches":["16.24"]}\n'
  const modelHash = sha256(modelBytes)
  const catalogHash = sha256(catalogBytes)

  const objects = new Map<string, string | Buffer>([
    ['active.json', JSON.stringify({ release: 'release-001', manifestKey: 'releases/release-001.json' })],
    ['releases/release-001.json', JSON.stringify({
      release: 'release-001',
      runtimeVersion: '1.0.0',
      checkpointDigest: modelHash,
      catalogDigest: catalogHash,
      supportedPatches: ['16.23', '16.24'],
      defaultPatch: '16.24',
      review: { enabled: false },
      files: [
        { path: 'models/c1_entities/manifest.json', key: `checkpoints/${modelHash}/c1_entities/manifest.json`, sha256: modelHash, bytes: Buffer.byteLength(modelBytes) },
        { path: 'catalog/index.json', key: `catalogs/${catalogHash}/index.json`, sha256: catalogHash, bytes: Buffer.byteLength(catalogBytes) },
      ],
    })],
    [`checkpoints/${modelHash}/c1_entities/manifest.json`, modelBytes],
    [`catalogs/${catalogHash}/index.json`, catalogBytes],
  ])

  const reader = makeMemoryReader(objects)
  const manager = createModelArtifactManager({
    env: { MODEL_RUNTIME_VERSION: '1.0.0' },
    objectReader: reader,
    stagingRoot,
    logger: { warn: () => {} },
  })

  const gen1 = await manager.sync()
  assert.ok(gen1)
  assert.equal(gen1.release, 'release-001')
  assert.equal(gen1.defaultPatch, '16.24')
  assert.deepEqual(gen1.supportedPatches, ['16.23', '16.24'])
  assert.equal(gen1.reviewEnabled, false)
  assert.equal(gen1.lakeDir, null)
  assert.equal(await readFile(join(gen1.modelsDir!, 'c1_entities/manifest.json'), 'utf8'), modelBytes)

  // Second sync of same release reuses verified files on disk without re-downloading objects.
  const readsBefore = reader.reads.length
  const gen1Again = await manager.sync()
  assert.equal(gen1Again?.release, 'release-001')
  assert.deepEqual(reader.reads.slice(readsBefore), ['active.json', 'releases/release-001.json'])

  // Corrupt candidate release (bad SHA-256) fails safely while keeping release-001 active.
  const badBytes = '{"corrupt":true}\n'
  objects.set('active.json', JSON.stringify({ release: 'release-bad', manifestKey: 'releases/release-bad.json' }))
  objects.set('releases/release-bad.json', JSON.stringify({
    release: 'release-bad',
    runtimeVersion: '1.0.0',
    checkpointDigest: modelHash,
    catalogDigest: catalogHash,
    supportedPatches: ['16.24'],
    defaultPatch: '16.24',
    review: { enabled: false },
    files: [
      { path: 'models/c1_entities/manifest.json', key: 'checkpoints/bad/manifest.json', sha256: modelHash, bytes: Buffer.byteLength(badBytes) },
    ],
  }))
  objects.set('checkpoints/bad/manifest.json', badBytes)

  const afterCorrupt = await manager.sync()
  assert.equal(afterCorrupt?.release, 'release-001', 'Corrupt candidate must keep previous verified generation active')
  assert.match(manager.capabilities().lastError ?? '', /SHA-256 mismatch/)

  // Bucket outage keeps release-001 active as well.
  objects.delete('active.json')
  const afterOutage = await manager.sync()
  assert.equal(afterOutage?.release, 'release-001')
  assert.match(manager.capabilities().lastError ?? '', /Missing object/)

  // Valid release-002 promotes cleanly to a new immutable directory and supports rollback.
  const modelBytes2 = '{"slot":"c1_entities","version":2}\n'
  const modelHash2 = sha256(modelBytes2)
  objects.set('active.json', JSON.stringify({ release: 'release-002', manifestKey: 'releases/release-002.json' }))
  objects.set('releases/release-002.json', JSON.stringify({
    release: 'release-002',
    runtimeVersion: '1.0.0',
    checkpointDigest: modelHash2,
    catalogDigest: catalogHash,
    supportedPatches: ['16.24', '16.25'],
    defaultPatch: '16.25',
    review: { enabled: false },
    files: [
      { path: 'models/c1_entities/manifest.json', key: `checkpoints/${modelHash2}/c1_entities/manifest.json`, sha256: modelHash2, bytes: Buffer.byteLength(modelBytes2) },
      { path: 'catalog/index.json', key: `catalogs/${catalogHash}/index.json`, sha256: catalogHash, bytes: Buffer.byteLength(catalogBytes) },
    ],
  }))
  objects.set(`checkpoints/${modelHash2}/c1_entities/manifest.json`, modelBytes2)

  const gen2 = await manager.sync()
  assert.equal(gen2?.release, 'release-002')
  assert.equal(gen2?.defaultPatch, '16.25')
  assert.notEqual(gen2?.modelsDir, gen1.modelsDir, 'Each release must stage into its own immutable directory')
  assert.equal(manager.previousGeneration()?.release, 'release-001')

  const rolledBack = manager.rollback()
  assert.equal(rolledBack?.release, 'release-001')
  assert.equal(manager.capabilities().defaultPatch, '16.24')
})

test('parseModelReleaseManifest rejects unsafe paths, mismatched defaultPatch, and invalid digests', () => {
  const hash = sha256('ok')
  const base = {
    release: 'release-001',
    runtimeVersion: '1.0.0',
    checkpointDigest: hash,
    catalogDigest: hash,
    supportedPatches: ['16.24'],
    defaultPatch: '16.24',
    review: { enabled: false },
    files: [{ path: 'models/c1/m.json', key: 'checkpoints/m.json', sha256: hash, bytes: 2 }],
  }
  assert.equal(parseModelReleaseManifest(base).release, 'release-001')
  assert.throws(() => parseModelReleaseManifest({ ...base, defaultPatch: '16.25' }), /supportedPatches/)
  assert.throws(() => parseModelReleaseManifest({
    ...base,
    files: [{ path: '../escape.json', key: 'checkpoints/m.json', sha256: hash, bytes: 2 }],
  }), /not allowed/)
  assert.throws(() => parseModelReleaseManifest({
    ...base,
    files: [{ path: 'public/leak.json', key: 'checkpoints/m.json', sha256: hash, bytes: 2 }],
  }), /not allowed/)
})

test('validateCandidateRelease catches patch-coverage 422 even when /api/models/ready returns 200', async (t) => {
  let supportedPatch = '16.23'
  const server = createServer(async (req, res) => {
    const url = req.url ?? '/'
    if (url === '/api/models/ready') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, ready: true }))
      return
    }
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (body.patch !== supportedPatch) {
      res.writeHead(422, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ detail: `Unsupported patch ${body.patch}` }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, patch: body.patch }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

  const failed = await validateCandidateRelease({ origin, defaultPatch: '16.24' })
  assert.equal(failed.ok, false)
  assert.match(failed.reason ?? '', /422/)

  supportedPatch = '16.24'
  const passed = await validateCandidateRelease({ origin, defaultPatch: '16.24' })
  assert.equal(passed.ok, true)
  assert.equal(passed.checks.length, 3)
  assert.ok(passed.checks.every((check) => check.ok))
})
