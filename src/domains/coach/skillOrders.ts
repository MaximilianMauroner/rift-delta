import { z } from 'zod'
import { ROLES, type Role } from '../champions/types.ts'

/** Riot's skill slots. */
export const SKILLS = ['Q', 'W', 'E', 'R'] as const
const skill = z.int().min(1).max(4)
const count = z.int().nonnegative()
const option = z.strictObject({ order: z.array(skill).min(1).max(3), games: count, wins: count }).refine(row => row.wins <= row.games)

/** Kha'Zix evolves a skill with each point in R. One row per order of earlier evolutions in `after`, with what came next and at which usual level. */
const evolution = z.strictObject({ after: z.array(skill).max(2), games: count, level: z.int().min(1), options: z.array(z.strictObject({ slot: skill, games: count })).min(1) })

/**
 * What players leveled with one champion in one role. `starts` covers levels 1
 * to 3, `maxed` the first two skills taken to rank five, and `path` the usual
 * level-by-level order among games that followed the most played `maxed` row
 * and spent one point per champion level. Aphelios has no R in it.
 */
const cell = z.strictObject({
  games: count,
  starts: z.array(option).min(1),
  startGames: count,
  maxed: z.array(option),
  maxedGames: count,
  path: z.array(skill).max(18),
  evolutions: z.array(evolution).max(17).optional(),
})
/** Q, W, E and R: Riot's name and the Data Dragon image file. */
const abilities = z.array(z.strictObject({ name: z.string().min(1), icon: z.string().regex(/^[\w.-]+\.png$/) })).length(4)
export const skillOrdersSchema = z.strictObject({
  version: z.literal(1), platform: z.string(), patch: z.string(), queueId: z.literal(420),
  matches: count, minGames: count, window: z.strictObject({ start: z.string(), end: z.string() }),
  abilities: z.record(z.string(), abilities).optional(),
  champions: z.record(z.string(), z.partialRecord(z.enum(ROLES), cell)),
})
export type SkillOrders = z.infer<typeof skillOrdersSchema>
export type SkillCell = z.infer<typeof cell>
export type Evolution = z.infer<typeof evolution>

/** A max order in full. Two maxed basic skills leave only the third; a champion who also maxes R leaves it open. */
export function fullOrder(order: readonly number[]) {
  const rest = [1, 2, 3].filter(slot => !order.includes(slot))
  return rest.length === 1 ? [...order, rest[0]] : [...order]
}

export const skillCell = (orders: SkillOrders | undefined, championId: number, role: Role) => orders?.champions[championId]?.[role]

/** One step of a max order. `full` is false when the skill stops below its last rank, `level` is unknown when no game shows one. */
export type MaxStep = { slot: number; level?: number; full: boolean }
export type EvolveStep = { slots: number[]; shares: number[]; level: number }
export type SkillPlan = {
  start: { order: number[]; share: number }
  otherStart?: { order: number[]; share: number }
  max: MaxStep[]
  /** Another max order, from the step where it leaves the usual one (0 or 1). `share` and `usualShare` are of games that maxed two skills. */
  otherMax?: { from: 0 | 1; order: number[]; share: number; usualShare: number }
  /** Levels where the ultimate is taken, when R is one. */
  ultimate: number[]
  /** Skills that only ever get a point or two. */
  minor: { slot: number; points: number; level: number }[]
  /** Kha'Zix only: the first evolution, then each common second one with what follows it. */
  evolve?: { first: EvolveStep; branches: { second: EvolveStep; third?: EvolveStep }[]; eitherOrder: boolean }
}

/** An alternative that at least this share of games plays is worth showing. */
const COMMON = .15
/** Two choices are a tie when the second has at least this share of the first. */
const TIE = .8
/** Below this, an evolution step says too little. */
const MIN_EVOLVED = 20

export function skillPlan({ path, starts, startGames, maxed, maxedGames, evolutions = [] }: SkillCell): SkillPlan {
  const points = (slot: number) => path.filter(taken => taken === slot).length
  const ultimate = points(4) <= 3 && path.indexOf(4) >= 5 ? path.flatMap((slot, i) => slot === 4 ? [i + 1] : []) : []
  const top = Math.max(...[1, 2, 3].map(points))
  const taken = [1, 2, 3, 4].filter(slot => path.includes(slot) && !(slot === 4 && ultimate.length))
  const last = (slot: number) => path.lastIndexOf(slot) + 1
  const [usual, other] = maxed
  const order = usual ? fullOrder(usual.order) : []
  const placed: MaxStep[] = taken.filter(slot => points(slot) >= 3).sort((a, b) => last(a) - last(b)).map(slot => ({ slot, level: last(slot), full: points(slot) >= top }))
  // Few or short games can leave a path that stops early or disagrees with the usual order. The order then stands without levels.
  const follows = !!usual && usual.order.every((slot, i) => placed[i]?.slot === slot)
  const max = follows ? [...placed, ...order.filter(slot => !placed.some(step => step.slot === slot)).map(slot => ({ slot, full: true }))] : order.map(slot => ({ slot, full: true }))
  const step = (after: number[]) => evolutions.find(row => row.after.join() === after.join() && row.games >= MIN_EVOLVED)
  /** The leading evolution, with any that ties it. */
  const lead = (after: number[]): EvolveStep | undefined => {
    const row = step(after)
    if (!row) return
    const best = row.options.filter(option => option.games >= TIE * row.options[0].games)
    return { slots: best.map(option => option.slot), shares: best.map(option => option.games / row.games), level: row.level }
  }
  const first = lead([])
  const second = first && lead([first.slots[0]])
  const branches = first && second ? second.slots.map((slot, i) => ({
    second: { slots: [slot], shares: [second.shares[i]], level: second.level }, third: lead([first.slots[0], slot]),
  })) : []
  return {
    start: { order: starts[0].order, share: starts[0].games / startGames },
    otherStart: starts[1]?.games >= COMMON * startGames ? { order: starts[1].order, share: starts[1].games / startGames } : undefined,
    max,
    otherMax: other?.games >= COMMON * maxedGames ? {
      from: other.order[0] === usual.order[0] ? 1 : 0, order: fullOrder(other.order), share: other.games / maxedGames, usualShare: usual.games / maxedGames,
    } : undefined,
    ultimate,
    minor: taken.filter(slot => points(slot) < 3 && !max.some(step => step.slot === slot)).map(slot => ({ slot, points: points(slot), level: path.indexOf(slot) + 1 })),
    evolve: first && {
      first: { slots: first.slots.slice(0, 1), shares: first.shares.slice(0, 1), level: first.level }, branches,
      eitherOrder: branches.length === 2 && branches.every(({ third }, i) => third?.slots[0] === branches[1 - i].second.slots[0]),
    },
  }
}
