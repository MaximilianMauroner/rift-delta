import { createReadStream, existsSync } from 'node:fs'
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { createChampionAccumulator, DEFAULT_PRIOR_MIN_GAMES, type MatchTable } from '../../src/domains/champions/analyze.ts'
import {
  CHAMPION_ROLES,
  PUBLISHED_CHAMPIONS_VERSION,
  ROLE_LABELS,
  championCatalogEntry,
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
  type PublishedSharedMatchupHighlight,
  type PublishedSimilarChampion,
  type PublishedSupportedCell,
  type PublishedTierRow,
  type PublishedValidation,
} from '../../src/domains/champions/published.ts'
import type {
  ChampionAnalysis,
  DamageComposition,
  DurationResult,
  MatchupSpread,
  PairCell,
  ProfileSimilarity,
  Role,
} from '../../src/domains/champions/types.ts'
import { compareCodeUnits } from '../../src/shared/codeUnitOrder.mjs'
import { formatSamplingMix, parseExcludedRegimes } from '../collect/sample-labels.ts'
import {
  DEFAULT_DURATION_WINDOWS,
  DEFAULT_PLAYER_KEY_SECRET,
  SHORT_GAME_SECONDS,
  convertArchiveToChampions,
  type ArchiveConversionStats,
  type NormalizedStreamHeaderLine,
  type NormalizedStreamMatchLine,
  type NormalizedStreamMeta,
} from './convert-archive.ts'
import { validateInference } from '../../src/domains/champions/validation.ts'

export interface PublishChampionsOptions {
  archiveDir?: string
  normalizedInput?: string
  normalizedOutput?: string
  outputDir: string
  platform: string
  patch: string
  queueId?: number
  minDurationSeconds?: number
  minCellGames?: number
  minRoleGames?: number
  minSimilarityDimensions?: number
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

export const DEFAULT_MIN_SIMILARITY_DIMENSIONS = 15
export const DEFAULT_VALIDATION_PERMUTATIONS = 10
const VALIDATION_SEED = 20_261_208
const SIMILAR_LIMIT = 6

const r5 = (n: number): number => Math.round(n * 100_000) / 100_000
const r5Nullable = (n: number | null): number | null => (n === null ? null : r5(n))
const r5Interval = (ci: [number, number] | null): [number, number] | null => (ci === null ? null : [r5(ci[0]), r5(ci[1])])
const fmtPp = (n: number) => `${n >= 0 ? '+' : ''}${(n * 100).toFixed(1)} pp`
const fmtPct = (n: number) => `${Math.round(n * 100)}%`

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

function roundDuration(d: DurationResult): DurationResult {
  return {
    ...d,
    winRate: r5Nullable(d.winRate),
    wilson95: r5Interval(d.wilson95),
  }
}

function roundSpread(spread: MatchupSpread): PublishedMatchupSpread {
  return {
    otherRole: spread.otherRole,
    status: spread.status,
    spread: r5Nullable(spread.spread),
    spread95: r5Interval(spread.spread95),
    includedCells: spread.includedCells,
    includedGames: spread.includedGames,
    candidateGames: spread.candidateGames,
    coverage: r5(spread.coverage),
    unresolvedReason: spread.unresolvedReason,
  }
}

function toSupportedCell(c: PairCell): PublishedSupportedCell {
  return {
    otherRole: c.otherRole,
    otherChampionId: c.otherChampionId,
    distinctGames: c.distinctGames,
    wins: c.wins,
    winRate: r5(c.winRate!),
    wilson95: [r5(c.wilson95![0]), r5(c.wilson95![1])],
    expectedProbability: r5(c.expectedProbability),
    association: r5(c.association),
    designEffect: r5(c.designEffect),
    shrunkAssociation: r5(c.shrunkAssociation),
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

function blindPickSummary(lane: MatchupSpread | undefined, minCellGames: number): PublishedBlindPickSummary {
  if (!lane) {
    return {
      estimand: 'lane-matchup-spread',
      status: 'unresolved',
      spread: null,
      spread95: null,
      opponents: 0,
      includedGames: 0,
      coverage: 0,
      unresolvedReason: `no lane opponent with ≥${minCellGames} games`,
    }
  }
  return {
    estimand: 'lane-matchup-spread',
    status: lane.status,
    spread: r5Nullable(lane.spread),
    spread95: r5Interval(lane.spread95),
    opponents: lane.includedCells,
    includedGames: lane.includedGames,
    coverage: r5(lane.coverage),
    unresolvedReason: lane.unresolvedReason,
  }
}

function dominantDamageLabel(d: DamageComposition | undefined): { label: string; share: number } | null {
  if (!d || d.physicalShare === null || d.magicShare === null || d.trueShare === null) return null
  if (d.physicalShare >= 0.65) return { label: 'physical', share: d.physicalShare }
  if (d.magicShare >= 0.65) return { label: 'magic', share: d.magicShare }
  if (d.trueShare >= 0.35) return { label: 'true-heavy', share: d.trueShare }
  return { label: 'mixed', share: Math.max(d.physicalShare, d.magicShare) }
}

function describeSimilarityReason(params: {
  commonOpponentDimensions: number
  noiseCorrectedDistance: number
  distanceUpper95: number
  sharedTough: PublishedSharedMatchupHighlight[]
  sharedFavorable: PublishedSharedMatchupHighlight[]
  focalDamage: DamageComposition | undefined
  similarDamage: DamageComposition | undefined
  champions: Record<string, PublishedChampionCatalogEntry>
}): string {
  const {
    commonOpponentDimensions,
    noiseCorrectedDistance,
    distanceUpper95,
    sharedTough,
    sharedFavorable,
    focalDamage,
    similarDamage,
    champions,
  } = params

  const parts: string[] = [
    `${commonOpponentDimensions} shared opponents; profile distance ${noiseCorrectedDistance > 0 ? `${(noiseCorrectedDistance * 100).toFixed(1)} pp` : 'within sampling noise'}, at most ${(distanceUpper95 * 100).toFixed(1)} pp (95%)`,
  ]

  const fmtOpps = (list: PublishedSharedMatchupHighlight[]) =>
    list.map(o => `${championCatalogEntry(champions, o.otherChampionId).name} (${ROLE_LABELS[o.otherRole]})`).join(' & ')

  if (sharedTough.length > 0) parts.push(`both clearly below baseline against ${fmtOpps(sharedTough)}`)
  if (sharedFavorable.length > 0) parts.push(`both clearly above baseline against ${fmtOpps(sharedFavorable)}`)

  if (
    focalDamage?.physicalShare !== null && focalDamage?.physicalShare !== undefined
    && similarDamage?.physicalShare !== null && similarDamage?.physicalShare !== undefined
    && focalDamage.magicShare !== null && similarDamage.magicShare !== null
    && focalDamage.trueShare !== null && similarDamage.trueShare !== null
  ) {
    const l1 = (
      Math.abs(focalDamage.physicalShare - similarDamage.physicalShare)
      + Math.abs(focalDamage.magicShare - similarDamage.magicShare)
      + Math.abs(focalDamage.trueShare - similarDamage.trueShare)
    ) / 2
    const domA = dominantDamageLabel(focalDamage)
    const domB = dominantDamageLabel(similarDamage)
    if (l1 <= 0.16 && domA && domB) {
      parts.push(`similar ${domA.label} damage split (${fmtPct(domA.share)} vs ${fmtPct(domB.share)})`)
    } else if (l1 >= 0.35 && domA && domB && domA.label !== domB.label) {
      parts.push(`different damage type (${domA.label} vs ${domB.label})`)
    }
  }

  return `${parts.join('; ')}.`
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
      if (!accumulator) {
        accumulator = createChampionAccumulator({
          minCellGames: 20,
          concentrationThreshold: 0.8,
          durationWindows: DEFAULT_DURATION_WINDOWS,
        })
      }
      accumulator.addMatch(parsed.match)
    } else if (parsed.kind === 'meta') {
      meta = parsed
    }
  }

  if (!meta) {
    throw new Error(`Normalized dataset ${ndjsonPath} is missing its final metadata record`)
  }
  if (!accumulator) {
    accumulator = createChampionAccumulator(meta.analysis)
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
  archiveStats?: NormalizedStreamMeta['archiveStats']
  minRoleGames: number
  minSimilarityDimensions: number
  validation: PublishedValidation | null
  generatedAt?: string
}): {
  index: PublishedChampionsIndex
  details: Map<number, PublishedChampionDetailRaw>
} {
  const { analysis, champions, caveat, samplingFrame, archiveStats, minRoleGames, minSimilarityDimensions, validation } = params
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

  // Total appearances per role
  const roleAppearances = new Map<Role, number>()
  for (const role of CHAMPION_ROLES) roleAppearances.set(role, 0)
  for (const row of analysis.championRoles) {
    roleAppearances.set(row.role, (roleAppearances.get(row.role) ?? 0) + row.appearances)
  }

  const spreadByKey = new Map<string, MatchupSpread[]>()
  for (const spread of analysis.matchupSpread) listPush(spreadByKey, keyOf(spread.role, spread.championId), spread)

  const damageByKey = new Map<string, DamageComposition>()
  for (const d of analysis.damageComposition) {
    if (d.role !== null) damageByKey.set(keyOf(d.role, d.championId), d)
  }

  const durationByKey = new Map<string, DurationResult[]>()
  for (const d of analysis.durationResults) listPush(durationByKey, keyOf(d.role, d.championId), d)

  const enemySupportedByKey = new Map<string, PublishedSupportedCell[]>()
  const enemyInsufficientByKey = new Map<string, PublishedInsufficientCellTuple[]>()
  const supportedEnemyMapByKey = new Map<string, Map<string, PairCell>>()
  for (const cell of analysis.enemyMatchups) {
    const k = keyOf(cell.focalRole, cell.focalChampionId)
    if (cell.distinctGames >= minCellGames) {
      listPush(enemySupportedByKey, k, toSupportedCell(cell))
      let map = supportedEnemyMapByKey.get(k)
      if (!map) {
        map = new Map<string, PairCell>()
        supportedEnemyMapByKey.set(k, map)
      }
      map.set(keyOf(cell.otherRole, cell.otherChampionId), cell)
    } else {
      listPush(enemyInsufficientByKey, k, toInsufficientTuple(cell))
    }
  }

  const allySupportedByKey = new Map<string, PublishedSupportedCell[]>()
  const allyInsufficientByKey = new Map<string, PublishedInsufficientCellTuple[]>()
  for (const cell of analysis.allySynergies) {
    const k = keyOf(cell.focalRole, cell.focalChampionId)
    if (cell.distinctGames >= minCellGames) listPush(allySupportedByKey, k, toSupportedCell(cell))
    else listPush(allyInsufficientByKey, k, toInsufficientTuple(cell))
  }

  // Group profile similarities per focal champion-role (bidirectional from unordered (A, B))
  const similarityCandidates = new Map<string, Array<{ otherId: number; entry: ProfileSimilarity }>>()
  for (const sim of analysis.profileSimilarity) {
    if (sim.noiseCorrectedMsdUpper95 === null || sim.associationRmse === null || sim.commonOpponentDimensions < minSimilarityDimensions) continue
    listPush(similarityCandidates, keyOf(sim.role, sim.championA), { otherId: sim.championB, entry: sim })
    listPush(similarityCandidates, keyOf(sim.role, sim.championB), { otherId: sim.championA, entry: sim })
  }

  const buildSimilarList = (role: Role, focalId: number): PublishedSimilarChampion[] => {
    const k = keyOf(role, focalId)
    const focalProfile = supportedEnemyMapByKey.get(k)
    const pool = [...(similarityCandidates.get(k) ?? [])].sort((a, b) =>
      (a.entry.noiseCorrectedMsdUpper95! - b.entry.noiseCorrectedMsdUpper95!)
      || (b.entry.commonOpponentDimensions - a.entry.commonOpponentDimensions)
      || (a.otherId - b.otherId),
    )
    const focalDamage = damageByKey.get(k)

    return pool.slice(0, SIMILAR_LIMIT).map(({ otherId, entry }) => {
      const otherKey = keyOf(role, otherId)
      const otherProfile = supportedEnemyMapByKey.get(otherKey)
      const tough: Array<{ highlight: PublishedSharedMatchupHighlight; score: number }> = []
      const favorable: Array<{ highlight: PublishedSharedMatchupHighlight; score: number }> = []

      if (focalProfile && otherProfile) {
        for (const [oppKey, cellA] of focalProfile) {
          const cellB = otherProfile.get(oppKey)
          if (!cellB || cellA.evidence === 'unclear' || cellA.evidence !== cellB.evidence) continue
          const ranked = {
            highlight: {
              otherRole: cellA.otherRole,
              otherChampionId: cellA.otherChampionId,
              focalAssociation: r5(cellA.shrunkAssociation),
              similarAssociation: r5(cellB.shrunkAssociation),
            },
            score: cellA.shrunkAssociation + cellB.shrunkAssociation,
          }
          if (cellA.evidence === 'below') tough.push(ranked)
          else favorable.push(ranked)
        }
      }

      tough.sort((a, b) => a.score - b.score || a.highlight.otherChampionId - b.highlight.otherChampionId)
      favorable.sort((a, b) => b.score - a.score || a.highlight.otherChampionId - b.highlight.otherChampionId)
      const sharedTough = tough.slice(0, 2).map(entry => entry.highlight)
      const sharedFavorable = favorable.slice(0, 2).map(entry => entry.highlight)
      const noiseCorrectedDistance = Math.sqrt(Math.max(0, entry.noiseCorrectedMsd ?? 0))
      const distanceUpper95 = Math.sqrt(Math.max(0, entry.noiseCorrectedMsdUpper95!))

      return {
        championId: otherId,
        commonOpponentDimensions: entry.commonOpponentDimensions,
        noiseCorrectedDistance: r5(noiseCorrectedDistance),
        distanceUpper95: r5(distanceUpper95),
        associationRmse: r5(entry.associationRmse!),
        centeredCorrelation: r5Nullable(entry.centeredCorrelation),
        sharedTough,
        sharedFavorable,
        reason: describeSimilarityReason({
          commonOpponentDimensions: entry.commonOpponentDimensions,
          noiseCorrectedDistance,
          distanceUpper95,
          sharedTough,
          sharedFavorable,
          focalDamage,
          similarDamage: damageByKey.get(otherKey),
          champions,
        }),
      }
    })
  }

  // Build tier rows and group role details by championId
  const tierRows: PublishedTierRow[] = []
  const rolesByChampionId = new Map<number, PublishedChampionRoleDetailRaw[]>()

  for (const cr of analysis.championRoles) {
    const k = keyOf(cr.role, cr.championId)
    const totalRoleApp = roleAppearances.get(cr.role) ?? 0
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
      pickShare: totalRoleApp > 0 ? r5(cr.appearances / totalRoleApp) : 0,
      presence: analysis.coverage.distinctGames > 0 ? r5(cr.distinctGames / analysis.coverage.distinctGames) : 0,
      supported: cr.distinctGames >= minRoleGames,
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
    tierRows.push(tierRow)

    const roleDetail: PublishedChampionRoleDetailRaw = {
      role: cr.role,
      summary: tierRow,
      enemySupported: (enemySupportedByKey.get(k) ?? []).sort(byShrunkDescending),
      enemyInsufficient: enemyInsufficientByKey.get(k) ?? [],
      allySupported: (allySupportedByKey.get(k) ?? []).sort(byShrunkDescending),
      allyInsufficient: allyInsufficientByKey.get(k) ?? [],
      matchupSpread: spreads.map(roundSpread),
      similarChampions: buildSimilarList(cr.role, cr.championId),
      durationResults: (durationByKey.get(k) ?? []).map(roundDuration),
      damage: dmg ? roundDamage(dmg) : null,
    }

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

  const roles: PublishedRoleSummary[] = CHAMPION_ROLES.map(role => {
    const rows = tierRows.filter(r => r.role === role)
    const conc = analysis.concentration.find(c => c.role === role)
    // Canonical role pairs: each unordered pair appears once, under its first role.
    const interactions = analysis.roleInteractions
      .filter(i => i.focalRole === role)
      .map(i => ({ ...i, meanAbsoluteAssociation: r5Nullable(i.meanAbsoluteAssociation), priorSd: r5(i.priorSd), priorSdUpper95: r5(i.priorSdUpper95) }))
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
    }
  })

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
        minSimilarityDimensions,
        priorMinGames: analysis.methods.priorMinGames,
        concentrationThreshold: analysis.methods.concentrationThreshold,
      },
      methods: {
        version: 'rift-delta-champions-2',
        winRate: `Observed win rate across distinct matches. ${analysis.methods.intervals}`,
        pickShare: 'Share of all known-role picks in the selected role (sums to 100%; equals half of per-match presence because both teams draft one champion per role).',
        association: `Observed win rate minus a Jeffreys-smoothed odds baseline (${analysis.methods.baseline}) The raw value includes sampling noise. Lists and sorting use the shrunken value. Pairs below ${minCellGames} games show as "Not enough data".`,
        shrinkage: analysis.methods.shrinkage,
        clustering: analysis.methods.clustering,
        blindPick: analysis.methods.matchupSpread,
        similarity: `Noise-corrected, precision-weighted distance between enemy-matchup association profiles: (Σ w·d² − k)/Σ w, with weights 1/(v_A + v_B) and v = (1 − n/n_focal)·e(1−e)/n·deff (the shared opponent's marginal cancels its side of the baseline leverage), over at least ${minSimilarityDimensions} shared opponents with ≥${minCellGames} games each. Lists rank by the one-sided 95% upper bound of that distance, so a champion ranks high only when the data show the profiles are close. A shared matchup is named only when both shrunken intervals exclude zero in the same direction. Describes matchup-profile alignment, not player interchangeability.`,
        damage: 'Final champion damage dealt (physical / magic / true) in games with damage telemetry. The bar is damage-volume-weighted: summed damage by type over summed total, so long, high-damage games weigh more. The per-game mean share weighs each game equally. Final totals do not measure DPS or scaling.',
        duration: `Observed win rates by completed game length (min inclusive, max exclusive) with independent-games Wilson 95% intervals. Completed duration is outcome-dependent selection and is NOT evidence of champion scaling or power growth. Games under ${SHORT_GAME_SECONDS / 60} minutes (mostly surrenders) stay in the data; the validation report shows how much they move the results.`,
        durationWindows: analysis.methods.durationWindows,
      },
      coverage: analysis.coverage,
      playerCorrelation: r5(analysis.playerCorrelation),
      validation,
    },
    champions,
    roles,
    tierRows,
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
  const minCellGames = options.minCellGames ?? 20
  const minRoleGames = options.minRoleGames ?? 50
  const minSimilarityDimensions = options.minSimilarityDimensions ?? DEFAULT_MIN_SIMILARITY_DIMENSIONS
  const permutations = options.validationPermutations ?? DEFAULT_VALIDATION_PERMUTATIONS
  const outputDir = resolve(options.outputDir)

  let normalizedPath: string
  if (options.normalizedInput) {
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
      minCellGames,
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

  const { analysis, meta, table } = await analyzeNormalizedStream(normalizedPath)
  const validation = permutations > 0
    ? validateInference(table, {
        minCellGames: analysis.methods.minCellGames,
        minRoleGames,
        minSimilarityDimensions,
        priorMinGames: analysis.methods.priorMinGames ?? DEFAULT_PRIOR_MIN_GAMES,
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
    archiveStats: meta.archiveStats,
    minRoleGames,
    minSimilarityDimensions,
    validation,
  })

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
  `  [--min-cell-games 20] [--min-role-games 50] [--min-similarity-dims ${DEFAULT_MIN_SIMILARITY_DIMENSIONS}] \\`,
  `  [--player-key-secret ${DEFAULT_PLAYER_KEY_SECRET} | --no-player-keys true] [--permutations ${DEFAULT_VALIDATION_PERMUTATIONS}] \\`,
  '  [--rank-label <verified label>] [--caveat "..."] [--source-id "..."] [--concurrency 4] \\',
  '  [--samples <archive>/samples] [--exclude-regime retrospective_stratified[,...]]',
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
    minSimilarityDimensions: intFlag('--min-similarity-dims'),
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
