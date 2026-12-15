import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { gzipSync } from 'node:zlib'
import { z } from 'zod'
import { championById, flexFor } from '../src/domains/coach/catalog.ts'
import { coachClient } from '../src/domains/coach/client.ts'
import { emptyBoard } from '../src/domains/coach/draftPreview.ts'
import {
  draftRecommendationSchema, matchReviewSchema, simulationSchema, type DraftPick,
} from '../src/domains/coach/types.ts'
import { buildRequest, emptyContext, readRecommendations } from '../src/views/champions/builds.ts'
import { draftRequest, readDraftGrade, type DraftGame } from '../src/views/matches/draft.ts'

const profileResponseSchema = z.object({
  championStrength: z.array(z.object({ champion: z.int(), games: z.int().positive(), wins: z.int().nonnegative(), adjustedStrength: z.number().min(0).max(1) })),
  hardestMatchups: z.array(z.object({ laneOpponent: z.string(), games: z.int().positive(), wins: z.int().nonnegative(), adjustedStrength: z.number().min(0).max(1) })),
  recommendedPoolBans: z.array(z.string()),
  recurringMistakes: z.array(z.object({ pattern: z.string(), games: z.int() })),
  patchImpact: z.array(z.object({ patch: z.string(), games: z.int().positive(), wins: z.int().nonnegative(), adjustedStrength: z.number().min(0).max(1), deltaPp: z.number().nullable() })),
})

function retainedMatchFixture(matchId: string) {
  const champions = [98, 11, 103, 222, 89, 86, 64, 238, 51, 117]
  const roles = ['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY']
  const players = champions.map((cid, i) => ({
    participantId: i + 1,
    championId: cid,
    championName: championById.get(cid)?.name ?? `Champ${cid}`,
    teamPosition: roles[i % 5],
    teamId: i < 5 ? 100 : 200,
    win: i < 5,
    goldEarned: 14000,
    kills: 4,
    assists: i,
    deaths: 1,
    totalDamageDealtToChampions: 18000,
    visionScore: 22,
    item0: 3047,
    summoner1Id: 4,
    summoner2Id: 12,
    ...(i === 0 ? { history: { games: 20, wins: 14 } } : {}),
  }))
  const frames = Array.from({ length: 12 }, (_, minute) => {
    const events: Record<string, unknown>[] = []
    if (minute === 3) {
      events.push({ type: 'ITEM_PURCHASED', participantId: 1, itemId: 3047, timestamp: 179_800 })
    }
    if (minute === 5) {
      events.push(
        { type: 'ELITE_MONSTER_KILL', killerId: 2, monsterType: 'DRAGON', timestamp: 300_000 },
        { type: 'BUILDING_KILL', killerId: 7, buildingType: 'TOWER_BUILDING', timestamp: 300_000 },
      )
    }
    const participantFrames: Record<string, { totalGold: number; xp: number }> = {}
    for (let n = 1; n <= 10; n++) {
      participantFrames[String(n)] = {
        totalGold: 500 + minute * (n <= 5 ? 500 : 400) + (minute >= 5 && n === 1 ? 1800 : 0),
        xp: 300 * minute,
      }
    }
    return { timestamp: minute * 60_000, participantFrames, events }
  })
  return {
    match: {
      metadata: { matchId },
      info: { gameVersion: '16.24.1', queueId: 420, gameCreation: 1700000000000, participants: players, gameDuration: 660 },
    },
    timeline: { info: { frames } },
  }
}

const pick = (championId: number, hover = false): DraftPick => ({
  championId, hover, flex: flexFor(championById.get(championId)!),
})

test('live Python inference server satisfies strict Zod contracts for all Coach and Pro routes', { timeout: 30_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'rift-live-contract-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const matchDir = join(root, 'raw/riot-archive-kr/matches')
  await mkdir(matchDir, { recursive: true })
  await writeFile(join(matchDir, 'KR_123.json.gz'), gzipSync(JSON.stringify(retainedMatchFixture('KR_123'))))

  const child = spawn('python3', [
    'tools/serve/inference_server.py', '--host', '127.0.0.1', '--port', '0',
    '--data-dir', root, '--models-dir', join(root, 'models'),
  ], { stdio: ['ignore', 'pipe', 'pipe'] })
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill()
      await once(child, 'exit')
    }
  })

  const lines = createInterface({ input: child.stdout })
  const [readyLine] = await once(lines, 'line')
  const match = /\('([^']+)',\s*(\d+)\)/.exec(String(readyLine))
  assert.ok(match, `Unexpected server startup line: ${readyLine}`)
  const base = `http://${match[1]}:${match[2]}`

  // In production the Node web tier answers capabilities from the staged release; the model server never does.
  // The retained fixture data is patch 16.24.
  const client = coachClient((path, init) => path === '/api/models/capabilities'
    ? Promise.resolve(Response.json({ ok: true, mode: 'external', defaultPatch: '16.24', supportedPatches: ['16.24'], reviewEnabled: true, release: 'fixture' }))
    : fetch(base + path, init))

  // 1. Live Coach Draft Recommendation (unlocked + locked) -> strict draftRecommendationSchema
  const board = emptyBoard([{ championId: 98, games: 18, wins: 11 }])
  board.side = 'Red'
  board.role = 'TOP'
  board.pickSlot = 3
  board.bans[0] = 86
  board.Blue[0] = { ...pick(24), roleOverride: 'TOP' }
  const draftRes = await client.recommend(board)
  assert.equal(draftRes.source, 'Untrained preview')
  const parsedDraft = draftRecommendationSchema.parse(draftRes.data)
  assert.match(parsedDraft.scope, /No fitted checkpoint/)
  assert.equal(parsedDraft.bestPoolPick, 98)
  assert.equal(parsedDraft.postLock, null)
  assert.ok(parsedDraft.ranking.length > 0)

  // Locked own pick returns matching postLock setup
  board.Red[2] = pick(98, false)
  const lockedRes = await client.recommend(board)
  assert.equal(lockedRes.source, 'Untrained preview')
  const parsedLocked = draftRecommendationSchema.parse(lockedRes.data)
  assert.equal(parsedLocked.postLock?.championId, 98)
  assert.equal(parsedLocked.postLock?.primary.length, 4)
  assert.equal(parsedLocked.postLock?.secondary.length, 2)
  assert.equal(parsedLocked.postLock?.shards.length, 3)
  assert.match(parsedLocked.postLock?.reason ?? '', /Template preview/)
  assert.deepEqual(parsedLocked.postLock?.spells, ['Flash', 'Teleport'])
  assert.doesNotMatch(parsedLocked.postLock?.primary[0] ?? '', /^\d+$/)
  assert.ok(parsedLocked.postLock?.build.includes('Plated Steelcaps'))

  // Exhausting all default TOP picks with an empty pool still returns HTTP 200 and valid flex picks
  const exhaustedBoard = emptyBoard([])
  exhaustedBoard.side = 'Blue'
  exhaustedBoard.role = 'TOP'
  exhaustedBoard.pickSlot = 1
  exhaustedBoard.bans = [98, 86, 122, 24, 54, 266, 114, null, null, null]
  const exhaustedRes = await client.recommend(exhaustedBoard)
  assert.equal(exhaustedRes.source, 'Untrained preview')
  const parsedExhausted = draftRecommendationSchema.parse(exhaustedRes.data)
  assert.ok(parsedExhausted.ranking.length > 0)
  assert.ok(!exhaustedBoard.bans.includes(parsedExhausted.bestOverallPick))

  // 2. Live Coach Match Review (normal + champion whatIf + item whatIf) -> strict matchReviewSchema
  const reviewRes = await client.review({ lookup: 'KR_123' })
  assert.equal(reviewRes.source, 'Untrained preview')
  const parsedReview = matchReviewSchema.parse(reviewRes.data)
  assert.equal(parsedReview.matchId, 'KR_123')
  assert.equal(parsedReview.players.length, 10)
  assert.equal(parsedReview.decisiveMoments.length, 3)

  const champSimRes = await client.review({
    lookup: 'KR_123',
    change: { kind: 'champion', playerId: parsedReview.players[0]!.playerId, second: 180, championId: 122 },
  })
  assert.equal(champSimRes.source, 'Untrained preview')
  const parsedChampSim = matchReviewSchema.parse(champSimRes.data)
  const champSim = simulationSchema.parse(parsedChampSim.simulation)
  assert.equal(champSim.label, 'Simulation')
  assert.ok(champSim.timelineCurve.every((pt, idx) => pt.second >= 180 || pt.blueProb === parsedChampSim.timelineCurve[idx]!.blueProb))
  assert.ok(champSim.timelineCurve.some((pt, idx) => pt.second >= 180 && pt.blueProb !== parsedChampSim.timelineCurve[idx]!.blueProb))

  const firstPurchase = parsedReview.players[0]!.purchases[0]
  assert.ok(firstPurchase, 'Expected recorded item purchase on participant 1')
  assert.equal(firstPurchase.second, 179)
  const itemSimRes = await client.review({
    lookup: 'KR_123',
    change: {
      kind: 'item',
      playerId: parsedReview.players[0]!.playerId,
      second: firstPurchase.second,
      item: firstPurchase.item,
      replacement: 'Thornmail',
    },
  })
  assert.equal(itemSimRes.source, 'Untrained preview')
  const parsedItemSim = matchReviewSchema.parse(itemSimRes.data)
  const itemSim = simulationSchema.parse(parsedItemSim.simulation)
  assert.equal(itemSim.label, 'Simulation')
  assert.ok(itemSim.timelineCurve.every((pt, idx) => pt.second >= firstPurchase.second || pt.blueProb === parsedItemSim.timelineCurve[idx]!.blueProb))
  assert.ok(itemSim.timelineCurve.some((pt, idx) => pt.second >= firstPurchase.second && pt.blueProb !== parsedItemSim.timelineCurve[idx]!.blueProb))

  // Even a caller passing rounded 180s for the 179800 ms purchase succeeds through full client + strict Zod validation
  const roundedClientRes = await client.review({
    lookup: 'KR_123',
    change: {
      kind: 'item',
      playerId: parsedReview.players[0]!.playerId,
      second: 180,
      item: firstPurchase.item,
      replacement: 'Thornmail',
    },
  })
  assert.equal(roundedClientRes.source, 'Untrained preview')
  const parsedRounded = matchReviewSchema.parse(roundedClientRes.data)
  const roundedSim = simulationSchema.parse(parsedRounded.simulation)
  assert.equal(roundedSim.label, 'Simulation')
  assert.equal(roundedSim.change.second, 179)

  // 3. POST /api/coach/builds/evaluate -> readRecommendations contract
  const buildBody = buildRequest(
    { championId: 98, role: 'TOP', platform: 'KR', patch: '16.24' },
    { ...emptyContext, laneOpponent: 103, enemyTeam: [103], allyTeam: [254], aheadEnemy: 99 },
    { spells: 'Flash + Ignite' },
  )
  const buildResp = await fetch(base + '/api/coach/builds/evaluate', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(buildBody),
  })
  assert.equal(buildResp.status, 200)
  const buildJson = await buildResp.json()
  const buildPicks = readRecommendations(buildJson)
  assert.ok(buildPicks.length >= 4, 'Expected parsed build recommendations')

  // 4. POST /api/coach/profile/analyze -> ProfileInsights Zod contract
  const profileBody = {
    matches: [
      { champion: 98, win: false, patch: '16.23', gameCreation: 1700000000000, deaths: 9, laneOpponent: '122', opponentWinRate: 0.55 },
      { champion: 98, win: false, patch: '16.24', gameCreation: 1700003600000, deaths: 8, laneOpponent: '122' },
    ],
  }
  const profileResp = await fetch(base + '/api/coach/profile/analyze', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(profileBody),
  })
  assert.equal(profileResp.status, 200)
  const parsedProfile = profileResponseSchema.parse(await profileResp.json())
  assert.equal(parsedProfile.championStrength[0]?.champion, 98)
  assert.deepEqual(parsedProfile.recommendedPoolBans, ['122'])

  // 5. POST /api/pro/draft/grade -> readDraftGrade contract
  const proBoard = {
    blueTeamId: 't1',
    blueRating: 1620,
    redRating: 1500,
    fearlessRestricted: ['Ashe'],
    turns: [
      { side: 'blue' as const, action: 'ban' as const, champion: 'Jax' },
      { side: 'blue' as const, action: 'pick' as const, champion: 'Shen', role: 'Top' },
      { side: 'red' as const, action: 'pick' as const, champion: 'Lux', role: 'Mid' },
    ],
  }
  const proGame = {
    id: 'g-live-1',
    seriesId: 's-live-1',
    patch: '16.24',
    gameNumber: 1,
    teamA: { id: 't1', name: 'T1', slug: 't1' },
    teamB: { id: 'gen', name: 'GEN', slug: 'gen' },
  } as unknown as DraftGame
  const proResp = await fetch(base + '/api/pro/draft/grade', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(draftRequest(proGame, proBoard)),
  })
  assert.equal(proResp.status, 200)
  const parsedPro = readDraftGrade(proBoard, await proResp.json())
  assert.ok(parsedPro, 'Expected valid parsed pro draft grade')
  assert.equal(parsedPro.draftGrades.length, 3)
})
