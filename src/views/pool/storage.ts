import { z } from 'zod'
import { formatRiotId, PLATFORMS, POOL_QUEUES, type PersonalHistory } from '../../domains/champions/personal'
import { ROLES, type Role } from '../../domains/champions/types'

const team = z.union([z.literal(100), z.literal(200)])
const historySchema = z.object({
  version: z.literal(1), queue: z.enum(POOL_QUEUES).default('Solo'),
  fetchedAt: z.iso.datetime(),
  account: z.object({ gameName: z.string(), tagLine: z.string(), platform: z.enum(PLATFORMS) }),
  requestedGames: z.int().positive(),
  listedGames: z.int().nonnegative(),
  excluded: z.object({
    otherPlatform: z.int(), otherQueue: z.int(), remakeOrShort: z.int(), earlySurrender: z.int(), malformed: z.int(),
  }),
  matches: z.array(z.object({
    queueId: z.union([z.literal(420), z.literal(440)]).default(420),
    matchId: z.string(), patch: z.string(), startedAt: z.iso.datetime(), durationSeconds: z.number(),
    winnerTeamId: team, selfIndex: z.int().min(0).max(9),
    participants: z.array(z.object({
      playerKey: z.string().optional(), duo: z.boolean().optional(), deaths: z.int().nonnegative().optional(),
      teamId: team, championId: z.int(), role: z.enum(ROLES).nullable(), won: z.boolean(),
    })).length(10),
  })).max(100),
})

export const GAME_COUNTS = [20, 50, 100]
const draftSchema = z.object({
  queue: z.enum(POOL_QUEUES).default('Solo'),
  riotId: z.string(), platform: z.enum(PLATFORMS).optional(),
  games: z.number().refine(value => GAME_COUNTS.includes(value)),
})
export type PoolDraft = z.infer<typeof draftSchema>

let cachedDraftRaw: string | null | undefined
let cachedDraftValue: PoolDraft | undefined
let cachedHistoryRaw: string | null | undefined
let cachedHistoryValue: PersonalHistory | undefined

function readRaw(key: string) {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

function read(key: string) {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null') as unknown
  } catch {
    return null
  }
}

export function readDraft() {
  const raw = readRaw('pool.draft')
  if (raw === cachedDraftRaw) return cachedDraftValue
  cachedDraftRaw = raw
  try {
    cachedDraftValue = draftSchema.safeParse(JSON.parse(raw ?? 'null') as unknown).data
  } catch {
    cachedDraftValue = undefined
  }
  return cachedDraftValue
}

export function readHistory(): PersonalHistory | undefined {
  const raw = readRaw('pool.history')
  if (raw === cachedHistoryRaw) return cachedHistoryValue
  cachedHistoryRaw = raw
  try {
    cachedHistoryValue = historySchema.safeParse(JSON.parse(raw ?? 'null') as unknown).data
  } catch {
    cachedHistoryValue = undefined
  }
  return cachedHistoryValue
}

export function remember(key: 'pool.draft' | 'pool.history', data: PoolDraft | PersonalHistory | null) {
  try {
    if (data === null) localStorage.removeItem(key)
    else localStorage.setItem(key, JSON.stringify(data))
    return true
  } catch {
    return false
  }
}

const poolSchema = z.array(z.int().positive()).refine(ids => new Set(ids).size === ids.length)
export type ChampionPool = { championId: number; pinned: boolean }[]

export function poolKey(history?: PersonalHistory, draft = readDraft()) {
  const account = history ? formatRiotId(history.account) : draft?.riotId
  return JSON.stringify(['coach.pool', history?.account.platform ?? draft?.platform, account, history?.queue ?? draft?.queue ?? 'Solo'])
}

const readIds = (key: string) => poolSchema.safeParse(read(key)).data
/** Draft used to save its own list for each role, next to the list My pool saved for the account. */
const roleKey = (key: string, role: Role) => key.slice(0, -1) + ',' + JSON.stringify(role) + ']'
const mergedKey = (key: string) => key + '.merged'

export function hasSavedPool(key: string) {
  return [key, ...ROLES.map(role => roleKey(key, role))].some(saved => readIds(saved) !== undefined)
}

/**
 * The account's one pool, which My pool and Draft both show and edit. Lists from before they shared it
 * are joined here and stay in storage. The first save marks the account list as complete, so a removed
 * champion does not come back from an old list. `played` fills the roles that nobody has chosen for.
 */
export function readChampionPool(key: string, played: (role: Role) => number[] = () => []): ChampionPool {
  const ids = readIds(key)
  const complete = ids && read(mergedKey(key)) === true
  const older = complete ? [] : ROLES.flatMap(role => readIds(roleKey(key, role)) ?? (ids ? [] : played(role)))
  const pins = z.array(z.int()).safeParse(read(key + '.pins')).data ?? []
  return [...new Set([...ids ?? [], ...older])].map(championId => ({ championId, pinned: pins.includes(championId) }))
}

export function saveChampionPool(key: string, pool: ChampionPool) {
  const rows = pool.map(row => row.championId)
  if (!poolSchema.safeParse(rows).success) return false
  try {
    localStorage.setItem(key, JSON.stringify(rows))
    localStorage.setItem(key + '.pins', JSON.stringify(pool.filter(row => row.pinned).map(row => row.championId)))
    localStorage.setItem(mergedKey(key), 'true')
    return true
  } catch {
    return false
  }
}

/** One change to a pool. It names the champion rather than the resulting list, so it also applies to a list another tab has changed. */
export type PoolEdit = (pool: ChampionPool) => ChampionPool
export const addChampion = (championId: number): PoolEdit => pool =>
  pool.some(row => row.championId === championId) ? pool : [...pool, { championId, pinned: false }]
export const removeChampion = (championId: number): PoolEdit => pool => pool.filter(row => row.championId !== championId)
/** Pinned champions come first. */
export const pinChampion = (championId: number, pinned: boolean): PoolEdit => pool => pool
  .map(row => row.championId === championId ? { championId, pinned } : row)
  .sort((a, b) => Number(b.pinned) - Number(a.pinned))

/**
 * Draft needs Solo games, so it loads both queues for an account known by its Flex games.
 * The pool saved for Flex comes along, unless one is saved for both queues already.
 */
export function carryFlexPool(history: PersonalHistory) {
  const flex = poolKey({ ...history, queue: 'Flex' }), key = poolKey(history)
  if (hasSavedPool(flex) && !hasSavedPool(key)) saveChampionPool(key, readChampionPool(flex))
}

export function activeHistory(history = readHistory()) {
  const draft = readDraft()
  if (history && draft && (draft.riotId !== formatRiotId(history.account)
    || (draft.platform && draft.platform !== history.account.platform)
    || draft.queue !== (history.queue ?? 'Solo'))) return undefined
  return history
}

export function coachMatches(history?: PersonalHistory) {
  if (!history || (history.queue ?? 'Solo') !== 'Solo') return undefined
  const matches = history.matches.flatMap(match => {
    if ((match.queueId ?? 420) !== 420 || match.durationSeconds <= 0) return []
    const self = match.participants[match.selfIndex]
    const opponent = self.role && match.participants.find(p => p.teamId !== self.teamId && p.role === self.role)
    const gameCreation = Date.parse(match.startedAt)
    return [{
      matchId: match.matchId, teamId: self.teamId, championId: self.championId, win: self.won, role: self.role ?? undefined, patch: match.patch,
      laneOpponent: opponent ? String(opponent.championId) : undefined,
      gameCreation, gameEndTimestamp: gameCreation + Math.round(1000 * match.durationSeconds),
    }]
  })
  return matches.length ? matches : undefined
}
