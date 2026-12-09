import { z } from 'zod'

/**
 * Published game-state products (tools/analytics/game_state_products.py). One dataset is one
 * platform, population and patch; the index lists every published dataset.
 */
export const GAME_STATE_PRODUCTS_VERSION = 'game-state-products-v4'
export const GAME_STATE_DATA_ROOT = '/data/game-state'

const ROLES = ['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY'] as const
export type GameRole = (typeof ROLES)[number]
export const ROLE_LABELS: Record<GameRole, string> = { TOP: 'Top', JUNGLE: 'Jungle', MIDDLE: 'Mid', BOTTOM: 'Bot', UTILITY: 'Support' }
export const GAME_ROLES: readonly GameRole[] = ROLES

const finite = z.number().finite()
const probability = finite.min(0).max(1)
const count = z.number().int().nonnegative()
const text = z.string().min(1)
const role = z.enum(ROLES)

const metrics = z.object({ logLoss: finite, brier: finite, ece: finite, n: count })
const bucketMetrics = metrics.extend({ bucket: text })

const datasetMeta = z.object({
  productsVersion: z.literal(GAME_STATE_PRODUCTS_VERSION),
  datasetId: text,
  platform: text,
  population: text,
  patch: text,
  createdAt: text,
  matches: count,
  frames: count,
  evidence: z.literal('observed-association'),
})

const indexSchema = z.object({
  schemaVersion: z.literal(GAME_STATE_PRODUCTS_VERSION),
  datasets: z.array(datasetMeta.pick({ datasetId: true, platform: true, population: true, patch: true, createdAt: true, matches: true })),
})

const reliabilityBin = z.object({
  bin: count,
  lower: probability,
  upper: probability,
  meanPredicted: probability,
  observed: probability,
  observedLow: probability,
  observedHigh: probability,
  frames: count,
  matches: count,
})

const sideGap = z.object({
  meanPredicted: probability,
  observed: probability,
  gapLow: finite,
  gapHigh: finite,
  ece: finite,
  frames: count,
})

/** Test-split calibration in long games; a Platt slope under 1 means overconfident predictions. */
const lateMinute = z.object({
  bucket: text,
  frames: count,
  matches: count,
  plattSlope: finite,
  favouredPredicted: probability,
  favouredObserved: probability,
  ece: finite,
})

const candidate = z.object({
  fitSeconds: finite,
  earlyStop: metrics,
  calibrate: metrics,
  test: z.object({ overall: metrics, byMinute: z.array(bucketMetrics), byGoldDiff: z.array(bucketMetrics) }),
  reliability: z.array(reliabilityBin),
  reliabilityByMinute: z.array(z.object({ bucket: text, bins: z.array(reliabilityBin) })),
  sides: z.array(sideGap.extend({ side: z.enum(['blue', 'red']), byMinute: z.array(sideGap.extend({ bucket: text })) })),
  evenState: z.array(z.object({ minute: count, blue: probability })),
  lateMinutes: z.array(lateMinute),
  maxAntisymmetryError: finite,
  maxMinuteBoundaryJump: finite,
})

const splitSummary = z.object({
  matches: count,
  frames: count,
  firstGameCreation: finite.nullable(),
  lastGameCreation: finite.nullable(),
})

const scopeSchema = z.object({
  queue: text,
  firstGameCreation: finite.nullable(),
  lastGameCreation: finite.nullable(),
  inPatchMatches: count,
  seedTiers: z.array(text),
  seedPlayers: count,
  masterMinLp: finite.nullable(),
  excludedRemakes: count,
  exclusionRule: text,
  samplingNote: text,
  generalization: text,
})

/** The selected model against one comparison model on the test split; difference = selected minus other. */
const benchmarkRow = z.object({
  model: text,
  label: text,
  logLoss: finite,
  difference: finite,
  low: finite,
  high: finite,
  bucketsBetter: count,
  bucketsWorse: count,
  buckets: count,
})

const modelCardSchema = datasetMeta.extend({
  card: z.object({
    scope: scopeSchema,
    splitMethod: text,
    weighting: text,
    splits: z.object({ train: splitSummary, earlyStop: splitSummary, calibrate: splitSummary, test: splitSummary }),
    outOfPatchMatches: count,
    lobbyRank: z.object({
      status: text,
      matchesWithAnyObservedRank: count,
      inPatchMatches: count,
      pollsFrom: text.nullable(),
      pollsTo: text.nullable(),
      note: text,
    }),
    selected: text,
    featureCount: count,
    selectionRule: text,
    sideTerm: text,
    calibratorClamp: z.object({ sideMinuteMax: finite, slopeMinuteMax: finite, sideSupportMatches: count, slopeSupportMatches: count }),
    candidates: z.record(z.string(), candidate),
    baselineComparison: z.object({
      baseline: text,
      model: text,
      logLossReduction: finite,
      logLossReductionLow: finite,
      logLossReductionHigh: finite,
      relativeReduction: finite.nullable(),
    }).nullable(),
    benchmark: z.object({
      selectedLogLoss: finite,
      frames: count,
      matches: count,
      interval: text,
      versus: z.array(benchmarkRow),
    }).nullable(),
  }),
  crossFit: z.object({ family: text, folds: count, overall: metrics, byMinute: z.array(bucketMetrics) }),
})

const curvePoint = z.object({ minute: count, p: probability, low: probability, high: probability, running: count })

const gateCell = z.object({ matches: count, winRate: probability, trials: count, meanShape: finite, meanShapeSe: finite, coverage: probability })

const championScalingSchema = datasetMeta.extend({
  method: z.object({
    estimand: text,
    evenState: text,
    model: text,
    interval: text,
    ranking: text,
    shrinkage: text,
    shrinkagePriorSd: finite.nonnegative(),
    multipleComparisons: text,
    colliderNote: text,
    horizonNote: text,
    horizonNullSlope: finite,
    minimumMatches: count,
    lowSampleBelow: count,
    minimumEffectivePlayers: count,
    minimumRunning: count,
    shapeFrom: count,
    shapeTo: count,
    survivorshipNote: text,
    offsetModel: z.object({ dropped: z.array(text), logLoss: finite, ece: finite }),
    flatCurveGate: z.object({ rule: text, passed: z.boolean(), cells: z.array(gateCell) }),
  }),
  overallRunning: z.array(z.object({ minute: count, share: probability })),
  suppressed: count,
  entries: z.array(z.object({
    championId: count,
    championName: text,
    role,
    matches: count,
    winRate: probability,
    lowSample: z.boolean(),
    players: count,
    effectivePlayers: finite,
    topPlayerShare: probability,
    fewPlayers: z.boolean(),
    level: probability,
    shape: finite.nullable(),
    shapeLow: finite.nullable(),
    shapeHigh: finite.nullable(),
    /** Shape a champion with a steady edge and no scaling gets from the horizon effect alone. */
    shapeReference: finite,
    shapeShrunk: finite.nullable(),
    /** 95% posterior interval of the shrunk shape. */
    shapeShrunkLow: finite.nullable(),
    shapeShrunkHigh: finite.nullable(),
    /** Benjamini-Hochberg q against the no-scaling reference; ranked entries only. */
    qValue: probability.nullable(),
    fdrSignificant: z.boolean(),
    ranked: z.boolean(),
    curve: z.array(curvePoint),
  })),
})

const goldValueSchema = datasetMeta.extend({
  method: z.object({
    estimand: text,
    model: text,
    interval: text,
    support: text,
    fitSplits: z.array(text),
    testMatches: count,
  }),
  series: z.array(z.object({
    role,
    resource: z.literal('gold'),
    startMinute: count.nullable(),
    testLogLoss: finite,
    points: z.array(z.object({ minute: count, deltaWinProbability: finite, low: finite, high: finite, leadShare: probability })),
  })),
})

const meanDelta = z.object({ n: count, matches: count, meanDelta: finite, low: finite, high: finite })

const objectiveStats = meanDelta.extend({
  /** Taking team's win rate minus V before the take. */
  realizedExcess: finite,
  realizedExcessLow: finite,
  realizedExcessHigh: finite,
  meanBefore: probability,
  contestedShare: probability,
  tradedShare: probability,
  gameEndedShare: probability,
  solo: meanDelta.nullable(),
})

export const OBJECTIVE_KINDS = [
  'voidgrub', 'herald', 'dragon', 'dragon_soul', 'baron', 'elder',
  'outer_turret', 'inner_turret', 'base_turret', 'inhibitor', 'nexus_turret',
] as const
export type ObjectiveKind = (typeof OBJECTIVE_KINDS)[number]

const objectiveValueSchema = datasetMeta.extend({
  method: z.object({
    estimand: text,
    caveat: text,
    realizedExcess: text,
    buffNote: text,
    interval: text,
    grouping: text,
    solo: text,
    traded: text,
    minimumMatches: count,
  }),
  minuteBuckets: z.array(text),
  rows: z.array(z.object({
    kind: z.enum(OBJECTIVE_KINDS),
    all: objectiveStats.nullable(),
    byMinute: z.array(z.object({ bucket: text, stats: objectiveStats.nullable() })),
  })),
})

export type GameStateIndex = z.infer<typeof indexSchema>
export type GameStateDatasetSummary = GameStateIndex['datasets'][number]
export type GameStateModelCard = z.infer<typeof modelCardSchema>
export type ModelCandidate = z.infer<typeof candidate>
export type ReliabilityBin = z.infer<typeof reliabilityBin>
export type GameStateScope = z.infer<typeof scopeSchema>
export type ChampionScaling = z.infer<typeof championScalingSchema>
export type ChampionScalingEntry = ChampionScaling['entries'][number]
export type GoldValue = z.infer<typeof goldValueSchema>
export type ObjectiveValue = z.infer<typeof objectiveValueSchema>
export type ObjectiveStats = z.infer<typeof objectiveStats>

export interface GameStateProducts {
  modelCard: GameStateModelCard
  champions: ChampionScaling
  gold: GoldValue
  objectives: ObjectiveValue
}

export const GAME_STATE_FILES = {
  modelCard: 'model-card.json',
  champions: 'champion-scaling.json',
  gold: 'gold-value.json',
  objectives: 'objective-value.json',
} as const satisfies Record<keyof GameStateProducts, string>

const PRODUCT_SCHEMAS = {
  modelCard: modelCardSchema,
  champions: championScalingSchema,
  gold: goldValueSchema,
  objectives: objectiveValueSchema,
} as const

export function parseGameStateIndex(value: unknown): GameStateIndex {
  return indexSchema.parse(value)
}

/** Validates all four files and that they describe the same dataset. */
export function parseGameStateProducts(datasetId: string, files: Record<keyof GameStateProducts, unknown>): GameStateProducts {
  const products = {
    modelCard: PRODUCT_SCHEMAS.modelCard.parse(files.modelCard),
    champions: PRODUCT_SCHEMAS.champions.parse(files.champions),
    gold: PRODUCT_SCHEMAS.gold.parse(files.gold),
    objectives: PRODUCT_SCHEMAS.objectives.parse(files.objectives),
  }
  for (const [name, product] of Object.entries(products)) {
    if (product.datasetId !== datasetId) {
      throw new Error(`${GAME_STATE_FILES[name as keyof GameStateProducts]} belongs to ${product.datasetId}, not ${datasetId}`)
    }
  }
  return products
}
