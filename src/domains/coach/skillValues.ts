import { z } from 'zod'
import { ROLES, type Role } from '../champions/types.ts'
import { SKILLS, type SkillPlan } from './skillOrders.ts'

const slots = z.array(z.int().min(1).max(4)).min(1).max(3)
const count = z.int().nonnegative()
const shared = {
  /** `start` compares the first three levels, `first` and `second` the skill maxed at that step, `evolve` Kha'Zix's evolutions. */
  kind: z.enum(['start', 'first', 'second', 'evolve']),
  /** The skill maxed first, or the evolutions already made. */
  given: z.array(z.int().min(1).max(4)).max(2),
  order: slots, than: slots, games: count, thanGames: count,
}
/** `order` against `than` in similar games. Only a clear difference carries a number, in percentage points. */
const comparison = z.discriminatedUnion('verdict', [
  z.strictObject({ ...shared, verdict: z.literal('clear'), points: z.number(), low: z.number(), high: z.number() })
    .refine(row => row.low * row.high > 0 && row.low <= row.points && row.points <= row.high, 'A clear range leaves out zero'),
  z.strictObject({ ...shared, verdict: z.enum(['even', 'unclear', 'unsupported']) }),
])

/** Written by tools/ml/rift_ml/choices/skills.py. The rules for a clear difference are in tools/champions/README.md. */
export const skillValuesSchema = z.strictObject({
  version: z.literal(1), queueId: z.literal(420), games: count, patches: z.array(z.string()).min(1),
  champions: z.record(z.string(), z.partialRecord(z.enum(ROLES), z.array(comparison))),
})
export type SkillValues = z.infer<typeof skillValuesSchema>
type Comparison = z.infer<typeof comparison>

/** `games` counts both orders, and is 0 when they were never compared. */
export type SkillVerdict = { label: string; order: string; than: string; games: number } & (
  { verdict: 'clear'; points: number; low: number; high: number } | { verdict: 'even' | 'unclear' | 'unsupported' })

const text = (order: readonly number[]) => order.map(slot => SKILLS[slot - 1]).join(' ')

/** The same comparison with the better order first, or with the usual order first when neither is better. */
function oriented(row: Comparison, usual: readonly number[], other: readonly number[]) {
  const games = row.games + row.thanGames
  if (row.verdict !== 'clear') return { order: text(usual), than: text(other), games, verdict: row.verdict }
  const { points, low, high } = row
  return points > 0 ? { order: text(row.order), than: text(row.than), games, verdict: row.verdict, points, low, high }
    : { order: text(row.than), than: text(row.order), games, verdict: row.verdict, points: -points, low: -high, high: -low }
}

/** One verdict for each alternative the plan shows. One the model never compared is unsupported, which is not a finding. */
export function skillVerdicts(values: SkillValues, championId: number, role: Role, plan: SkillPlan): SkillVerdict[] {
  const rows = values.champions[championId]?.[role] ?? []
  const compare = (label: string, kind: Comparison['kind'], given: number[], usual: number[], other: number[]): SkillVerdict => {
    const [a, b] = [usual.join(), other.join()]
    const row = rows.find(row => row.kind === kind && row.given.join() === given.join()
      && ((row.order.join() === a && row.than.join() === b) || (row.order.join() === b && row.than.join() === a)))
    return { label, ...(row ? oriented(row, usual, other) : { order: text(usual), than: text(other), games: 0, verdict: 'unsupported' as const }) }
  }
  const { start, otherStart, max, otherMax, evolve } = plan
  const first = evolve?.first.slots ?? []
  return [
    ...otherStart ? [compare('Start', 'start', [], start.order, otherStart.order)] : [],
    ...otherMax && max[otherMax.from] ? [otherMax.from
      ? compare('Max second', 'second', [max[0].slot], [max[1].slot], [otherMax.order[1]])
      : compare('Max first', 'first', [], [max[0].slot], [otherMax.order[0]])] : [],
    ...evolve && evolve.branches.length > 1 ? [compare(`Evolve at ${evolve.branches[0].second.level}`, 'evolve', first,
      evolve.branches[0].second.slots, evolve.branches[1].second.slots)] : [],
    ...evolve?.branches.flatMap(({ second, third }) => third && third.slots.length > 1
      ? [compare(`Evolve at ${third.level}, after ${text(second.slots)}`, 'evolve', [...first, ...second.slots], [third.slots[0]], [third.slots[1]])] : []) ?? [],
  ]
}
