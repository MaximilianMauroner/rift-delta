import assert from 'node:assert/strict'
import { appendFile, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { analyzeChampions, createChampionAccumulator } from '../src/domains/champions/analyze.ts'
import {
  parsePublishedChampionDetail,
  parsePublishedChampionsIndex,
} from '../src/domains/champions/published.ts'
import { demoDataset } from '../tools/champions/demo.ts'
import {
  convertArchiveToChampions,
  extractMatchFromArchiveFile,
  normalizeArchiveMatch,
} from '../tools/champions/convert-archive.ts'
import {
  analyzeNormalizedStream,
  publishChampions,
} from '../tools/champions/publish.ts'
import { loadStaticChampionCatalog } from '../tools/champions/catalog.ts'
import { loadOrCreatePlayerKeySecret, loadSamplingFrame, playerKeyHasher } from '../tools/champions/sampling-frame.ts'
import { readGames, updateGames } from '../tools/champions/games.ts'
import { buildSet, scanGames, scopes, writeInventory } from '../tools/champions/windows.ts'
import { parseInventory } from '../src/domains/champions/inventory.ts'

const ROLES = ['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY'] as const
const CHAMP_NAMES: Record<number, string> = {
  1: 'Annie',
  2: 'Olaf',
  4: 'TwistedFate',
  9: 'FiddleSticks',
  62: 'MonkeyKing',
  103: 'Ahri',
  126: 'Jayce',
  145: 'Kaisa',
  266: 'Aatrox',
  897: 'KSante',
  236: 'Lucian',
  412: 'Thresh',
}

function makeRawMatch(params: {
  matchId: string
  patch?: string
  queueId?: number
  duration?: number
  startMs?: number
  winnerTeamId?: 100 | 200
  earlySurrender?: boolean
  endOfGameResult?: string
  blueIds?: number[]
  redIds?: number[]
  duplicateBlueRole?: boolean
  /** Ban champion IDs per team; Riot writes -1 for an empty ban. */
  bans?: [number[], number[]]
}) {
  const startMs = params.startMs ?? Date.parse('2026-12-06T12:00:00.000Z')
  const duration = params.duration ?? 1680
  const winnerTeamId = params.winnerTeamId ?? 100
  const blueIds = params.blueIds ?? [266, 62, 103, 145, 412]
  const redIds = params.redIds ?? [897, 9, 4, 236, 1]

  const participants = [
    ...blueIds.map((champId, idx) => ({
      participantId: idx + 1,
      teamId: 100,
      championId: champId,
      championName: CHAMP_NAMES[champId] ?? `Champ${champId}`,
      teamPosition: params.duplicateBlueRole && idx === 1 ? 'TOP' : ROLES[idx],
      win: winnerTeamId === 100,
      gameEndedInEarlySurrender: Boolean(params.earlySurrender && idx === 0),
      puuid: `secret-puuid-blue-${idx}`,
      riotIdGameName: `PrivatePlayer${idx}`,
      physicalDamageDealtToChampions: 14_000,
      magicDamageDealtToChampions: 4_000,
      trueDamageDealtToChampions: 2_000,
    })),
    ...redIds.map((champId, idx) => ({
      participantId: idx + 6,
      teamId: 200,
      championId: champId,
      championName: CHAMP_NAMES[champId] ?? `Champ${champId}`,
      teamPosition: ROLES[idx],
      win: winnerTeamId === 200,
      gameEndedInEarlySurrender: false,
      puuid: `secret-puuid-red-${idx}`,
      riotIdGameName: `PrivateEnemy${idx}`,
      physicalDamageDealtToChampions: 5_000,
      magicDamageDealtToChampions: 13_000,
      trueDamageDealtToChampions: 2_000,
    })),
  ]

  return {
    metadata: { matchId: params.matchId, participants: ['secret-puuid-list'] },
    info: {
      gameVersion: `${params.patch ?? '16.23'}.100.200`,
      queueId: params.queueId ?? 420,
      mapId: 11,
      platformId: params.matchId.split('_')[0],
      gameStartTimestamp: startMs,
      gameEndTimestamp: startMs + duration * 1000,
      gameDuration: duration,
      endOfGameResult: params.endOfGameResult ?? 'GameComplete',
      participants,
      ...(params.bans ? { teams: params.bans.map((ids, i) => ({ teamId: 100 * (i + 1), bans: ids.map((championId, pickTurn) => ({ championId, pickTurn })) })) } : {}),
    },
  }
}

test('streaming match extractor skips huge timelines in either key order and handles string braces', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'champions-extract-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const rawMatch = makeRawMatch({ matchId: 'EUW1_1001' })
  // Include tricky braces and quotes inside a nested string field
  ;(rawMatch.info as Record<string, unknown>).gameName = 'teambuilder-match-{fake:"timeline"}'
  const bigTimeline = { frames: Array.from({ length: 400 }, (_, i) => ({ frame: i, payload: 'x'.repeat(500) })) }

  const matchFirst = join(dir, 'match-first.json.gz')
  await writeFile(matchFirst, gzipSync(JSON.stringify({ schemaVersion: 1, match: rawMatch, timeline: bigTimeline })))
  assert.deepEqual(await extractMatchFromArchiveFile(matchFirst), rawMatch)

  const timelineFirst = join(dir, 'timeline-first.json.gz')
  await writeFile(timelineFirst, gzipSync(JSON.stringify({ schemaVersion: 1, timeline: bigTimeline, match: rawMatch })))
  assert.deepEqual(await extractMatchFromArchiveFile(timelineFirst), rawMatch)

  const bareJson = join(dir, 'bare.json')
  await writeFile(bareJson, JSON.stringify(rawMatch))
  assert.deepEqual(await extractMatchFromArchiveFile(bareJson), rawMatch)
})

test('streaming converter filters platform/patch/remakes/early-surrenders, strips PII, clears duplicate roles, and records caveats', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'champions-convert-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const archiveDir = join(dir, 'archive')
  const matchesDir = join(archiveDir, 'matches')
  await mkdir(matchesDir, { recursive: true })

  const writeEnvelope = async (name: string, match: unknown) => {
    await writeFile(
      join(matchesDir, `${name}.json.gz`),
      gzipSync(JSON.stringify({ schemaVersion: 1, match, timeline: { info: { frames: [] } } })),
    )
  }

  // 2 valid EUW1 16.23 matches + 1 with duplicate role conflict
  await writeEnvelope('EUW1_1', makeRawMatch({ matchId: 'EUW1_1', winnerTeamId: 100, bans: [[50, -1, 51], [51, 99]] }))
  await writeEnvelope('EUW1_2', makeRawMatch({ matchId: 'EUW1_2', winnerTeamId: 200, startMs: Date.parse('2026-12-06T13:00:00.000Z') }))
  await writeEnvelope('EUW1_3', makeRawMatch({ matchId: 'EUW1_3', duplicateBlueRole: true, startMs: Date.parse('2026-12-06T14:00:00.000Z') }))
  // Duplicate matchId in another filename
  await writeEnvelope('EUW1_1_dup', makeRawMatch({ matchId: 'EUW1_1' }))
  // Excluded: wrong patch, wrong platform, wrong queue, early surrender, short remake (<300s), aborted, malformed
  await writeEnvelope('EUW1_oldpatch', makeRawMatch({ matchId: 'EUW1_4', patch: '16.22' }))
  await writeEnvelope('NA1_other', makeRawMatch({ matchId: 'NA1_5' }))
  await writeEnvelope('EUW1_flex', makeRawMatch({ matchId: 'EUW1_6', queueId: 440 }))
  await writeEnvelope('EUW1_early', makeRawMatch({ matchId: 'EUW1_7', earlySurrender: true }))
  await writeEnvelope('EUW1_remake', makeRawMatch({ matchId: 'EUW1_8', duration: 245 }))
  await writeEnvelope('EUW1_abort', makeRawMatch({ matchId: 'EUW1_9', endOfGameResult: 'Abort_Unexpected' }))
  await writeFile(join(matchesDir, 'EUW1_broken.json.gz'), gzipSync('{not valid json'))

  const ndjsonOut = join(dir, 'out.ndjson')
  const secretPath = join(dir, 'secrets', 'player-key')
  const meta = await convertArchiveToChampions({
    archiveDir,
    outputPath: ndjsonOut,
    platform: 'EUW1',
    patch: '16.23',
    caveat: 'Ladder-seeded Master+ EUW1 sample; not representative of all ranks.',
    minCellGames: 2,
    playerKeySecretPath: secretPath,
  })

  assert.equal(meta.archiveStats.filesScanned, 11)
  assert.equal(meta.archiveStats.matchesKept, 3)
  assert.equal(meta.archiveStats.roleConflictsCleared, 2)
  assert.equal(meta.archiveStats.excluded.duplicate, 1)
  assert.equal(meta.archiveStats.excluded.wrongPatch, 1)
  assert.equal(meta.archiveStats.excluded.wrongPlatform, 1)
  assert.equal(meta.archiveStats.excluded.wrongQueue, 1)
  assert.equal(meta.archiveStats.excluded.earlySurrender, 1)
  assert.equal(meta.archiveStats.excluded.remakeOrShort, 2)
  assert.equal(meta.archiveStats.excluded.malformed, 1)
  assert.match(meta.source.selectionDescription, /Ladder-seeded Master\+/)
  assert.match(meta.source.selectionDescription, /Excluded: 1 early surrenders, 2 remakes\/short/)
  assert.equal(meta.scope.rankSnapshotLabel, undefined)
  assert.equal(meta.samplingFrame.design, 'unspecified')
  assert.deepEqual(meta.archiveStats.shortGames, { under15Minutes: 0, surrendered: 0, surrenderedUnder15Minutes: 0 })

  // Verify champion name and Data Dragon id normalization (including FiddleSticks & MonkeyKing)
  assert.deepEqual(meta.champions['9'], { id: 9, name: 'Fiddlesticks', ddragonId: 'Fiddlesticks' })
  assert.deepEqual(meta.champions['62'], { id: 62, name: 'Wukong', ddragonId: 'MonkeyKing' })
  assert.deepEqual(meta.champions['897'], { id: 897, name: "K'Sante", ddragonId: 'KSante' })

  // Verify zero PII leaked to disk; only keyed opaque player hashes remain
  const serialized = await readFile(ndjsonOut, 'utf8')
  assert.doesNotMatch(serialized, /secret-puuid|PrivatePlayer|PrivateEnemy/)
  const keys = [...serialized.matchAll(/"playerKey":"([^"]+)"/g)].map(m => m[1]!)
  assert.equal(keys.length, 30)
  assert.equal(new Set(keys).size, 10, 'the same account maps to the same key across matches')
  assert.ok(keys.every(k => /^[A-Za-z0-9_-]{22}$/.test(k)))
  // Ban lists become distinct sorted champion IDs without the empty -1 slot; matches without teams carry none.
  const lines = serialized.trim().split('\n').map(line => JSON.parse(line) as { kind: string; match?: { matchId: string; bans?: number[] } })
  const banned = lines.filter(line => line.kind === 'match').map(line => [line.match!.matchId, line.match!.bans] as const)
  assert.deepEqual(banned.find(([id]) => id === 'EUW1_1')![1], [50, 51, 99])
  assert.ok(banned.filter(([id]) => id !== 'EUW1_1').every(([, bans]) => bans === undefined))

  // Verify --format json emits a valid ChampionDataset consumable directly by analyzeChampions
  const jsonOut = join(dir, 'out.json')
  await convertArchiveToChampions({
    archiveDir,
    outputPath: jsonOut,
    platform: 'EUW1',
    patch: '16.23',
    minCellGames: 2,
    format: 'json',
    playerKeySecretPath: secretPath,
  })
  const datasetJson: unknown = JSON.parse(await readFile(jsonOut, 'utf8'))

  // Every converted game carries its weight, and one without a positive weight stops the build.
  const ids = (datasetJson as { matches: Array<{ matchId: string }> }).matches.map(m => m.matchId)
  const convertWeighted = async (weights: number[]) => {
    const weighted: Array<number | undefined> = []
    await convertArchiveToChampions({
      archiveDir, outputPath: '', writeOutput: false, platform: 'EUW1', patch: '16.23', minCellGames: 2,
      playerKeySecretPath: secretPath, weightsByMatchId: new Map(weights.map((w, i) => [ids[i]!, w])),
      onMatch: match => { weighted.push(match.weight) },
    })
    return weighted
  }
  assert.deepEqual((await convertWeighted([0.5, 1, 1.5])).sort(), [0.5, 1, 1.5])
  await assert.rejects(convertWeighted([0, 1, 2]), /has no positive weight/)
  await assert.rejects(convertWeighted([1, 1]), /has no positive weight/)
  const directAnalysis = analyzeChampions(datasetJson)
  const { analysis: streamedAnalysis } = await analyzeNormalizedStream(ndjsonOut)
  assert.deepEqual(streamedAnalysis.championRoles, directAnalysis.championRoles)
  assert.deepEqual(streamedAnalysis.enemyMatchups, directAnalysis.enemyMatchups)
  assert.deepEqual(streamedAnalysis.allySynergies, directAnalysis.allySynergies)
  assert.deepEqual(streamedAnalysis.matchupSpread, directAnalysis.matchupSpread)
  assert.deepEqual(streamedAnalysis.coverage, directAnalysis.coverage)
})

test('streaming accumulator matches analyzeChampions bit-for-bit on demoDataset', () => {
  const direct = analyzeChampions(demoDataset)
  const acc = createChampionAccumulator(demoDataset.analysis)
  for (const match of demoDataset.matches) acc.addMatch(match)
  const streamed = acc.finalize({
    version: demoDataset.version,
    source: demoDataset.source,
    scope: demoDataset.scope,
    window: demoDataset.window,
  })
  assert.deepEqual(streamed, direct)
})

test('publishChampions builds parseable index and champion shards with insufficient cells, bans and duration contrasts', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'champions-publish-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const archiveDir = join(dir, 'archive')
  const matchesDir = join(archiveDir, 'matches')
  const staticDir = join(archiveDir, 'static')
  await mkdir(matchesDir, { recursive: true })
  await mkdir(staticDir, { recursive: true })

  // Provide local static Data Dragon champion.json to verify static catalog loading
  await writeFile(
    join(staticDir, 'champion-16.23.1.json'),
    JSON.stringify({
      data: {
        Aatrox: { key: '266', id: 'Aatrox', name: 'Aatrox' },
        KSante: { key: '897', id: 'KSante', name: "K'Sante" },
        Jayce: { key: '126', id: 'Jayce', name: 'Jayce' },
      },
    }),
  )

  // Generate 8 matches:
  // - 4 matches with Aatrox (266) Top vs K'Sante (897) Top (3 wins, 1 loss)
  // - 3 matches with Jayce (126) Top vs K'Sante (897) Top (2 wins, 1 loss)
  // - 1 match with Aatrox (266) Top vs Olaf (2) Top -> below minCellGames=3 -> must appear in enemyInsufficient, NOT hidden!
  const specs = [
    { id: 'EUW1_101', blue: [266, 62, 103, 145, 412], red: [897, 9, 4, 236, 1], win: 100 as const, dur: 1100 },
    { id: 'EUW1_102', blue: [266, 62, 103, 145, 412], red: [897, 9, 4, 236, 1], win: 100 as const, dur: 1350 },
    { id: 'EUW1_103', blue: [266, 62, 103, 145, 412], red: [897, 9, 4, 236, 1], win: 100 as const, dur: 1650 },
    { id: 'EUW1_104', blue: [266, 62, 103, 145, 412], red: [897, 9, 4, 236, 1], win: 200 as const, dur: 2200 },
    { id: 'EUW1_105', blue: [126, 62, 103, 145, 412], red: [897, 9, 4, 236, 1], win: 100 as const, dur: 1400 },
    { id: 'EUW1_106', blue: [126, 62, 103, 145, 412], red: [897, 9, 4, 236, 1], win: 100 as const, dur: 1700 },
    { id: 'EUW1_107', blue: [126, 62, 103, 145, 412], red: [897, 9, 4, 236, 1], win: 200 as const, dur: 1950 },
    { id: 'EUW1_108', blue: [266, 62, 103, 145, 412], red: [2, 9, 4, 236, 1], win: 100 as const, dur: 1550 },
  ]
  for (let i = 0; i < specs.length; i++) {
    const s = specs[i]!
    const match = makeRawMatch({
      matchId: s.id,
      blueIds: s.blue,
      redIds: s.red,
      winnerTeamId: s.win,
      duration: s.dur,
      startMs: Date.parse('2026-12-06T12:00:00.000Z') + i * 3600_000,
    })
    await writeFile(join(matchesDir, `${s.id}.json.gz`), gzipSync(JSON.stringify({ schemaVersion: 1, match, timeline: {} })))
  }

  const outDir = join(dir, 'public-champions')
  const normPath = join(dir, 'normalized.ndjson')
  const result = await publishChampions({
    archiveDir,
    normalizedOutput: normPath,
    outputDir: outDir,
    platform: 'EUW1',
    patch: '16.23',
    minCellGames: 3,
    minRoleGames: 4,
    playerKeySecretPath: join(dir, 'secrets', 'player-key'),
    validationPermutations: 2,
  })

  assert.equal(result.distinctGames, 8)
  assert.equal(result.validation?.nullSimulation.permutations, 2)
  const normalized = await readFile(normPath, 'utf8')
  const playerKeys = new Set([...normalized.matchAll(/"playerKey":"([^"]+)"/g)].map(m => m[1]!))
  assert.ok(playerKeys.size > 0)
  const published = [await readFile(join(outDir, 'index.json'), 'utf8')]
  for (const id of [266, 897, 126]) published.push(await readFile(join(outDir, 'champions', `${id}.json`), 'utf8'))
  for (const text of published) {
    assert.doesNotMatch(text, /secret-puuid|playerKey/)
    for (const key of playerKeys) assert.ok(!text.includes(key), 'published aggregate must not contain player keys')
  }
  const index = parsePublishedChampionsIndex(JSON.parse(await readFile(join(outDir, 'index.json'), 'utf8')))
  assert.equal(index.meta.methods.version, `rift-delta-champions-${index.version}`)
  assert.equal(index.meta.validation?.version, index.version)
  assert.equal(index.meta.thresholds.minCellGames, 3)
  const replay = { normalizedInput: normPath, outputDir: join(dir, 'replay'), platform: 'EUW1', patch: '16.23', validationPermutations: 0 }
  await assert.rejects(publishChampions({ ...replay, minCellGames: 20 }), /--normalized-input.*--min-cell-games/)
  await assert.rejects(publishChampions({ ...replay, concentrationThreshold: 0.5 }), /stream header/)
  const rebuilt = await publishChampions(replay)
  const replayIndex = parsePublishedChampionsIndex(JSON.parse(await readFile(rebuilt.indexPath, 'utf8')))
  assert.equal(replayIndex.meta.thresholds.minCellGames, 3)
  assert.equal(index.meta.scope.platform, 'EUW1')
  assert.equal(index.meta.scope.rankSnapshotLabel, undefined)
  assert.match(index.meta.source.samplingFrame!.label, /sampling frame not recorded/)
  assert.ok(index.meta.validation)
  assert.match(index.meta.methods.blindPick, /starts with 2 shuffles/)
  assert.equal(index.meta.scope.patch, '16.23')
  assert.match(index.meta.methods.duration, /NOT evidence of champion scaling/)

  const aatroxRow = index.tierRows.find(r => r.role === 'TOP' && r.championId === 266)!
  assert.equal(aatroxRow.distinctGames, 5)
  assert.equal(aatroxRow.supported, true)

  const olafRow = index.tierRows.find(r => r.role === 'TOP' && r.championId === 2)!
  assert.equal(olafRow.distinctGames, 1)
  assert.equal(olafRow.supported, false)

  const aatroxDetail = parsePublishedChampionDetail(
    JSON.parse(await readFile(join(outDir, 'champions', '266.json'), 'utf8')),
    266,
  )
  const topDetail = aatroxDetail.roles.find(r => r.role === 'TOP')!
  // K'Sante (4 games >= 3) is supported
  assert.ok(topDetail.enemySupported.some(c => c.otherRole === 'TOP' && c.otherChampionId === 897 && c.distinctGames === 4))
  // Olaf (1 game < 3) is preserved in enemyInsufficient, NOT dropped or zeroed
  const olafCell = topDetail.enemyInsufficient.find(c => c.otherRole === 'TOP' && c.otherChampionId === 2)
  assert.ok(olafCell)
  assert.equal(olafCell.distinctGames, 1)
  assert.equal(olafCell.wins, 1)
  assert.ok(!('similarChampions' in topDetail), 'the similar-champions panel is no longer published')
  // Every duration bucket carries the comparison with Aatrox's own rate and no verdict in 5 games.
  assert.equal(topDetail.durationResults.length, index.meta.methods.durationWindows.length)
  for (const bucket of topDetail.durationResults) {
    assert.ok(Math.abs(bucket.overallWinRate! - 4 / 5) < 1e-5)
    assert.equal(bucket.verdict, null)
  }
  // The raw matches carry no ban lists, so presence falls back to the pick rate.
  assert.equal(index.meta.coverage.gamesWithBans, 0)
  assert.equal(aatroxRow.banRate, null)
  assert.ok(Math.abs(aatroxRow.presence - 5 / 8) < 1e-5)
  const kSante = topDetail.enemySupported.find(c => c.otherChampionId === 897)!
  assert.ok(Math.abs(kSante.shrunkAssociation) <= Math.abs(kSante.association))
  assert.ok(topDetail.matchupSpread.some(s => s.otherRole === 'TOP'))
})

test('corrupt archive metadata and header-less streams fail instead of falling back', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'champions-corrupt-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const state = JSON.stringify({ schemaVersion: 'riot-stratified-collector-v1', allocation: 'equal' })

  const missing = join(dir, 'missing')
  await mkdir(missing)
  assert.equal((await loadSamplingFrame(missing, 'EUW1')).frame.design, 'unspecified', 'an archive without state.json stays unspecified')
  assert.equal((await loadStaticChampionCatalog(missing)).size, 0, 'an archive without static/ has no catalog')

  const ok = join(dir, 'ok')
  await mkdir(ok)
  await writeFile(join(ok, 'state.json'), state)
  assert.equal((await loadSamplingFrame(ok, 'EUW1')).frame.design, 'rank-stratified')

  const truncated = join(dir, 'truncated')
  await mkdir(join(truncated, 'static'), { recursive: true })
  await writeFile(join(truncated, 'state.json'), state.slice(0, -1))
  await assert.rejects(loadSamplingFrame(truncated, 'EUW1'), /state\.json is not valid JSON/)
  await writeFile(join(truncated, 'static', 'champion.json'), '{"data": {')
  await assert.rejects(loadStaticChampionCatalog(truncated), /champion\.json is not valid JSON/)

  const headerless = join(dir, 'headerless.ndjson')
  const match = demoDataset.matches[0]!
  await writeFile(headerless, `${JSON.stringify({ kind: 'match', match })}\n`)
  await assert.rejects(analyzeNormalizedStream(headerless), /has a match record before its header/)
})

test('UTC windows count every distinct game before asOf and publish scoped v6 details', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'champions-windows-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const asOf = '2026-12-20T10:12:09Z'
  const end = Date.parse(asOf)
  const day = 86_400_000
  const input = { platform: 'NA1' as const, archives: [{ dir }, { dir }] }
  const options = { asOf, outputDir: join(dir, 'output'), cacheDir: join(dir, 'cache'), minGames: 3, playerKeySecretPath: join(dir, 'key') }
  await mkdir(join(dir, 'matches'))
  const starts = [end - 30 * day - 1, end - 30 * day, end - 7 * day - 1, end - 7 * day, end - 2 * day, end - day, end, end + 46]
  for (const [i, startMs] of starts.entries()) {
    const raw = makeRawMatch({ matchId: `NA1_${i}`, startMs, patch: i < 4 ? '16.23' : '16.24', winnerTeamId: i === 4 ? 200 : 100 })
    Object.assign(raw.info, { gameCreation: startMs })
    await writeFile(join(dir, 'matches', `${i}.json`), JSON.stringify(raw))
  }
  const { path, added } = await updateGames({ ...options, ...input })
  assert.equal(added, starts.length)
  const sets = scopes(await scanGames('NA1', path, end), end)
  assert.deepEqual(sets.map(s => [s.patch ?? s.kind, s.games.length]),
    [['7d', 3], ['14d', 4], ['30d', 5], ['16.23', 4], ['16.24', 2]])
  const week = await buildSet(options, input, path, sets[0]!)
  assert.equal(week.eligibleGames, 3)
  assert.equal(week.heldOutGames, 0)
  assert.deepEqual(week.patches, ['16.23', '16.24'])
  assert.equal(week.firstStart, new Date(end - 7 * day).toISOString())
  assert.equal(week.indexUrl, '/data/champions/NA1/7d/index.json')
  const root = join(options.outputDir, 'NA1/7d')
  const index = parsePublishedChampionsIndex(JSON.parse(await readFile(join(root, 'index.json'), 'utf8')))
  assert.equal(index.meta.coverage.distinctGames, 3)
  assert.equal(index.tierRows.find(row => row.championId === 266)?.wins, 2)
  assert.equal(index.meta.window.end, new Date(end).toISOString())
  assert.ok(index.meta.validation)
  assert.equal(index.detailBaseUrl, '/data/champions/NA1/7d/champions')
  const detail = parsePublishedChampionDetail(JSON.parse(await readFile(join(root, 'champions/266.json'), 'utf8')), 266)
  assert.deepEqual(detail.scope, index.meta.scope)
  const thin = await buildSet(options, input, path, sets[4]!)
  assert.equal(thin.available, false)
  assert.ok(thin.reason)
  assert.equal(thin.indexUrl, null)
  await writeInventory(options, [week, thin])
  assert.equal(parseInventory(JSON.parse(await readFile(join(options.outputDir, 'inventory.json'), 'utf8'))).length, 2)
  assert.match(await readFile(join(options.outputDir, 'SHA256SUMS'), 'utf8'), /[a-f0-9]{64} {2}NA1\/7d\/index.json/)
})

test('stored games match the archive, hide account IDs and survive an interrupted run', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'champions-stored-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, 'matches'))
  const options = { platform: 'EUW1' as const, archives: [{ dir }], cacheDir: join(dir, 'cache'), playerKeySecretPath: join(dir, 'key') }
  const add = (n: number) => writeFile(join(dir, 'matches', `EUW1_${n}.json`),
    JSON.stringify(makeRawMatch({ matchId: `EUW1_${n}`, patch: '16.24', bans: [[1, -1], [2]] })))
  const scan = async (path: string) => (await scanGames('EUW1', path, Date.parse('2026-12-20T00:00:00Z'))).map(game => game.id).sort()
  await add(1)
  await add(2)
  const { path } = await updateGames(options)
  assert.deepEqual(await scan(path), ['EUW1_1', 'EUW1_2'], 'EUW 16.24 counts')
  assert.doesNotMatch(await readFile(path, 'utf8'), /secret-puuid|Private/)

  const playerKey = playerKeyHasher(await loadOrCreatePlayerKeySecret(options.playerKeySecretPath))
  const normalize = (raw: unknown, key: (id: string) => string) => {
    const result = normalizeArchiveMatch(raw, {
      scope: { platform: 'EUW1', patch: '16.24', queueId: 420, population: 'solo-queue' }, minDurationSeconds: 300, seenMatchIds: new Set(), playerKey: key,
    })
    return result.status === 'kept' ? [result.match, result.champions, result.endedInSurrender] : result
  }
  for await (const { id, match } of readGames(path)) {
    const raw = JSON.parse(await readFile(join(dir, 'matches', `${id}.json`), 'utf8'))
    assert.deepEqual(normalize(match, key => key), normalize(raw, playerKey))
  }

  await appendFile(path, '{"id":"EUW1_3","design":"unspec')
  const frame = (timestamp: number, gold: number) => ({ timestamp, participantFrames: Object.fromEntries(Array.from({ length: 10 }, (_, i) => [i + 1, { totalGold: gold + i, xp: gold * 2 }])) })
  await writeFile(join(dir, 'matches', 'EUW1_3.json'), JSON.stringify({
    schemaVersion: 'v1', match: makeRawMatch({ matchId: 'EUW1_3', patch: '16.24' }), timeline: { info: { frames: [frame(780_020, 4000), frame(840_031, 5000), frame(900_040, 6000)] } },
  }))
  await writeFile(join(dir, 'matches', 'EUW1_4.json.gz'), 'not gzip')
  const next = await updateGames(options)
  assert.deepEqual([next.added, next.unreadable, next.total], [1, 1, 3])
  assert.deepEqual(await scan(path), ['EUW1_1', 'EUW1_2', 'EUW1_3'])
  assert.equal((await updateGames(options)).added, 0)
  const at14 = new Map<string, unknown>()
  for await (const game of readGames(path)) at14.set(game.id, game.at14?.['10'])
  assert.deepEqual([at14.get('EUW1_1'), at14.get('EUW1_3')], [undefined, [5009, 10000]], 'gold and XP come from the 14-minute frame')

  await rm(options.playerKeySecretPath)
  await assert.rejects(updateGames(options), /another version or player key secret/)
})

test('a period that mixes archives says so instead of claiming one sampling design', async t => {
  const root = await mkdtemp(join(tmpdir(), 'champions-mixed-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const archives = [{ dir: join(root, 'all-ranks') }, { dir: join(root, 'apex') }]
  const states = [{ schemaVersion: 'riot-stratified-collector-v1', allocation: 'equal_tier_v1' }, { seedPuuids: [] }]
  const asOf = '2026-12-20T00:00:00Z'
  for (const [i, { dir }] of archives.entries()) {
    await mkdir(join(dir, 'matches'), { recursive: true })
    await writeFile(join(dir, 'state.json'), JSON.stringify(states[i]))
    const patch = ['16.24', '16.23'][i]!
    await writeFile(join(dir, 'matches', `EUW1_${i}.json`), JSON.stringify(makeRawMatch({ matchId: `EUW1_${i}`, patch, startMs: Date.parse('2026-12-15T00:00:00Z') + i })))
  }
  const input = { platform: 'EUW1' as const, archives }
  const options = { asOf, outputDir: join(root, 'output'), cacheDir: join(root, 'cache'), minGames: 1, playerKeySecretPath: join(root, 'key') }
  const { path } = await updateGames({ ...options, ...input })
  const sets = scopes(await scanGames('EUW1', path, Date.parse(asOf)), Date.parse(asOf))
  const labels: Record<string, string | undefined> = {}
  for (const set of [sets[2]!, ...sets.slice(3)]) {
    const row = await buildSet(options, input, path, set)
    const name = row.patch ?? row.kind
    labels[name] = parsePublishedChampionsIndex(JSON.parse(await readFile(join(options.outputDir, 'EUW1', name, 'index.json'), 'utf8'))).meta.source.samplingFrame?.label
  }
  assert.deepEqual(labels, {
    '30d': 'Mixed sample of EUW1 ranked players',
    '16.23': 'Ladder-seeded from EUW1 Master+ players',
    '16.24': 'Rank-stratified sample of EUW1 ranked players (equal_tier_v1)',
  })
})
