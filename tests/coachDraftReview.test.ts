import assert from 'node:assert/strict'
import test from 'node:test'
import type { PersonalHistory } from '../src/domains/champions/personal'
import { ROLES } from '../src/domains/champions/types'
import { championById, champions, flexFor } from '../src/domains/coach/catalog'
import { coachClient, ReviewNotFound, toServerDraftRequest, toServerReviewRequest } from '../src/domains/coach/client'
import { emptyBoard, pickTurn, previewDraft } from '../src/domains/coach/draftPreview'
import { previewReview, samples } from '../src/domains/coach/reviewPreview'
import {
  draftBoardSchema, draftRecommendationSchema, matchReviewSchema, pillars, simulationSchema,
  type CounterfactualRequest, type DraftPick,
} from '../src/domains/coach/types'
import { activeHistory, coachMatches } from '../src/views/pool/storage'
import { eventWords, playerName } from '../src/views/review/words'
import { primaryRoleOf, profilePool } from '../src/views/draft/pool'
import { readDraft, remember } from '../src/views/pool/storage'

const sample = { lookup: samples[0].id }
const offline = coachClient(async () => { throw new TypeError('Offline') })
const pick = (championId: number, hover = false): DraftPick => ({
  championId, hover, flex: flexFor(championById.get(championId)!),
})

test('board requires ten bans, two teams, a slot permutation and normalized flex assignments', () => {
  const board = emptyBoard()
  board.Blue[1] = { ...pick(84, true), riotId: 'Player#EUW', roleOverride: 'TOP' }
  board.Red[0] = pick(22)
  assert.deepEqual(draftBoardSchema.parse(board), board)
  for (const patch of [
    { Red: board.Red.slice(1) }, { pickOrder: [1, 2, 2, 4, 5] }, { bans: [] }, { bans: board.bans.with(3, 84) },
    { Blue: board.Blue.with(1, { ...pick(84), flex: [{ role: 'TOP', probability: 0.9 }] }) },
    { pool: [{ championId: 103, wins: 3, games: 2 }] }, { pickSlot: 0 }, { unexpected: 'field' },
  ]) assert.equal(draftBoardSchema.safeParse({ ...board, ...patch }).success, false)
  assert.equal(pickTurn('Blue', [2, 3, 1, 4, 5], 1), 5)
  assert.equal(pickTurn('Red', board.pickOrder, 5), 10)
})

test('all roles rank only eligible, available picks and use the best available pool choice', () => {
  for (const role of ROLES) {
    const eligible = champions.filter(c => c.roles.includes(role))
    const board = emptyBoard([{ championId: eligible[2].id, games: 16, wins: 10 }])
    board.role = role
    board.bans[0] = eligible[0].id
    board.Red[3] = pick(eligible[1].id)
    const result = draftRecommendationSchema.parse(previewDraft(board))
    assert.equal(result.ranking.length, eligible.length - 2)
    assert.equal(result.bestPoolPick, eligible[2].id)
    assert.equal(result.sparseHistory, false)
    assert.equal(result.bestOverallPick, result.ranking[0].championId)
    assert.equal(result.ranking.some(r => r.championId === board.bans[0] || r.championId === board.Red[3].championId), false)
    assert.ok(result.bestOverallBan?.threat && result.bestLaneBan?.pickRate)
    for (const ban of [result.bestOverallBan, result.bestLaneBan]) {
      assert.notEqual(ban.championId, result.bestPoolPick)
      assert.notEqual(ban.championId, result.bestOverallPick)
    }
    assert.ok(result.ranking.every((row, i) => row.blindCvarPp <= 0 && (!i || result.ranking[i - 1].score >= row.score)))
  }
})

test('a record of one game reads in the singular', () => {
  const [{ id }] = champions.filter(c => c.roles.includes('MIDDLE'))
  const reason = (games: number, wins: number) => previewDraft(emptyBoard([{ championId: id, games, wins }])).ranking.find(row => row.championId === id)?.reason
  assert.equal(reason(1, 1), '1 win in 1 profile game')
  assert.equal(reason(3, 0), '0 wins in 3 profile games')
})

test('hovers, lane overrides, trading pick order and locking change advice', () => {
  const board = emptyBoard()
  board.Red[2] = pick(84, true)
  const hover = previewDraft(board)
  assert.ok(hover.swap)
  assert.ok(hover.ranking.some(row => row.blindCvarPp < 0))
  board.Red[2] = { ...pick(84), roleOverride: 'MIDDLE' }
  assert.ok(previewDraft(board).ranking.every(r => r.blindCvarPp === 0))
  board.pickOrder.reverse()
  assert.equal(previewDraft(board).swap, null)
  board.Blue[0] = pick(103, true)
  assert.equal(previewDraft(board).postLock, null)
  board.Blue[0].hover = false
  const { postLock } = draftRecommendationSchema.parse(previewDraft(board))
  assert.equal(postLock?.championId, 103)
  assert.equal(postLock?.shards.length, 3)
  assert.equal(postLock?.spells.length, 2)
  assert.equal(postLock?.primary.length, 4)
  assert.equal(postLock?.secondary.length, 2)
})

test('profile settings and history remain intact across manual pool edits and account switches', () => {
  const saved = new Map<string, string>()
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => saved.get(key), setItem: (key: string, value: string) => saved.set(key, value),
  } })
  try {
    const profile = { queue: 'Solo', platform: 'EUW1', riotId: 'Example#EUW', games: 20 } as const
    remember('pool.draft', profile)
    const history: PersonalHistory = {
      version: 1, account: { gameName: 'Example', tagLine: 'EUW', platform: 'EUW1' },
      fetchedAt: '2026-12-10T00:00:00Z', requestedGames: 20, listedGames: 1,
      excluded: { otherPlatform: 0, otherQueue: 0, remakeOrShort: 0, earlySurrender: 0, malformed: 0 },
      matches: [{ matchId: 'EUW1_123', startedAt: '2026-12-09T00:00:00Z', patch: '16.24',
        durationSeconds: 1800, winnerTeamId: 100, selfIndex: 2, participants: champions.slice(0, 10).map((c, i) =>
          ({ teamId: i < 5 ? 100 : 200, championId: c.id, role: ROLES[i % 5], won: i < 5 })) }],
    }
    remember('pool.history', history)
    const pool = profilePool(history)
    assert.deepEqual(pool.forRole(ROLES[2]).personalMatches, [{
      matchId: 'EUW1_123', teamId: 100, championId: champions[2].id, win: true, role: ROLES[2], patch: '16.24',
      laneOpponent: String(champions[7].id), gameCreation: Date.parse('2026-12-09T00:00:00Z'),
      gameEndTimestamp: Date.parse('2026-12-09T00:30:00Z'),
    }])
    assert.equal(coachMatches({ ...history, matches: [{ ...history.matches[0], queueId: 440 }] }), undefined)
    assert.deepEqual(pool.champions(), [{ championId: champions[2].id, pinned: false }])
    assert.equal(pool.save([{ championId: 103, pinned: false }]), true)
    assert.deepEqual(profilePool().champions(), [{ championId: 103, pinned: false }])
    assert.deepEqual(readDraft(), profile)
    assert.equal(saved.get('pool.history'), JSON.stringify(history))
    remember('pool.draft', { ...profile, riotId: 'Someone#EUW' })
    assert.equal(activeHistory(history), undefined)
    assert.deepEqual(profilePool().champions(), [])
  } finally {
    if (original) Object.defineProperty(globalThis, 'localStorage', original)
    else Reflect.deleteProperty(globalThis, 'localStorage')
  }
})

test('client posts exact request bodies to coach endpoints and validates live responses', async () => {
  const board = emptyBoard()
  const requests: unknown[] = []
  const client = coachClient(async (path, init) => {
    requests.push([path, init.method, JSON.parse(String(init.body))])
    return Response.json(path.endsWith('recommend') ? previewDraft(board) : previewReview(sample))
  })
  assert.equal((await client.recommend(board)).source, 'Live model')
  assert.equal((await client.review(sample)).source, 'Live model')
  assert.deepEqual(requests, [
    ['/api/coach/draft/recommend', 'POST', toServerDraftRequest(board)],
    ['/api/coach/review/match', 'POST', toServerReviewRequest(sample)],
  ])
  await assert.rejects(coachClient(async () => Response.json({})).review(sample), /incomplete/)
  await assert.rejects(coachClient(async () => new Response(null, { status: 403 })).review(sample), /could not answer/)
})

test('offline results are deterministic and never substitute a sample for a personal lookup', async () => {
  const a = await offline.recommend(emptyBoard())
  assert.equal(a.source, 'Local preview')
  assert.deepEqual(await offline.recommend(emptyBoard()), a)
  const unavailable = coachClient(async () => new Response(null, { status: 503 }))
  assert.equal((await unavailable.review(sample)).source, 'Local preview')
  await assert.rejects(offline.review({ lookup: 'Example#EUW' }), /unavailable/)
  await assert.rejects(offline.review(sample, AbortSignal.abort()), { name: 'AbortError' })
  const controller = new AbortController()
  const aborted = coachClient(async () => { controller.abort(); throw new TypeError('Interrupted') })
  await assert.rejects(aborted.recommend(emptyBoard(), controller.signal), { name: 'AbortError' })
})

test('ten independent ratings, explicit coverage, three swings and unique shared credit', () => {
  for (const { id } of samples) {
    const review = matchReviewSchema.parse(previewReview({ lookup: id }))
    assert.equal(review.players.length, 10)
    assert.equal(review.players.filter(p => p.missingHistory).length, 2)
    assert.notEqual(review.championOnlyProb, review.pregameWithHistoryProb)
    assert.equal(review.decisiveMoments.length, 3)
    for (const p of review.players) {
      assert.equal(p.performance.fallbackRate, 0)
      for (const key of pillars) assert.ok(p.performance.pillars[key].evidence)
    }
    const [a, b] = review.players
    a.impact.events[0].eventId = b.impact.events[0].eventId
    assert.equal(matchReviewSchema.safeParse(review).success, false)
    a.impact.events[0].eventId = review.sharedTeamImpact[0].eventId
    assert.equal(matchReviewSchema.safeParse(review).success, false)
  }
})

test('a victim also listed as an assist keeps both C5 shares in one death without accepting other duplicates', async () => {
  const review = previewReview(sample)
  review.scope = 'C5 · C2 replay'
  review.ledger = { individual: -0.025, shared: 0, unexplained: 0 }
  const player = review.players[1]
  player.playerId = '2'
  const share = { eventId: '998-2', evidence: 'Death', deltaPp: -1.25 }
  player.impact.events = [share, { ...share }]
  const client = coachClient(async () => Response.json(review))
  const { data } = await client.review(sample)
  assert.deepEqual(data.players[1].impact.events, [{ ...share, deltaPp: -2.5 }])
  assert.deepEqual(data.ledger, review.ledger)
  assert.equal(data.players[1].impact.score, player.impact.score)
  for (const bad of [
    [share, share, share], [share, { ...share, deltaPp: -2 }],
    [share, { ...share, evidence: 'Kill' }], [share, share].map(row => ({ ...row, eventId: '998-3' })),
  ]) {
    player.impact.events = bad
    await assert.rejects(client.review(sample), /incomplete data/)
  }
})

test('invalid scores, out-of-order time, missing peers and impossible conversions are rejected', () => {
  const review = previewReview(sample)
  for (const patch of [{ timelineCurve: [] }, { championOnlyProb: 1.1 }, { timelineCurve: review.timelineCurve.toReversed() },
    { players: review.players.slice(1) }, { conversion: { ...review.conversion, leads: 1 } }]) {
    assert.equal(matchReviewSchema.safeParse({ ...review, ...patch }).success, false)
  }
  review.players[0].performance.score = 101
  assert.equal(matchReviewSchema.safeParse(review).success, false)
  review.players[0].performance.score = 50
  review.players[0].impact.score = -1
  assert.equal(matchReviewSchema.safeParse(review).success, false)
})

test('champion and recorded item swaps only alter the labeled simulation after the decision', async () => {
  const observed = previewReview(sample)
  const { playerId, purchases } = observed.players[0]
  const changes: CounterfactualRequest[] = [
    { kind: 'champion', playerId, second: 360, championId: 266 },
    { kind: 'item', playerId, ...purchases[0], replacement: 'Thornmail' },
  ]
  for (const change of changes) {
    const { data } = await offline.review({ ...sample, change })
    const simulation = simulationSchema.parse(data.simulation)
    assert.equal(simulation.label, 'Simulation')
    assert.deepEqual(data.timelineCurve, observed.timelineCurve)
    assert.deepEqual(data.players, observed.players)
    assert.equal(simulationSchema.safeParse({ ...simulation, label: 'Observed' }).success, false)
    assert.ok(simulation.timelineCurve.some((p, i) => p.blueProb !== observed.timelineCurve[i].blueProb))
    simulation.timelineCurve.forEach((p, i) => {
      if (p.second <= change.second) assert.equal(p.blueProb, observed.timelineCurve[i].blueProb)
    })
    simulation.timelineCurve[0].blueProb = 0
    assert.equal(matchReviewSchema.safeParse({ ...data, simulation }).success, false)
    await assert.rejects(coachClient(async () => Response.json(observed)).review({ ...sample, change }), /simulation/)
  }
  await assert.rejects(offline.review({ ...sample, change: { ...changes[1], second: 3 } }))
})

test('rejects stale recommendations when an earlier reply contains a newly banned pick', async () => {
  const board = emptyBoard()
  const previous = previewDraft(board)
  const client = coachClient(async () => Response.json(previous))
  board.bans[2] = previous.bestOverallPick
  await assert.rejects(client.recommend(board), /different draft/)
})

test('there is no history estimate when every history is missing', () => {
  const review = previewReview(sample)
  for (const player of review.players) player.missingHistory = true
  assert.equal(matchReviewSchema.safeParse(review).success, false)
  review.pregameWithHistoryProb = null
  assert.equal(matchReviewSchema.safeParse(review).success, true)
})

test('primaryRoleOf and forRole isolate Solo games by role with recency stats', () => {
  const saved = new Map<string, string>()
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => saved.get(key), setItem: (key: string, value: string) => saved.set(key, value),
  } })
  try {
    const mkMatch = (matchId: string, startedAt: string, selfRole: typeof ROLES[number], selfChamp: number, won: boolean, queueId: 420 | 440 = 420) => ({
      matchId, queueId, startedAt, patch: '16.24', durationSeconds: 1800, winnerTeamId: (won ? 100 : 200) as 100 | 200, selfIndex: 0,
      participants: champions.slice(0, 10).map((c, i) => ({
        teamId: (i < 5 ? 100 : 200) as 100 | 200,
        championId: i === 0 ? selfChamp : c.id,
        role: i === 0 ? selfRole : ROLES[i % 5],
        won: i < 5 ? won : !won,
      })),
    })
    const history: PersonalHistory = {
      version: 1,
      account: { gameName: 'Main', tagLine: 'EUW', platform: 'EUW1' },
      fetchedAt: '2026-12-16T00:00:00Z',
      requestedGames: 20,
      listedGames: 5,
      excluded: { otherPlatform: 0, otherQueue: 0, remakeOrShort: 0, earlySurrender: 0, malformed: 0 },
      matches: [
        mkMatch('EUW1_1', '2026-12-15T00:00:00Z', 'BOTTOM', 202, true),
        mkMatch('EUW1_2', '2026-12-10T00:00:00Z', 'BOTTOM', 202, false),
        mkMatch('EUW1_3', '2026-10-01T00:00:00Z', 'BOTTOM', 222, true),
        mkMatch('EUW1_4', '2026-12-14T00:00:00Z', 'JUNGLE', 64, true),
        mkMatch('EUW1_5', '2026-12-15T12:00:00Z', 'TOP', 266, true, 440),
      ],
    }
    assert.equal(primaryRoleOf(history), 'BOTTOM')
    const pool = profilePool(history)
    assert.equal(pool.primaryRole, 'BOTTOM')
    assert.equal(pool.soloGames, 4)
    const botPool = pool.forRole('BOTTOM').pool
    assert.deepEqual(botPool, [
      { championId: 202, games: 2, wins: 1, recentGames: 2, recentWins: 1, daysSincePlayed: 1 },
      { championId: 222, games: 1, wins: 1, daysSincePlayed: 76 },
    ])
    assert.deepEqual(pool.forRole('JUNGLE').pool, [
      { championId: 64, games: 1, wins: 1, recentGames: 1, recentWins: 1, daysSincePlayed: 2 },
    ])
    assert.deepEqual(pool.forRole('TOP').pool, [])
    // Until the reader changes it, the pool is every Solo champion. Flex games add none.
    assert.deepEqual(pool.champions().map(row => row.championId).toSorted((a, b) => a - b), [64, 202, 222])
    // Taking one out keeps the champions of the other roles, and the role's own record.
    assert.equal(pool.save(pool.champions().filter(row => row.championId !== 202)), true)
    assert.deepEqual(pool.forRole('BOTTOM').pool.find(row => row.championId === 222), { championId: 222, games: 1, wins: 1, daysSincePlayed: 76 })
    for (const role of ROLES) assert.deepEqual(pool.forRole(role).pool.map(r => r.championId).toSorted((a, b) => a - b), [64, 222])
    // A chosen champion without Solo games in the role has no record there: not its Jungle win, nor a Flex win.
    assert.deepEqual(pool.forRole('BOTTOM').pool.find(row => row.championId === 64), { championId: 64, games: 0, wins: 0 })
    assert.equal(pool.save([...pool.champions(), { championId: 266, pinned: false }]), true)
    for (const role of ['TOP', 'BOTTOM'] as const) {
      assert.deepEqual(pool.forRole(role).pool.find(row => row.championId === 266), { championId: 266, games: 0, wins: 0 })
    }
    // An emptied pool stays empty, and the games do not fill it again.
    assert.equal(pool.save([]), true)
    assert.deepEqual(profilePool(history).champions(), [])
    assert.deepEqual(profilePool(history).forRole('BOTTOM'), { pool: [], personalMatches: undefined })
    // Champions not played in the role have no record there, before and after they are saved.
    const chosen = [266, 202].map(championId => ({ championId, pinned: false }))
    const unplayed = [266, 202].map(championId => ({ championId, games: 0, wins: 0 }))
    assert.deepEqual(pool.forRole('MIDDLE', chosen).pool, unplayed)
    assert.equal(pool.save(chosen), true)
    assert.deepEqual(profilePool(history).forRole('MIDDLE').pool, unplayed)
  } finally {
    if (original) Object.defineProperty(globalThis, 'localStorage', original)
    else Reflect.deleteProperty(globalThis, 'localStorage')
  }
})

test('a long-lived client refreshes dynamic capabilities and tags reviews with the serving snapshot', async () => {
  let served = 'a'.repeat(64)
  let current: string | null = null
  let lookups = 0
  const client = coachClient(async (path, init) => {
    if (path.endsWith('capabilities')) {
      lookups++
      assert.equal(init.cache, 'no-store')
      return Response.json({ defaultPatch: '16.24', reviewEnabled: true, reviewGeneration: current })
    }
    return Response.json(previewReview(sample), { headers: { 'x-rift-review-generation': served } })
  })
  assert.equal((await client.capabilities()).reviewGeneration, null)
  current = served
  const together = await Promise.all([client.capabilities(), client.capabilities()])
  assert.ok(together.every(value => value.reviewGeneration === current))
  assert.equal(lookups, 2)
  current = 'b'.repeat(64)
  assert.equal((await client.capabilities()).reviewGeneration, current)
  assert.equal((await client.review(sample)).reviewGeneration, served)
  served = current
  assert.equal((await client.review(sample)).reviewGeneration, current)
})

test('only a verified snapshot miss can wait for an incoming match and sample previews still work', async () => {
  const generation = 'c'.repeat(64)
  const missing = (id: string, code: string) => coachClient(async () => Response.json({ code }, {
    status: 404, headers: { 'x-rift-review-generation': id },
  }))
  const request = { lookup: 'NA1_123' }
  const client = missing(generation, 'match_not_found')
  await assert.rejects(client.review(request), error =>
    error instanceof ReviewNotFound && error.reviewGeneration === generation)
  assert.equal((await client.review(sample)).source, 'Local preview')
  for (const other of [missing('invalid', 'match_not_found'), missing(generation, 'route_missing')]) {
    await assert.rejects(other.review(request), error => error instanceof Error && !(error instanceof ReviewNotFound))
  }
})

test('only a new live review generation or an idle refresh hint triggers a reload', async () => {
  const current = 'a'.repeat(64)
  const next = 'b'.repeat(64)
  const changes = [null, 'bad', current, next]
  const client = coachClient(async (path, init) => {
    assert.equal(path, '/api/coach/review/updates?after=' + current)
    assert.equal(init.method, 'GET')
    assert.equal(init.cache, 'no-store')
    return Response.json(changes.length ? { reviewGeneration: changes.shift() } : { reviewGeneration: null, refreshPending: true })
  })
  const controller = new AbortController()
  for (const expected of [null, null, null, { generation: next }, { generation: null }]) {
    assert.deepEqual(await client.waitForReviewUpdate(current, controller.signal), expected)
  }
  controller.abort()
  await assert.rejects(client.waitForReviewUpdate(current, controller.signal), { name: 'AbortError' })
})

test('the live review reads in words, and a numbered player goes by the champion', () => {
  assert.equal(eventWords('TOWER_BUILDING, CHAMPION_KILL, HORDE'), 'Turret, Champion kill, Voidgrubs')
  assert.equal(eventWords('SOME_NEW_EVENT'), 'Some new event')
  assert.equal(eventWords('Blue steals Baron. A CS lead for DRX.'), 'Blue steals Baron. A CS lead for DRX.')
  assert.equal(playerName({ playerId: '4', championId: 22 }), championById.get(22)!.name)
  assert.equal(playerName({ playerId: 'Player#EUW', championId: 22 }), 'Player#EUW')
})

test('a recorded jungle starter retains its purchase ID when another item shares its name', async () => {
  const ids = [1101, 1102, 1103, 1105, 1106, 1107]
  const timeline = [0, 1, 2, 3].map(minute => ({ minute, blueWinProb: .5 }))
  const client = coachClient(async (_path, init) => {
    const { whatIf } = JSON.parse(String(init.body))
    return Response.json({
      participants: champions.slice(0, 10).map((champion, i) => ({
        participantId: i + 1, championId: champion.id, side: i < 5 ? 'blue' : 'red',
      })),
      purchases: ids.map(itemId => ({ participantId: 1, itemId, minute: 1 })),
      timeline, ...(whatIf ? { simulation: { timeline } } : {}),
    })
  })
  const { data } = await client.review(sample)
  const { playerId, purchases } = data.players[0]
  assert.deepEqual(purchases.map(p => toServerReviewRequest({
    ...sample, change: { kind: 'item', playerId, ...p, replacement: 'Long Sword' },
  }).whatIf), ids.map(from => ({ participantId: 1, minute: 1, itemId: 1036, from })))
  for (const purchase of purchases) {
    const change = { kind: 'item', playerId, ...purchase, replacement: 'Long Sword' } as const
    const reviewed = await client.review({ ...sample, change })
    assert.deepEqual(reviewed.data.simulation?.change, change)
  }
})

test('old nested replays never guess a purchase ID from an ambiguous starter name', async () => {
  const review = previewReview(sample)
  review.scope = 'C5 · C2 replay'
  review.ledger = { individual: 0, shared: 0, unexplained: 0 }
  review.players[0].purchases = [{ second: 60, item: 'Scorchclaw Pup' }]
  const client = coachClient(async () => Response.json(review))
  const { data } = await client.review(sample)
  const { playerId, purchases } = data.players[0]
  assert.throws(() => toServerReviewRequest({ ...sample, change: {
    kind: 'item', playerId, ...purchases[0], replacement: 'Long Sword',
  } }), /purchase ID/)
})
