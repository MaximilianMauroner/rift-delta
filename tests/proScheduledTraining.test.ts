import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import {
  PRO_MODEL_AUTO,
  PRO_MODEL_ENV,
  PRO_MODEL_POINTER_KEY,
  loadProModel,
  readProModelPointer,
  resolveProModelDigest,
  uploadProModel,
  type ProModelPointer,
} from '../scripts/pro-model-release.ts'
import {
  ProTrainRejectionError,
  defaultRunPythonTrainer,
  matchFilesDigest,
  runProTrain,
  validateProCandidate,
  type ProTrainMetric,
} from '../scripts/pro-train.ts'
import {
  acquireBucketLease,
  readActiveContentAddressedGeneration,
  writeBucketJson,
  type BucketClient,
  type BucketStorageConfig,
} from '../scripts/railway-bucket.mjs'
import {
  prepareNarrowSourceObject,
  prepareOracleBaseline,
  prepareRawSourceReceipt,
  type RawSourceReceipt,
} from '../scripts/raw-source-storage.mjs'
import { runRefreshOnce } from '../scripts/refresh-once.mjs'
import { proRulesVersion, type ProPublication } from '../src/domains/rankings/internal/projections/proPosterior.ts'

const refreshScript: string = '../scripts/refresh-data-if-changed.mjs'
const { refreshDataIfChanged } = await import(refreshScript) as {
  refreshDataIfChanged: (args: string[], options: Record<string, unknown>) => Promise<{ changed: boolean; incrementalAction?: string }>
}

const BUCKET_CONFIG: BucketStorageConfig = {
  enabled: true,
  bucket: 'test-bucket',
  prefix: 'rankings',
  endpoint: 'https://bucket.test',
  region: 'auto',
  accessKeyId: 'key',
  secretAccessKey: 'secret',
}

function memoryBucket() {
  type Stored = { bytes: Buffer; etag: string; input: Record<string, unknown> }
  const objects = new Map<string, Stored>()
  const gets: string[] = []
  let version = 0
  const missing = () => Object.assign(new Error('missing'), { name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } })
  const bytesOf = async (body: unknown) => {
    if (typeof body === 'string' || body instanceof Uint8Array) return Buffer.from(body as string)
    const chunks: Buffer[] = []
    for await (const chunk of body as AsyncIterable<Uint8Array>) chunks.push(Buffer.from(chunk))
    return Buffer.concat(chunks)
  }
  const client: BucketClient & { objects: Map<string, Stored>; gets: string[] } = {
    objects,
    gets,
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
        return {
          Contents: [...objects]
            .filter(([entry]) => entry.startsWith(String(input.Prefix ?? '')))
            .map(([Key, value]) => ({ Key, Size: value.bytes.length, ETag: value.etag })),
        }
      }
      if (name === 'GetObjectCommand') gets.push(key)
      if (!stored) throw missing()
      if (name === 'DeleteObjectCommand') { objects.delete(key); return {} }
      const { bytes, etag, input: put } = stored
      return {
        ETag: etag,
        ContentLength: bytes.length,
        ContentType: put.ContentType,
        ContentEncoding: put.ContentEncoding,
        CacheControl: put.CacheControl,
        Metadata: put.Metadata,
        Body: Object.assign(Readable.from([bytes]), { transformToByteArray: async () => bytes }),
      }
    },
  }
  return client
}

type SyntheticGame = {
  id: string
  date: string
  blue: string
  red: string
  blueWon: 0 | 1
  prob: number
}

function buildRawAuthorityFixture(generationId: string, games: SyntheticGame[]) {
  const header = 'gameid,date,year,league,split,playoffs,patch,position,side,teamname,result,kills,totalgold'
  const lines = [header]
  for (const g of games) {
    lines.push(`${g.id},${g.date},2026,LCK,Summer,0,26.13,team,Blue,${g.blue},${g.blueWon},18,65000`)
    lines.push(`${g.id},${g.date},2026,LCK,Summer,0,26.13,team,Red,${g.red},${1 - g.blueWon},10,58000`)
  }
  const csv = `${lines.join('\n')}\n`
  const baseline = prepareOracleBaseline({
    csv,
    sourceFileName: '2026.csv',
    importerVersion: 'test-v1',
  })
  const lp = prepareNarrowSourceObject({
    provider: 'leaguepedia',
    sourceFileName: '2026.json',
    content: JSON.stringify({ matches: [] }),
    importerVersion: 'test-v1',
  })
  const lolesports = prepareNarrowSourceObject({
    provider: 'lolesports',
    sourceFileName: 'schedule.json',
    content: JSON.stringify({ fetchedAt: '2026-07-01T00:00:00.000Z', events: [] }),
    importerVersion: 'test-v1',
  })
  const { receipt, prepared } = prepareRawSourceReceipt({
    generationId,
    importerVersion: 'test-v1',
    coverage: { start: '2026-01-01', end: games.at(-1)?.date ?? '2026-07-01' },
    sourceReceiptInputs: { generationId },
    oracle: [{
      sourceFileName: '2026.csv',
      headerDigest: baseline.source.headerDigest,
      digestScheme: 'oracle-game-inventory-v1',
      effectiveOracleDigest: baseline.source.digest,
      gameInventory: baseline.source.games.map(({ gameId, digest, date, league, sourceOrder }) => ({
        gameId, digest, date, league, sourceOrder,
      })),
      baseline: baseline.reference,
      deltas: [],
    }],
    leaguepedia: [{ sourceFileName: '2026.json', contentSha256: lp.value.contentSha256, object: lp.reference }],
    lolesports: [{ sourceFileName: 'schedule.json', contentSha256: lolesports.value.contentSha256, object: lolesports.reference }],
  })
  const rawObjects = new Map<string, Uint8Array>([
    [baseline.reference.key, baseline.prepared.compressed],
    [lp.reference.key, lp.prepared.compressed],
    [lolesports.reference.key, lolesports.prepared.compressed],
  ])
  return {
    found: true as const,
    active: { generationId },
    receipt,
    receiptReference: {
      key: `raw/objects/sha256/${prepared.digest}`,
      sha256: prepared.digest,
      bytes: prepared.bytes,
      storageEncoding: 'gzip' as const,
    },
    objectResolver: async (ref: { key: string }) => rawObjects.get(ref.key),
  }
}

function makeProPublication(
  games: SyntheticGame[],
  {
    throughMs = Date.parse('2026-07-01T00:00:00.000Z'),
    asOfMs,
    modelConfigHash = 'cfg-v1',
    extraTeams = [],
    dropTeams = [],
    overrides = {},
  }: {
    throughMs?: number
    asOfMs?: number
    modelConfigHash?: string
    extraTeams?: string[]
    dropTeams?: string[]
    overrides?: Partial<ProPublication>
  } = {},
): ProPublication {
  const resolvedAsOfMs = asOfMs ?? throughMs
  const drop = new Set(dropTeams)
  const teamNames = [...new Set([...games.flatMap((g) => [g.blue, g.red]), ...extraTeams])].filter((t) => !drop.has(t))
  const teams = Object.fromEntries(teamNames.map((name, i) => [name, {
    predictiveRating: 1550 - i * 5,
    predictiveUncertainty: 45,
    withinLeagueUncertainty: 35,
    leagueBridgeUncertainty: 28,
    league: 'LCK',
    leagueVariance: 0.04,
    rawLogit: 0.1,
  }]))
  const history = Object.fromEntries(teamNames.map((name) => [name, { '2026-07-01': teams[name]!.predictiveRating }]))
  const gamePredictions = Object.fromEntries(games.map((g) => [g.id, [g.blue, g.prob] as [string, number]]))
  return {
    modelVersion: 'p1-state-space-v1',
    rulesVersion: proRulesVersion,
    modelConfigHash,
    asOfMs: resolvedAsOfMs,
    throughMs,
    edge: 0.02,
    meta: [0, 1, 0],
    quadrature: [[0, 1]],
    uncertaintyLevel: '1sigma-68',
    teams,
    history,
    gamePredictions,
    ...overrides,
  }
}

function makeBaseGames(count = 20): SyntheticGame[] {
  const teams = Array.from({ length: 10 }, (_, i) => `Team${i + 1}`)
  return Array.from({ length: count }, (_, i) => {
    const blue = teams[i % teams.length]!
    const red = teams[(i + 1) % teams.length]!
    const blueWon: 0 | 1 = i % 3 === 0 ? 0 : 1
    return {
      id: `g${i + 1}`,
      date: `2026-06-${String(1 + (i % 28)).padStart(2, '0')}`,
      blue,
      red,
      blueWon,
      prob: blueWon === 1 ? 0.65 : 0.35,
    }
  })
}

async function seedPublishedModel(
  client: BucketClient,
  pro: ProPublication,
  receipt: RawSourceReceipt,
  trainedAt: string,
  previousSha256: string | null = null,
) {
  const dir = await mkdtemp(join(tmpdir(), 'pro-seed-'))
  try {
    const file = join(dir, 'pro.json')
    await writeFile(file, JSON.stringify(pro))
    const digest = await uploadProModel(file, { config: BUCKET_CONFIG, client })
    const pointer: ProModelPointer = {
      schemaVersion: 1,
      sha256: digest,
      previousSha256,
      trainedAt,
      throughMs: pro.throughMs,
      games: Object.keys(pro.gamePredictions ?? {}).length,
      source: {
        generationId: receipt.generationId,
        rawIdentityDigest: receipt.rawIdentityDigest,
        sourceReceiptDigest: receipt.sourceReceiptDigest,
        matchFilesDigest: matchFilesDigest(receipt),
      },
      checks: { passed: true },
    }
    const write = await writeBucketJson(PRO_MODEL_POINTER_KEY, pointer, { config: BUCKET_CONFIG, client })
    assert.equal(write.written, true)
    return { digest, pointer }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function fakeTrainer(proOrText: ProPublication | string, onCall?: () => void) {
  return async ({ outDir }: { outDir: string }) => {
    onCall?.()
    await mkdir(outDir, { recursive: true })
    const outPath = join(outDir, 'pro.json')
    const text = typeof proOrText === 'string' ? proOrText : JSON.stringify(proOrText)
    await writeFile(outPath, text)
    return { proJsonPath: outPath, peakRssBytes: 128 * 1024 * 1024 }
  }
}

function collectLogs() {
  const lines: string[] = []
  const logger = {
    log(line: string) { lines.push(line) },
    warn() {},
    error() {},
  }
  const metric = (): ProTrainMetric => {
    const line = lines.find((entry) => entry.startsWith('PRO_TRAIN_METRIC '))
    assert.ok(line, `Expected PRO_TRAIN_METRIC log line, got: ${lines.join(' | ')}`)
    return JSON.parse(line.slice('PRO_TRAIN_METRIC '.length)) as ProTrainMetric
  }
  return { logger, lines, metric }
}

test('scheduled pro-train skips when not due yet (reads only pointer) and when match files are unchanged', async () => {
  const client = memoryBucket()
  const baseGames = makeBaseGames(20)
  const rawAuth = buildRawAuthorityFixture('gen-1', baseGames)
  const basePro = makeProPublication(baseGames, { throughMs: Date.parse('2026-07-01T00:00:00.000Z') })
  const { digest } = await seedPublishedModel(client, basePro, rawAuth.receipt, '2026-07-01T02:23:00.000Z')

  let rawReads = 0
  let pythonCalls = 0
  client.gets.length = 0

  // 1. Not due yet (48h < 71h): exits after reading ONLY the pointer.
  const logs1 = collectLogs()
  const notDue = await runProTrain({
    bucketConfig: BUCKET_CONFIG,
    bucketClient: client,
    now: () => new Date('2026-07-03T02:23:00.000Z'),
    logger: logs1.logger,
    readRawAuthority: async () => { rawReads += 1; return rawAuth },
    runPython: fakeTrainer(basePro, () => { pythonCalls += 1 }),
  })
  assert.equal(notDue.status, 'unchanged')
  assert.equal(notDue.reason, 'not-due-yet')
  assert.equal(rawReads, 0, 'not-due run must not read raw authority')
  assert.equal(pythonCalls, 0, 'not-due run must not start Python')
  assert.deepEqual(client.gets, ['rankings/pro-models/current.json'], 'not-due run must read only the pointer')
  assert.equal(logs1.metric().result, 'unchanged')
  assert.equal(logs1.metric().reason, 'not-due-yet')
  assert.equal(logs1.metric().digest, digest)

  // 2. Due (>= 71h) but match files are identical: skips training without materializing or running Python.
  const logs2 = collectLogs()
  let materializeCalls = 0
  const unchanged = await runProTrain({
    bucketConfig: BUCKET_CONFIG,
    bucketClient: client,
    now: () => new Date('2026-07-04T02:23:00.000Z'),
    logger: logs2.logger,
    readRawAuthority: async () => { rawReads += 1; return rawAuth },
    materializeRaw: async () => { materializeCalls += 1; throw new Error('should not materialize') },
    runPython: fakeTrainer(basePro, () => { pythonCalls += 1 }),
  })
  assert.equal(unchanged.status, 'unchanged')
  assert.equal(unchanged.reason, 'match-files-unchanged')
  assert.equal(rawReads, 1)
  assert.equal(materializeCalls, 0)
  assert.equal(pythonCalls, 0)
  assert.equal(logs2.metric().result, 'unchanged')
  assert.equal(logs2.metric().reason, 'match-files-unchanged')
})

test('scheduled pro-train accepts ordinary new data when due, uploads before pointer, and updates pointer', async () => {
  const client = memoryBucket()
  const baseGames = makeBaseGames(20)
  const rawAuth1 = buildRawAuthorityFixture('gen-1', baseGames)
  const basePro = makeProPublication(baseGames, { throughMs: Date.parse('2026-07-01T00:00:00.000Z') })
  const { digest: firstDigest } = await seedPublishedModel(client, basePro, rawAuth1.receipt, '2026-07-01T02:23:00.000Z')

  // Ordinary new data: 3 new games appended on a later date; historical pre-game predictions stay identical.
  const nextGames: SyntheticGame[] = [
    ...baseGames,
    { id: 'g21', date: '2026-07-02', blue: 'Team1', red: 'Team2', blueWon: 1, prob: 0.62 },
    { id: 'g22', date: '2026-07-03', blue: 'Team3', red: 'Team4', blueWon: 0, prob: 0.44 },
    { id: 'g23', date: '2026-07-04', blue: 'Team5', red: 'Team6', blueWon: 1, prob: 0.58 },
  ]
  const rawAuth2 = buildRawAuthorityFixture('gen-2', nextGames)
  const nextPro = makeProPublication(nextGames, {
    throughMs: Date.parse('2026-07-04T00:00:00.000Z'),
    modelConfigHash: 'cfg-v2',
  })

  let uploadedBeforePointer = false
  const logs = collectLogs()
  const trained = await runProTrain({
    bucketConfig: BUCKET_CONFIG,
    bucketClient: client,
    now: () => new Date('2026-07-04T02:23:00.000Z'),
    logger: logs.logger,
    readRawAuthority: async () => rawAuth2,
    runPython: fakeTrainer(nextPro),
    beforePointerWrite: ({ digest }) => {
      assert.ok(client.objects.has(`rankings/pro-models/${digest}.json`), 'model file must be uploaded before pointer write')
      uploadedBeforePointer = true
    },
  })

  assert.equal(uploadedBeforePointer, true)
  assert.equal(trained.status, 'trained')
  assert.ok(trained.digest && trained.digest !== firstDigest)
  const stored = await readProModelPointer({ config: BUCKET_CONFIG, client })
  assert.equal(stored.found, true)
  if (stored.found) {
    assert.equal(stored.pointer.sha256, trained.digest)
    assert.equal(stored.pointer.previousSha256, firstDigest)
    assert.equal(stored.pointer.games, 23)
    assert.equal(stored.pointer.throughMs, Date.parse('2026-07-04T00:00:00.000Z'))
    assert.equal(stored.pointer.source.generationId, 'gen-2')
  }
  const m = logs.metric()
  assert.equal(m.result, 'trained')
  assert.equal(m.games, 23)
  assert.equal(m.digest, trained.digest)
  assert.equal(m.reason, null)
})

test('the first scheduled run compares with the P1 file behind the live pages', async () => {
  const client = memoryBucket()
  const games = makeBaseGames(20)
  const raw = buildRawAuthorityFixture('gen-1', games)
  const dir = await mkdtemp(join(tmpdir(), 'pro-first-'))
  try {
    const file = join(dir, 'pro.json')
    await writeFile(file, JSON.stringify(makeProPublication(games)))
    const live = await uploadProModel(file, { config: BUCKET_CONFIG, client })
    await writeBucketJson('generations/gen-1/manifest.json', { model: { version: 'p1-state-space-v1', configHash: live } }, { config: BUCKET_CONFIG, client })
    const run = (trained: SyntheticGame[]) => runProTrain({
      bucketConfig: BUCKET_CONFIG, bucketClient: client, now: () => new Date('2026-07-04T00:40:00.000Z'),
      logger: collectLogs().logger, readRawAuthority: async () => raw, runPython: fakeTrainer(makeProPublication(trained)),
    })
    await assert.rejects(run(games.slice(0, 19)), (error: unknown) => error instanceof ProTrainRejectionError && error.reason === 'games-decreased')
    assert.equal((await readProModelPointer({ config: BUCKET_CONFIG, client })).found, false)
    assert.equal((await run(games)).pointer?.previousSha256, live)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('the trainer process never receives the bucket credentials', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pro-env-'))
  try {
    const script = join(dir, 'python')
    await writeFile(script, '#!/bin/sh\nprintf \'{"proJson":"%s"}\' "$SECRET_ACCESS_KEY|$ACCESS_KEY_ID|$RAILWAY_SERVICE_ID"\n', { mode: 0o755 })
    const result = await defaultRunPythonTrainer({
      dataDir: dir, outDir: dir, timeoutMs: 10_000,
      env: { PATH: process.env.PATH, PRO_TRAIN_PYTHON: script, SECRET_ACCESS_KEY: 'secret', ACCESS_KEY_ID: 'key', RAILWAY_SERVICE_ID: 'svc' },
    })
    assert.equal(result.proJsonPath, '||svc')
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('ordinary corrections pass: a renamed team, swapped sides, a deleted duplicate; unmatched games do not', () => {
  const games: SyntheticGame[] = Array.from({ length: 400 }, (_, i) => ({
    id: `g${i}`, date: '2026-06-01', blue: i % 10 === 0 ? 'Keyd Stars' : `Blue${i % 100}`, red: `Red${i % 100}`,
    blueWon: i % 4 === 0 ? 0 : 1, prob: i % 4 === 0 ? 0.3 : 0.7,
  }))
  const current = makeProPublication(games)
  const check = (next: SyntheticGame[], results = next) => validateProCandidate({
    candidateText: JSON.stringify(makeProPublication(next)), nowMs: Date.parse('2026-07-04T00:00:00Z'), current,
    gameOutcomes: new Map(results.map((g) => [g.id, { blueWon: g.blueWon, red: g.red }])),
  })
  for (const name of ['Vivo Keyd Stars', 'A Brand New Name']) {
    const renamed = check(games.map((g) => ({ ...g, blue: g.blue === 'Keyd Stars' ? name : g.blue })))
    assert.equal(renamed.ok, true, renamed.summary.detail)
    assert.equal(renamed.summary.meanAbsPredictionDiff, 0)
  }
  const swapped = check(games.map((g, i) => (i < 40
    ? { ...g, blue: g.red, red: g.blue, blueWon: g.blueWon === 1 ? 0 as const : 1 as const, prob: Number((1 - g.prob).toFixed(6)) } : g)))
  assert.equal(swapped.ok, true, swapped.summary.detail)
  assert.equal(swapped.summary.currentLogLoss, swapped.summary.candidateLogLoss)
  assert.equal(check(games.slice(0, 399)).ok, true, 'one deleted duplicate is a correction')
  assert.equal(check(games.slice(0, 390)).summary.reason, 'games-decreased')
  assert.equal(check([...games.slice(0, 390), ...games.slice(0, 20).map((g) => ({ ...g, id: `new-${g.id}` }))]).summary.reason, 'games-decreased', 'new games must not hide lost ones')
  assert.equal(check(games, []).summary.reason, 'games-unmatched')
  assert.equal(check(games.slice(0, 20), games).summary.reason, 'games-unmatched')
})

test('every automatic rejection check fails non-zero and leaves pro-models/current.json untouched', async () => {
  const baseGames = makeBaseGames(20)
  const nextGames: SyntheticGame[] = [
    ...baseGames,
    { id: 'g21', date: '2026-07-02', blue: 'Team1', red: 'Team2', blueWon: 1, prob: 0.62 },
  ]
  const rawAuth2 = buildRawAuthorityFixture('gen-2', nextGames)
  const baseThroughMs = Date.parse('2026-07-01T00:00:00.000Z')
  const nextThroughMs = Date.parse('2026-07-02T00:00:00.000Z')

  const cases: Array<{ name: string; expectedReason: string; candidate: ProPublication | string }> = [
    {
      name: 'parse / assertProPublication fails',
      expectedReason: 'invalid-publication',
      candidate: JSON.stringify({ rulesVersion: 999 }),
    },
    {
      name: 'fewer games than current',
      expectedReason: 'games-decreased',
      candidate: makeProPublication(baseGames.slice(0, 19), { throughMs: nextThroughMs }),
    },
    {
      name: 'throughMs moved backwards',
      expectedReason: 'through-ms-regressed',
      candidate: makeProPublication(nextGames, { throughMs: baseThroughMs - 4 * 86_400_000 }),
    },
    {
      name: 'too many known teams missing',
      expectedReason: 'missing-teams',
      candidate: makeProPublication(nextGames, { throughMs: nextThroughMs, dropTeams: ['Team9', 'Team10'] }),
    },
    {
      name: 'walk-forward predictions diverged beyond tolerance',
      expectedReason: 'shared-predictions-diverged',
      candidate: makeProPublication(
        nextGames.map((g) => ({ ...g, prob: g.blueWon === 1 ? 0.51 : 0.49 })),
        { throughMs: nextThroughMs },
      ),
    },
    {
      name: 'log loss regressed on shared games',
      expectedReason: 'log-loss-regressed',
      // Shift every shared prediction slightly toward 0.5 (within 0.02 meanAbsDiff, same accuracy, worse log loss > 0.005).
      candidate: makeProPublication(
        nextGames.map((g) => ({ ...g, prob: g.blueWon === 1 ? 0.631 : 0.369 })),
        { throughMs: nextThroughMs },
      ),
    },
    {
      name: 'accuracy regressed on shared games',
      expectedReason: 'accuracy-regressed',
      // Make one game flip across 0.5 while staying within meanAbsDiff (0.02) and outlierShare (<= 5% = 1/20).
      candidate: (() => {
        const altered = nextGames.map((g, i) => (i === 0 ? { ...g, prob: 0.51 } : g))
        return makeProPublication(altered, { throughMs: nextThroughMs })
      })(),
    },
    {
      name: 'out-of-range rating value',
      expectedReason: 'out-of-range',
      candidate: (() => {
        const bad = makeProPublication(nextGames, { throughMs: nextThroughMs })
        bad.teams.Team1!.predictiveRating = 9999
        return bad
      })(),
    },
  ]

  for (const tc of cases) {
    const client = memoryBucket()
    // For the accuracy regression case, set game 0 in basePro near the 0.5 boundary (0.495 vs outcome 0 -> correct)
    // so flipping it to 0.505 changes accuracy by 5% while meanAbsDiff=0.0005 and logLossDelta < 0.002.
    const seedGames = tc.expectedReason === 'accuracy-regressed'
      ? baseGames.map((g, i) => (i === 0 ? { ...g, blueWon: 0 as const, prob: 0.495 } : g))
      : baseGames
    const seedPro = makeProPublication(seedGames, { throughMs: baseThroughMs })
    const raw1 = buildRawAuthorityFixture('gen-1', seedGames)
    const raw2 = buildRawAuthorityFixture('gen-2', [...seedGames, { id: 'g21', date: '2026-07-02', blue: 'Team1', red: 'Team2', blueWon: 1, prob: 0.62 }])
    const { digest: originalDigest } = await seedPublishedModel(client, seedPro, raw1.receipt, '2026-07-01T02:23:00.000Z')
    const candidate = tc.expectedReason === 'accuracy-regressed'
      ? makeProPublication(
          [...seedGames.map((g, i) => (i === 0 ? { ...g, prob: 0.505 } : g)), { id: 'g21', date: '2026-07-02', blue: 'Team1', red: 'Team2', blueWon: 1, prob: 0.62 }],
          { throughMs: nextThroughMs },
        )
      : tc.candidate

    const logs = collectLogs()
    await assert.rejects(
      runProTrain({
        bucketConfig: BUCKET_CONFIG,
        bucketClient: client,
        now: () => new Date('2026-07-04T02:23:00.000Z'),
        logger: logs.logger,
        readRawAuthority: async () => (tc.expectedReason === 'accuracy-regressed' ? raw2 : rawAuth2),
        runPython: fakeTrainer(candidate),
      }),
      (err: unknown) => err instanceof ProTrainRejectionError && err.reason === tc.expectedReason,
      `Expected rejection ${tc.expectedReason} for case "${tc.name}"`,
    )
    const stored = await readProModelPointer({ config: BUCKET_CONFIG, client })
    assert.equal(stored.found, true)
    if (stored.found) assert.equal(stored.pointer.sha256, originalDigest, `pointer must stay unchanged on ${tc.name}`)
    assert.equal(logs.metric().result, 'rejected')
    assert.equal(logs.metric().reason, tc.expectedReason)
  }
})

test('crash between upload and pointer write leaves old pointer intact, and two concurrent runs cannot overwrite each other', async () => {
  const client = memoryBucket()
  const baseGames = makeBaseGames(20)
  const rawAuth1 = buildRawAuthorityFixture('gen-1', baseGames)
  const nextGames: SyntheticGame[] = [
    ...baseGames,
    { id: 'g21', date: '2026-07-02', blue: 'Team1', red: 'Team2', blueWon: 1, prob: 0.62 },
  ]
  const rawAuth2 = buildRawAuthorityFixture('gen-2', nextGames)
  const basePro = makeProPublication(baseGames, { throughMs: Date.parse('2026-07-01T00:00:00.000Z') })
  const nextPro = makeProPublication(nextGames, { throughMs: Date.parse('2026-07-02T00:00:00.000Z'), modelConfigHash: 'cfg-v2' })
  const { digest: firstDigest } = await seedPublishedModel(client, basePro, rawAuth1.receipt, '2026-07-01T02:23:00.000Z')

  // 1. Simulated crash right after uploadProModel, before pointer write.
  let uploadedDigest = ''
  const logsCrash = collectLogs()
  await assert.rejects(
    runProTrain({
      bucketConfig: BUCKET_CONFIG,
      bucketClient: client,
      now: () => new Date('2026-07-04T02:23:00.000Z'),
      logger: logsCrash.logger,
      readRawAuthority: async () => rawAuth2,
      runPython: fakeTrainer(nextPro),
      beforePointerWrite: ({ digest }) => {
        uploadedDigest = digest
        throw new Error('simulated crash after upload')
      },
    }),
    /simulated crash after upload/,
  )
  assert.ok(client.objects.has(`rankings/pro-models/${uploadedDigest}.json`), 'uploaded file remains in bucket')
  const afterCrash = await readProModelPointer({ config: BUCKET_CONFIG, client })
  assert.equal(afterCrash.found && afterCrash.pointer.sha256, firstDigest, 'pointer stays on previous model after crash')
  assert.equal(logsCrash.metric().result, 'failed')

  // 2. Two runs at once: both read the same initial pointer ETag; one writes first, the second fails with pointer-conflict.
  let releaseFirst!: () => void
  const firstAtGate = new Promise<void>((resolve) => { releaseFirst = resolve })
  let signalFirstArrived!: () => void
  const waitFirstArrived = new Promise<void>((resolve) => { signalFirstArrived = resolve })

  const nextProB = makeProPublication(nextGames, { throughMs: Date.parse('2026-07-02T00:00:00.000Z'), modelConfigHash: 'cfg-v2b' })
  const logsA = collectLogs()
  const logsB = collectLogs()

  const runA = runProTrain({
    bucketConfig: BUCKET_CONFIG,
    bucketClient: client,
    now: () => new Date('2026-07-04T02:23:00.000Z'),
    logger: logsA.logger,
    readRawAuthority: async () => rawAuth2,
    runPython: fakeTrainer(nextPro),
    beforePointerWrite: async () => {
      signalFirstArrived()
      await firstAtGate
    },
  })

  await waitFirstArrived
  // Run B starts and completes while Run A is paused before writing the pointer.
  const resultB = await runProTrain({
    bucketConfig: BUCKET_CONFIG,
    bucketClient: client,
    now: () => new Date('2026-07-04T02:23:05.000Z'),
    logger: logsB.logger,
    readRawAuthority: async () => rawAuth2,
    runPython: fakeTrainer(nextProB),
  })
  assert.equal(resultB.status, 'trained')

  // Now let Run A proceed: its conditional If-Match must fail with pointer-conflict!
  releaseFirst()
  await assert.rejects(runA, /Concurrent update/)
  assert.equal(logsA.metric().result, 'failed')
  assert.equal(logsA.metric().reason, 'pointer-conflict')

  // Pointer still holds Run B's digest untouched.
  const finalPtr = await readProModelPointer({ config: BUCKET_CONFIG, client })
  assert.equal(finalPtr.found && finalPtr.pointer.sha256, resultB.digest)
})

test('RANKING_PRO_MODEL_SHA256=auto waits for the daily rebuild, stays cheap on hourly runs, resolves once for the child, and fails safely on missing/damaged pointer', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pro-model-auto-'))
  try {
    const digestA = 'a'.repeat(64)
    const digestB = 'b'.repeat(64)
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
    const readKeys: string[] = []
    let etagSeq = 0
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

    const childCalls: Array<{ cause: string; proEnv?: string }> = []
    const runOnce = async ({ at, env = {}, events = [] }: {
      at: string
      env?: Record<string, string | undefined>
      events?: unknown[]
    }) => {
      const leaseEtag = `"lease-${++etagSeq}"`
      return runRefreshOnce({
        env: { ...baseEnv, ...env },
        now: () => new Date(at),
        bucketConfig: BUCKET_CONFIG,
        bucketClient: {} as never,
        logger: { log() {}, warn() {}, error() {} },
        publishRolloutEvidence: async () => ({ status: 'skipped' }),
        acquireLease: async () => ({ acquired: true, lease: { owner: 'o', fencingToken: 1, expiresAt: new Date(Date.parse(at) + 45 * 60_000).toISOString() }, etag: leaseEtag, promotionEtag: leaseEtag }),
        renewLease: async () => ({ renewed: true, lease: { owner: 'o', fencingToken: 1, expiresAt: new Date(Date.parse(at) + 45 * 60_000).toISOString() }, etag: leaseEtag, promotionEtag: leaseEtag }),
        assertLease: async () => ({ lease: { owner: 'o', fencingToken: 1 }, etag: leaseEtag }),
        releaseLease: async () => ({ released: true }),
        readBucketJson: async (key: string) => {
          readKeys.push(key)
          const hit = remote.get(key)
          return hit ? { found: true, value: structuredClone(hit.value), etag: hit.etag } : { found: false }
        },
        writeBucketJson: async (key: string, value: unknown) => ({ written: true, etag: putRemote(key, value) }),
        fetchProbe: async () => ({ checkedAt: at, coverageComplete: true, coverageStart: at, coverageEnd: at, events, requestCount: 1, retryCount: 0 }),
        readJson: async () => ({ matches: [] }),
        runChild: async (input: Record<string, unknown>) => {
          const childEnv = input.env as Record<string, string | undefined>
          childCalls.push({ cause: String(input.cause), proEnv: childEnv[PRO_MODEL_ENV] })
          await writeFile(String(input.metricsPath), JSON.stringify({
            schemaVersion: 1, runId: input.runId, mode: 'gated', cause: String(input.cause), result: 'completed',
            startedAt: at, finishedAt: at, durationMs: 1000,
            stages: [
              { name: 'crunch', result: 'completed', output: { incremental: false, fullSnapshotWritten: true } },
              { name: 'semantic-parity', result: 'not-applicable', output: { parity: null } },
              { name: 'promotion', result: 'completed', output: { promotedAt: at } },
              { name: 'full-audit-receipt', result: 'completed', output: { status: 'uploaded' } },
            ],
            coordination: { owner: 'o', fencingToken: 1, etag: String(input.promotionEtag) },
          }))
        },
      })
    }

    // 1. Hourly run with missing pointer: must stay cheap, NOT read pointer, NOT fail, and NOT rebuild.
    readKeys.length = 0
    await runOnce({ at: '2026-07-01T01:00:00.000Z', env: { [PRO_MODEL_ENV]: PRO_MODEL_AUTO } })
    assert.equal(childCalls.length, 0)
    assert.equal(readKeys.includes(PRO_MODEL_POINTER_KEY), false, 'hourly run must not read pro-models/current.json')

    // 2. New pointer appears pointing to digestB: hourly run with "auto" must STILL wait for the daily rebuild!
    putRemote(PRO_MODEL_POINTER_KEY, {
      schemaVersion: 1,
      sha256: digestB,
      previousSha256: digestA,
      trainedAt: '2026-07-01T02:23:00.000Z',
      throughMs: Date.parse('2026-07-01T00:00:00.000Z'),
      games: 20,
      source: { generationId: 'gen-1', rawIdentityDigest: '1'.repeat(64), sourceReceiptDigest: '2'.repeat(64) },
      checks: { passed: true },
    })
    readKeys.length = 0
    await runOnce({ at: '2026-07-01T03:00:00.000Z', env: { [PRO_MODEL_ENV]: PRO_MODEL_AUTO } })
    assert.equal(childCalls.length, 0, 'new pointer under auto must wait for the daily rebuild')
    assert.equal(readKeys.includes(PRO_MODEL_POINTER_KEY), false)

    // 3. Daily rebuild due at +24h: resolves pointer ONCE and passes concrete digestB to the child.
    readKeys.length = 0
    await runOnce({ at: '2026-07-02T00:00:00.000Z', env: { [PRO_MODEL_ENV]: PRO_MODEL_AUTO } })
    assert.equal(childCalls.length, 1)
    assert.equal(childCalls[0]!.cause, 'daily-audit')
    assert.equal(childCalls[0]!.proEnv, digestB, 'child must receive resolved SHA-256, not "auto"')
    assert.equal(readKeys.filter((k) => k === PRO_MODEL_POINTER_KEY).length, 1, 'pointer resolved exactly once')

    // 4. Daily rebuild with damaged pointer: fails BEFORE starting child (never falls back to built-in ratings).
    putRemote(PRO_MODEL_POINTER_KEY, { schemaVersion: 1, sha256: 'not-a-digest' })
    await assert.rejects(
      runOnce({ at: '2026-07-03T00:00:00.000Z', env: { [PRO_MODEL_ENV]: PRO_MODEL_AUTO } }),
      /Invalid Pro model pointer/,
    )
    assert.equal(childCalls.length, 1, 'damaged pointer must stop before launching child')

    // 5. Daily rebuild with missing pointer: fails BEFORE starting child.
    remote.delete(PRO_MODEL_POINTER_KEY)
    await assert.rejects(
      runOnce({ at: '2026-07-03T01:00:00.000Z', env: { [PRO_MODEL_ENV]: PRO_MODEL_AUTO } }),
      /requires pro-models\/current\.json/,
    )
    assert.equal(childCalls.length, 1, 'missing pointer must stop before launching child')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('refresh-data-if-changed.mjs run directly with auto resolves the pointer and fails clearly when missing or damaged', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pro-model-direct-auto-'))
  try {
    const client = memoryBucket()
    const baseGames = makeBaseGames(2)
    const rawAuth = buildRawAuthorityFixture('gen-1', baseGames)
    const pro = makeProPublication(baseGames, { throughMs: Date.parse('2026-06-29T00:00:00.000Z') })
    const rawDir = join(root, 'raw')
    let run = 0
    let downloads = 0

    const runDirect = async () => {
      run += 1
      const owner = 'refresh'
      const leaseKey = 'ops/refresh-lease.json'
      const lease = await acquireBucketLease(leaseKey, { config: BUCKET_CONFIG, client, owner, ttlMs: 60_000 }) as { lease: { fencingToken: number }; etag: string }
      return refreshDataIfChanged([
        '--raw-dir', rawDir, '--manifest', join(rawDir, 'manifest.json'), '--state', join(rawDir, 'refresh-state.json'),
        '--staging-dir', join(root, `staging-${run}`), '--output', join(root, 'full.json'), '--public-data-dir', join(root, 'public'), '--end', '2026-06-29',
      ], {
        bucketClient: client,
        bucketConfig: BUCKET_CONFIG,
        env: {
          PATH: process.env.PATH,
          RANKING_FORCE_REFRESH: 'true',
          [PRO_MODEL_ENV]: PRO_MODEL_AUTO,
          RANKING_REFRESH_FENCING_TOKEN: String(lease.lease.fencingToken),
          RANKING_REFRESH_LEASE_KEY: leaseKey,
          RANKING_REFRESH_LEASE_OWNER: owner,
          RANKING_REFRESH_PROMOTION_ETAG: lease.etag,
        },
        run: async (_command: string, args: string[]) => {
          downloads += 1
          const outDir = args[args.indexOf('--out-dir') + 1]!
          const csv = join(outDir, '2026.csv')
          await mkdir(outDir, { recursive: true })
          await writeFile(csv, [
            'gameid,date,year,league,split,playoffs,patch,position,side,teamname,result,kills,totalgold',
            'g1,2026-06-29,2026,LCK,Summer,0,26.13,team,Blue,Team1,1,18,65000',
            'g1,2026-06-29,2026,LCK,Summer,0,26.13,team,Red,Team2,0,10,58000',
          ].join('\n'))
          await writeFile(args[args.indexOf('--manifest') + 1]!, JSON.stringify({
            schemaVersion: 1, generatedAt: '2026-06-29T00:00:00.000Z', start: '2026-01-01', end: '2026-06-29',
            files: { oracleCsv: [csv], leaguepediaJson: [], lolEsportsJson: [] },
            sources: { oracle: { status: 'downloaded', downloadedCount: 1 } }, warnings: [],
          }))
        },
      })
    }

    // Missing pointer -> fails before any download.
    await assert.rejects(runDirect(), /requires pro-models\/current\.json/)
    assert.equal(downloads, 0)

    // Damaged pointer -> fails before any download.
    await writeBucketJson(PRO_MODEL_POINTER_KEY, { schemaVersion: 1, sha256: 'bad' }, { config: BUCKET_CONFIG, client })
    await assert.rejects(runDirect(), /Invalid Pro model pointer/)
    assert.equal(downloads, 0)

    // Valid pointer + model -> publishes p1-state-space-v1 with the resolved SHA-256.
    const { digest } = await seedPublishedModel(client, pro, rawAuth.receipt, '2026-06-29T02:23:00.000Z')
    assert.equal(await resolveProModelDigest({ env: { [PRO_MODEL_ENV]: PRO_MODEL_AUTO }, config: BUCKET_CONFIG, client }), digest)
    assert.equal((await loadProModel({ env: { [PRO_MODEL_ENV]: PRO_MODEL_AUTO }, config: BUCKET_CONFIG, client }))?.modelConfigHash, digest)
    const result = await runDirect()
    assert.equal(result.incrementalAction, 'publish-full')
    const active = await readActiveContentAddressedGeneration({ config: BUCKET_CONFIG, client })
    assert.equal(active.found, true)
    if (active.found) {
      assert.equal((active.manifest.model as { version: string }).version, 'p1-state-space-v1')
      assert.equal((active.manifest.model as { configHash: string }).configHash, digest)
    }
    // Check that digest matches sha256 of stored model bytes.
    const storedBytes = client.objects.get(`rankings/pro-models/${digest}.json`)!.bytes
    assert.equal(createHash('sha256').update(storedBytes).digest('hex'), digest)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
