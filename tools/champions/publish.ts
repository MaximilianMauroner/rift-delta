import { createReadStream, existsSync } from 'node:fs'
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { createChampionAccumulator, halfTests, type MatchTable } from '../../src/domains/champions/analyze.ts'
import {
  PUBLISHED_CHAMPIONS_VERSION,
  ROLE_LABELS,
  blindPickEstimate,
  buildBlindPicks,
  roleIndex,
  type PublishedBlindPickSummary,
  type PublishedChampionCatalogEntry,
  type PublishedChampionDetailRaw,
  type PublishedChampionRoleDetailRaw,
  type PublishedChampionsIndex,
  type PublishedInsufficientCellTuple,
  type PublishedMatchupSpread,
  type PublishedRoleSummary,
  type PublishedSamplingFrame,
  type PublishedSupportedCell,
  type PublishedTierRow,
  type PublishedValidation,
  type PublishedWeighting,
} from '../../src/domains/champions/published.ts'
import {
  ROLES,
  type ChampionAnalysis,
  type DamageComposition,
  type DurationResult,
  type HalfTest,
  type MatchupSpread,
  type PairCell,
  type Role,
} from '../../src/domains/champions/types.ts'
import { compareCodeUnits } from '../../src/shared/codeUnitOrder.mjs'
import { formatSamplingMix, parseExcludedRegimes } from '../collect/sample-labels.ts'
import {
  DEFAULT_PLAYER_KEY_SECRET,
  SHORT_GAME_SECONDS,
  convertArchiveToChampions,
  type ArchiveConversionStats,
  type NormalizedStreamHeaderLine,
  type NormalizedStreamMatchLine,
  type NormalizedStreamMeta,
} from './convert-archive.ts'
import {
  SPREAD_SIGNAL_FWER,
  SPREAD_SIGNAL_RUNS,
  spreadPairKey,
  spreadShuffleRule,
  validateInference,
} from '../../src/domains/champions/validation.ts'
import { coverageFloor } from '../../src/domains/champions/coverage.ts'

export interface PublishChampionsOptions {
  archiveDir?: string
  normalizedInput?: string
  normalizedOutput?: string
  detailBaseUrl?: string
  outputDir: string
  platform: string
  patch: string
  queueId?: number
  minDurationSeconds?: number
  minCellGames?: number
  minRoleGames?: number
  concentrationThreshold?: number
  /** Explicit, verified rank label. Never derived from the platform. */
  rankSnapshotLabel?: string
  caveat?: string
  sourceId?: string
  concurrency?: number
  samplesDir?: string
  excludeRegimes?: readonly string[]
  /** See ConvertArchiveOptions.playerKeySecretPath. Required with archiveDir. */
  playerKeySecretPath?: string | null
  /** Precomputed analysis, metadata and table (skips reading/writing a normalized NDJSON file). */
  precomputed?: { analysis: ChampionAnalysis; meta: NormalizedStreamMeta; table: MatchTable }
  /** Permuted-outcome runs in the validation report; 0 skips validation. */
  validationPermutations?: number
}

export interface PublishChampionsResult {
  indexPath: string
  outputDir: string
  normalizedPath: string
  distinctGames: number
  championCount: number
  tierRowCount: number
  sampling: ArchiveConversionStats['sampling'] | null
  indexBytes: number
  totalBytes: number
  maxDetailBytes: number
  fileCount: number
  wallMs: number
  validation: PublishedValidation | null
}

/** Enough shuffled runs for the spread-signal rule; the other null checks reuse them. */
export const DEFAULT_VALIDATION_PERMUTATIONS = SPREAD_SIGNAL_RUNS
/** False discovery rate of the tier-table verdicts against 50%. */
const TIER_VERDICT_FDR = 0.05
const VALIDATION_SEED = 20_261_208

const r5 = (n: number): number => Math.round(n * 100_000) / 100_000
const r5Nullable = (n: number | null): number | null => (n === null ? null : r5(n))
const r5Interval = (ci: [number, number] | null): [number, number] | null => (ci === null ? null : [r5(ci[0]), r5(ci[1])])
const fmtPp = (n: number) => `${n >= 0 ? '+' : ''}${(n * 100).toFixed(1)} pp`

function roundDamage(d: DamageComposition): DamageComposition {
  return {
    ...d,
    physicalShare: r5Nullable(d.physicalShare),
    magicShare: r5Nullable(d.magicShare),
    trueShare: r5Nullable(d.trueShare),
    meanGameShares: d.meanGameShares
      ? { physical: r5(d.meanGameShares.physical), magic: r5(d.meanGameShares.magic), true: r5(d.meanGameShares.true) }
      : null,
  }
}

const roundHalf = (test: HalfTest): HalfTest => ({ pValue: r5(test.pValue), qValue: r5(test.qValue), verdict: test.verdict })

function roundDuration(d: DurationResult): DurationResult {
  return {
    ...d,
    winRate: r5Nullable(d.winRate),
    wilson95: r5Interval(d.wilson95),
    designEffect: r5(d.designEffect),
    overallWinRate: r5(d.overallWinRate),
    difference: r5Nullable(d.difference),
    difference95: r5Interval(d.difference95),
    pValue: r5(d.pValue),
    qValue: r5(d.qValue),
    versusHalf: roundHalf(d.versusHalf),
  }
}

function roundEstimate(estimate: MatchupSpread['faced']): MatchupSpread['faced'] {
  return estimate && {
    spread: r5(estimate.spread),
    spread95: [r5(estimate.spread95[0]), r5(estimate.spread95[1])],
    rawVariance: Math.round(estimate.rawVariance * 1e8) / 1e8,
    dataWeight: r5(estimate.dataWeight),
  }
}

function roundSpread(spread: MatchupSpread): PublishedMatchupSpread {
  return {
    otherRole: spread.otherRole,
    status: spread.status,
    includedCells: spread.includedCells,
    includedGames: spread.includedGames,
    candidateGames: spread.candidateGames,
    coverage: r5(spread.coverage),
    unresolvedReason: spread.unresolvedReason,
    faced: roundEstimate(spread.faced),
    meta: roundEstimate(spread.meta),
  }
}

function toSupportedCell(c: PairCell): PublishedSupportedCell {
  return {
    otherRole: c.otherRole,
    otherChampionId: c.otherChampionId,
    distinctGames: c.distinctGames,
    wins: c.wins,
    ...(c.weightedGames !== undefined ? { weightedGames: r5(c.weightedGames) } : {}),
    winRate: r5(c.winRate!),
    wilson95: [r5(c.wilson95![0]), r5(c.wilson95![1])],
    expectedProbability: r5(c.expectedProbability),
    association: r5(c.association),
    designEffect: r5(c.designEffect),
    shrunkAssociation: r5(c.shrunkAssociation),
    dataWeight: r5(c.dataWeight),
    shrunk95: [r5(c.shrunk95![0]), r5(c.shrunk95![1])],
    evidence: c.evidence,
  }
}

function toInsufficientTuple(c: PairCell): PublishedInsufficientCellTuple {
  return [roleIndex(c.otherRole), c.otherChampionId, c.distinctGames, c.wins]
}

/** Rank by the shrunken estimate; raw association and games only break ties. */
function byShrunkDescending(a: PublishedSupportedCell, b: PublishedSupportedCell): number {
  return b.shrunkAssociation - a.shrunkAssociation
    || b.association - a.association
    || b.distinctGames - a.distinctGames
    || roleIndex(a.otherRole) - roleIndex(b.otherRole)
    || a.otherChampionId - b.otherChampionId
}

/**
 * The lane row (blind-pick) is published in every role; pages read the role's spread-signal result
 * to decide whether they may rank by it. A row against another enemy role is published only when
 * that role pair passes the spread-signal rule.
 */
function publishedSpread(spread: MatchupSpread, separates: ReadonlySet<string>): PublishedMatchupSpread | null {
  if (spread.otherRole !== spread.role && !separates.has(spreadPairKey(spread.role, spread.otherRole))) return null
  return roundSpread(spread)
}

function blindPickSummary(lane: PublishedMatchupSpread | undefined, minCellGames: number): PublishedBlindPickSummary {
  const faced = lane?.faced ?? null
  const meta = lane?.meta ?? null
  return {
    estimand: 'lane-matchup-spread',
    weighting: 'faced',
    status: lane?.status ?? 'unresolved',
    spread: faced && r5(faced.spread),
    spread95: faced && [r5(faced.spread95[0]), r5(faced.spread95[1])],
    metaSpread: meta && r5(meta.spread),
    metaSpread95: meta && [r5(meta.spread95[0]), r5(meta.spread95[1])],
    dataWeight: faced && r5(faced.dataWeight),
    opponents: lane?.includedCells ?? 0,
    includedGames: lane?.includedGames ?? 0,
    coverage: r5(lane?.coverage ?? 0),
    unresolvedReason: lane ? lane.unresolvedReason : `no lane opponent with ≥${minCellGames} games`,
  }
}

export async function analyzeNormalizedStream(ndjsonPath: string): Promise<{
  analysis: ChampionAnalysis
  meta: NormalizedStreamMeta
  table: MatchTable
}> {
  const rl = createInterface({
    input: createReadStream(ndjsonPath, { encoding: 'utf8', highWaterMark: 64 * 1024 }),
    crlfDelay: Infinity,
  })

  let accumulator: ReturnType<typeof createChampionAccumulator> | null = null
  let meta: NormalizedStreamMeta | null = null

  for await (const rawLine of rl) {
    const line = rawLine.trim()
    if (!line) continue
    const parsed = JSON.parse(line) as NormalizedStreamHeaderLine | NormalizedStreamMatchLine | NormalizedStreamMeta
    if (parsed.kind === 'header') {
      accumulator = createChampionAccumulator(parsed.analysis)
    } else if (parsed.kind === 'match') {
      if (!accumulator) throw new Error(`Normalized dataset ${ndjsonPath} has a match record before its header`)
      accumulator.addMatch(parsed.match)
    } else if (parsed.kind === 'meta') {
      meta = parsed
    }
  }

  if (!meta) {
    throw new Error(`Normalized dataset ${ndjsonPath} is missing its final metadata record`)
  }
  if (!accumulator) {
    throw new Error(`Normalized dataset ${ndjsonPath} is missing its header record`)
  }

  const analysis = accumulator.finalize({
    version: meta.version,
    source: meta.source,
    scope: meta.scope,
    window: meta.window,
  })
  return { analysis, meta, table: accumulator.table() }
}

export function buildPublishedArtifacts(params: {
  analysis: ChampionAnalysis
  champions: Record<string, PublishedChampionCatalogEntry>
  caveat: string
  samplingFrame: PublishedSamplingFrame | null
  weighting?: PublishedWeighting
  archiveStats?: NormalizedStreamMeta['archiveStats']
  minRoleGames: number
  validation: PublishedValidation | null
  generatedAt?: string
}): {
  index: PublishedChampionsIndex
  details: Map<number, PublishedChampionDetailRaw>
} {
  const { analysis, champions, caveat, samplingFrame, archiveStats, minRoleGames, validation } = params
  const effectiveWeighting: PublishedWeighting | undefined = params.weighting ?? (
    analysis.weighting?.weighted
      ? {
          weighted: true,
          method: 'Post-stratified match weighting.',
          estimand: 'Weighted average across distinct matches.',
          designEffect: r5(analysis.weighting.designEffect),
          effectiveGames: r5(analysis.weighting.effectiveGames),
        }
      : undefined
  )
  const isWeighted = effectiveWeighting?.weighted === true
  const generatedAt = params.generatedAt ?? new Date().toISOString()
  const minCellGames = analysis.methods.minCellGames
  const keyOf = (role: Role, championId: number) => `${role}:${championId}`
  const listPush = <T>(map: Map<string, T[]>, key: string, value: T) => {
    let list = map.get(key)
    if (!list) {
      list = []
      map.set(key, list)
    }
    list.push(value)
  }

  // Total appearances (raw and weighted) per role
  const roleAppearances = new Map<Role, number>()
  const roleWeightedAppearances = new Map<Role, number>()
  for (const role of ROLES) {
    roleAppearances.set(role, 0)
    roleWeightedAppearances.set(role, 0)
  }
  for (const row of analysis.championRoles) {
    roleAppearances.set(row.role, (roleAppearances.get(row.role) ?? 0) + row.appearances)
    roleWeightedAppearances.set(row.role, (roleWeightedAppearances.get(row.role) ?? 0) + (row.weightedGames ?? row.appearances))
  }

  const separates = new Set((validation?.spreadSignal ?? []).filter(s => s.separates).map(s => spreadPairKey(s.role, s.otherRole)))
  const spreadByKey = new Map<string, PublishedMatchupSpread[]>()
  for (const spread of analysis.matchupSpread) {
    const published = publishedSpread(spread, separates)
    if (published) listPush(spreadByKey, keyOf(spread.role, spread.championId), published)
  }

  const floor = coverageFloor(analysis.lanePriorSd.map(({ role, tau, weight }) => ({ role, prior: { tau, weight } })))
  const poolCoverage = { ...floor, byRole: floor.byRole.map(r => ({ ...r, worstFalseCoverRate: r5(r.worstFalseCoverRate) })) }
  const pp = (value: number) => `${Math.round(value * 100)} pp`
  const deciding = floor.byRole.filter(r => r.minDataWeight === floor.minDataWeight).map(r => ROLE_LABELS[r.role]).join(' and ')

  const damageByKey = new Map<string, DamageComposition>()
  for (const d of analysis.damageComposition) {
    if (d.role !== null) damageByKey.set(keyOf(d.role, d.championId), d)
  }

  const durationByKey = new Map<string, DurationResult[]>()
  for (const d of analysis.durationResults) listPush(durationByKey, keyOf(d.role, d.championId), d)

  const presenceById = new Map(analysis.championPresence.map(p => [p.championId, p]))
  const totalGames = analysis.coverage.distinctGames

  // One Benjamini-Hochberg family: every row that can carry a verdict on the site.
  const supportedRoles = analysis.championRoles.filter(cr => cr.distinctGames >= minRoleGames)
  const halfByKey = new Map(halfTests(supportedRoles.map(cr => ({ winRate: cr.winRate, effectiveGames: cr.effectiveGames, eligible: true })), TIER_VERDICT_FDR)
    .map((test, i) => [keyOf(supportedRoles[i]!.role, supportedRoles[i]!.championId), roundHalf(test)]))

  const enemySupportedByKey = new Map<string, PublishedSupportedCell[]>()
  const enemyInsufficientByKey = new Map<string, PublishedInsufficientCellTuple[]>()
  for (const cell of analysis.enemyMatchups) {
    const k = keyOf(cell.focalRole, cell.focalChampionId)
    if (cell.distinctGames >= minCellGames) listPush(enemySupportedByKey, k, toSupportedCell(cell))
    else listPush(enemyInsufficientByKey, k, toInsufficientTuple(cell))
  }

  const allySupportedByKey = new Map<string, PublishedSupportedCell[]>()
  const allyInsufficientByKey = new Map<string, PublishedInsufficientCellTuple[]>()
  for (const cell of analysis.allySynergies) {
    const k = keyOf(cell.focalRole, cell.focalChampionId)
    if (cell.distinctGames >= minCellGames) listPush(allySupportedByKey, k, toSupportedCell(cell))
    else listPush(allyInsufficientByKey, k, toInsufficientTuple(cell))
  }

  // Build tier rows and group role details by championId
  const tierRows: PublishedTierRow[] = []
  const rolesByChampionId = new Map<number, PublishedChampionRoleDetailRaw[]>()

  const presenceRates = (championId: number) => {
    const presence = presenceById.get(championId)
    const pickRate = presence?.pickRate ?? (totalGames > 0 && presence ? presence.pickedGames / totalGames : 0)
    const banRate = presence?.banRate !== undefined
      ? r5Nullable(presence.banRate)
      : (presence?.bannedGames != null && analysis.coverage.gamesWithBans > 0 ? r5(presence.bannedGames / analysis.coverage.gamesWithBans) : null)
    return { pickRate: r5(pickRate), banRate, presence: r5(presence?.presence ?? pickRate) }
  }

  for (const cr of analysis.championRoles) {
    const k = keyOf(cr.role, cr.championId)
    const totalRoleWeight = roleWeightedAppearances.get(cr.role) ?? 0
    const spreads = spreadByKey.get(k) ?? []
    const dmg = damageByKey.get(k) ?? null

    const tierRow: PublishedTierRow = {
      role: cr.role,
      championId: cr.championId,
      distinctGames: cr.distinctGames,
      wins: cr.wins,
      winRate: r5Nullable(cr.winRate),
      wilson95: r5Interval(cr.wilson95),
      naiveWilson95: r5Interval(cr.naiveWilson95),
      designEffect: r5(cr.designEffect),
      effectiveGames: r5(cr.effectiveGames),
      pickShare: totalRoleWeight > 0 ? r5((cr.weightedGames ?? cr.appearances) / totalRoleWeight) : 0,
      ...presenceRates(cr.championId),
      supported: cr.distinctGames >= minRoleGames,
      versusHalf: halfByKey.get(k) ?? null,
      blindPick: blindPickSummary(spreads.find(s => s.otherRole === cr.role), minCellGames),
      damage: {
        observedDamageGames: dmg?.observedDamageGames ?? 0,
        missingDamageGames: dmg?.missingDamageGames ?? cr.distinctGames,
        physicalShare: r5Nullable(dmg?.physicalShare ?? null),
        magicShare: r5Nullable(dmg?.magicShare ?? null),
        trueShare: r5Nullable(dmg?.trueShare ?? null),
        perGameMean: dmg ? roundDamage(dmg).meanGameShares : null,
      },
    }

    const roleDetail: PublishedChampionRoleDetailRaw = {
      role: cr.role,
      summary: tierRow,
      enemySupported: (enemySupportedByKey.get(k) ?? []).sort(byShrunkDescending),
      enemyInsufficient: enemyInsufficientByKey.get(k) ?? [],
      allySupported: (allySupportedByKey.get(k) ?? []).sort(byShrunkDescending),
      allyInsufficient: allyInsufficientByKey.get(k) ?? [],
      matchupSpread: spreads,
      durationResults: (durationByKey.get(k) ?? []).map(roundDuration),
      damage: dmg ? roundDamage(dmg) : null,
    }

    const matchups = blindPickEstimate(tierRow, roleDetail.enemySupported)
    if (matchups) tierRow.blindPick.matchups = matchups
    tierRows.push(tierRow)

    let champRoles = rolesByChampionId.get(cr.championId)
    if (!champRoles) {
      champRoles = []
      rolesByChampionId.set(cr.championId, champRoles)
    }
    champRoles.push(roleDetail)
  }

  // Sort tierRows by role order, then supported first, then distinctGames desc, championId asc
  tierRows.sort((a, b) =>
    (roleIndex(a.role) - roleIndex(b.role))
    || (Number(b.supported) - Number(a.supported))
    || (b.distinctGames - a.distinctGames)
    || (a.championId - b.championId),
  )

  const roles: PublishedRoleSummary[] = ROLES.map(role => {
    const rows = tierRows.filter(r => r.role === role)
    const conc = analysis.concentration.find(c => c.role === role)
    // Canonical role pairs: each unordered pair appears once, under its first role.
    const interactions = analysis.roleInteractions
      .filter(i => i.focalRole === role)
      .map(i => ({ ...i, meanAbsoluteAssociation: r5Nullable(i.meanAbsoluteAssociation), priorSd: r5(i.priorSd), priorSdUpper95: r5(i.priorSdUpper95) }))
    const lane = analysis.matchupSpreadGroups.find(g => g.role === role && g.otherRole === role)
    return {
      role,
      totalAppearances: roleAppearances.get(role) ?? 0,
      observedChampions: rows.length,
      supportedChampions: rows.filter(r => r.supported).length,
      concentration: {
        threshold: conc?.threshold ?? analysis.methods.concentrationThreshold,
        poolSize: conc?.poolSize ?? null,
        cumulativeShare: r5Nullable(conc?.cumulativeShare ?? null),
      },
      roleInteractions: interactions,
      laneSpread: lane
        ? {
            champions: lane.champions,
            faced: { typical: r5(lane.faced.typical), typical95: [r5(lane.faced.typical95[0]), r5(lane.faced.typical95[1])] },
            meta: { typical: r5(lane.meta.typical), typical95: [r5(lane.meta.typical95[0]), r5(lane.meta.typical95[1])] },
            rankCorrelation: r5Nullable(lane.rankCorrelation),
            separatesChampions: separates.has(spreadPairKey(role, role)),
          }
        : null,
    }
  })

  const shuffleRule = spreadShuffleRule(validation?.nullSimulation?.permutations ?? 0)
  const index: PublishedChampionsIndex = {
    version: PUBLISHED_CHAMPIONS_VERSION,
    meta: {
      version: PUBLISHED_CHAMPIONS_VERSION,
      generatedAt,
      source: {
        ...analysis.source,
        caveat,
        samplingFrame,
        ...(archiveStats ? { archiveStats } : {}),
      },
      scope: analysis.scope,
      window: analysis.window,
      thresholds: {
        minRoleGames,
        minCellGames,
        priorMinGames: analysis.methods.priorMinGames,
        concentrationThreshold: analysis.methods.concentrationThreshold,
      },
      methods: {
        version: analysis.methods.version,
        winRate: `${isWeighted ? 'Ladder-weighted win rate across distinct matches (game and win counts remain raw counts).' : 'Observed win rate across distinct matches.'} ${analysis.methods.intervals} Each champion with at least ${minRoleGames} games in a role is tested against 50% at its effective games. A "wins more than half" or "wins less than half" verdict needs to pass Benjamini-Hochberg control over all ${supportedRoles.length.toLocaleString('en-US')} such rows on the site, which holds the expected share of wrong verdicts at ${Math.round(TIER_VERDICT_FDR * 100)}%. A row whose interval clears 50% but fails that control gets no verdict.`,
        pickShare: isWeighted
          ? 'Ladder-weighted share of all known-role picks in the selected role (sums to 100% over the role).'
          : 'Share of all known-role picks in the selected role (sums to 100% over the role).',
        presence: analysis.methods.presence,
        association: `${isWeighted ? 'Ladder-weighted win rate' : 'Observed win rate'} minus the expected rate (${analysis.methods.baseline}) The raw value includes sampling noise. Lists and sorting use the shrunken value. Pairs below ${minCellGames} games show as "Not enough data".`,
        shrinkage: analysis.methods.shrinkage,
        clustering: analysis.methods.clustering,
        blindPick: `${analysis.methods.matchupSpread} ${shuffleRule} The test compares typical spread with shuffled winners using p = (k + 1)/(runs + 1), where k counts shuffles at or above the observed spread. Lanes and cross-role pairs each have a ${Math.round(SPREAD_SIGNAL_FWER * 100)}% familywise error limit divided among the tested pairs in that family. The table shows each champion's value and interval, but sorts and colours by them only when the lane passes. A champion page shows spread against another enemy role only when that pair passes.`,
        poolCoverage: `A pool champion covers a lane opponent when its shrunken 95% interval against it is above −${pp(floor.margin)} and the pair's own games carry at least ${Math.round(floor.minDataWeight * 100)}% of the estimate. That share is set from this build's fitted lane priors: it is the lowest share, in steps of ${Math.round(floor.weightStep * 100)}%, from which a pair whose true result is −${pp(floor.counter)} would be called covered less than ${Math.round(floor.maxFalseCoverRate * 100)}% of the time, in every role. In this build ${deciding} sets it.`,
        damage: 'Final champion damage dealt (physical / magic / true) in games with damage telemetry. The bar is damage-volume-weighted: summed damage by type over summed total, so long, high-damage games weigh more. The per-game mean share weighs each game equally. Final totals do not measure DPS or scaling.',
        duration: `${analysis.methods.duration} Completed duration is outcome-dependent selection and is NOT evidence of champion scaling or power growth. Games under ${SHORT_GAME_SECONDS / 60} minutes (mostly surrenders) stay in the data; the validation report shows how much they move the results.`,
        durationWindows: analysis.methods.durationWindows,
      },
      coverage: analysis.coverage,
      playerCorrelation: r5(analysis.playerCorrelation),
      side: { redWinShare: r5(analysis.side.redWinShare), logOdds: r5(analysis.side.logOdds) },
      ...(effectiveWeighting ? { weighting: effectiveWeighting } : {}),
      poolCoverage,
      validation,
    },
    champions,
    roles,
    tierRows,
    presenceOnly: analysis.championPresence.filter(p => !rolesByChampionId.has(p.championId))
      .map(({ championId }) => ({ championId, ...presenceRates(championId) })),
    detailBaseUrl: '/data/champions/champions',
  }

  const details = new Map<number, PublishedChampionDetailRaw>()
  for (const championId of [...rolesByChampionId.keys()].sort((a, b) => a - b)) {
    const roleList = rolesByChampionId.get(championId)!
    roleList.sort((a, b) => b.summary.distinctGames - a.summary.distinctGames || compareCodeUnits(a.role, b.role))
    details.set(championId, {
      version: PUBLISHED_CHAMPIONS_VERSION,
      championId,
      scope: analysis.scope,
      minCellGames,
      roles: roleList,
    })
  }

  return { index, details }
}

export async function publishChampions(options: PublishChampionsOptions): Promise<PublishChampionsResult> {
  const startedAt = Date.now()
  const platform = options.platform.trim().toUpperCase()
  const patch = options.patch.trim()
  const minRoleGames = options.minRoleGames ?? 50
  const permutations = options.validationPermutations ?? DEFAULT_VALIDATION_PERMUTATIONS
  const outputDir = resolve(options.outputDir)

  let normalizedPath: string
  let analysis: ChampionAnalysis
  let meta: NormalizedStreamMeta
  let table: MatchTable
  if (options.precomputed) {
    normalizedPath = ''
    ;({ analysis, meta, table } = options.precomputed)
  } else {
    if (options.normalizedInput) {
      if (options.minCellGames !== undefined || options.concentrationThreshold !== undefined) {
        throw new Error('--normalized-input reads minCellGames and concentrationThreshold from the stream header. Omit --min-cell-games and any concentration override.')
      }
      normalizedPath = resolve(options.normalizedInput)
    } else {
      if (!options.archiveDir) {
        throw new Error('Either --archive or --normalized-input is required')
      }
      if (options.playerKeySecretPath === undefined) {
        throw new Error('Archive conversion needs playerKeySecretPath (a gitignored secret file) or null to drop player identity')
      }
      normalizedPath = resolve(
        options.normalizedOutput ?? join('data', 'derived', 'champions', `${platform.toLowerCase()}-${patch}.ndjson`),
      )
      await convertArchiveToChampions({
        archiveDir: options.archiveDir,
        outputPath: normalizedPath,
        platform,
        patch,
        queueId: options.queueId,
        minDurationSeconds: options.minDurationSeconds,
        minCellGames: options.minCellGames,
        concentrationThreshold: options.concentrationThreshold,
        rankSnapshotLabel: options.rankSnapshotLabel,
        caveat: options.caveat,
        sourceId: options.sourceId,
        format: 'ndjson',
        concurrency: options.concurrency,
        samplesDir: options.samplesDir,
        excludeRegimes: options.excludeRegimes,
        playerKeySecretPath: options.playerKeySecretPath,
      })
    }

    ;({ analysis, meta, table } = await analyzeNormalizedStream(normalizedPath))
  }
  const validation = permutations > 0
    ? validateInference(table, {
        minCellGames: analysis.methods.minCellGames,
        minRoleGames,
        priorMinGames: analysis.methods.priorMinGames,
        permutations,
        bootstrapReplicates: 200,
        listSize: 5,
        seed: VALIDATION_SEED,
        durationWindows: analysis.methods.durationWindows,
        shortGameSeconds: SHORT_GAME_SECONDS,
        archiveShortGames: meta.archiveStats?.shortGames,
      })
    : null
  const { index, details } = buildPublishedArtifacts({
    analysis,
    champions: meta.champions,
    caveat: meta.caveat,
    samplingFrame: meta.samplingFrame ?? null,
    weighting: meta.weighting,
    archiveStats: meta.archiveStats,
    minRoleGames,
    validation,
  })

  if (options.detailBaseUrl) index.detailBaseUrl = options.detailBaseUrl

  const stageDir = `${outputDir}.tmp-${process.pid}`
  const stageChampsDir = join(stageDir, 'champions')
  await rm(stageDir, { recursive: true, force: true })
  await mkdir(stageChampsDir, { recursive: true })

  let indexBytes: number
  let totalBytes = 0
  let maxDetailBytes = 0
  let fileCount = 0

  try {
    const indexJson = `${JSON.stringify(index)}\n`
    await writeFile(join(stageDir, 'index.json'), indexJson, 'utf8')
    indexBytes = Buffer.byteLength(indexJson, 'utf8')
    totalBytes += indexBytes
    fileCount++

    for (const [championId, detail] of details) {
      const json = `${JSON.stringify(detail)}\n`
      await writeFile(join(stageChampsDir, `${championId}.json`), json, 'utf8')
      const bytes = Buffer.byteLength(json, 'utf8')
      totalBytes += bytes
      if (bytes > maxDetailBytes) maxDetailBytes = bytes
      fileCount++
    }

    const blindPicksJson = `${JSON.stringify(buildBlindPicks(index, details.values()))}\n`
    await writeFile(join(stageChampsDir, 'blind-picks.json'), blindPicksJson, 'utf8')
    totalBytes += Buffer.byteLength(blindPicksJson, 'utf8')
    fileCount++

    await mkdir(resolve(outputDir, '..'), { recursive: true })
    await rm(outputDir, { recursive: true, force: true })
    await rename(stageDir, outputDir)
  } catch (err) {
    await rm(stageDir, { recursive: true, force: true })
    throw err
  }

  return {
    indexPath: join(outputDir, 'index.json'),
    outputDir,
    normalizedPath,
    distinctGames: analysis.coverage.distinctGames,
    championCount: details.size,
    tierRowCount: index.tierRows.length,
    sampling: meta.archiveStats?.sampling ?? null,
    indexBytes,
    totalBytes,
    maxDetailBytes,
    fileCount,
    wallMs: Date.now() - startedAt,
    validation,
  }
}

const DEFAULT_ARCHIVE_CANDIDATES = [
  '/tmp/agent-scratch/rift-delta/archive-euw',
  'data/raw/riot-archive',
]

const USAGE = [
  'Usage: pnpm champions:build [--archive <dir> | --normalized-input <ndjson>] \\',
  '  [--output public/data/champions] [--normalized-out data/derived/champions/<id>.ndjson] \\',
  '  [--platform EUW1] [--patch 16.23] [--queue-id 420] [--min-duration 300] \\',
  '  [--min-cell-games 20] [--min-role-games 50] \\',
  `  [--player-key-secret ${DEFAULT_PLAYER_KEY_SECRET} | --no-player-keys true] [--permutations ${DEFAULT_VALIDATION_PERMUTATIONS}] \\`,
  '  [--rank-label <verified label>] [--caveat "..."] [--source-id "..."] [--concurrency 4] \\',
  '  [--samples <archive>/samples] [--exclude-regime retrospective_stratified[,...]]',
  'With --normalized-input, omit --min-cell-games. The stream header supplies the analysis thresholds.',
  'The population label comes from the archive sampling metadata (state.json, rank polls).',
].join('\n')

function parseCliArgs(args: string[]): PublishChampionsOptions {
  const values = new Map<string, string>()
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (!arg.startsWith('--')) throw new Error(USAGE)
    const value = args[++i]
    if (!value || value.startsWith('--')) throw new Error(USAGE)
    if (values.has(arg)) throw new Error(`Duplicate flag ${arg}\n${USAGE}`)
    values.set(arg, value)
  }

  const intFlag = (name: string) => {
    const raw = values.get(name)
    if (raw === undefined) return undefined
    const parsed = Number(raw)
    if (!Number.isInteger(parsed) || parsed < 0) throw new Error(`Invalid integer for ${name}: ${raw}`)
    return parsed
  }

  const platform = values.get('--platform') ?? 'EUW1'
  const patch = values.get('--patch') ?? '16.23'
  const normalizedInput = values.get('--normalized-input')
  const explicitArchive = values.get('--archive') ?? process.env.CHAMPIONS_ARCHIVE_DIR
  const archiveDir = normalizedInput
    ? undefined
    : explicitArchive ?? DEFAULT_ARCHIVE_CANDIDATES.find(candidate => existsSync(candidate))


  return {
    archiveDir,
    normalizedInput,
    normalizedOutput: values.get('--normalized-out'),
    outputDir: values.get('--output') ?? 'public/data/champions',
    platform,
    patch,
    queueId: intFlag('--queue-id'),
    minDurationSeconds: intFlag('--min-duration'),
    minCellGames: intFlag('--min-cell-games'),
    minRoleGames: intFlag('--min-role-games'),
    rankSnapshotLabel: values.get('--rank-label'),
    caveat: values.get('--caveat'),
    sourceId: values.get('--source-id'),
    concurrency: intFlag('--concurrency'),
    samplesDir: values.get('--samples'),
    excludeRegimes: [...parseExcludedRegimes(values.get('--exclude-regime'))],
    playerKeySecretPath: values.get('--no-player-keys') === 'true'
      ? null
      : values.get('--player-key-secret') ?? DEFAULT_PLAYER_KEY_SECRET,
    validationPermutations: intFlag('--permutations'),
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  publishChampions(parseCliArgs(process.argv.slice(2)))
    .then(async result => {
      const normalizedStat = await stat(result.normalizedPath).catch(() => null)
      const normMb = normalizedStat ? `${(normalizedStat.size / (1024 * 1024)).toFixed(2)} MiB` : 'n/a'
      process.stdout.write(
        `Published champion web aggregate to ${result.outputDir}\n`
        + `  Games used: ${result.distinctGames.toLocaleString('en-US')}\n`
        + `  Champions: ${result.championCount} (${result.tierRowCount} champion-role rows)\n`
        + `  Sampling: ${result.sampling ? formatSamplingMix(result.sampling) : 'not recorded (normalized input without archive stats)'}`
        + `${result.sampling?.excludedRegimes.length ? ` (excluded ${result.sampling.excludedRegimes.join(', ')})` : ''}\n`
        + `  Normalized dataset: ${result.normalizedPath} (${normMb})\n`
        + `  Web aggregate: ${result.fileCount} files, ${(result.totalBytes / (1024 * 1024)).toFixed(2)} MiB total `
        + `(index ${(result.indexBytes / 1024).toFixed(1)} KiB, max shard ${(result.maxDetailBytes / 1024).toFixed(1)} KiB)\n`
        + `  Wall time: ${(result.wallMs / 1000).toFixed(2)}s\n`
        + (result.validation ? `  Validation:\n${result.validation.summary.map(line => `    - ${line}`).join('\n')}\n` : ''),
      )
    })
    .catch((error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
      process.exitCode = 1
    })
}

export { fmtPp }
