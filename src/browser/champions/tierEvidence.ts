import { z } from 'zod'
import { ROLES } from '../../domains/champions/types'

const row = z.object({
  championId: z.int().positive(), region: z.string(), patch: z.string(), role: z.enum(ROLES), games: z.int().positive(),
})
const score = row.extend({ score: z.number().nullable() })
const lists = z.object({
  winsLane: z.array(score), practiceReward: z.array(score),
  firstTimersVsMains: z.array(row.extend({ score: z.object({ firstObserved: z.number().nullable(), mains: z.number().nullable() }) })),
})
const publication = z.object({ version: z.literal(1), confidenceTier: z.literal('descriptive'), lists })

export async function loadTierEvidence(signal: AbortSignal) {
  const response = await fetch('/data/champions/tiers.json', { signal })
  if (response.ok) return publication.parse(await response.json()).lists
}
