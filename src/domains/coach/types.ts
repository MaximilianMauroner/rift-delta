import { z } from 'zod'
import { parseRiotId } from '../champions/personal.ts'
import { ROLES } from '../champions/types.ts'

export const sides = ['Blue', 'Red'] as const
const side = z.enum(sides)
const role = z.enum(ROLES)
const slot = z.int().min(1).max(5)
const id = z.int().positive()
const name = z.string().trim().min(1).max(120)
const probability = z.number().min(0).max(1)
const score = z.number().min(0).max(100)
const points = z.number().min(-100).max(100)
const count = z.int().nonnegative()
const unique = (values: unknown[]) => new Set(values).size === values.length

const pick = z.strictObject({
  championId: id.nullable(),
  hover: z.boolean(),
  roleOverride: role.optional(),
  riotId: name.refine(value => parseRiotId(value).ok).optional(),
  flex: z.array(z.strictObject({ role, probability })).max(5),
}).refine(row => row.championId === null
  ? !row.hover && !row.flex.length
  : unique(row.flex.map(entry => entry.role))
    && Math.abs(row.flex.reduce((sum, entry) => sum + entry.probability, 0) - 1) < 1e-6)

const poolEntry = z.strictObject({
  championId: id, games: count, wins: count,
  recentGames: count.optional(), recentWins: count.optional(), daysSincePlayed: count.optional(),
}).refine(entry => (entry.recentWins ?? 0) <= (entry.recentGames ?? 0))
  .refine(entry => entry.wins <= entry.games)
const poolSchema = z.array(poolEntry).refine(rows => unique(rows.map(row => row.championId)))

export const draftBoardSchema = z.strictObject({
  asOfMs: id.optional(), patch: name.optional(), rank: z.union([name, count]).optional(),
  personalMatches: z.array(z.strictObject({
    matchId: name.optional(), teamId: z.union([z.literal(100), z.literal(200)]).optional(),
    championId: id, win: z.boolean(), gameCreation: count, gameEndTimestamp: count.optional(), role: role.optional(), patch: name.optional(),
    items: z.array(id).max(10).optional(), runes: z.array(id).max(9).optional(), summonerSpells: z.array(id).max(2).optional(),
    pregameProb: probability.optional(), opponentWinRate: probability.optional(), laneOpponent: name.optional(), performance: score.optional(),
  })).max(2000).optional(),
  role, side, pickSlot: slot, pickOrder: z.array(slot).length(5).refine(unique),
  bans: z.array(id.nullable()).length(10),
  Blue: z.array(pick).length(5), Red: z.array(pick).length(5), pool: poolSchema,
}).refine(board => unique([...board.bans, ...board.Blue.concat(board.Red).map(row => row.championId)]
  .filter(value => value !== null)), 'A champion can occupy only one slot.')

export type DraftBoardState = z.infer<typeof draftBoardSchema>
export type DraftPick = z.infer<typeof pick>
export type Side = z.infer<typeof side>

export const analogsSchema = z.array(z.looseObject({ championId: id, similarity: z.number(), name: name.optional() }))
export const personalizationSchema = z.looseObject({
  matchCount: count.optional(), excludedFutureMatches: count.optional(), consistency: score.nullable().optional(),
  sparseHistory: z.boolean().optional(), applied: z.boolean().optional(),
})
const roleInference = z.array(z.looseObject({ probabilities: z.partialRecord(role, probability) }))
const sample = { confidence: z.enum(['Low', 'Medium', 'High']), games: count }
const ban = z.strictObject({ championId: id, threat: name, pickRate: probability, ...sample })
const candidate = z.strictObject({
  loadoutAnalogs: analogsSchema.optional(), championId: id, score, synergy: points, counter: points, damageMix: points,
  reason: name, blindCvarPp: points, ...sample,
})
const plan = z.strictObject({
  championId: id, primary: z.array(name).length(4), secondary: z.array(name).length(2),
  shards: z.array(name).length(3), spells: z.array(name).length(2),
  build: z.array(name).min(1), reason: name,
})
export const draftRecommendationSchema = z.strictObject({
  personalization: personalizationSchema.optional(), roleInference: roleInference.optional(), loadoutAnalogs: analogsSchema.optional(),
  scope: name, bestOverallBan: ban.nullable(), bestLaneBan: ban.nullable(),
  bestPoolPick: id.nullable(), bestOverallPick: id.nullable(), sparseHistory: z.boolean(),
  ranking: z.array(candidate), swap: z.strictObject({ slot, deltaPp: points, recommended: z.boolean().optional(), isSimulatedOrder: z.boolean().optional() }).nullable(),
  postLock: plan.nullable(),
}).refine(result => (result.ranking[0]?.championId ?? null) === result.bestOverallPick
  && unique(result.ranking.map(row => row.championId))
  && (result.bestPoolPick === null || result.ranking.some(row => row.championId === result.bestPoolPick)))
export type DraftRecommendationResponse = z.infer<typeof draftRecommendationSchema>

export const pillars = ['Laning', 'Economy', 'Combat', 'Vision', 'Objectives'] as const
const credit = z.strictObject({ eventId: name, deltaPp: points, evidence: name })
const player = z.strictObject({
  playerId: name, championId: id, side, role, missingHistory: z.boolean(),
  performance: z.strictObject({
    score, fallbackRate: probability, peerGames: count,
    pillars: z.record(z.enum(pillars), z.strictObject({ score, evidence: name })),
  }),
  impact: z.strictObject({ score, events: z.array(credit), economyPp: points }),
  purchases: z.array(z.strictObject({ second: count, item: name, itemId: id.optional() })),
})
const curve = z.array(z.strictObject({
  second: count, blueProb: probability, event: name.optional(),
})).min(2).refine(rows => rows[0]?.second === 0 && rows.every((row, i) => !i || row.second > rows[i - 1].second))
const moment = z.strictObject({
  second: count, title: name, deltaPp: points, deathCostPp: score, crossMap: name,
})
export const counterfactualSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('champion'), playerId: name, second: count, championId: id }),
  z.strictObject({ kind: z.literal('item'), playerId: name, second: count, item: name, itemId: id.optional(), replacement: name }),
])
export const simulationSchema = z.strictObject({
  isSimulation: z.literal(true).optional(), label: z.literal('Simulation'), change: counterfactualSchema, timelineCurve: curve,
})
export const matchRequestSchema = z.strictObject({ lookup: name, change: counterfactualSchema.optional() })
export const matchReviewSchema = z.strictObject({
  championOnly: z.array(z.strictObject({ second: z.literal(0), blueProb: probability })).length(1).optional(),
  pregameWithHistory: z.array(z.strictObject({ second: z.literal(0), blueProb: probability })).length(1).optional(),
  timeline: curve.optional(),
  scaling: z.record(z.string(), z.record(z.string(), z.array(probability))).optional(),
  values: z.strictObject({
    gold: z.record(z.string(), z.number()), objectives: z.record(z.string(), z.number()),
  }).optional(),
  matchId: name, scope: name, championOnlyProb: probability, pregameWithHistoryProb: probability.nullable(),
  timelineCurve: curve, players: z.array(player).length(10),
  sharedTeamImpact: z.array(credit.extend({ side })),
  decisiveMoments: z.array(moment).length(3),
  ledger: z.strictObject({ individual: z.number(), shared: z.number(), unexplained: z.number() }).optional(),
  conversion: z.strictObject({
    bySide: z.record(side, z.strictObject({ leads: count, objectives: count })).optional(),
    leads: count, objectives: count, duoKills: count, followUpGold: z.number().nullable(),
  }).refine(c => c.objectives <= c.leads && (c.duoKills === 0) === (c.followUpGold === null)),
  simulation: simulationSchema.optional(),
}).refine(review => {
  const { players, sharedTeamImpact, timelineCurve, simulation } = review
  const credits = [...sharedTeamImpact, ...players.flatMap(row => row.impact.events)]
  if (timelineCurve.length < 2) return false
  const end = timelineCurve[timelineCurve.length - 1].second
  return unique(credits.map(c => c.eventId)) && unique(players.map(row => row.playerId))
    && unique(players.map(row => row.championId)) && unique(players.map(row => row.side + row.role))
    && players.every(row => row.purchases.every(p => p.second <= end))
    && (!players.every(row => row.missingHistory) || review.pregameWithHistoryProb === null)
    && unique(review.decisiveMoments.map(m => m.second))
    && review.decisiveMoments.every((m, i) => timelineCurve.some(row => row.second === m.second)
      && (!i || Math.abs(m.deltaPp) <= Math.abs(review.decisiveMoments[i - 1].deltaPp)))
    && (!simulation || (simulation.timelineCurve.length === timelineCurve.length
      && simulation.timelineCurve.every((point, i) => point.second === timelineCurve[i].second
        && (point.second >= simulation.change.second || point.blueProb === timelineCurve[i].blueProb))
      && simulation.change.second <= end && players.some(row => {
        const change = simulation.change
        return row.playerId === change.playerId && (change.kind === 'champion'
          ? !players.some(p => p.championId === change.championId)
          : change.item !== change.replacement && row.purchases.some(p => p.second === change.second && p.item === change.item
            && (change.itemId === undefined || p.itemId === change.itemId)))
      })))
}, 'Check the lineup, unique impact credits and simulation timeline.')
export type MatchReviewResponse = z.infer<typeof matchReviewSchema>
export type MatchReviewRequest = z.infer<typeof matchRequestSchema>
export type CounterfactualRequest = z.infer<typeof counterfactualSchema>
export type CounterfactualResponse = z.infer<typeof simulationSchema>
export type ReviewPlayer = z.infer<typeof player>
