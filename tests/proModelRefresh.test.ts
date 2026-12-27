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
import { runRefreshOnce } from '../scripts/refresh-once.mjs'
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

test('with RANKING_PRO_MODEL_SHA256 set, hourly new games wait for the daily rebuild while force, model change, repair, retry, and unset run at once', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pro-model-daily-cadence-'))
  try {
    const digestA = 'a'.repeat(64)
    const digestB = 'b'.repeat(64)
    const config = { enabled: true, bucket: 'b', prefix: 'rankings', endpoint: 'https://bucket.test', region: 'auto', accessKeyId: 'a', secretAccessKey: 's' }
    const baseEnv = {
      RANKING_REFRESH_MODE: 'gated',
      RANKING_TRIGGER_STATE: join(root, 'trigger-state.json'),
      RANKING_REFRESH_STATE: join(root, 'refresh-state.json'),
      RANKING_RECONCILIATION_OUTPUT: join(root, 'reconciliation.json'),
      RANKING_REFRESH_METRICS_PATH: join(root, 'metrics.json'),
      RAILWAY_GIT_COMMIT_SHA: 'abc1234',
      RAILWAY_DEPLOYMENT_ID: 'dep-1',
      RAILWAY_ENVIRONMENT_ID: 'env-1',
      RAILWAY_SERVICE_ID: 'svc-1',
    }
    const remote = new Map<string, { value: unknown; etag: string }>()
    let etagSeq = 0
    let failingRead = ''
    const putRemote = (key: string, value: unknown) => {
      const etag = `"e${++etagSeq}"`
      remote.set(key, { value: structuredClone(value), etag })
      return etag
    }
    putRemote('active-generation.json', { generationId: 'gen-1' })
    putRemote('generations/gen-1/manifest.json', { model: { version: 'p1-state-space-v1', configHash: digestA } })
    putRemote('raw/refresh-state.json', { schemaVersion: 1, status: 'refreshed' })
    putRemote('raw/refresh-trigger-state.json', {
      schemaVersion: 1, generation: 1, mode: 'gated', checkedAt: '2026-07-01T00:00:00.000Z',
      observationWatermark: '2026-07-01T00:00:00.000Z', acknowledged: {}, pending: {}, expired: {},
      lastSuccessfulDailyAuditAt: '2026-07-01T00:00:00.000Z',
      metrics: { probeCount: 1, probeFailureCount: 0, completedDetectedCount: 0, providerFetchCount: 0 },
    })

    const completedMatch = (matchId: string, startTime: string) => ({
      matchId, state: 'completed', startTime,
      teams: [{ id: 't1', name: 'Gen.G', outcome: 'win', gameWins: 2 }, { id: 't2', name: 'T1', outcome: 'loss', gameWins: 0 }],
    })

    const childCalls: Array<{ cause: string; forceRefresh?: string; affectedIds: string[] }> = []
    const runOnce = async ({ at, env = {}, events = [], childBehavior }: {
      at: string
      env?: Record<string, string | undefined>
      events?: unknown[]
      childBehavior?: (input: Record<string, unknown>) => Promise<void>
    }) => {
      const leaseEtag = `"lease-${++etagSeq}"`
      const fullEnv: Record<string, string | undefined> = { ...baseEnv, ...env }
      for (const [k, v] of Object.entries(fullEnv)) if (v === undefined) delete fullEnv[k]
      return runRefreshOnce({
        env: fullEnv,
        now: () => new Date(at),
        bucketConfig: config,
        bucketClient: {} as never,
        logger: { log() {}, warn() {}, error() {} },
        publishRolloutEvidence: async () => ({ status: 'skipped' }),
        acquireLease: async () => ({ acquired: true, lease: { owner: 'o', fencingToken: 1, expiresAt: new Date(Date.parse(at) + 45 * 60_000).toISOString() }, etag: leaseEtag, promotionEtag: leaseEtag }),
        renewLease: async () => ({ renewed: true, lease: { owner: 'o', fencingToken: 1, expiresAt: new Date(Date.parse(at) + 45 * 60_000).toISOString() }, etag: leaseEtag, promotionEtag: leaseEtag }),
        assertLease: async () => ({ lease: { owner: 'o', fencingToken: 1 }, etag: leaseEtag }),
        releaseLease: async () => ({ released: true }),
        readBucketJson: async (key: string) => {
          if (failingRead === key) throw new Error('simulated bucket read failure')
          const hit = remote.get(key)
          return hit ? { found: true, value: structuredClone(hit.value), etag: hit.etag } : { found: false }
        },
        writeBucketJson: async (key: string, value: unknown) => ({ written: true, etag: putRemote(key, value) }),
        fetchProbe: async () => ({ checkedAt: at, coverageComplete: true, coverageStart: at, coverageEnd: at, events, requestCount: 1, retryCount: 0 }),
        readJson: async () => ({ matches: [{ matchId: 'm1', status: 'exact', canonicalSeriesId: 's1', scoredGameIds: ['g1'] }] }),
        runChild: async (input: Record<string, unknown>) => {
          const childEnv = input.env as Record<string, string | undefined>
          childCalls.push({
            cause: String(input.cause),
            forceRefresh: input.forceRefresh ? 'true' : childEnv.RANKING_FORCE_REFRESH,
            affectedIds: (input.affectedIds as string[]) ?? [],
          })
          if (childBehavior) await childBehavior(input)
        },
      })
    }

    // 1. New game arrives 1 hour after last daily audit: must defer, keep game pending, zero downloads/builds.
    const deferred = await runOnce({
      at: '2026-07-01T01:00:00.000Z',
      env: { [PRO_MODEL_ENV]: digestA },
      events: [completedMatch('m1', '2026-07-01T00:30:00.000Z')],
    })
    assert.equal(childCalls.length, 0, 'new game under active P1 must wait for daily rebuild')
    assert.ok((deferred.state as { pending: Record<string, { attempts: number }> }).pending.m1, 'waiting game must stay in pending')
    assert.equal((deferred.state as { pending: Record<string, { attempts: number }> }).pending.m1.attempts, 0, 'waiting game must not be marked attempted')
    assert.equal((deferred.state as { acknowledged: Record<string, unknown> }).acknowledged.m1, undefined, 'waiting game must not be marked published')
    assert.equal((deferred.metrics as { work: { broadFetches: number; fullBuilds: number } }).work.broadFetches, 0)
    assert.equal((deferred.metrics as { work: { fullBuilds: number } }).work.fullBuilds, 0)

    // A failed bucket read says nothing about the published model, so it must not start a rebuild.
    for (const key of ['raw/refresh-state.json', 'active-generation.json', 'generations/gen-1/manifest.json']) {
      failingRead = key
      await runOnce({ at: '2026-07-01T01:30:00.000Z', env: { [PRO_MODEL_ENV]: digestA } })
      assert.equal(childCalls.length, 0, `a failed read of ${key} must not start a rebuild`)
    }
    failingRead = ''

    // 2. Forced run rebuilds immediately.
    await runOnce({
      at: '2026-07-01T02:00:00.000Z',
      env: { [PRO_MODEL_ENV]: digestA, RANKING_FORCE_REFRESH: 'true' },
    })
    assert.equal(childCalls.length, 1, 'forced run must rebuild at once')
    assert.equal(childCalls[0]!.cause, 'manual-force')

    // 3. Changed model digest rebuilds immediately.
    await runOnce({
      at: '2026-07-01T03:00:00.000Z',
      env: { [PRO_MODEL_ENV]: digestB },
    })
    assert.equal(childCalls.length, 2, 'changed model file must rebuild at once')
    assert.equal(childCalls[1]!.forceRefresh, 'true')

    // 4. Repair after a failed publication rebuilds immediately.
    putRemote('raw/refresh-state.json', { schemaVersion: 1, status: 'refreshed', pendingPublication: 'bucket' })
    await runOnce({
      at: '2026-07-01T04:00:00.000Z',
      env: { [PRO_MODEL_ENV]: digestA },
    })
    assert.equal(childCalls.length, 3, 'pending publication repair must rebuild at once')
    assert.equal(childCalls[2]!.forceRefresh, 'true', 'a repair recorded only in the bucket must not end as unchanged')
    putRemote('raw/refresh-state.json', { schemaVersion: 1, status: 'refreshed' })

    // 5. Daily rebuild due at +24h: fails -> retried next hour -> succeeds and updates audit timestamp.
    await assert.rejects(runOnce({
      at: '2026-07-02T00:00:00.000Z',
      env: { [PRO_MODEL_ENV]: digestA },
      childBehavior: async () => { throw new Error('simulated daily rebuild failure') },
    }), /simulated daily rebuild failure/)
    assert.equal(childCalls.length, 4)
    assert.equal(childCalls[3]!.cause, 'daily-audit')

    const retried = await runOnce({
      at: '2026-07-02T01:00:00.000Z',
      env: { [PRO_MODEL_ENV]: digestA },
      childBehavior: async (input) => {
        await writeFile(String(input.metricsPath), JSON.stringify({
          schemaVersion: 1, runId: input.runId, mode: 'gated', cause: 'daily-audit', result: 'completed',
          startedAt: '2026-07-02T01:00:00.000Z', finishedAt: '2026-07-02T01:01:00.000Z', durationMs: 60_000,
          stages: [
            { name: 'crunch', result: 'completed', output: { incremental: false, fullSnapshotWritten: true } },
            { name: 'semantic-parity', result: 'not-applicable', output: { parity: null } },
            { name: 'promotion', result: 'completed', output: { promotedAt: '2026-07-02T01:01:00.000Z' } },
            { name: 'full-audit-receipt', result: 'completed', output: { status: 'uploaded' } },
          ],
          coordination: { owner: 'o', fencingToken: 1, etag: String(input.promotionEtag) },
        }))
      },
    })
    assert.equal(childCalls.length, 5, 'failed daily rebuild must retry next hour')
    assert.equal(childCalls[4]!.cause, 'daily-audit')
    assert.equal((retried.state as { lastSuccessfulDailyAuditAt: string }).lastSuccessfulDailyAuditAt, '2026-07-02T01:00:00.000Z')

    // 6. Without RANKING_PRO_MODEL_SHA256, a new game rebuilds immediately (unchanged behavior).
    await runOnce({
      at: '2026-07-02T02:00:00.000Z',
      env: { [PRO_MODEL_ENV]: undefined },
      events: [completedMatch('m2', '2026-07-02T01:30:00.000Z')],
    })
    assert.equal(childCalls.length, 6, 'without RANKING_PRO_MODEL_SHA256 new games must rebuild immediately')
    assert.equal(childCalls[5]!.cause, 'pending-match')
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
