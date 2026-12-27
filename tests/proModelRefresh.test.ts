import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { prepareSemanticArtifact, createGenerationManifest } from '../scripts/public-artifact-storage.mjs'
import { prepareStateCheckpoint, prepareStateObject, stateObjectReferenceFor } from '../scripts/incremental-state-storage.mjs'
import { buildRankingIncrementally, type IncrementalRankingBuildResult, type RestoredIncrementalAuthority } from '../scripts/incremental-ranking-orchestrator.ts'
import { loadProModel, PRO_MODEL_ENV, uploadProModel } from '../scripts/pro-model-release.ts'
import { acquireBucketLease, readActiveContentAddressedGeneration } from '../scripts/railway-bucket.mjs'
import { proRulesVersion, type ProPublication } from '../src/domains/rankings/internal/projections/proPosterior.ts'
import { reportGame, reportSource } from './tournamentReportFixtures.ts'

const refreshScript: string = '../scripts/refresh-data-if-changed.mjs'
const { refreshDataIfChanged } = await import(refreshScript) as {
  refreshDataIfChanged: (args: string[], options: Record<string, unknown>) => Promise<{ changed: boolean; incrementalAction?: string }>
}
const builtIn = 'transparent-power-index-v0.2.0'

test('a Pro file switches the published ratings, stays until it is removed, and leaves nothing behind', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pro-model-refresh-'))
  try {
    const games = [reportGame('one'), reportGame('two', '2025-10-16', -200)]
    const source = reportSource(games)
    const teams = [...new Set(source.matches.flatMap(game => [game.teamA, game.teamB]))]
    const pro = proFile(teams, 'pro-a')
    const refresh = (name: string, sourceData = source, restored?: RestoredIncrementalAuthority, model?: ProPublication, cause = 'pending-match') => buildRankingIncrementally({
      mode: 'gated', cause, enabled: Boolean(restored), restored, sourceData: structuredClone(sourceData),
      ...(model ? { pro: structuredClone(model) } : {}), generatedAt: '2026-07-22T00:00:00.000Z', silent: true,
      manifestPath: join(root, 'unused.json'), output: join(root, `${name}.json`), publicDataDir: join(root, name),
    })
    const before = await refresh('before')
    assert.equal(modelOf(before), builtIn)

    const on = await refresh('on', source, restoreFrom(before), pro)
    assert.equal(on.action, 'publish-full')
    assert.equal(modelOf(on), 'p1-state-space-v1')
    // Promotion refuses a state whose model differs from the pages.
    if (on.action !== 'publish-full') return
    assert.deepEqual([on.state.compatibility.modelVersion, on.state.compatibility.modelConfigHash], ['p1-state-space-v1', 'pro-a'])

    const active = restoreFrom(on)
    assert.equal((await refresh('same', source, active, pro)).action, 'no-change')
    const metadata = await refresh('metadata', { ...source, externalSources: [{ name: 'Later download', kind: 'game-stats', description: 'receipt', status: 'active' }] }, active, pro)
    assert.equal(metadata.action, 'publish-incremental')
    assert.deepEqual(metadata.action === 'publish-incremental' && metadata.rootManifest?.model, active.rootArtifact!.model)
    const audit = await refresh('audit', source, active, pro, 'daily-audit')
    assert.equal(audit.metrics.parity, true, JSON.stringify(audit.metrics.semanticParityReport?.mismatches))
    const added = await refresh('added', reportSource([...games, reportGame('three', '2025-10-17')]), active, pro)
    assert.equal(added.action, 'publish-full')
    assert.equal(modelOf(added), 'p1-state-space-v1')
    const retrained = await refresh('retrained', source, active, { ...pro, modelConfigHash: 'pro-b' })
    assert.equal(retrained.action, 'publish-full')

    const off = await refresh('off', source, active)
    assert.equal(off.action, 'publish-full')
    assert.deepEqual(digests(off), digests(before))
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('the refresh accepts only the exact Pro file it was told to use', async () => {
  const body = Buffer.from(JSON.stringify(proFile(['Alpha'], 'pro-a')))
  const digest = createHash('sha256').update(body).digest('hex')
  const keys: string[] = []
  const client = (bytes: Buffer) => ({ send: async (command: unknown) => {
    keys.push((command as { input: { Key: string } }).input.Key)
    return { Body: { transformToByteArray: async () => bytes } }
  } })
  const config = { bucket: 'b', prefix: 'rankings' } as Parameters<typeof loadProModel>[0]['config']
  assert.equal(await loadProModel({ env: {}, config, client: client(body) }), undefined)
  assert.equal(await loadProModel({ env: { [PRO_MODEL_ENV]: '' }, config, client: client(body) }), undefined)
  assert.deepEqual(keys, [])
  assert.equal((await loadProModel({ env: { [PRO_MODEL_ENV]: digest }, config, client: client(body) }))?.modelConfigHash, digest, 'every new file counts as a new model')
  assert.deepEqual(keys, [`rankings/pro-models/${digest}.json`])
  await assert.rejects(loadProModel({ env: { [PRO_MODEL_ENV]: digest }, config, client: client(Buffer.from('{}')) }), /does not match/)
  const good = proFile(['Alpha'], 'pro-a')
  for (const broken of [{ rulesVersion: proRulesVersion }, { ...good, teams: {} }, { ...good, history: undefined }, { ...good, quadrature: [] }, { ...good, asOfMs: Date.now() + 1e9 }]) {
    const bytes = Buffer.from(JSON.stringify(broken))
    const env = { [PRO_MODEL_ENV]: createHash('sha256').update(bytes).digest('hex') }
    await assert.rejects(loadProModel({ env, config, client: client(bytes) }), /Invalid Pro snapshot/)
  }
  await assert.rejects(loadProModel({ env: { [PRO_MODEL_ENV]: 'latest' }, config, client: client(body) }), /SHA-256/)
  await assert.rejects(loadProModel({ env: { [PRO_MODEL_ENV]: digest }, config, client: undefined }), /bucket/)
})

test('forced refreshes publish the Pro ratings and go back to the built-in ones', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pro-model-publish-'))
  try {
    const client = memoryBucket()
    const config = { enabled: true, bucket: 'b', prefix: 'rankings', endpoint: 'https://bucket.test', region: 'auto', accessKeyId: 'a', secretAccessKey: 's' }
    const file = join(root, 'pro.json')
    await writeFile(file, JSON.stringify(proFile(['Gen.G', 'T1'], 'pro-a')))
    const digest = await uploadProModel(file, { config, client })
    const rawDir = join(root, 'raw')
    let run = 0
    let downloads = 0
    const refresh = async (env: Record<string, string>) => {
      run += 1
      const owner = 'refresh'
      const leaseKey = 'ops/refresh-lease.json'
      const lease = await acquireBucketLease(leaseKey, { config, client, owner, ttlMs: 60_000 }) as { lease: { fencingToken: number }; etag: string }
      return refreshDataIfChanged([
        '--raw-dir', rawDir, '--manifest', join(rawDir, 'manifest.json'), '--state', join(rawDir, 'refresh-state.json'),
        '--staging-dir', join(root, `staging-${run}`), '--output', join(root, 'full.json'), '--public-data-dir', join(root, 'public'), '--end', '2026-06-29',
      ], {
        bucketClient: client, bucketConfig: config,
        env: {
          PATH: process.env.PATH, RANKING_FORCE_REFRESH: 'true', RANKING_REFRESH_FENCING_TOKEN: String(lease.lease.fencingToken),
          RANKING_REFRESH_LEASE_KEY: leaseKey, RANKING_REFRESH_LEASE_OWNER: owner, RANKING_REFRESH_PROMOTION_ETAG: lease.etag, ...env,
        },
        run: async (_command: string, args: string[]) => {
          downloads += 1
          const outDir = args[args.indexOf('--out-dir') + 1]!
          const csv = join(outDir, '2026.csv')
          await mkdir(outDir, { recursive: true })
          await writeFile(csv, [
            'gameid,date,year,league,split,playoffs,patch,position,side,teamname,result,kills,totalgold',
            'g1,2026-06-29,2026,LCK,Summer,0,26.13,team,Blue,Gen.G,1,18,65000',
            'g1,2026-06-29,2026,LCK,Summer,0,26.13,team,Red,T1,0,10,58000',
          ].join('\n'))
          await writeFile(args[args.indexOf('--manifest') + 1]!, JSON.stringify({
            schemaVersion: 1, generatedAt: '2026-06-29T00:00:00.000Z', start: '2026-01-01', end: '2026-06-29',
            files: { oracleCsv: [csv], leaguepediaJson: [], lolEsportsJson: [] }, sources: { oracle: { status: 'downloaded', downloadedCount: 1 } }, warnings: [],
          }))
        },
      })
    }
    const live = async () => {
      const active = await readActiveContentAddressedGeneration({ config, client })
      return active.found ? (active.manifest.model as { version: string }).version : undefined
    }
    const liveHash = async () => {
      const active = await readActiveContentAddressedGeneration({ config, client })
      return active.found ? (active.manifest.model as { configHash: string }).configHash : undefined
    }
    await refresh({})
    assert.equal(await live(), builtIn)
    const downloaded = downloads
    await assert.rejects(refresh({ [PRO_MODEL_ENV]: 'f'.repeat(64) }))
    assert.equal(downloads, downloaded, 'a missing Pro file downloads nothing')
    assert.equal(await live(), builtIn, 'a missing Pro file publishes nothing')
    assert.equal((await refresh({ [PRO_MODEL_ENV]: digest })).incrementalAction, 'publish-full')
    assert.equal(await live(), 'p1-state-space-v1')
    // Same trained weights, other content: only the file digest tells them apart.
    await writeFile(file, JSON.stringify({ ...proFile(['Gen.G', 'T1'], 'pro-a'), edge: 0.01 }))
    const second = await uploadProModel(file, { config, client })
    assert.equal((await refresh({ [PRO_MODEL_ENV]: second })).incrementalAction, 'publish-full')
    assert.equal(await liveHash(), second)
    assert.equal((await refresh({})).incrementalAction, 'publish-full')
    assert.equal(await live(), builtIn)
  } finally { await rm(root, { recursive: true, force: true }) }
})

function memoryBucket() {
  type Stored = { bytes: Buffer; etag: string; input: Record<string, unknown> }
  const objects = new Map<string, Stored>()
  let version = 0
  const missing = () => Object.assign(new Error('missing'), { name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } })
  const bytesOf = async (body: unknown) => {
    if (typeof body === 'string' || body instanceof Uint8Array) return Buffer.from(body as string)
    const chunks: Buffer[] = []
    for await (const chunk of body as AsyncIterable<Uint8Array>) chunks.push(Buffer.from(chunk))
    return Buffer.concat(chunks)
  }
  return {
    async send(command: unknown) {
      const { constructor: { name }, input } = command as { constructor: { name: string }; input: Record<string, unknown> }
      const key = String(input.Key)
      const stored = objects.get(key)
      if (name === 'PutObjectCommand') {
        if ((input.IfNoneMatch === '*' && stored) || (input.IfMatch && input.IfMatch !== stored?.etag)) {
          throw Object.assign(new Error('precondition'), { name: 'PreconditionFailed', $metadata: { httpStatusCode: 412 } })
        }
        const etag = `"v${++version}"`
        objects.set(key, { bytes: await bytesOf(input.Body), etag, input })
        return { ETag: etag }
      }
      if (name === 'ListObjectsV2Command') {
        return { Contents: [...objects].filter(([entry]) => entry.startsWith(String(input.Prefix ?? ''))).map(([Key, value]) => ({ Key, Size: value.bytes.length, ETag: value.etag })) }
      }
      if (!stored) throw missing()
      if (name === 'DeleteObjectCommand') { objects.delete(key); return {} }
      const { bytes, etag, input: put } = stored
      return {
        ETag: etag, ContentLength: bytes.length, ContentType: put.ContentType, ContentEncoding: put.ContentEncoding, CacheControl: put.CacheControl, Metadata: put.Metadata,
        Body: Object.assign(Readable.from([bytes]), { transformToByteArray: async () => bytes }),
      }
    },
  }
}

function proFile(teams: string[], modelConfigHash: string) {
  const asOfMs = Date.parse('2025-10-20')
  return {
    modelVersion: 'p1-state-space-v1', modelConfigHash, rulesVersion: proRulesVersion, asOfMs, throughMs: asOfMs,
    edge: 0, meta: [0, 1, 0], quadrature: [[0, 1]], uncertaintyLevel: '1sigma-68', history: {}, gamePredictions: {},
    teams: Object.fromEntries(teams.map((team, index) => [team, {
      predictiveRating: 1600 - 50 * index, predictiveUncertainty: 50, league: 'LCK', leagueVariance: 0, rawLogit: 0,
    }])),
  } as unknown as ProPublication
}

function writes(result: IncrementalRankingBuildResult) {
  assert.equal(result.action, 'publish-full')
  if (result.action !== 'publish-full') throw new Error('unreachable')
  return result.build.publicPlan.writes
}

function modelOf(result: IncrementalRankingBuildResult) {
  return (writes(result).find(write => write.relativePath === 'ranking-summary.json')!.value as { model: { version: string } }).model.version
}

function digests(result: IncrementalRankingBuildResult) {
  return Object.fromEntries(writes(result).map(write => [write.relativePath, prepareSemanticArtifact(write.value).digest]))
}

function restoreFrom(result: IncrementalRankingBuildResult): RestoredIncrementalAuthority {
  const files = writes(result)
  if (result.action !== 'publish-full') throw new Error('unreachable')
  const root = files.find(write => write.relativePath === 'ranking-summary.json')!.value as Record<string, unknown>
  const { runId } = root.artifactMeta as { runId: string }
  const checkpoints = result.state.checkpoints.map((checkpoint) => {
    const { candidate, prepared } = prepareStateCheckpoint(checkpoint, result.state.compatibility)
    return { candidate, bundle: prepared!.value }
  })
  return {
    stateManifest: {
      artifactKind: 'incremental-state-generation-manifest', schemaVersion: 1, storageMode: 'content-addressed-state-gzip-v1',
      generationId: runId, runId, baseGenerationId: null, baseRunId: null,
      canonicalLedger: stateObjectReferenceFor(prepareStateObject(result.state.ledger)),
      sourceReceiptDigest: result.state.sourceReceiptDigest, compatibility: result.state.compatibility,
      checkpoints: checkpoints.map(checkpoint => checkpoint.candidate),
    },
    canonicalLedger: result.state.ledger, checkpoints, rootArtifact: root,
    publicManifest: createGenerationManifest({ generationId: runId, rootManifest: root, entries: files.map((write) => {
      const prepared = prepareSemanticArtifact(write.value)
      return { logicalPath: `/data/${write.relativePath}`, digest: prepared.digest, bytes: prepared.bytes }
    }) }),
    artifacts: Object.fromEntries(files.map(write => [`/data/${write.relativePath}`, write.value])),
  }
}
