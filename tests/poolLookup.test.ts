import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { LookupCache, lookupPersonalHistory, RiotClient, stripMatch } from '../scripts/pool/lookup.ts'
import { HostRateLimiter, parseRateCounts, type Clock } from '../scripts/pool/rate-limit.ts'
import { parseRiotId, platformRouting } from '../src/domains/champions/personal.ts'

function fakeClock(start = 1_000_000): Clock & { slept: number[] } {
  let now = start
  const slept: number[] = []
  return {
    slept,
    now: () => now,
    sleep: async (ms) => {
      slept.push(ms)
      now += ms
    },
  }
}

test('Riot ID parsing keeps spaces in the game name and validates the tag', () => {
  assert.deepEqual(parseRiotId('  Test  Player One#EUW  '), { ok: true, riotId: { gameName: 'Test Player One', tagLine: 'EUW' } })
  assert.deepEqual(parseRiotId('Zeta Ω#ab12'), { ok: true, riotId: { gameName: 'Zeta Ω', tagLine: 'ab12' } })
  assert.deepEqual(parseRiotId('Name#With#Tag1'), { ok: false, error: 'The name before # contains a character Riot IDs do not allow.' })
  assert.equal(parseRiotId('NoTagHere').ok, false)
  assert.equal(parseRiotId('ab#EUW').ok, false)
  assert.equal(parseRiotId('Valid Name#E!W').ok, false)
  assert.equal(parseRiotId('Valid Name#TOOLONG').ok, false)
  assert.deepEqual(platformRouting('OC1'), { account: 'americas', match: 'sea' })
})

test('rate limiter holds both dev-key windows, adopts Riot counts and honours Retry-After', async () => {
  const clock = fakeClock()
  const limiter = new HostRateLimiter([{ limit: 3, windowMs: 1_000 }, { limit: 5, windowMs: 10_000 }], clock)
  for (let i = 0; i < 3; i += 1) await limiter.acquire()
  assert.deepEqual(clock.slept, [])
  await limiter.acquire()
  assert.deepEqual(clock.slept, [1_000], 'the fourth request waits for the one-second window')
  await limiter.acquire()
  await limiter.acquire()
  assert.equal(clock.slept.at(-1), 10_000 - 1_000, 'the sixth request waits for the long window')

  const shared = fakeClock()
  const sharedLimiter = new HostRateLimiter([{ limit: 100, windowMs: 120_000 }], shared)
  sharedLimiter.observe(200, new Headers({ 'x-app-rate-limit-count': '100:120,1:1' }))
  assert.equal(sharedLimiter.delayMs(), 120_000, 'requests by other users of the key count against the window')

  const blocked = fakeClock()
  const blockedLimiter = new HostRateLimiter([{ limit: 20, windowMs: 1_000 }], blocked)
  blockedLimiter.observe(429, new Headers({ 'retry-after': '7' }))
  assert.equal(blockedLimiter.delayMs(), 7_000)
  assert.deepEqual(parseRateCounts('51:120,1:1'), [[51, 120], [1, 1]])
})

const SELF = 'synthetic-puuid-self'
const ROLES = ['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY']

function riotMatch(matchId: string, options: { selfChampion?: number; selfWins?: boolean; start?: number; duplicateRole?: boolean } = {}) {
  const champions = [options.selfChampion ?? 266, 64, 103, 222, 412, 122, 121, 4, 51, 89]
  return {
    metadata: { matchId, participants: ['hidden'] },
    info: {
      queueId: 420,
      platformId: 'EUW1',
      gameVersion: '16.23.841.8428',
      gameStartTimestamp: options.start ?? Date.parse('2026-12-01T18:00:00Z'),
      gameDuration: 1_800,
      endOfGameResult: 'GameComplete',
      participants: champions.map((championId, index) => ({
        puuid: index === 0 ? SELF : `synthetic-puuid-${index}`,
        riotIdGameName: `Other Player ${index}`,
        summonerName: `Summoner ${index}`,
        teamId: index < 5 ? 100 : 200,
        championId,
        teamPosition: options.duplicateRole && index === 1 ? 'TOP' : ROLES[index % 5],
        win: index < 5 ? options.selfWins ?? true : !(options.selfWins ?? true),
      })),
    },
  }
}

test('stripMatch keeps only team, champion, role and result for other players', () => {
  const stripped = stripMatch(riotMatch('EUW1_1', { duplicateRole: true }), SELF, 'EUW1')
  assert.equal(stripped.kind, 'match')
  const text = JSON.stringify(stripped)
  assert.doesNotMatch(text, /synthetic-puuid|Other Player|Summoner/)
  if (stripped.kind !== 'match') return
  assert.equal(stripped.match.selfIndex, 0)
  assert.equal(stripped.match.participants[0]!.role, null, 'duplicate team roles are cleared')
  assert.equal(stripped.match.participants[1]!.role, null)
  assert.equal(stripped.match.patch, '16.23')
  assert.deepEqual(stripMatch({ ...riotMatch('EUW1_2'), info: { ...riotMatch('EUW1_2').info, gameDuration: 200 } }, SELF, 'EUW1'), { kind: 'excluded', reason: 'remakeOrShort' })
  assert.deepEqual(stripMatch(riotMatch('EUW1_3'), SELF, 'NA1'), { kind: 'excluded', reason: 'otherPlatform' })
})

test('lookup encodes the Riot ID, respects the cap, caches stripped matches and skips the network on repeat', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pool-lookup-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const urls: string[] = []
  const keys = new Set<string>()
  const fetchImpl = async (url: string, init: { headers: Record<string, string> }) => {
    urls.push(url)
    keys.add(init.headers['X-Riot-Token']!)
    const path = new URL(url).pathname
    if (path.startsWith('/riot/account/v1/accounts/by-riot-id/')) {
      return Response.json({ puuid: SELF, gameName: 'Synthetic Tester', tagLine: 'TST1' })
    }
    if (path.endsWith('/ids')) return Response.json(['EUW1_10', 'EUW1_11', 'EUN1_12'])
    const id = path.split('/').at(-1)!
    return Response.json(riotMatch(id, { selfChampion: id === 'EUW1_10' ? 266 : 24, selfWins: id === 'EUW1_10' }), {
      headers: { 'x-app-rate-limit-count': '3:120,1:1' },
    })
  }
  const clock = fakeClock()
  const client = new RiotClient('synthetic-key', fetchImpl, clock)
  const cache = new LookupCache(dir, clock)
  const request = { riotId: { gameName: 'Synthetic Tester', tagLine: 'TST1' }, platform: 'EUW1' as const, games: 500 }

  const history = await lookupPersonalHistory(request, { client, cache })
  assert.equal(urls[0], 'https://europe.api.riotgames.com/riot/account/v1/accounts/by-riot-id/Synthetic%20Tester/TST1')
  assert.match(urls[1]!, /\/ids\?queue=420&type=ranked&start=0&count=100$/, 'the request is capped at 100 games')
  assert.equal(urls.length, 4, 'the other-platform match is not fetched')
  assert.deepEqual(history.excluded.otherPlatform, 1)
  assert.deepEqual(history.matches.map((match) => match.matchId), ['EUW1_10', 'EUW1_11'])
  assert.deepEqual([...keys], ['synthetic-key'])

  const files = await readdir(dir, { recursive: true })
  for (const file of files.filter((name) => name.endsWith('.json'))) {
    const text = await readFile(join(dir, file), 'utf8')
    assert.doesNotMatch(text, /synthetic-key|synthetic-puuid-\d|Other Player|Summoner/, `${file} holds only the looked-up account`)
  }

  urls.length = 0
  const again = await lookupPersonalHistory(request, { client, cache })
  assert.deepEqual(urls.map((url) => new URL(url).pathname.split('/').at(-1)), ['ids'], 'repeat lookups only list match IDs')
  assert.deepEqual(again.matches, history.matches)
})

test('lookup reports a missing account and a rejected key without leaking either', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pool-lookup-errors-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const request = { riotId: { gameName: 'Nobody Here', tagLine: 'NONE' }, platform: 'NA1' as const, games: 20 }
  const missing = new RiotClient('synthetic-key', async () => new Response('{}', { status: 404 }), fakeClock())
  await assert.rejects(lookupPersonalHistory(request, { client: missing, cache: new LookupCache(dir) }), /No Riot account has this Riot ID/)
  const rejected = new RiotClient('synthetic-key', async () => new Response('{}', { status: 403 }), fakeClock())
  await assert.rejects(lookupPersonalHistory(request, { client: rejected, cache: new LookupCache(dir) }), (error: Error) => {
    assert.match(error.message, /Riot rejected the API key/)
    assert.doesNotMatch(error.message, /synthetic-key|Nobody/)
    return true
  })
})

test('a 429 blocks the host for Retry-After before the retry', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pool-lookup-429-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const clock = fakeClock()
  let calls = 0
  const client = new RiotClient('synthetic-key', async () => {
    calls += 1
    return calls === 1 ? new Response('{}', { status: 429, headers: { 'retry-after': '3' } }) : Response.json({ puuid: SELF })
  }, clock)
  assert.deepEqual(await client.get('europe', '/riot/account/v1/accounts/by-riot-id/a/b'), { puuid: SELF })
  assert.ok(clock.slept.includes(3_000), `slept ${clock.slept.join(', ')}`)
})

test('auto-detect League region before match history, with manual fallback for unavailable regions', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pool-region-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const request = { riotId: { gameName: 'Sample', tagLine: 'TST' }, games: 20 }
  for (const [region, platform, host] of [['sg2', 'SG2', 'sea'], ['KR', 'KR', 'asia'], ['na1', 'NA1', 'americas'], ['EUW', 'EUW1', 'europe']]) {
    const urls: URL[] = []
    const client = new RiotClient('fixture', async url => {
      urls.push(new URL(url))
      return Response.json(url.includes('by-riot-id') ? { puuid: SELF } : url.includes('/region/') ? { region } : [])
    }, fakeClock())
    const history = await lookupPersonalHistory(request, { client, cache: new LookupCache(dir) })
    assert.equal(history.account.platform, platform)
    assert.equal(urls.at(-2)?.pathname, '/riot/account/v1/region/by-game/lol/by-puuid/' + SELF)
    assert.equal(urls.at(-1)?.hostname, host + '.api.riotgames.com')
  }
  for (const status of [403, 404]) {
    const client = new RiotClient('fixture', async url =>
      url.includes('/region/') ? new Response(null, { status }) : Response.json(url.includes('by-riot-id') ? { puuid: SELF } : []), fakeClock())
    const deps = { client, cache: new LookupCache(dir) }
    await assert.rejects(lookupPersonalHistory(request, deps), { status: 422 })
    assert.equal((await lookupPersonalHistory({ ...request, platform: 'KR' }, deps)).account.platform, 'KR')
  }
})

test('Both uses one ranked window and cached matches respect the chosen queue', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pool-queues-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const cache = new LookupCache(dir)
  const filters: string[] = []
  const client = new RiotClient('fixture', async url => {
    if (url.includes('by-riot-id')) return Response.json({ puuid: SELF })
    if (url.includes('/ids?')) {
      filters.push(new URL(url).search)
      return Response.json(['EUW1_1', 'EUW1_2', 'EUW1_3'])
    }
    const match = riotMatch(url.split('/').at(-1)!)
    match.info.queueId = url.endsWith('_1') ? 420 : url.endsWith('_2') ? 440 : 450
    return Response.json(match)
  }, fakeClock())
  const request = { riotId: { gameName: 'Sample', tagLine: 'TST' }, platform: 'EUW1' as const, games: 20 }
  const lookup = (queue?: 'Both' | 'Flex') => lookupPersonalHistory({ ...request, queue }, { client, cache })
  const both = await lookup('Both')
  assert.deepEqual(both.matches.map(m => m.queueId), [420, 440])
  const legacy = { ...both.matches[0]!, queueId: undefined }
  await cache.saveMatch(SELF, legacy.matchId, { kind: 'match', match: legacy })
  assert.deepEqual((await lookup('Flex')).matches.map(m => m.matchId), ['EUW1_2'])
  assert.deepEqual((await lookup()).matches.map(m => m.matchId), ['EUW1_1'])
  assert.deepEqual(filters, ['', 'queue=440&', 'queue=420&'].map(q => '?' + q + 'type=ranked&start=0&count=20'))
})
