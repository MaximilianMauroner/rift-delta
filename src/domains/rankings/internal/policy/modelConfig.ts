import {
  eventTierConfig,
  firstStandPowerEvidencePolicy,
  preseasonEventWeightMultiplier,
  preseasonEventWeightPolicy,
  preseasonEventWeightWindow,
} from './rankingConfig.ts'
import { leagueTierModelParameters } from './leagueTiers.ts'
import { currentRegionTaxonomyModelParameters, ratedTeamUniverseModelParameters } from '../evidence/regionTaxonomy.ts'
import type { FactorBreakdown, PublishedRatingScale } from '../../types.ts'
import { defaultEligibilityConfig } from '../projections/eligibility.ts'
import { executionResidualModelParameters } from './executionResidual.ts'
import { playerModelParameters } from './playerPolicy.ts'
import { publishedFeatureWeight, shadowFeatureWeight, type PredictionFeaturePolicy } from './predictionFeaturePolicy.ts'
import { walkForwardSegmentKeys } from '../projections/predictionContext.ts'
import { defaultRosterContinuityConfig } from '../players/rosters.ts'
import { compareCodeUnits } from '../../../../shared/codeUnitOrder.mjs'

export const initialTeamRating = 1500
export const initialLeagueRating = 1500
export const publishedRatingScale = {
  version: 'published-power-index-v1',
  internalAnchor: 1500,
  publishedAnchor: 1800,
  spreadMultiplier: 3.25,
  publishedMinimum: 1000,
  publishedMaximum: 3000,
  label: 'Power Index',
  shortLabel: 'Power',
  description: 'Versioned public ladder scale. Calibrated internal Elo remains the prediction source of truth.',
} as const satisfies PublishedRatingScale
export const leagueEloWeight = 1
export const leagueAdjustmentPolicy = 'seasonal-hierarchical-anchor'
export const publishedLeagueAnchorPolicy = 'team-evidence-gated-anchor-relief-v1'
export const publishedLeagueAnchorShrinkagePolicy = 'match-evidence-weighted-league-anchor-v1'
export const publishedLeagueAnchorShrinkageConfig = {
  minimumReliability: 0.35,
  fullReliabilityMatches: 12,
} as const
export const publishedSparseStandingPolicy = 'last-match-to-current-state-evidence-blend-v1'
export const publishedSparseStandingConfig = {
  minimumReliability: 0.35,
  fullReliabilityMatches: 12,
} as const
export const publishedLeagueAnchorReliefConfig = {
  minimumGames: 20,
  maxUncertainty: 50,
  minStableOffset: 15,
  maxAdjustment: 20,
  leagueGapShare: 0.35,
} as const
export const directHeadToHeadContextPolicy = 'recent-same-league-close-rating-tiebreak-v1'
export const directHeadToHeadContextConfig = {
  minimumGames: 20,
  maxUncertainty: 50,
  maxDays: 30,
  minimumBestOf: 3,
  maxRatingGap: 6,
  maxAdjustment: 3,
  overtakeMargin: 0.8,
} as const
export const recencyHalfLifeDays = 454.1791071114875
export const normalPatchTeamRetention = 0.985
export const splitBreakTeamRetention = 0.92
export const seasonStartTeamRetention = 0.8
export const splitBreakLeagueRetention = 0.97
export const seasonStartLeagueRetention = 0.94
export const splitBreakMinimumGapDays = 21
export const sideAdjustmentShrinkageGames = 24
export const sideAdjustmentLearning = 'walk-forward-prior-only'
export const publishedPredictionSideAdjustment = 'side-aware-prior-only'
export const winProbabilityCalibrationPolicy = 'mackay-bayesian-logit-attenuation-v1'
export const winProbabilityEloScale = 130
export const winProbabilityUncertaintyScale = 560
export const winProbabilityUncertaintyFloor = 0.45
export const sameDayPredictionBatching = true
export const onlineRecencyDecay = 'entity-local-composable-half-life-regression-v1'
export const ratingUpdateRecencyWeight = 1
export const leagueExpectedScoreSource = 'pregame-neutral-series-team-power'
export const sourcePipelineVersion = 'canonical-identity-stat-dedupe-clock-corroboration-feasible-series-series-start-utc-date-player-performance-home-league-code-unit-order-game-completion-official-team-aliases-plural-play-ins-v26'
export const lineupEvidencePolicy = 'prior-date-observed-series-evidence-with-90-day-half-life-v2'
export const partialLineupPolicy = 'role-weighted-known-player-evidence-v1'
export const substituteEraPolicy = 'three-series-or-twenty-percent-split-share-v1'
export const snapshotSeasonScopePolicy = 'calendar-aligned-season-ranking-profile-with-prior-baseline'
export const validationBaselinePolicy = ['coin-flip', 'pregame-win-rate', 'team-only'] as const
export const rankingTarget = 'context-neutral-latent-team-strength'
export const matchOutcomeTargetPolicy = 'match-outcomes-are-evidence-not-ranking-target'
export const canonicalUpdateUnitPolicy = 'series-atomic-team-and-league-strength'
export const residualBudgetPolicy = 'base-evidence-and-realized-delta-budget-v2'
export const latentStrengthBudgetShareSemantics = 'configured shares apply to base evidence; uncertainty, roster volatility, transfer shrinkage, momentum decay, caps, and rounding determine realized movement'
export const latentStrengthResultBudgetShares = {
  teamStable: 0.9,
  teamForm: 0.1,
  leagueAnchor: 0.12,
  playerSignalShadow: 0,
  lineupSignalShadow: 0,
  directRegionShadow: 0,
} as const
export const domesticStableTransferPolicy = 'league-tier-global-transfer-v1'
export const domesticStableTransferWeightsByTier = {
  'tier-one': 1,
  'tier-two': 0.65,
  'tier-three': 0.38,
  emerging: 0.25,
  unknown: 0.15,
} as const
export const publishedTeamStableOffsetPolicy = 'elite-tail-compressed-stable-offset-v1'
export const publishedTeamStableOffsetConfig = {
  positiveSoftCap: 70,
  positiveOverflowScale: 0.3,
} as const
export const publishedRosterPriorPolicy = 'current-record-capped-positive-player-prior-v1'
export const publishedRosterPriorConfig = {
  minimumGames: 12,
  fullScaleWinRate: 0.5,
  floorScaleWinRate: 0.35,
  floorScale: 0.25,
} as const
export const rosterBasisSource = 'latest-observed-oracle-game-roster'
export const rosterContinuityFloor = 0.55
export const rosterChangeUncertaintyPenalty = 40
export const rosterContinuityValueBasis = 'role-share'
export const rosterContinuityMatch = 'player-id-by-role'
export const rosterContinuityRequiresCompleteLineups = true
export const minimumUncertainty = 20
export const maximumUncertainty = 140
export const normalUncertainty = 50
export const uncertaintyKMultiplierFloor = 0.75
export const uncertaintyKMultiplierCeiling = 1.75
export const uncertaintyKScale = 100
export const rosterVolatilityKCeiling = 1.35
export const momentumGameDecay = 0.88
export const momentumSplitRetention = 0.2
export const momentumPatchRetention = 0.65
export const momentumCap = 70
export const worldsPlacementResidualK = 2
export const msiPlacementResidualK = 1.65
export const minorPlacementResidualK = 1.25
export const worldsPlacementResidualCap = 35
export const msiPlacementResidualCap = 25
export const minorPlacementResidualCap = 18
export const tournamentPlacementStagePoints = {
  champion: 11,
  finalist: 8,
  semifinal: 5,
  knockout: 3,
  participation: 1,
} as const
export const tournamentPlacementPolicy = 'highest-attainment-bounded-grid-pool-centered-league-residual-v4'
export const playerRatingPredictionPolicy = {
  key: 'player-rating',
  mode: 'live',
  liveWeight: 1,
  shadowWeight: 1,
  gate: {
    minimumPredictions: 200,
    minimumBrierImprovement: 0.001,
    requirePositiveLogLossDelta: true,
    requireNonNegativeRosterChangeDelta: true,
    requireNonNegativePatchTransitionDelta: true,
  },
  description: 'Prior-date sourced player ratings supply the roster prior. Each model configuration requires its own walk-forward assessment.',
} as const satisfies PredictionFeaturePolicy
export const playerRatingPredictionWeight = publishedFeatureWeight(playerRatingPredictionPolicy)
export const playerRatingShadowWeight = shadowFeatureWeight(playerRatingPredictionPolicy)
export const transparentGprModelVersion = 'transparent-power-index-v0.2.0'
export const transparentGprModelParameters = {
  matchHistoryDeltaPolicy: 'public-components-before-and-after-v2',
  initialTeamRating,
  initialLeagueRating,
  publishedRatingScale,
  leagueEloWeight,
  leagueAdjustmentPolicy,
  publishedLeagueAnchorPolicy,
  publishedLeagueAnchorShrinkagePolicy,
  publishedLeagueAnchorShrinkageConfig,
  publishedSparseStandingPolicy,
  publishedSparseStandingConfig,
  publishedLeagueAnchorReliefConfig,
  directHeadToHeadContextPolicy,
  directHeadToHeadContextConfig,
  recencyHalfLifeDays,
  normalPatchTeamRetention,
  splitBreakTeamRetention,
  seasonStartTeamRetention,
  splitBreakLeagueRetention,
  seasonStartLeagueRetention,
  splitBreakMinimumGapDays,
  sideAdjustmentShrinkageGames,
  sideAdjustmentLearning,
  publishedPredictionSideAdjustment,
  winProbabilityCalibrationPolicy,
  winProbabilityEloScale,
  winProbabilityUncertaintyScale,
  winProbabilityUncertaintyFloor,
  sameDayPredictionBatching,
  onlineRecencyDecay,
  ratingUpdateRecencyWeight,
  leagueExpectedScoreSource,
  sourcePipelineVersion,
  lineupEvidencePolicy,
  partialLineupPolicy,
  substituteEraPolicy,
  snapshotSeasonScopePolicy,
  validationBaselinePolicy,
  rankingTarget,
  matchOutcomeTargetPolicy,
  canonicalUpdateUnitPolicy,
  residualBudgetPolicy,
  latentStrengthBudgetShareSemantics,
  latentStrengthResultBudgetShares,
  domesticStableTransferPolicy,
  domesticStableTransferWeightsByTier,
  publishedTeamStableOffsetPolicy,
  publishedTeamStableOffsetConfig,
  publishedRosterPriorPolicy,
  publishedRosterPriorConfig,
  rosterBasisSource,
  rosterContinuityFloor,
  rosterChangeUncertaintyPenalty,
  rosterContinuityValueBasis,
  rosterContinuityMatch,
  rosterContinuityRequiresCompleteLineups,
  rosterContinuity: defaultRosterContinuityConfig,
  minimumUncertainty,
  maximumUncertainty,
  normalUncertainty,
  uncertaintyKMultiplierFloor,
  uncertaintyKMultiplierCeiling,
  uncertaintyKScale,
  rosterVolatilityKCeiling,
  momentumGameDecay,
  momentumSplitRetention,
  momentumPatchRetention,
  momentumCap,
  worldsPlacementResidualK,
  msiPlacementResidualK,
  minorPlacementResidualK,
  worldsPlacementResidualCap,
  msiPlacementResidualCap,
  minorPlacementResidualCap,
  tournamentPlacementStagePoints,
  tournamentPlacementPolicy,
  playerRatingPredictionPolicy,
  playerRatingPredictionPublishedWeight: playerRatingPredictionWeight,
  playerRatingPredictionShadowWeight: playerRatingShadowWeight,
  firstStandPowerEvidencePolicy,
  preseasonEventWeightPolicy,
  preseasonEventWeightMultiplier,
  preseasonEventWeightWindow,
  executionResidual: executionResidualModelParameters,
  playerModel: playerModelParameters,
  eligibility: defaultEligibilityConfig,
  leagueTiers: leagueTierModelParameters,
  regionTaxonomy: currentRegionTaxonomyModelParameters,
  ratingUniverse: ratedTeamUniverseModelParameters,
  walkForwardSegments: walkForwardSegmentKeys,
  eventKFactors: Object.fromEntries(Object.entries(eventTierConfig).map(([tier, config]) => [tier, config.kFactor])),
  eventWeights: Object.fromEntries(Object.entries(eventTierConfig).map(([tier, config]) => [tier, config.weight])),
} as const

export const transparentGprModelMetadata = {
  name: 'Transparent Power Index',
  version: transparentGprModelVersion,
  configHash: configHashFor(transparentGprModelParameters),
  ratingScale: publishedRatingScale,
  parameters: transparentGprModelParameters,
} as const

const factorLabels: Record<keyof FactorBreakdown, string> = {
  context: 'Context',
  recency: 'Recency',
  execution: 'Result signal',
  opponent: 'Opponent',
  league: 'League strength',
}

export function factorLabel(key: keyof FactorBreakdown) {
  return factorLabels[key]
}

/** FNV-1a 32 over UTF-16 code units of key-sorted JSON; the published model config hash. */
export function configHashFor(value: unknown) {
  const input = stableStringify(value)
  let hash = 0x811c9dc5
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return `fnv1a-${(hash >>> 0).toString(16).padStart(8, '0')}`
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.entries(value)
      .sort(([left], [right]) => compareCodeUnits(left, right))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}
