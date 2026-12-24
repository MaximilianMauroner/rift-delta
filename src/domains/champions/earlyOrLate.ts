import { z } from 'zod'
import { ROLES } from './types.ts'

export const CURVE_MINUTES = 34
export const TIMING_GROUPS = ['Early bully', 'Mid-game peak', 'Late-game monster', 'Comeback'] as const

const championId = z.int().positive()
const perMinute = z.array(z.number()).length(CURVE_MINUTES)
const champion = z.object({
  id: championId,
  group: z.enum(TIMING_GROUPS),
  games: z.int().positive(),
  /** Win-chance points a minute above or below the role average, for minutes 1 to 34. */
  points: perMinute,
  /** Half the width of the 90% range around each point. */
  margin: perMinute.refine(values => values.every(value => value >= 0)),
})
const role = z.object({
  /** Strongest pattern first. */
  champions: z.array(champion),
  /** Champions measured in the role without a pattern that repeats. */
  unclear: z.array(championId),
}).refine(({ champions, unclear }) => {
  const ids = [...champions.map(entry => entry.id), ...unclear]
  return new Set(ids).size === ids.length
}, 'A champion is listed twice in one role.')

const earlyOrLate = z.object({
  version: z.literal(1),
  createdAt: z.iso.datetime(),
  games: z.int().positive(),
  patches: z.array(z.string().regex(/^\d+\.\d+$/)).min(1),
  roles: z.record(z.enum(ROLES), role),
})
export type EarlyOrLateData = z.infer<typeof earlyOrLate>
export type TimedChampion = z.infer<typeof champion>

export const parseEarlyOrLate = (input: unknown): EarlyOrLateData => earlyOrLate.parse(input)
