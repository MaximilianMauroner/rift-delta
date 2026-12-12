import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  platformRouting,
  PLATFORMS,
  regionName,
  type PersonalHistory,
  type PersonalHistoryExclusions,
  type PersonalMatch,
  type PersonalParticipant,
  type Platform,
  type PoolLookupEvent,
  type PoolQueue,
  type RiotId,
} from '../../src/domains/champions/personal.ts'
import type { Role } from '../../src/domains/champions/types.ts'
import { compareCodeUnits } from '../../src/shared/codeUnitOrder.mjs'
import { HostRateLimiter, systemClock, type Clock } from './rate-limit.ts'

export const MAX_LOOKUP_GAMES = 100
const QUEUE_IDS = { Solo: 420, Flex: 440 } as const
const MIN_DURATION_SECONDS = 300
const ACCOUNT_TTL_MS = 24 * 3_600_000
const ROLES = new Set<Role>(['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY'])

/** A failure the lookup can explain to the person who asked. Never carries the key or request URL. */
export class LookupError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export type FetchLike = (url: string, init: { headers: Record<string, string> }) => Promise<Response>

/** Riot API client with one limiter per routing host. The key stays in this object. */
export class RiotClient {
  private readonly limiters = new Map<string, HostRateLimiter>()
  private readonly apiKey: string
  private readonly fetchImpl: FetchLike
  private readonly clock: Clock

  constructor(apiKey: string, fetchImpl: FetchLike = (url, init) => fetch(url, init), clock: Clock = systemClock) {
    this.apiKey = apiKey
    this.fetchImpl = fetchImpl
    this.clock = clock
  }

  /** GET JSON from `https://<host>.api.riotgames.com<path>`; null on 404. */
  async get<T>(host: string, path: string, onWait?: (ms: number) => void): Promise<T | null> {
    let limiter = this.limiters.get(host)
    if (!limiter) {
      limiter = new HostRateLimiter(undefined, this.clock)
      this.limiters.set(host, limiter)
    }
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await limiter.acquire(onWait)
      let response: Response
      try {
        response = await this.fetchImpl(`https://${host}.api.riotgames.com${path}`, { headers: { 'X-Riot-Token': this.apiKey } })
      } catch {
        await this.clock.sleep(500 * 2 ** attempt)
        continue
      }
      limiter.observe(response.status, response.headers)
      if (response.ok) return (await response.json()) as T
      if (response.status === 404) return null
      if (response.status === 401 || response.status === 403) {
        throw new LookupError(502, 'Riot rejected the API key. Renew RIOT_API_KEY in .env and restart pnpm dev.')
      }
      if (response.status === 429) continue
      if (response.status >= 500) {
        await this.clock.sleep(500 * 2 ** attempt)
        continue
      }
      throw new LookupError(502, `Riot answered HTTP ${response.status}.`)
    }
    throw new LookupError(503, 'Riot did not answer after several attempts. Try again in a minute.')
  }
}

interface CachedAccount extends RiotId {
  puuid: string
  resolvedAt: string
}

type CachedMatch = { kind: 'match'; match: PersonalMatch } | { kind: 'excluded'; reason: keyof PersonalHistoryExclusions }

/**
 * Local cache under a gitignored directory. Accounts map an entered Riot ID to its PUUID.
 * Match files hold only the stripped PersonalMatch for that account, so no other player's
 * identity reaches the disk.
 */
export class LookupCache {
  private readonly root: string
  private readonly clock: Clock

  constructor(root: string, clock: Clock = systemClock) {
    this.root = root
    this.clock = clock
  }

  async account(routing: string, riotId: RiotId): Promise<CachedAccount | null> {
    const accounts = await this.readJson<Record<string, CachedAccount>>(join(this.root, 'accounts.json')) ?? {}
    const hit = accounts[accountKey(routing, riotId)]
    return hit && this.clock.now() - Date.parse(hit.resolvedAt) < ACCOUNT_TTL_MS ? hit : null
  }

  async saveAccount(routing: string, entered: RiotId, account: CachedAccount): Promise<void> {
    const path = join(this.root, 'accounts.json')
    const accounts = await this.readJson<Record<string, CachedAccount>>(path) ?? {}
    accounts[accountKey(routing, entered)] = account
    await this.writeJson(path, accounts)
  }

  match(puuid: string, matchId: string): Promise<CachedMatch | null> {
    return this.readJson<CachedMatch>(this.matchPath(puuid, matchId))
  }

  saveMatch(puuid: string, matchId: string, entry: CachedMatch): Promise<void> {
    return this.writeJson(this.matchPath(puuid, matchId), entry)
  }

  private matchPath(puuid: string, matchId: string): string {
    if (!/^[A-Z0-9]+_\d+$/.test(matchId)) throw new LookupError(502, 'Riot listed a malformed match ID.')
    return join(this.root, 'matches', createHash('sha256').update(puuid).digest('hex').slice(0, 24), `${matchId}.json`)
  }

  private async readJson<T>(path: string): Promise<T | null> {
    try {
      return JSON.parse(await readFile(path, 'utf8')) as T
    } catch {
      return null
    }
  }

  private async writeJson(path: string, value: unknown): Promise<void> {
    await mkdir(dirname(path), { recursive: true })
    const temp = `${path}.${process.pid}.tmp`
    await writeFile(temp, `${JSON.stringify(value)}\n`)
    await rename(temp, path)
  }
}

function accountKey(routing: string, riotId: RiotId): string {
  return `${routing}:${riotId.gameName.toLowerCase()}#${riotId.tagLine.toLowerCase()}`
}

export interface LookupRequest {
  riotId: RiotId
  platform?: Platform
  queue?: PoolQueue
  games: number
}

export async function lookupPersonalHistory(
  request: LookupRequest,
  deps: { client: RiotClient; cache: LookupCache; now?: () => Date; onProgress?: (event: Extract<PoolLookupEvent, { type: 'progress' }>) => void },
): Promise<PersonalHistory> {
  const accountHost = request.platform ? platformRouting(request.platform).account : 'europe'
  const progress = deps.onProgress ?? (() => undefined)
  let waitingMs = 0
  const onWait = (ms: number) => { waitingMs = ms }

  progress({ type: 'progress', stage: 'account', done: 0, total: 1, waitingMs })
  let account = await deps.cache.account(accountHost, request.riotId)
  if (!account) {
    const found = await deps.client.get<{ puuid: string; gameName?: string; tagLine?: string }>(
      accountHost,
      `/riot/account/v1/accounts/by-riot-id/${encodeURIComponent(request.riotId.gameName)}/${encodeURIComponent(request.riotId.tagLine)}`,
      onWait,
    )
    if (!found?.puuid) throw new LookupError(404, 'No Riot account has this Riot ID. Check the spelling and the tag after #.')
    account = {
      puuid: found.puuid,
      gameName: found.gameName ?? request.riotId.gameName,
      tagLine: found.tagLine ?? request.riotId.tagLine,
      resolvedAt: (deps.now?.() ?? new Date()).toISOString(),
    }
    await deps.cache.saveAccount(accountHost, request.riotId, account)
  }

  let platform = request.platform
  if (!platform) {
    const active = await deps.client.get<{ region?: string }>(
      accountHost, `/riot/account/v1/region/by-game/lol/by-puuid/${encodeURIComponent(account.puuid)}`, onWait,
    ).catch(() => null)
    const region = active?.region?.toUpperCase()
    platform = PLATFORMS.find(id => id === region || regionName(id) === region)
    if (!platform) throw new LookupError(422, 'Could not find the League region. Choose one and try again.')
  }
  const routing = platformRouting(platform)
  progress({ type: 'progress', stage: 'match-ids', done: 0, total: 1, waitingMs })
  const games = Math.max(1, Math.min(MAX_LOOKUP_GAMES, Math.floor(request.games)))
  const queue = request.queue ?? 'Solo'
  const queueId = queue === 'Both' ? undefined : QUEUE_IDS[queue]
  const filter = queueId ? `queue=${queueId}&` : ''
  const ids = await deps.client.get<string[]>(
    routing.match,
    `/lol/match/v5/matches/by-puuid/${encodeURIComponent(account.puuid)}/ids?${filter}type=ranked&start=0&count=${games}`,
    onWait,
  ) ?? []

  const excluded: PersonalHistoryExclusions = { otherPlatform: 0, otherQueue: 0, remakeOrShort: 0, earlySurrender: 0, malformed: 0 }
  const matches: PersonalMatch[] = []
  const prefix = `${platform}_`
  let done = 0
  progress({ type: 'progress', stage: 'matches', done, total: ids.length, waitingMs })
  for (const matchId of ids) {
    let entry: CachedMatch | null = matchId.startsWith(prefix) ? await deps.cache.match(account.puuid, matchId) : { kind: 'excluded', reason: 'otherPlatform' }
    if (!entry) {
      const raw = await deps.client.get<unknown>(routing.match, `/lol/match/v5/matches/${encodeURIComponent(matchId)}`, onWait)
      entry = raw === null ? { kind: 'excluded', reason: 'malformed' } : stripMatch(raw, account.puuid, platform)
      await deps.cache.saveMatch(account.puuid, matchId, entry)
    }
    if (entry.kind === 'excluded') excluded[entry.reason] += 1
    else if (queueId && (entry.match.queueId ?? QUEUE_IDS.Solo) !== queueId) excluded.otherQueue += 1
    else matches.push(entry.match)
    done += 1
    progress({ type: 'progress', stage: 'matches', done, total: ids.length, waitingMs })
    waitingMs = 0
  }

  return {
    version: 1,
    account: { gameName: account.gameName, tagLine: account.tagLine, platform },
    fetchedAt: (deps.now?.() ?? new Date()).toISOString(),
    requestedGames: games,
    queue,
    listedGames: ids.length,
    matches: matches.sort((a, b) => compareCodeUnits(a.startedAt, b.startedAt) || compareCodeUnits(a.matchId, b.matchId)),
    excluded,
  }
}

interface RawParticipant {
  puuid?: unknown
  teamId?: unknown
  championId?: unknown
  teamPosition?: unknown
  win?: unknown
  gameEndedInEarlySurrender?: unknown
}

/**
 * Reduces a MatchV5 response to the looked-up account's PersonalMatch. Every other
 * participant keeps team, champion, role and result only.
 */
export function stripMatch(raw: unknown, puuid: string, platform: Platform): CachedMatch {
  const info = (raw as { info?: Record<string, unknown> } | null)?.info
  const matchId = (raw as { metadata?: { matchId?: unknown } } | null)?.metadata?.matchId
  if (!info || typeof matchId !== 'string' || !Array.isArray(info.participants)) return { kind: 'excluded', reason: 'malformed' }
  if (info.queueId !== QUEUE_IDS.Solo && info.queueId !== QUEUE_IDS.Flex) return { kind: 'excluded', reason: 'otherQueue' }
  if (info.platformId !== platform) return { kind: 'excluded', reason: 'otherPlatform' }
  const raws = info.participants as RawParticipant[]
  if (raws.some((p) => p.gameEndedInEarlySurrender === true)) return { kind: 'excluded', reason: 'earlySurrender' }
  const duration = Number(info.gameDuration)
  if ((info.endOfGameResult !== undefined && info.endOfGameResult !== 'GameComplete') || !(duration >= MIN_DURATION_SECONDS)) {
    return { kind: 'excluded', reason: 'remakeOrShort' }
  }
  const selfIndex = raws.findIndex((p) => p.puuid === puuid)
  const start = Number(info.gameStartTimestamp ?? info.gameCreation)
  const patch = typeof info.gameVersion === 'string' ? /^(\d+)\.(\d+)/.exec(info.gameVersion) : null
  const participants: PersonalParticipant[] = raws.map((p) => ({
    teamId: p.teamId === 100 || p.teamId === 200 ? p.teamId : (0 as 100),
    championId: Number(p.championId),
    role: ROLES.has(p.teamPosition as Role) ? p.teamPosition as Role : null,
    won: p.win === true,
  }))
  const winners = new Set(participants.filter((p) => p.won).map((p) => p.teamId))
  if (
    selfIndex < 0 || raws.length !== 10 || !patch || !Number.isFinite(start) || winners.size !== 1
    || participants.some((p) => (p.teamId !== 100 && p.teamId !== 200) || !Number.isInteger(p.championId) || p.championId <= 0)
    || new Set(participants.map((p) => p.championId)).size !== 10
    || participants.filter((p) => p.teamId === 100).length !== 5
  ) {
    return { kind: 'excluded', reason: 'malformed' }
  }
  for (const teamId of [100, 200] as const) {
    const team = participants.filter((p) => p.teamId === teamId && p.role !== null)
    const duplicated = new Set(team.filter((p) => team.filter((other) => other.role === p.role).length > 1).map((p) => p.role))
    for (const p of team) if (duplicated.has(p.role)) p.role = null
  }
  return {
    kind: 'match',
    match: {
      matchId,
      queueId: info.queueId,
      patch: `${patch[1]}.${patch[2]}`,
      startedAt: new Date(start).toISOString(),
      durationSeconds: duration,
      winnerTeamId: [...winners][0]!,
      participants,
      selfIndex,
    },
  }
}
