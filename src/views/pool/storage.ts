import { z } from 'zod'
import { PLATFORMS, POOL_QUEUES, type PersonalHistory } from '../../domains/champions/personal'
import { ROLES } from '../../domains/champions/types'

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

function read(key: string) {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null') as unknown
  } catch {
    return null
  }
}

export function readDraft() {
  return draftSchema.safeParse(read('pool.draft')).data
}

export function readHistory(): PersonalHistory | undefined {
  return import.meta.env.DEV ? historySchema.safeParse(read('pool.history')).data : undefined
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
