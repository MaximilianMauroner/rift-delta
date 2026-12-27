import { artifactReferences } from '../src/domains/rankings/internal/published/logicalReferences.mjs'
import { referencePublicDataDir, referencePublicDir } from '../scripts/reference-public-data.mjs'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, request, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import test from 'node:test'
import { canonicalJsonFor, canonicalPublicLogicalPath, createGenerationManifest, prepareSemanticArtifact } from '../scripts/public-artifact-storage.mjs'
import {
  createGenerationPublicationReceipt,
  publicationReceiptBytes,
  type PublicationObject,
  type PublicationObjectOutcome,
} from '../scripts/generation-publication.mjs'
import { createPublicRankingManifestLoader } from '../src/browser/rankings/published/manifestLoader.ts'
import { fetchPublicSnapshotShard } from '../src/browser/rankings/published/resolver.ts'
import { parsePublicRankingManifest } from '../src/domains/rankings/internal/published/schema.ts'

test('Railway server serves the live Leaguepedia tournament feed without configuration', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'lol-ranking-server-'))
  const distDir = join(tempDir, 'dist')
  const dataDir = join(tempDir, 'data')
  const tournamentDir = join(tempDir, 'tournament-data')
  await mkdir(distDir, { recursive: true })
  await mkdir(dataDir, { recursive: true })
  await mkdir(tournamentDir, { recursive: true })
  // The LoL Esports collector writes health on every run, also when it publishes no feed.json.
  await writeFile(join(tournamentDir, 'feed.json.health.json'), '{"checkedAt":"2020-01-01T00:00:00.000Z","complete":false,"warnings":["leftover"]}\n')
  const cargoRequests: string[] = []
  const cargo = createServer((request, response) => {
    cargoRequests.push(request.url ?? '')
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify([{
      MatchId: 'Fixture Cup_Round 1_1', OverviewPage: 'Fixture Cup', Team1: 'Alpha', Team2: 'Beta',
      Team1Score: 2, Team2Score: 0, Winner: 1, DateTimeUTC: '2026-10-01 12:00:00', HasTime: 1, BestOf: 3,
      Tab: 'Round 1', IsNullified: 0, TournamentName: 'Fixture Cup 2026', League: 'Fixture League', Region: 'International', Year: 2026,
    }]))
  })
  await new Promise<void>((resolve) => cargo.listen(0, '127.0.0.1', resolve))
  const server = await startRailwayServer(distDir, dataDir, {
    TOURNAMENT_PUBLIC_DATA_DIR: tournamentDir,
    LEAGUEPEDIA_CARGO_EXPORT_URL: `http://127.0.0.1:${(cargo.address() as AddressInfo).port}/export`,
  })
  try {
    const feed = await httpRequest(server.port, '/tournament-data/feed.json')
    assert.equal(feed.statusCode, 200)
    assert.equal(feed.headers['cache-control'], 'no-store')
    const body = JSON.parse(feed.body)
    assert.equal(body.source, 'leaguepedia-cargo')
    assert.equal(body.events[0].label, 'Fixture Cup 2026')
    assert.equal(body.events[0].series[0].status, 'completed')
    const health = await httpRequest(server.port, '/tournament-data/feed.json.health.json')
    assert.equal(health.statusCode, 200)
    assert.equal(JSON.parse(health.body).complete, true, 'Without a local feed.json, a leftover local health file is ignored')
    assert.equal(cargoRequests.length, 1, 'Cached feed and health share one source check')
    assert.equal((await httpRequest(server.port, '/tournament-data/forecasts/team-ids.json')).statusCode, 404)
  } finally {
    await server.close()
    await new Promise((resolve) => cargo.close(resolve))
    await rm(tempDir, { recursive: true, force: true })
  }
})

test('Railway server returns app shell only for known app routes', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'lol-ranking-server-'))
  const distDir = join(tempDir, 'dist')
  const dataDir = join(tempDir, 'data')
  const tournamentDir = join(tempDir, 'tournament-data')
  await mkdir(distDir, { recursive: true })
  await mkdir(dataDir, { recursive: true })
  await mkdir(tournamentDir, { recursive: true })
  await writeFile(join(distDir, 'index.html'), '<!doctype html><div id="root">app shell</div>\n')
  await writeFile(join(distDir, 'llms.txt'), '# rift-delta\n')
  await writeFile(join(tournamentDir, 'feed.json'), '{"source":"synthetic-test"}\n')

  const server = await startRailwayServer(distDir, dataDir, { TOURNAMENT_PUBLIC_DATA_DIR: tournamentDir })
  try {
    const live = await httpRequest(server.port, '/api/live')
    assert.equal(live.statusCode, 200)
    assert.equal(JSON.parse(live.body).ok, true)

    const notReady = await httpRequest(server.port, '/api/ready')
    assert.equal(notReady.statusCode, 503)
    await writeFile(join(dataDir, 'ranking-summary.json'), '{}\n')
    const ready = await httpRequest(server.port, '/api/ready')
    assert.equal(ready.statusCode, 200)
    assert.equal(JSON.parse(ready.body).data, 'local')

    const scheduler = await httpRequest(server.port, '/api/scheduler')
    assert.equal(scheduler.statusCode, 200)
    assert.equal(JSON.parse(scheduler.body).ok, false)

    const root = await httpRequest(server.port, '/')
    assert.equal(root.statusCode, 200)
    assert.equal(root.headers['cache-control'], 'no-store')
    assert.match(root.body, /app shell/)

    const teams = await httpRequest(server.port, '/pro/rankings')
    assert.equal(teams.statusCode, 200)
    assert.equal(teams.headers['cache-control'], 'no-store')
    assert.match(teams.body, /app shell/)

    const regions = await httpRequest(server.port, '/pro/regions')
    assert.equal(regions.statusCode, 200)
    assert.match(regions.body, /app shell/)

    const matches = await httpRequest(server.port, '/pro/matches')
    assert.equal(matches.statusCode, 200)
    assert.match(matches.body, /app shell/)

    const tournaments = await httpRequest(server.port, '/pro/tournaments')
    assert.equal(tournaments.statusCode, 200)
    assert.match(tournaments.body, /app shell/)

    await rm(dataDir, { recursive: true, force: true })
    await mkdir(dataDir)
    const tournamentFeed = await httpRequest(server.port, '/tournament-data/feed.json')
    assert.equal(tournamentFeed.statusCode, 200)
    assert.equal(tournamentFeed.headers['cache-control'], 'no-store')
    assert.deepEqual(JSON.parse(tournamentFeed.body), { source: 'synthetic-test' })
    assert.equal((await httpRequest(server.port, '/tournament-data/feed.json.health.json')).statusCode, 404, 'A local feed.json replaces the live health too')

    const llms = await httpRequest(server.port, '/llms.txt')
    assert.equal(llms.statusCode, 200)
    assert.match(llms.body, /^# rift-delta/m)

    const missing = await httpRequest(server.port, '/__definitely_missing_test_path_20260709', {
      headers: { accept: 'text/html' },
    })
    assert.equal(missing.statusCode, 404)
    assert.equal(missing.headers['x-robots-tag'], 'noindex')
    assert.match(missing.body, /<h1>Page not found<\/h1>/)
    assert.doesNotMatch(missing.body, /app shell/)

    const missingAsset = await httpRequest(server.port, '/missing.js')
    assert.equal(missingAsset.statusCode, 404)
    assert.equal(missingAsset.headers['x-robots-tag'], 'noindex')
    assert.doesNotMatch(missingAsset.body, /app shell/)
  } finally {
    await server.close()
    await rm(tempDir, { recursive: true, force: true })
  }
})

// The crawler selects a snapshot using the server's UTC year, even when the
// manifest has a different default. Keep the fixture and child on one season.
const seasonKey = '2026__All__All'
const crawlerClock = {
  NODE_OPTIONS: [process.env.NODE_OPTIONS, '--import=./tests/fixtures/crawler-clock.mjs'].filter(Boolean).join(' '),
}

test('Railway server prefers refreshed bucket data over its bundled snapshot', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'lol-ranking-server-'))
  const distDir = join(tempDir, 'dist')
  const dataDir = join(tempDir, 'data')
  await mkdir(distDir, { recursive: true })
  await mkdir(dataDir, { recursive: true })
  await writeFile(join(distDir, 'index.html'), '<!doctype html><div id="root"><!--homepage-prerender:start-->app shell<!--homepage-prerender:end--></div>\n')
  await writeFile(join(distDir, 'sitemap.xml'), '<urlset><url><lastmod>2020-01-01</lastmod></url></urlset>')
  await mkdir(join(dataDir, 'scopes'), { recursive: true })
  await writeFile(join(dataDir, 'ranking-summary.json'), JSON.stringify({
    source: 'bundled', generatedAt: '2026-07-10T12:00:00.000Z', model: { version: 'legacy-local-model', configHash: 'legacy-local-config' },
    defaultSnapshotKey: seasonKey, snapshotIndex: { [seasonKey]: { url: '/data/scopes/current.json' } },
  }))
  await writeCrawlerShard(join(dataDir, 'scopes/current.json'), 'Legacy Local Team')
  let generation = 'fresh'
  let malformedShard = false

  const bucket = createServer((request, response) => {
    const pathname = new URL(request.url ?? '/', 'http://localhost').pathname
    if (pathname === '/test-bucket/rankings/active-generation.json') {
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify({ generationId: generation }))
      return
    }
    if (pathname === `/test-bucket/rankings/generations/${generation}/data/ranking-summary.json`) {
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify({
        source: generation === 'fresh' ? 'bucket' : 'new bucket source',
        generatedAt: generation === 'fresh' ? '2026-07-11T12:00:00.000Z' : '2026-07-12T12:00:00.000Z',
        model: { version: 'legacy-bucket-model', configHash: 'legacy-bucket-config' },
        defaultSnapshotKey: seasonKey, snapshotIndex: { [seasonKey]: { url: '/data/scopes/current.json' } },
      }))
      return
    }
    if (pathname === `/test-bucket/rankings/generations/${generation}/data/scopes/current.json`) {
      response.setHeader('Content-Type', 'application/json')
      response.end(malformedShard ? '{"standings":' : JSON.stringify({ standings: [{ team: generation === 'fresh' ? 'Legacy Bucket Team' : 'Promoted Legacy Team', rank: 1, rating: 1700 }], regions: [] }))
      return
    }
    response.statusCode = 404
    response.end()
  })
  await new Promise<void>((resolve) => bucket.listen(0, '127.0.0.1', resolve))
  const bucketPort = (bucket.address() as AddressInfo).port

  const server = await startRailwayServer(distDir, dataDir, {
    ...crawlerClock,
    RANKING_BUCKET_NAME: 'test-bucket',
    RANKING_BUCKET_ENDPOINT: `http://127.0.0.1:${bucketPort}`,
    RANKING_BUCKET_ACCESS_KEY_ID: 'test',
    RANKING_BUCKET_SECRET_ACCESS_KEY: 'test',
    RANKING_BUCKET_FORCE_PATH_STYLE: 'true',
  })
  try {
    const response = await httpRequest(server.port, '/data/ranking-summary.json')
    assert.equal(response.statusCode, 200)
    assert.equal(JSON.parse(response.body).source, 'bucket')
    const html = (await httpRequest(server.port, '/')).body
    assert.match(html, /Legacy Bucket Team/)
    assert.match(html, /legacy-bucket-model/)
    assert.match(html, /Source: bucket/)
    assert.doesNotMatch(html, /bundled/)
    assert.match((await httpRequest(server.port, '/sitemap.xml')).body, /<lastmod>2026-07-11<\/lastmod>/)
    generation = 'promoted.snapshot-2'
    assert.match((await httpRequest(server.port, '/')).body, /Promoted Legacy Team/)
    assert.match((await httpRequest(server.port, '/sitemap.xml')).body, /<lastmod>2026-07-12<\/lastmod>/)
    malformedShard = true
    const fallback = (await httpRequest(server.port, '/')).body
    assert.match(fallback, /Legacy Local Team/)
    assert.match(fallback, /legacy-local-model/)
    assert.match(fallback, /Source: bundled/)
    assert.doesNotMatch(fallback, /Promoted Legacy Team|legacy-bucket-model|new bucket source/)
    assert.match((await httpRequest(server.port, '/sitemap.xml')).body, /<lastmod>2026-07-10<\/lastmod>/)
  } finally {
    await server.close()
    await new Promise<void>((resolve, reject) => bucket.close((error) => error ? reject(error) : resolve()))
    await rm(tempDir, { recursive: true, force: true })
  }
})

test('scheduler status shares one bucket read between requests and retries after a failed read', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'lol-ranking-server-'))
  let reads = 0
  let failing = true
  const bucket = createServer((request, response) => {
    if (!request.url?.includes('refresh-trigger-state.json')) { response.statusCode = 404; response.end(); return }
    reads += 1
    if (failing) { response.statusCode = 403; response.end(); return }
    setTimeout(() => response.end(JSON.stringify({ pending: {}, checkedAt: '2026-01-01T00:00:00.000Z' })), 50)
  })
  await new Promise<void>((resolve) => bucket.listen(0, '127.0.0.1', resolve))
  const server = await startRailwayServer(tempDir, tempDir, {
    RANKING_BUCKET_NAME: 'test-bucket',
    RANKING_BUCKET_ENDPOINT: `http://127.0.0.1:${(bucket.address() as AddressInfo).port}`,
    RANKING_BUCKET_ACCESS_KEY_ID: 'test', RANKING_BUCKET_SECRET_ACCESS_KEY: 'test', RANKING_BUCKET_FORCE_PATH_STYLE: 'true',
  })
  try {
    assert.equal((await httpRequest(server.port, '/api/scheduler')).statusCode, 500)
    failing = false
    reads = 0
    const together = await Promise.all(Array.from({ length: 10 }, () => httpRequest(server.port, '/api/scheduler')))
    const later = await httpRequest(server.port, '/api/scheduler')
    for (const result of [...together, later]) {
      assert.equal(result.statusCode, 200)
      assert.equal(JSON.parse(result.body).checkedAt, '2026-01-01T00:00:00.000Z')
    }
    assert.equal(reads, 1)
  } finally {
    await server.close()
    bucket.closeAllConnections()
    await new Promise((resolve) => bucket.close(resolve))
    await rm(tempDir, { recursive: true, force: true })
  }
})

test('Railway HEAD releases a bucket response that stalls after headers', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'lol-ranking-server-head-'))
  const distDir = join(tempDir, 'dist')
  const dataDir = join(tempDir, 'data')
  await mkdir(distDir, { recursive: true })
  await mkdir(dataDir, { recursive: true })
  let releaseBody: (() => void) | undefined
  const bodyReleased = new Promise<void>((resolve) => { releaseBody = resolve })
  let objectReads = 0
  const bucket = createServer((request, response) => {
    if (request.url?.split('?')[0] === '/test-bucket/rankings/data/scopes/head.json') {
      objectReads += 1
      response.writeHead(200, { 'content-type': 'application/json', 'content-length': '1000', etag: '"head-fixture"' })
      response.write('{"standings":')
      response.on('close', () => releaseBody?.())
      if (request.method === 'HEAD') response.end()
      return
    }
    response.writeHead(404)
    response.end()
  })
  await new Promise<void>((resolve) => bucket.listen(0, '127.0.0.1', resolve))
  const server = await startRailwayServer(distDir, dataDir, {
    RANKING_BUCKET_NAME: 'test-bucket',
    RANKING_BUCKET_ENDPOINT: `http://127.0.0.1:${(bucket.address() as AddressInfo).port}`,
    RANKING_BUCKET_ACCESS_KEY_ID: 'test',
    RANKING_BUCKET_SECRET_ACCESS_KEY: 'test',
    RANKING_BUCKET_FORCE_PATH_STYLE: 'true',
  })
  let guard: ReturnType<typeof setTimeout> | undefined
  try {
    const response = await httpRequest(server.port, '/data/scopes/head.json', { method: 'HEAD' })
    assert.equal(response.statusCode, 200)
    assert.equal(response.headers['content-length'], '1000')
    assert.equal(response.headers.etag, '"head-fixture"')
    assert.equal(response.body, '')
    assert.equal(objectReads, 1)
    const released = await Promise.race([
      bodyReleased.then(() => true),
      new Promise<boolean>((resolve) => { guard = setTimeout(() => resolve(false), 1_000) }),
    ])
    assert.equal(released, true, 'HEAD must release the bucket body without waiting for its payload')
  } finally {
    clearTimeout(guard)
    await server.close()
    bucket.closeAllConnections()
    await new Promise<void>((resolve, reject) => bucket.close((error) => error ? reject(error) : resolve()))
    await rm(tempDir, { recursive: true, force: true })
  }
})

test('Railway server reuses its verified root cache and invalidates it when the active ETag changes', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'lol-ranking-server-cache-'))
  const distDir = join(tempDir, 'dist')
  const dataDir = join(tempDir, 'data')
  await mkdir(distDir, { recursive: true })
  await mkdir(dataDir, { recursive: true })
  await writeFile(join(distDir, 'index.html'), '<!doctype html><div id="root">app shell</div>\n')

  const generationId = 'server-root-cache'
  const rootManifest = {
    artifactKind: 'public-ranking-manifest',
    schemaVersion: 23,
    generatedAt: '2026-07-23T00:00:00.000Z',
    source: 'production-shaped-server-test',
    sources: [{ name: 'fixture' }],
    dataMode: 'scheduled-public-data',
    model: { version: 'model-v1', configHash: 'config-v1' },
    artifactMeta: { runId: generationId },
    coverage: { sourceProviders: ['fixture'] },
  }
  const preparedRoot = prepareSemanticArtifact(rootManifest)
  const manifest = createGenerationManifest({
    generationId,
    rootManifest,
    entries: [{
      logicalPath: '/data/ranking-summary.json',
      digest: preparedRoot.digest,
      bytes: preparedRoot.bytes,
    }],
  })
  const manifestBody = Buffer.from(canonicalJsonFor(manifest))
  const manifestDigest = createHash('sha256').update(manifestBody).digest('hex')
  const manifestEtag = '"manifest-etag"'
  const rawDigest = 'b'.repeat(64)
  const uploaded: PublicationObjectOutcome = 'uploaded'
  const publicationObjects: PublicationObject[] = [
    {
      key: `rankings/generations/${generationId}/manifest.json`,
      digest: manifestDigest,
      bytes: manifestBody.byteLength,
      outcome: uploaded,
    },
    {
      key: `rankings/objects/sha256/${preparedRoot.digest}`,
      digest: preparedRoot.digest,
      bytes: preparedRoot.compressedBytes,
      outcome: uploaded,
    },
    {
      key: `rankings/raw/objects/sha256/${rawDigest}`,
      digest: rawDigest,
      bytes: 123,
      outcome: uploaded,
    },
  ]
  const receipt = createGenerationPublicationReceipt({
    generationId,
    preparedAt: '2026-07-23T00:00:00.000Z',
    prefix: 'rankings',
    fencingToken: 1,
    leaseOwner: 'server-cache-fixture',
    promotionEtag: '"promotion-etag"',
    provenance: {
      modelVersion: rootManifest.model.version,
      modelConfigHash: rootManifest.model.configHash,
      source: rootManifest.source,
      dataMode: rootManifest.dataMode,
      sourceProviders: rootManifest.coverage.sourceProviders,
    },
    authorities: {
      publicManifest: {
        key: `rankings/generations/${generationId}/manifest.json`,
        digest: manifestDigest,
        bytes: manifestBody.byteLength,
      },
      rawReceipt: {
        key: `rankings/raw/objects/sha256/${rawDigest}`,
        digest: rawDigest,
        bytes: 123,
      },
    },
    objects: publicationObjects,
  })
  const preparedReceipt = publicationReceiptBytes(receipt)
  const receiptEtag = '"receipt-etag"'
  const activeBody = Buffer.from(JSON.stringify({
    schemaVersion: 2,
    generationId,
    fencingToken: 1,
    promotedAt: '2026-07-23T00:00:00.000Z',
    manifestKey: `rankings/generations/${generationId}/manifest.json`,
    publicManifestSchemaVersion: 2,
    storageMode: 'content-addressed-gzip-v1',
    manifestDigest,
    manifestBytes: manifestBody.byteLength,
    manifestEtag,
    rawReceiptKey: `rankings/raw/objects/sha256/${rawDigest}`,
    rawReceiptDigest: rawDigest,
    rawReceiptBytes: 100,
    rawReceiptCompressedBytes: 123,
    sourceReceiptDigest: 'c'.repeat(64),
    rawIdentityDigest: 'd'.repeat(64),
    publicationSchemaVersion: 1,
    publicationReceiptKey: `rankings/generations/${generationId}/publish.json`,
    publicationReceiptDigest: preparedReceipt.digest,
    publicationReceiptBytes: preparedReceipt.bytes,
    publicationReceiptEtag: receiptEtag,
  }))
  let activeEtag = '"active-etag-1"'
  const bucketReads: string[] = []
  const bucket = createServer((request, response) => {
    const pathname = new URL(request.url ?? '/', 'http://localhost').pathname
    bucketReads.push(pathname)
    const sendObject = (
      body: Buffer,
      {
        etag,
        contentType = 'application/json; charset=utf-8',
        contentEncoding,
        metadata = {},
      }: {
        etag: string
        contentType?: string
        contentEncoding?: string
        metadata?: Record<string, string>
      },
    ) => {
      response.setHeader('ETag', etag)
      response.setHeader('Content-Type', contentType)
      response.setHeader('Content-Length', String(body.byteLength))
      if (contentEncoding) response.setHeader('Content-Encoding', contentEncoding)
      for (const [key, value] of Object.entries(metadata)) response.setHeader(`x-amz-meta-${key}`, value)
      response.end(body)
    }
    if (pathname === '/test-bucket/rankings/active-generation.json') {
      sendObject(activeBody, { etag: activeEtag })
    } else if (pathname === `/test-bucket/rankings/generations/${generationId}/publish.json`) {
      sendObject(preparedReceipt.body, {
        etag: receiptEtag,
        metadata: { sha256: preparedReceipt.digest, 'semantic-bytes': String(preparedReceipt.bytes) },
      })
    } else if (pathname === `/test-bucket/rankings/generations/${generationId}/manifest.json`) {
      sendObject(manifestBody, {
        etag: manifestEtag,
        metadata: { sha256: manifestDigest, 'semantic-bytes': String(manifestBody.byteLength) },
      })
    } else if (pathname === `/test-bucket/rankings/objects/sha256/${preparedRoot.digest}`) {
      sendObject(preparedRoot.compressed, {
        etag: '"root-etag"',
        contentEncoding: 'gzip',
        metadata: {
          sha256: preparedRoot.digest,
          'semantic-bytes': String(preparedRoot.bytes),
          encoding: 'gzip',
        },
      })
    } else {
      response.statusCode = 404
      response.end()
    }
  })
  await new Promise<void>((resolve) => bucket.listen(0, '127.0.0.1', resolve))
  const bucketPort = (bucket.address() as AddressInfo).port
  const server = await startRailwayServer(distDir, dataDir, {
    RANKING_BUCKET_NAME: 'test-bucket',
    RANKING_BUCKET_ENDPOINT: `http://127.0.0.1:${bucketPort}`,
    RANKING_BUCKET_ACCESS_KEY_ID: 'test',
    RANKING_BUCKET_SECRET_ACCESS_KEY: 'test',
    RANKING_BUCKET_FORCE_PATH_STYLE: 'true',
  })
  try {
    // The native server reads the receipt and manifest at the same time, so either may arrive first.
    const inExpectedOrder = (reads: string[]) => [...reads.slice(0, 1), ...reads.slice(1, 3).sort().reverse(), ...reads.slice(3)]
    const expectedInitialReads = [
      '/test-bucket/rankings/active-generation.json',
      `/test-bucket/rankings/generations/${generationId}/publish.json`,
      `/test-bucket/rankings/generations/${generationId}/manifest.json`,
      `/test-bucket/rankings/objects/sha256/${preparedRoot.digest}`,
    ]
    const first = await httpRequest(server.port, '/data/ranking-summary.json')
    assert.equal(first.statusCode, 200)
    assert.deepEqual(inExpectedOrder(bucketReads), expectedInitialReads)

    const second = await httpRequest(server.port, '/data/ranking-summary.json')
    assert.equal(second.statusCode, 200)
    assert.deepEqual(bucketReads.slice(4), ['/test-bucket/rankings/active-generation.json'])

    activeEtag = '"active-etag-2"'
    const third = await httpRequest(server.port, '/data/ranking-summary.json')
    assert.equal(third.statusCode, 200)
    assert.deepEqual(inExpectedOrder(bucketReads.slice(5)), expectedInitialReads)
  } finally {
    await server.close()
    await new Promise<void>((resolve, reject) => bucket.close((error) => error ? reject(error) : resolve()))
    await rm(tempDir, { recursive: true, force: true })
  }
})

test('Railway server serves versioned data from the requested bucket generation', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'lol-ranking-server-'))
  const distDir = join(tempDir, 'dist')
  const dataDir = join(tempDir, 'data')
  await mkdir(distDir, { recursive: true })
  await mkdir(join(dataDir, 'history', 'tournament-moves'), { recursive: true })
  await writeFile(join(distDir, 'index.html'), '<!doctype html><div id="root">app shell</div>\n')
  await writeFile(join(dataDir, 'history', 'tournament-moves', 'index.json'), JSON.stringify({ source: 'bundled' }))

  const bucket = createServer((request, response) => {
    const pathname = new URL(request.url ?? '/', 'http://localhost').pathname
    if (pathname === '/test-bucket/rankings/active-generation.json') {
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify({ generationId: 'fresh' }))
      return
    }
    if (pathname === '/test-bucket/rankings/generations/fresh/data/history/tournament-moves/index.json') {
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify({ source: 'fresh' }))
      return
    }
    if (pathname === '/test-bucket/rankings/generations/stale/data/history/tournament-moves/index.json') {
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify({ source: 'stale' }))
      return
    }
    response.statusCode = 404
    response.end()
  })
  await new Promise<void>((resolve) => bucket.listen(0, '127.0.0.1', resolve))
  const bucketPort = (bucket.address() as AddressInfo).port

  const server = await startRailwayServer(distDir, dataDir, {
    RANKING_BUCKET_NAME: 'test-bucket',
    RANKING_BUCKET_ENDPOINT: `http://127.0.0.1:${bucketPort}`,
    RANKING_BUCKET_ACCESS_KEY_ID: 'test',
    RANKING_BUCKET_SECRET_ACCESS_KEY: 'test',
    RANKING_BUCKET_FORCE_PATH_STYLE: 'true',
  })
  try {
    const active = await httpRequest(server.port, '/data/history/tournament-moves/index.json')
    assert.equal(active.statusCode, 200)
    assert.equal(JSON.parse(active.body).source, 'fresh')

    const stale = await httpRequest(server.port, '/data/history/tournament-moves/index.json?v=stale')
    assert.equal(stale.statusCode, 200)
    assert.equal(JSON.parse(stale.body).source, 'stale')

    const missing = await httpRequest(server.port, '/data/history/tournament-moves/index.json?v=missing')
    assert.equal(missing.statusCode, 404)
    assert.doesNotMatch(missing.body, /bundled/)
  } finally {
    await server.close()
    await new Promise<void>((resolve, reject) => bucket.close((error) => error ? reject(error) : resolve()))
    await rm(tempDir, { recursive: true, force: true })
  }
})

test('Railway server and production reader support identity and gzip delivery of gzip-stored artifacts', async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), 'lol-ranking-server-content-'))
  const distDir = join(tempDir, 'dist')
  const dataDir = join(tempDir, 'data')
  await mkdir(distDir, { recursive: true })
  await mkdir(dataDir, { recursive: true })
  await writeFile(join(distDir, 'index.html'), '<!doctype html><div id="root">app shell</div>\n')
  const fixture = await contentAddressedReaderFixture()
  const bucket = createServer((request, response) => {
    const pathname = new URL(request.url ?? '/', 'http://localhost').pathname
    if (pathname === '/test-bucket/rankings/active-generation.json') {
      response.setHeader('Content-Type', 'application/json')
      response.setHeader('ETag', fixture.activeEtag)
      response.end(fixture.activeBody)
      return
    }
    if (pathname === `/test-bucket/rankings/generations/${fixture.generationId}/publish.json`) {
      response.setHeader('Content-Type', 'application/json; charset=utf-8')
      response.setHeader('Content-Length', String(fixture.receipt.body.byteLength))
      response.setHeader('ETag', fixture.receiptEtag)
      response.setHeader('x-amz-meta-sha256', fixture.receipt.digest)
      response.setHeader('x-amz-meta-semantic-bytes', String(fixture.receipt.bytes))
      response.end(fixture.receipt.body)
      return
    }
    if (pathname === `/test-bucket/rankings/generations/${fixture.generationId}/manifest.json`) {
      response.setHeader('Content-Type', 'application/json; charset=utf-8')
      response.setHeader('Content-Length', String(fixture.manifestBody.byteLength))
      response.setHeader('ETag', fixture.manifestEtag)
      response.setHeader('x-amz-meta-sha256', fixture.manifestDigest)
      response.setHeader('x-amz-meta-semantic-bytes', String(fixture.manifestBody.byteLength))
      response.end(fixture.manifestBody)
      return
    }
    const stored = fixture.objects.get(pathname)
    if (stored) {
      response.setHeader('Content-Type', 'application/json; charset=utf-8')
      response.setHeader('Content-Encoding', 'gzip')
      response.setHeader('Content-Length', String(stored.compressed.byteLength))
      response.setHeader('x-amz-meta-sha256', stored.digest)
      response.setHeader('x-amz-meta-semantic-bytes', String(stored.bytes))
      response.setHeader('x-amz-meta-encoding', 'gzip')
      response.end(stored.compressed)
      return
    }
    response.statusCode = 404
    response.end()
  })
  await new Promise<void>((resolve) => bucket.listen(0, '127.0.0.1', resolve))
  const bucketPort = (bucket.address() as AddressInfo).port
  try {
    for (const acceptGzip of [false, true]) {
      await t.test(acceptGzip ? 'passes stored gzip through' : 'delivers decoded identity', async () => {
        const server = await startRailwayServer(distDir, dataDir, {
          RANKING_BUCKET_NAME: 'test-bucket',
          RANKING_BUCKET_ENDPOINT: `http://127.0.0.1:${bucketPort}`,
          RANKING_BUCKET_ACCESS_KEY_ID: 'test',
          RANKING_BUCKET_SECRET_ACCESS_KEY: 'test',
          RANKING_BUCKET_FORCE_PATH_STYLE: 'true',
        })
        try {
          const objectResponseEncodings: Array<string | null> = []
          const baseUrl = `http://127.0.0.1:${server.port}`
          const fetcher: typeof fetch = async (input, init) => {
            const headers = new Headers(init?.headers)
            headers.set('accept-encoding', acceptGzip ? 'gzip' : 'identity')
            const response = await fetch(new URL(String(input), baseUrl), { ...init, headers })
            if (new URL(response.url).pathname.startsWith('/data/objects/sha256/')) {
              objectResponseEncodings.push(response.headers.get('content-encoding'))
              assert.equal(response.headers.get('cache-control'), 'public, max-age=31536000, immutable')
            }
            return response
          }
          const manifest = await createPublicRankingManifestLoader(`${baseUrl}/data/ranking-summary.json`, fetcher)()
          const expected = manifest.snapshotIndex[fixture.snapshotKey]
          const shard = await fetchPublicSnapshotShard(expected.url, fixture.snapshotKey, expected, manifest, { fetcher })

          assert.equal(shard.matchCount, fixture.expectedMatchCount)
          const identityEncoding = process.env.RANKING_NATIVE_SERVER_TESTS === 'true' ? 'identity' : null
          assert.deepEqual(objectResponseEncodings, acceptGzip ? ['gzip', 'gzip'] : [identityEncoding, identityEncoding])

          const invalidObject = await httpRequest(server.port, '/data/objects/sha256/not-a-digest')
          assert.equal(invalidObject.statusCode, 404)
          assert.notEqual(invalidObject.headers['cache-control'], 'public, max-age=31536000, immutable')
        } finally {
          await server.close()
        }
      })
    }
  } finally {
    await new Promise<void>((resolve, reject) => bucket.close((error) => error ? reject(error) : resolve()))
    await rm(tempDir, { recursive: true, force: true })
  }
})

test('Railway server hybrid delivery redirects only eligible immutable objects and preserves proxy recovery', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'lol-ranking-server-presigned-'))
  const distDir = join(tempDir, 'dist')
  const dataDir = join(tempDir, 'data')
  await mkdir(distDir, { recursive: true })
  await mkdir(dataDir, { recursive: true })
  await writeFile(join(distDir, 'index.html'), '<!doctype html><div id="root">app shell</div>\n')
  await writeFile(join(dataDir, 'ranking-summary.json'), JSON.stringify({ source: 'bundled' }))
  const storedBodies = [
    { source: 'large', semantic: Buffer.from(JSON.stringify({ source: 'large' })) },
    { source: 'small', semantic: Buffer.from(JSON.stringify({ source: 'small' })) },
    { source: 'head-fallback', semantic: Buffer.from(JSON.stringify({ source: 'head-fallback' })) },
  ].map((entry) => ({
    ...entry,
    digest: createHash('sha256').update(entry.semantic).digest('hex'),
    compressed: gzipSync(entry.semantic),
  }))
  const [large, small, failing] = storedBodies
  const largeDigest = large.digest
  const smallDigest = small.digest
  const failingDigest = failing.digest
  const bodies = new Map(storedBodies.map((entry) => [entry.digest, entry]))
  const bucketCalls: Array<{ method: string; pathname: string }> = []
  const bucket = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost')
    const match = /^\/test-bucket\/rankings\/objects\/sha256\/([a-f0-9]{64})$/.exec(url.pathname)
    bucketCalls.push({ method: request.method ?? 'GET', pathname: url.pathname })
    if (!match) {
      response.statusCode = 404
      response.end()
      return
    }
    const objectDigest = match[1]
    const stored = bodies.get(objectDigest)
    if (!stored) {
      response.statusCode = 404
      response.end()
      return
    }
    if (request.method === 'HEAD' && objectDigest === failingDigest) {
      response.statusCode = 500
      response.end()
      return
    }
    response.setHeader('Content-Type', 'application/json; charset=utf-8')
    response.setHeader('Content-Encoding', 'gzip')
    response.setHeader('Cache-Control', 'public, max-age=31536000, immutable')
    response.setHeader('ETag', `"${objectDigest.slice(0, 8)}"`)
    response.setHeader('Access-Control-Allow-Origin', '*')
    response.setHeader('Access-Control-Expose-Headers', 'Content-Encoding, ETag, Cache-Control')
    response.setHeader('x-amz-meta-sha256', objectDigest)
    response.setHeader('x-amz-meta-semantic-bytes', String(stored.semantic.byteLength))
    response.setHeader('x-amz-meta-encoding', 'gzip')
    response.setHeader('Content-Length', request.method === 'HEAD'
      ? String(objectDigest === smallDigest ? 100 : 70_000)
      : String(stored.compressed.byteLength))
    response.end(request.method === 'HEAD' ? undefined : stored.compressed)
  })
  await new Promise<void>((resolve) => bucket.listen(0, '127.0.0.1', resolve))
  const bucketPort = (bucket.address() as AddressInfo).port
  const server = await startRailwayServer(distDir, dataDir, {
    RANKING_BUCKET_NAME: 'test-bucket',
    RANKING_BUCKET_ENDPOINT: `http://127.0.0.1:${bucketPort}`,
    RANKING_BUCKET_ACCESS_KEY_ID: 'test',
    RANKING_BUCKET_SECRET_ACCESS_KEY: 'test',
    RANKING_BUCKET_FORCE_PATH_STYLE: 'true',
    RANKING_PRESIGNED_DELIVERY_THRESHOLD_BYTES: '65536',
  })

  try {
    const largePath = `/data/objects/sha256/${largeDigest}`
    const getRedirect = await httpRequest(server.port, largePath)
    assert.equal(getRedirect.statusCode, 307)
    assert.equal(getRedirect.headers['cache-control'], 'private, no-store')
    assert.equal(getRedirect.body, '')
    const getLocation = String(getRedirect.headers.location)
    assert.equal(new URL(getLocation).searchParams.get('X-Amz-Expires'), '3600')
    assert.deepEqual(bucketCalls.map((call) => call.method), ['HEAD'])

    const headRedirect = await httpRequest(server.port, largePath, { method: 'HEAD' })
    assert.equal(headRedirect.statusCode, 307)
    assert.equal(headRedirect.body, '')
    const headLocation = String(headRedirect.headers.location)
    assert.equal(new URL(headLocation).searchParams.get('X-Amz-Expires'), '3600')
    assert.notEqual(new URL(headLocation).searchParams.get('X-Amz-Signature'), new URL(getLocation).searchParams.get('X-Amz-Signature'))
    assert.deepEqual(bucketCalls.map((call) => call.method), ['HEAD'], 'GET and HEAD reuse immutable metadata')

    const callsBeforeCanonicalQuery = bucketCalls.length
    const queryRedirect = await httpRequest(server.port, `${largePath}?v=generation-test&source=browser`)
    assert.equal(queryRedirect.statusCode, 307)
    assert.equal(bucketCalls.length, callsBeforeCanonicalQuery, 'cached metadata needs no additional bucket call')

    const direct = await fetch(getLocation)
    assert.equal(direct.status, 200)
    assert.equal(direct.headers.get('content-encoding'), 'gzip')
    assert.equal(direct.headers.get('etag'), `"${largeDigest.slice(0, 8)}"`)
    assert.equal(direct.headers.get('cache-control'), 'public, max-age=31536000, immutable')
    assert.equal(direct.headers.get('access-control-allow-origin'), '*')

    const callsBeforeProxy = bucketCalls.length
    const proxy = await httpRequest(server.port, `${largePath}?delivery=proxy`)
    assert.equal(proxy.statusCode, 200)
    assert.deepEqual(JSON.parse(proxy.body), { source: 'large' })
    assert.deepEqual(bucketCalls.slice(callsBeforeProxy).map((call) => call.method), ['GET'])
    assert.equal(proxy.headers['content-type'], 'application/json; charset=utf-8')
    assert.equal(proxy.headers['cache-control'], 'public, max-age=31536000, immutable')
    assert.equal(proxy.headers.etag, `"${largeDigest.slice(0, 8)}"`)

    const callsBeforeProxyHead = bucketCalls.length
    const proxyHead = await httpRequest(server.port, `${largePath}?delivery=proxy`, {
      method: 'HEAD',
      headers: { 'accept-encoding': 'gzip' },
    })
    assert.equal(proxyHead.statusCode, 200)
    assert.equal(proxyHead.body, '')
    assert.equal(proxyHead.headers['content-length'], '70000')
    assert.equal(proxyHead.headers['content-encoding'], 'gzip')
    assert.equal(proxyHead.headers['content-type'], 'application/json; charset=utf-8')
    assert.equal(proxyHead.headers['cache-control'], 'public, max-age=31536000, immutable')
    assert.equal(proxyHead.headers.etag, `"${largeDigest.slice(0, 8)}"`)
    assert.equal(bucketCalls.length, callsBeforeProxyHead, 'cached metadata needs no additional bucket call')

    const callsBeforeSmall = bucketCalls.length
    const small = await httpRequest(server.port, `/data/objects/sha256/${smallDigest}`)
    assert.equal(small.statusCode, 200)
    assert.deepEqual(JSON.parse(small.body), { source: 'small' })
    assert.deepEqual(bucketCalls.slice(callsBeforeSmall).map((call) => call.method), ['HEAD', 'GET'])

    const callsBeforeSmallHead = bucketCalls.length
    const smallHead = await httpRequest(server.port, `/data/objects/sha256/${smallDigest}`, {
      method: 'HEAD',
      headers: { 'accept-encoding': 'gzip' },
    })
    assert.equal(smallHead.statusCode, 200)
    assert.equal(smallHead.body, '')
    assert.equal(smallHead.headers['content-length'], '100')
    assert.equal(smallHead.headers['content-encoding'], 'gzip')
    assert.equal(bucketCalls.length, callsBeforeSmallHead, 'cached metadata needs no additional bucket call')

    const repeated = await httpRequest(server.port, `/data/objects/sha256/${smallDigest}`)
    assert.equal(repeated.statusCode, 200)
    assert.equal(repeated.body, small.body)
    const conditional = await httpRequest(server.port, `/data/objects/sha256/${smallDigest}`, {
      headers: { 'if-none-match': String(small.headers.etag) },
    })
    assert.equal(conditional.statusCode, 304)
    assert.equal(conditional.body, '')
    assert.equal(bucketCalls.length, callsBeforeSmallHead, 'warm GET and 304 reuse verified bytes and metadata')

    const callsBeforeFailure = bucketCalls.length
    const headFailure = await httpRequest(server.port, `/data/objects/sha256/${failingDigest}`)
    assert.equal(headFailure.statusCode, 200)
    assert.deepEqual(JSON.parse(headFailure.body), { source: 'head-fallback' })
    assert.equal(bucketCalls.slice(callsBeforeFailure).some((call) => call.method === 'HEAD'), true)
    assert.equal(bucketCalls.slice(callsBeforeFailure).at(-1)?.method, 'GET')

    const callsBeforeHeadFailure = bucketCalls.length
    const failedHead = await httpRequest(server.port, `/data/objects/sha256/${failingDigest}`, { method: 'HEAD' })
    assert.equal(failedHead.statusCode, 404)
    assert.equal(failedHead.body, '')
    assert.equal(bucketCalls.slice(callsBeforeHeadFailure).some((call) => call.method === 'GET'), false)

    const callsBeforeInvalid = bucketCalls.length
    const invalid = await httpRequest(server.port, `/data/objects/sha256/${'A'.repeat(64)}`)
    assert.equal(invalid.statusCode, 404)
    assert.equal(bucketCalls.length, callsBeforeInvalid)

    for (const invalidPath of [
      `/data/%2e%2e/data/objects/sha256/${largeDigest}`,
      `/data/objects/sha256/%61${largeDigest.slice(2)}`,
      `/data/%6fbjects/sha256/${largeDigest}`,
      `/data//objects/sha256/${largeDigest}`,
      `/data/objects/sha256/${largeDigest.toUpperCase()}`,
      `/data/objects/sha256/${largeDigest}.json`,
    ]) {
      const callsBeforeMalformed = bucketCalls.length
      const malformed = await httpRequest(server.port, invalidPath)
      assert.notEqual(malformed.statusCode, 307)
      assert.equal(bucketCalls.slice(callsBeforeMalformed).some((call) => call.method === 'HEAD'), false)
      if (invalidPath.includes('%')) assert.equal(bucketCalls.length, callsBeforeMalformed)
    }

    const summary = await httpRequest(server.port, '/data/ranking-summary.json')
    assert.equal(summary.statusCode, 200)
    assert.deepEqual(JSON.parse(summary.body), { source: 'bundled' })
    assert.equal(bucketCalls.at(-1)?.method, 'GET')

  } finally {
    await server.close()
    await new Promise<void>((resolve, reject) => bucket.close((error) => error ? reject(error) : resolve()))
    await rm(tempDir, { recursive: true, force: true })
  }
})

test('Railway server injects the latest current-season crawler snapshot on each request', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'lol-ranking-server-'))
  const distDir = join(tempDir, 'dist')
  const dataDir = join(tempDir, 'data')
  const scopeDir = join(dataDir, 'scopes')
  const shardPath = join(scopeDir, 'current.json')
  await mkdir(distDir, { recursive: true })
  await mkdir(scopeDir, { recursive: true })
  await writeFile(
    join(distDir, 'index.html'),
    '<!doctype html><div id="root"><!--homepage-prerender:start--><p>build snapshot</p><!--homepage-prerender:end--></div>\n',
  )
  await writeFile(join(distDir, 'sitemap.xml'), '<urlset><url><lastmod>2020-01-01</lastmod></url></urlset>')
  await writeFile(join(dataDir, 'ranking-summary.json'), JSON.stringify({
    generatedAt: '2026-07-10T12:00:00.000Z',
    defaultSnapshotKey: 'All__All__All',
    snapshotIndex: {
      All__All__All: { url: '/data/scopes/all.json' },
      [seasonKey]: { url: '/data/scopes/current.json' },
    },
    model: { version: 'test-model', configHash: 'test-config' },
    coverage: { matchCount: 10 },
    source: 'Test source',
  }))
  await writeCrawlerShard(shardPath, 'Fresh Team')

  const server = await startRailwayServer(distDir, dataDir, crawlerClock)
  try {
    const first = await httpRequest(server.port, '/')
    assert.equal(first.statusCode, 200)
    assert.match(first.body, new RegExp(`data-snapshot-key="${seasonKey}"`))
    assert.match(first.body, /Fresh Team/)

    const sitemap = await httpRequest(server.port, '/sitemap.xml')
    assert.match(sitemap.body, /<lastmod>2026-07-10<\/lastmod>/)

    await writeCrawlerShard(shardPath, 'Refreshed Team')
    const second = await httpRequest(server.port, '/')
    assert.match(second.body, /Refreshed Team/)
    assert.doesNotMatch(second.body, /Fresh Team/)
  } finally {
    await server.close()
    await rm(tempDir, { recursive: true, force: true })
  }
})

type TestServer = {
  port: number
  close: () => Promise<void>
  output: () => string
}

test('crawler HTML and sitemap follow one verified bucket generation and fall back as a pair', async (context) => {
  const tempDir = await mkdtemp(join(tmpdir(), 'crawler-bucket-authority-'))
  const distDir = join(tempDir, 'dist')
  const dataDir = join(tempDir, 'data')
  const local = crawlerGenerationFixture('G1', 'Local Team', '2026-07-10T12:00:00.000Z')
  const g2 = crawlerGenerationFixture('G2', 'Bucket Team Two', '2026-07-11T12:00:00.000Z')
  const g3 = crawlerGenerationFixture('G3', 'Bucket Team Three', '2026-07-12T12:00:00.000Z')
  await mkdir(distDir, { recursive: true })
  await mkdir(join(dataDir, 'scopes'), { recursive: true })
  await writeFile(join(distDir, 'index.html'), '<div id="root"><!--homepage-prerender:start-->old build<!--homepage-prerender:end--></div>')
  await writeFile(join(distDir, 'sitemap.xml'), '<urlset><url><lastmod>2020-01-01</lastmod></url></urlset>')
  await writeFile(join(dataDir, 'ranking-summary.json'), JSON.stringify(local.root))
  await writeFile(join(dataDir, 'scopes/current.json'), JSON.stringify(local.shard))
  let active = g2
  let promoteAfterRoot = false
  const assets = new Map([...g2.assets, ...g3.assets])
  let authorityRevision = 0
  const reads: string[] = []
  const bucket = createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://fixture.invalid').pathname
    reads.push(path)
    response.setHeader('Content-Type', 'application/json; charset=utf-8')
    if (path === '/test-bucket/rankings/active-generation.json') {
      response.writeHead(200, { ETag: `"active-${active.generationId}-${authorityRevision}"` }).end(active.activeBody)
      return
    }
    const asset = assets.get(path)
    if (!asset) {
      response.writeHead(404).end()
      return
    }
    response.setHeader('ETag', asset.etag)
    if (asset.sha256) response.setHeader('x-amz-meta-sha256', asset.sha256)
    if (asset.semanticBytes !== undefined) response.setHeader('x-amz-meta-semantic-bytes', String(asset.semanticBytes))
    if (asset.gzip) {
      response.setHeader('Content-Encoding', 'gzip')
      response.setHeader('x-amz-meta-encoding', 'gzip')
    }
    response.setHeader('Content-Length', asset.body.length)
    response.end(asset.body)
    if (promoteAfterRoot && path === g2.rootPath) {
      active = g3
      promoteAfterRoot = false
    }
  })
  await new Promise<void>((resolve) => bucket.listen(0, '127.0.0.1', resolve))
  const server = await startRailwayServer(distDir, dataDir, {
    ...crawlerClock,
    RANKING_BUCKET_NAME: 'test-bucket',
    RANKING_BUCKET_ENDPOINT: `http://127.0.0.1:${(bucket.address() as AddressInfo).port}`,
    RANKING_BUCKET_ACCESS_KEY_ID: 'test', RANKING_BUCKET_SECRET_ACCESS_KEY: 'test', RANKING_BUCKET_FORCE_PATH_STYLE: 'true',
  })
  try {
    const first = await httpRequest(server.port, '/')
    assertCrawlerGeneration(first.body, 'Bucket Team Two', 'G2', 'Jul 11, 2026')
    const immutableReads = reads.filter((path) => path !== '/test-bucket/rankings/active-generation.json').length
    assertCrawlerGeneration((await httpRequest(server.port, '/')).body, 'Bucket Team Two', 'G2', 'Jul 11, 2026')
    assert.equal(reads.filter((path) => path !== '/test-bucket/rankings/active-generation.json').length, immutableReads, 'Unchanged authority reuses its verified snapshot')
    const readsBeforeLegal = reads.length
    for (const route of ['/legal', '/privacy', '/licenses', '/pro/tournaments', '/pro/players', '/pro/profiles', '/pro/scouting']) {
      assert.equal((await httpRequest(server.port, route)).statusCode, 200)
    }
    for (const route of ['/coach/champions', '/coach/methodology', '/coach/pool', '/coach/scaling']) {
      assert.equal((await httpRequest(server.port, route)).statusCode, 302, `${route} asks for the access password`)
    }
    assert.equal(reads.length, readsBeforeLegal, 'Non-ranking HTML does not read ranking storage')
    assert.match((await httpRequest(server.port, '/sitemap.xml')).body, /<lastmod>2026-07-11<\/lastmod>/)
    active = g3
    assertCrawlerGeneration((await httpRequest(server.port, '/')).body, 'Bucket Team Three', 'G3', 'Jul 12, 2026')
    assert.match((await httpRequest(server.port, '/sitemap.xml')).body, /<lastmod>2026-07-12<\/lastmod>/)

    active = g2
    promoteAfterRoot = true
    assertCrawlerGeneration((await httpRequest(server.port, '/')).body, 'Bucket Team Two', 'G2', 'Jul 11, 2026')
    assert.equal(active.generationId, 'G3')
    assertCrawlerGeneration((await httpRequest(server.port, '/')).body, 'Bucket Team Three', 'G3', 'Jul 12, 2026')

    for (const failure of ['missing shard', 'corrupt shard', 'digest mismatch', 'missing root']) {
      // A verified immutable copy remains valid. A changed authority must
      // validate again and reject each unavailable or corrupt promotion.
      authorityRevision++
      const path = failure === 'missing root' ? g3.rootPath : g3.shardPath
      const original = assets.get(path)!
      if (failure === 'corrupt shard') assets.set(path, { ...original, body: Buffer.from('not gzip') })
      else if (failure === 'digest mismatch') assets.set(path, {
        ...original, body: gzipSync(gunzipSync(original.body).toString('utf8').replace('Bucket Team Three', 'Bucket Team Wrong')),
      })
      else assets.delete(path)
      assertCrawlerGeneration((await httpRequest(server.port, '/')).body, 'Local Team', 'G1', 'Jul 10, 2026')
      assert.match((await httpRequest(server.port, '/sitemap.xml')).body, /<lastmod>2026-07-10<\/lastmod>/)
      assets.set(path, original)
    }
    const objectReads = reads.filter((path) => path.includes('/objects/sha256/'))
    assert.ok(objectReads.every((path) => [g2.rootPath, g2.shardPath, g3.rootPath, g3.shardPath].includes(path)))
  } catch (error) {
    context.diagnostic(server.output())
    context.diagnostic(JSON.stringify(reads))
    throw error
  } finally {
    await server.close()
    bucket.closeAllConnections()
    await new Promise<void>((resolve, reject) => bucket.close((error) => error ? reject(error) : resolve()))
    await rm(tempDir, { recursive: true, force: true })
  }
})

function assertCrawlerGeneration(html: string, team: string, generation: string, date: string) {
  assert.ok(html.includes(team), team)
  assert.ok(html.includes(`Synthetic ${generation} source`))
  assert.ok(html.includes(`synthetic-model-${generation}`))
  assert.ok(html.includes(`config-${generation}`))
  assert.ok(html.includes(date))
  assert.doesNotMatch(html, /All-time Team|old build/)
  for (const other of ['G1', 'G2', 'G3'].filter((value) => value !== generation)) {
    assert.ok(!html.includes(`Synthetic ${other} source`))
    assert.ok(!html.includes(`synthetic-model-${other}`))
  }
}

type CrawlerBucketAsset = { body: Buffer; etag: string; sha256?: string; semanticBytes?: number; gzip?: boolean }

function crawlerGenerationFixture(generationId: string, team: string, generatedAt: string) {
  const root = {
    artifactKind: 'public-ranking-manifest', generatedAt, artifactMeta: { runId: generationId },
    source: `Synthetic ${generationId} source`, dataMode: 'scheduled-public-data', sources: [{ name: 'Synthetic fixture' }],
    model: { version: `synthetic-model-${generationId}`, configHash: `config-${generationId}` },
    coverage: { matchCount: 10 }, defaultSnapshotKey: 'All__All__All',
    snapshotIndex: { All__All__All: { url: '/data/scopes/all.json' }, [seasonKey]: { url: '/data/scopes/current.json' } },
  }
  const shard = { artifactKind: 'public-snapshot-shard', matchCount: 10, standings: [{ team, rank: 1, rating: 1700 }], regions: [] }
  const rootArtifact = prepareSemanticArtifact(root)
  const shardArtifact = prepareSemanticArtifact(shard)
  const allArtifact = prepareSemanticArtifact({ ...shard, standings: [{ team: 'All-time Team', rank: 1, rating: 1700 }] })
  const entries = [
    { logicalPath: '/data/ranking-summary.json', digest: rootArtifact.digest, bytes: rootArtifact.bytes },
    { logicalPath: '/data/scopes/current.json', digest: shardArtifact.digest, bytes: shardArtifact.bytes },
    { logicalPath: '/data/scopes/all.json', digest: allArtifact.digest, bytes: allArtifact.bytes },
  ]
  const manifest = createGenerationManifest({ generationId, rootManifest: root, entries })
  const manifestBody = Buffer.from(canonicalJsonFor(manifest))
  const manifestDigest = createHash('sha256').update(manifestBody).digest('hex')
  const manifestKey = `rankings/generations/${generationId}/manifest.json`
  const manifestEtag = `"manifest-${generationId}"`
  const rawDigest = 'f'.repeat(64)
  const receipt = publicationReceiptBytes(createGenerationPublicationReceipt({
    generationId, preparedAt: generatedAt, prefix: 'rankings', fencingToken: 1, leaseOwner: 'crawler-fixture', promotionEtag: '"promotion"',
    provenance: { modelVersion: root.model.version, modelConfigHash: root.model.configHash, source: root.source, dataMode: root.dataMode, sourceProviders: ['Synthetic fixture'] },
    authorities: { publicManifest: { key: manifestKey, digest: manifestDigest, bytes: manifestBody.length }, rawReceipt: { key: `rankings/raw/objects/sha256/${rawDigest}`, digest: rawDigest, bytes: 1 } },
    objects: [
      { key: manifestKey, digest: manifestDigest, bytes: manifestBody.length, outcome: 'uploaded' },
      ...[rootArtifact, shardArtifact, allArtifact].map((artifact): PublicationObject => ({ key: `rankings/objects/sha256/${artifact.digest}`, digest: artifact.digest, bytes: artifact.compressedBytes, outcome: 'uploaded' })),
      { key: `rankings/raw/objects/sha256/${rawDigest}`, digest: rawDigest, bytes: 1, outcome: 'uploaded' },
    ],
  }))
  const receiptKey = `rankings/generations/${generationId}/publish.json`
  const receiptEtag = `"receipt-${generationId}"`
  const activeBody = JSON.stringify({
    schemaVersion: 2, generationId, fencingToken: 1, promotedAt: generatedAt,
    manifestKey, publicManifestSchemaVersion: 2, storageMode: 'content-addressed-gzip-v1',
    manifestDigest, manifestBytes: manifestBody.length, manifestEtag,
    publicationSchemaVersion: 1, publicationReceiptKey: receiptKey, publicationReceiptDigest: receipt.digest,
    publicationReceiptBytes: receipt.bytes, publicationReceiptEtag: receiptEtag,
  })
  const rootPath = `/test-bucket/rankings/objects/sha256/${rootArtifact.digest}`
  const shardPath = `/test-bucket/rankings/objects/sha256/${shardArtifact.digest}`
  const assets = new Map<string, CrawlerBucketAsset>([
    [`/test-bucket/${manifestKey}`, { body: manifestBody, etag: manifestEtag, sha256: manifestDigest }],
    [`/test-bucket/${receiptKey}`, { body: receipt.body, etag: receiptEtag, sha256: receipt.digest, semanticBytes: receipt.bytes }],
    ...[rootArtifact, shardArtifact, allArtifact].map((artifact): [string, CrawlerBucketAsset] => [
      `/test-bucket/rankings/objects/sha256/${artifact.digest}`,
      { body: artifact.compressed, etag: `"${artifact.digest}"`, sha256: artifact.digest, semanticBytes: artifact.bytes, gzip: true },
    ]),
  ])
  return { generationId, root, shard, activeBody, assets, rootPath, shardPath }
}

async function contentAddressedReaderFixture() {
  const rootSource: unknown = JSON.parse(await readFile(join(referencePublicDataDir, 'ranking-summary.json'), 'utf8'))
  const rankingManifest = parsePublicRankingManifest(rootSource)
  const generationId = rankingManifest.artifactMeta?.runId
  if (!generationId) throw new Error('Expected ranking fixture to declare an artifact runId')
  const snapshotKey = rankingManifest.defaultSnapshotKey
  const snapshotEntry = rankingManifest.snapshotIndex[snapshotKey]
  const snapshotPath = new URL(snapshotEntry.url, 'https://fixture.invalid').pathname
  const shardSource: unknown = JSON.parse(await readFile(join(referencePublicDir, snapshotPath.replace(/^\//, '')), 'utf8'))
  const rootArtifact = prepareSemanticArtifact(rootSource)
  const shardArtifact = prepareSemanticArtifact(shardSource)
  const logicalPaths = ['/data/ranking-summary.json', ...artifactReferences(rankingManifest)]
  const entries = logicalPaths.map((logicalPath, index) => {
    const artifact = logicalPath === '/data/ranking-summary.json'
      ? rootArtifact
      : logicalPath === canonicalPublicLogicalPath(snapshotEntry.url)
        ? shardArtifact
        : undefined
    return {
      logicalPath,
      digest: artifact?.digest ?? (index + 1).toString(16).padStart(64, '0'),
      bytes: artifact?.bytes ?? 1,
    }
  })
  const generationManifest = createGenerationManifest({
    generationId,
    rootManifest: rootSource as Record<string, unknown>,
    entries,
  })
  const manifestBody = Buffer.from(canonicalJsonFor(generationManifest))
  const manifestDigest = createHash('sha256').update(manifestBody).digest('hex')
  const manifestEtag = '"content-reader-manifest"'
  const rawDigest = 'f'.repeat(64)
  const uploaded: PublicationObjectOutcome = 'uploaded'
  const publicationObjects: PublicationObject[] = [
    {
      key: `rankings/generations/${generationId}/manifest.json`,
      digest: manifestDigest,
      bytes: manifestBody.byteLength,
      outcome: uploaded,
    },
    ...entries.map((entry): PublicationObject => ({
      key: `rankings/objects/sha256/${entry.digest}`,
      digest: entry.digest,
      bytes: entry.logicalPath === '/data/ranking-summary.json'
        ? rootArtifact.compressedBytes
        : entry.logicalPath === canonicalPublicLogicalPath(snapshotEntry.url)
          ? shardArtifact.compressedBytes
          : 1,
      outcome: uploaded,
    })),
    {
      key: `rankings/raw/objects/sha256/${rawDigest}`,
      digest: rawDigest,
      bytes: 1,
      outcome: uploaded,
    },
  ]
  const receipt = createGenerationPublicationReceipt({
    generationId,
    preparedAt: rankingManifest.generatedAt,
    prefix: 'rankings',
    fencingToken: 1,
    leaseOwner: 'content-reader-fixture',
    promotionEtag: '"content-reader-promotion"',
    provenance: {
      modelVersion: rankingManifest.model.version,
      modelConfigHash: rankingManifest.model.configHash,
      source: rankingManifest.source,
      dataMode: rankingManifest.dataMode,
      sourceProviders: rankingManifest.sources.map((source) => source.name),
    },
    authorities: {
      publicManifest: {
        key: `rankings/generations/${generationId}/manifest.json`,
        digest: manifestDigest,
        bytes: manifestBody.byteLength,
      },
      rawReceipt: {
        key: `rankings/raw/objects/sha256/${rawDigest}`,
        digest: rawDigest,
        bytes: 1,
      },
    },
    objects: publicationObjects,
  })
  const preparedReceipt = publicationReceiptBytes(receipt)
  const receiptEtag = '"content-reader-receipt"'
  const activeEtag = '"content-reader-active"'
  const activeBody = Buffer.from(JSON.stringify({
    schemaVersion: 2,
    generationId,
    fencingToken: 1,
    promotedAt: rankingManifest.generatedAt,
    manifestKey: `rankings/generations/${generationId}/manifest.json`,
    publicManifestSchemaVersion: 2,
    storageMode: 'content-addressed-gzip-v1',
    manifestDigest,
    manifestBytes: manifestBody.byteLength,
    manifestEtag,
    publicationSchemaVersion: 1,
    publicationReceiptKey: `rankings/generations/${generationId}/publish.json`,
    publicationReceiptDigest: preparedReceipt.digest,
    publicationReceiptBytes: preparedReceipt.bytes,
    publicationReceiptEtag: receiptEtag,
  }))
  return {
    generationId,
    generationManifest,
    manifestBody,
    manifestDigest,
    manifestEtag,
    receipt: preparedReceipt,
    receiptEtag,
    activeBody,
    activeEtag,
    snapshotKey,
    expectedMatchCount: snapshotEntry.matchCount,
    objects: new Map([
      [`/test-bucket/rankings/objects/sha256/${rootArtifact.digest}`, rootArtifact],
      [`/test-bucket/rankings/objects/sha256/${shardArtifact.digest}`, shardArtifact],
    ]),
  }
}

type HttpResponse = {
  statusCode: number
  headers: IncomingHttpHeaders
  body: string
}

async function startRailwayServer(
  distDir: string,
  dataDir: string,
  env: Record<string, string> = {},
): Promise<TestServer> {
  const port = await freePort()
  const native = process.env.RANKING_NATIVE_SERVER_TESTS === 'true'
  if (native) assert.ok(process.env.RANKING_NATIVE_HTTP_BINARY, 'Native production contracts require the real platform-api executable')
  const child = spawn(process.execPath, [native ? 'scripts/start-serving.mjs' : 'scripts/railway-server.mjs'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      RAILWAY_DIST_DIR: distDir,
      RANKING_PUBLIC_DATA_DIR: dataDir,
      RANKING_TRIGGER_STATE: join(dataDir, 'refresh-trigger-state.json'),
      RANKING_BUCKET_NAME: '',
      RANKING_BUCKET_ENDPOINT: '',
      RANKING_BUCKET_ACCESS_KEY_ID: '',
      RANKING_BUCKET_SECRET_ACCESS_KEY: '',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString('utf8') })
  child.stderr.on('data', (chunk: Buffer) => { output += chunk.toString('utf8') })
  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`Railway server never listened:\n${output}`)), 30_000)
      const onExit = (code: number | null) => reject(new Error(`Railway server exited with ${code}:\n${output}`))
      child.once('error', reject)
      child.once('exit', onExit)
      let stdout = ''
      const onData = (chunk: Buffer) => {
        stdout += chunk.toString('utf8')
        if (stdout.includes(`Railway server listening on 127.0.0.1:${port}\n`)) {
          clearTimeout(timeout)
          child.stdout.off('data', onData)
          child.off('exit', onExit)
          resolve()
        }
      }
      child.stdout.on('data', onData)
      timeout.unref()
    })
    assert.equal((await httpRequest(port, '/api/live')).statusCode, 200, output)
  } catch (error) {
    await stopChild(child)
    throw error
  }
  return {
    port,
    close: () => stopChild(child),
    output: () => output,
  }
}

async function stopChild(child: ChildProcess) {
  if (child.exitCode !== null) return
  child.kill()
  await new Promise<void>((resolve) => {
    const timeout = setTimeout(resolve, 1_000)
    child.once('exit', () => {
      clearTimeout(timeout)
      resolve()
    })
  })
}

async function freePort() {
  const server = createServer()
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve)
  })
  const { port } = server.address() as AddressInfo
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve())
  })
  return port
}

function httpRequest(
  port: number,
  path: string,
  options: { method?: string; headers?: Record<string, string> } = {},
): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    const clientRequest = request({
      hostname: '127.0.0.1',
      port,
      path,
      method: options.method ?? 'GET',
      headers: options.headers,
    }, (response) => {
      const chunks: Buffer[] = []
      response.on('data', (chunk: Buffer) => {
        chunks.push(chunk)
      })
      response.on('end', () => {
        resolve({
          statusCode: response.statusCode ?? 0,
          headers: response.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        })
      })
    })
    clientRequest.on('error', reject)
    clientRequest.end()
  })
}

async function writeCrawlerShard(path: string, team: string) {
  await writeFile(path, JSON.stringify({
    matchCount: 10,
    standings: [{ team, code: 'TEST', region: 'LCK', rank: 1, rating: 2000, wins: 5, losses: 0, eligibility: { eligible: true } }],
    regions: [{ region: 'LCK', rank: 1, score: 2000, teamCount: 1, flagshipLeague: 'LCK' }],
  }))
}
