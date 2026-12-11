import { groupBy } from '../../../../shared/groupBy.ts'
import type { DeservedStandingTeamComponents, MatchRecord } from '../../types.ts'
import {
  deservedStandingModelParameters,
  dssCausalInputsForMatches,
  dssCurrentRosterValidity,
  dssSeriesLedgerEntriesForMatches,
  dssSeriesLedgerTotals,
  dssTeamComponentsFromSeries,
  dssWeightedSeriesFromLedgerEntry,
  type DssSeriesLedgerEntry,
  type DssSeriesLedgerOptions,
} from './deservedStanding.ts'
import {
  buildCausalContextIdentity,
  buildCausalPrefixSummary,
  reconcileCausalPrefix,
  type CausalInputRow,
  type CausalPrefixSummary,
} from '../replay/causalRecompute.ts'
import { eventWeightContextForMatches } from '../replay/eventWeighting.ts'
import { compareCodeUnits } from '../../../../shared/codeUnitOrder.mjs'

export type DeservedStandingModelOptions = DssSeriesLedgerOptions & {
  baseScoreFor?: (team: string, entries: DssSeriesLedgerEntry[]) => number | undefined
  rosterValidityFor?: (entry: DssSeriesLedgerEntry) => number
  standardOpponentReferenceStrengthFor?: (entry: DssSeriesLedgerEntry) => number
  stagePointsFor?: (team: string, entries: DssSeriesLedgerEntry[]) => number
  incomingPlayerBridgeCreditFor?: (team: string, entries: DssSeriesLedgerEntry[]) => number
  uncertaintyFor?: (team: string, entries: DssSeriesLedgerEntry[]) => number | undefined
}

export type DeservedStandingTeamSummary = {
  team: string
  rank: number
  dss: number
  conservativeDss?: number
  wins: number
  losses: number
  expectedWins: number
  winsAboveExpectation: number
  gameDifferentialAboveExpectation: number
  currentRosterValidity: number
  seriesCount: number
  components: DeservedStandingTeamComponents
  ledgerEntries: DssSeriesLedgerEntry[]
}

export type DeservedStandingModel = {
  teams: DeservedStandingTeamSummary[]
  ledgerEntries: DssSeriesLedgerEntry[]
}

export type DssTeamCausalCallbackSemanticIds = Partial<Record<
  | 'referenceStrengthFor'
  | 'contextAdjustmentFor'
  | 'baseScoreFor'
  | 'rosterValidityFor'
  | 'standardOpponentReferenceStrengthFor'
  | 'stagePointsFor'
  | 'incomingPlayerBridgeCreditFor'
  | 'uncertaintyFor',
  string
>>

export type DssTeamCausalContext = {
  options: DeservedStandingModelOptions
  callbackSemanticIds: DssTeamCausalCallbackSemanticIds
}

export function buildDeservedStandingModel(
  matches: MatchRecord[],
  options: DeservedStandingModelOptions = {},
): DeservedStandingModel {
  const ledgerEntries = dssSeriesLedgerEntriesForMatches(matches, {
    referenceStrengthFor: options.referenceStrengthFor ?? defaultReferenceStrength,
    contextAdjustmentFor: options.contextAdjustmentFor,
    eventWeightContext: options.eventWeightContext,
  })
  const entriesByTeam = groupBy(ledgerEntries, (entry) => entry.team)
  const teams = Array.from(entriesByTeam.entries())
    .map(([team, entries]) => teamSummaryFor(team, entries, options))
    .sort((left, right) => right.dss - left.dss || right.winsAboveExpectation - left.winsAboveExpectation || compareCodeUnits(left.team, right.team))
    .map((team, index) => ({ ...team, rank: index + 1 }))

  return {
    teams,
    ledgerEntries,
  }
}

export function buildDssTeamCausalSummary({
  prefixMatches,
  processedThroughUtcDate,
  causalContext,
  contextInputs = [],
}: {
  prefixMatches: readonly MatchRecord[]
  processedThroughUtcDate: string
  causalContext: DssTeamCausalContext
  contextInputs?: readonly CausalInputRow[]
}) {
  const contextIdentity = dssTeamContextIdentity(prefixMatches, causalContext)
  if (!contextIdentity) throw new Error('DSS team callback semantic ids are incomplete')
  return buildCausalPrefixSummary({
    surface: 'dss-team',
    processedThroughUtcDate,
    inputs: dssCausalInputsForMatches(prefixMatches, contextInputs),
    contextIdentity,
  })
}

export function reconcileDssTeamCausality({
  summary,
  freshMatches,
  causalContext,
  contextInputs = [],
  availableProcessedThroughUtcDates = [],
}: {
  summary: CausalPrefixSummary
  freshMatches: readonly MatchRecord[]
  causalContext?: DssTeamCausalContext
  contextInputs?: readonly CausalInputRow[]
  availableProcessedThroughUtcDates?: readonly string[]
}) {
  if (summary.surface !== 'dss-team') throw new Error('Expected dss-team causal summary')
  return reconcileCausalPrefix({
    summary,
    freshInputs: dssCausalInputsForMatches(freshMatches, contextInputs),
    freshContextIdentity: causalContext
      ? dssTeamContextIdentity(freshMatches, causalContext)
      : undefined,
    availableProcessedThroughUtcDates,
  })
}

export function dssTeamContextIdentity(
  matches: readonly MatchRecord[],
  { options, callbackSemanticIds }: DssTeamCausalContext,
) {
  return buildCausalContextIdentity({
    semanticId: 'dss-team-context-v1',
    serializableInputs: {
      modelParameters: deservedStandingModelParameters,
      eventWeightContext: options.eventWeightContext ?? eventWeightContextForMatches(matches),
      defaultPolicies: 'dss-team-defaults-v1',
    },
    callbacks: [
      callbackBinding('referenceStrengthFor', options.referenceStrengthFor, callbackSemanticIds),
      callbackBinding('contextAdjustmentFor', options.contextAdjustmentFor, callbackSemanticIds),
      callbackBinding('baseScoreFor', options.baseScoreFor, callbackSemanticIds),
      callbackBinding('rosterValidityFor', options.rosterValidityFor, callbackSemanticIds),
      callbackBinding('standardOpponentReferenceStrengthFor', options.standardOpponentReferenceStrengthFor, callbackSemanticIds),
      callbackBinding('stagePointsFor', options.stagePointsFor, callbackSemanticIds),
      callbackBinding('incomingPlayerBridgeCreditFor', options.incomingPlayerBridgeCreditFor, callbackSemanticIds),
      callbackBinding('uncertaintyFor', options.uncertaintyFor, callbackSemanticIds),
    ],
  })
}

function callbackBinding(
  name: keyof DssTeamCausalCallbackSemanticIds,
  implementation: unknown,
  semanticIds: DssTeamCausalCallbackSemanticIds,
) {
  return { name, implementation, semanticId: semanticIds[name] }
}

export function recomputeDssTeamCausalState(
  matches: MatchRecord[],
  { options }: DssTeamCausalContext,
) {
  return buildDeservedStandingModel(matches, options)
}

function teamSummaryFor(
  team: string,
  entries: DssSeriesLedgerEntry[],
  options: DeservedStandingModelOptions,
): DeservedStandingTeamSummary {
  const weightedSeries = entries.map((entry) => dssWeightedSeriesFromLedgerEntry(entry, {
    rosterValidity: options.rosterValidityFor?.(entry) ?? 1,
    standardOpponentReferenceStrength: options.standardOpponentReferenceStrengthFor?.(entry)
      ?? deservedStandingModelParameters.baseScore,
  }))
  const uncertainty = options.uncertaintyFor?.(team, entries)
  const components = dssTeamComponentsFromSeries({
    series: weightedSeries,
    stagePoints: options.stagePointsFor?.(team, entries) ?? 0,
    incomingPlayerBridgeCredit: options.incomingPlayerBridgeCreditFor?.(team, entries) ?? 0,
    uncertainty,
    baseScore: options.baseScoreFor?.(team, entries),
  })
  const { wins, losses, observedPoints: observedSeriesPoints, expectedPoints: expectedSeriesPoints } = dssSeriesLedgerTotals(entries)
  const gameDifferentialAboveExpectation = entries.reduce((sum, entry) => {
    return sum + entry.observedGameWinRate - entry.expectedGameWinRate
  }, 0)

  return {
    team,
    rank: 0,
    dss: components.dss,
    ...(components.conservativeDss === undefined ? {} : { conservativeDss: components.conservativeDss }),
    wins,
    losses,
    expectedWins: expectedSeriesPoints,
    winsAboveExpectation: observedSeriesPoints - expectedSeriesPoints,
    gameDifferentialAboveExpectation,
    currentRosterValidity: dssCurrentRosterValidity(weightedSeries),
    seriesCount: entries.length,
    components,
    ledgerEntries: entries,
  }
}

function defaultReferenceStrength() {
  return deservedStandingModelParameters.baseScore
}
