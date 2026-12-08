import { createReadStream, existsSync } from 'node:fs'
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { createChampionAccumulator } from '../../src/domains/champions/analyze.ts'
import {
  CHAMPION_ROLES,
  ROLE_LABELS,
  championCatalogEntry,
  roleIndex,
  type PublishedChampionCatalogEntry,
  type PublishedChampionDetailRaw,
  type PublishedChampionRoleDetailRaw,
  type PublishedChampionsIndex,
  type PublishedInsufficientCellTuple,
  type PublishedRoleSummary,
  type PublishedSharedMatchupHighlight,
  type PublishedSimilarChampion,
  type PublishedSupportedCell,
  type PublishedTierRow,
} from '../../src/domains/champions/published.ts'
import type {
  ChampionAnalysis,
  ChampionVariability,
  DamageComposition,
  DurationResult,
  PairCell,
  ProfileSimilarity,
  Role,
  WithinRoleVariability,
} from '../../src/domains/champions/types.ts'
import { compareCodeUnits } from '../../src/shared/codeUnitOrder.mjs'
import { formatSamplingMix, parseExcludedRegimes } from '../collect/sample-labels.ts'
import {
  DEFAULT_DURATION_WINDOWS,
  convertArchiveToChampions,
  type ArchiveConversionStats,
  type NormalizedStreamHeaderLine,
  type NormalizedStreamMatchLine,
  type NormalizedStreamMeta,
} from './convert-archive.ts'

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
  rankSnapshotLabel?: string
  caveat?: string
  sourceId?: string
  concurrency?: number
  samplesDir?: string
  excludeRegimes?: readonly string[]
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
}

const r5 = (n: number): number => Math.round(n * 100_000) / 100_000
const r5Nullable = (n: number | null): number | null => (n === null ? null : r5(n))
const r5Interval = (ci: [number, number] | null): [number, number] | null => (ci === null ? null : [r5(ci[0]), r5(ci[1])])
const fmtPp = (n: number) => `${n >= 0 ? '+' : ''}${(n * 100).toFixed(1)} pp`
const fmtPct = (n: number) => `${Math.round(n * 100)}%`

function roundVariability(v: ChampionVariability): ChampionVariability {
  return {
    ...v,
    meanWinRate: r5Nullable(v.meanWinRate),
    weightedSd: r5Nullable(v.weightedSd),
    downsideRms: r5Nullable(v.downsideRms),
    associationSd: r5Nullable(v.associationSd),
  }
}

function roundWithinRole(v: WithinRoleVariability): WithinRoleVariability {
  return {
    ...v,
    coverage: r5(v.coverage),
    meanWinRate: r5Nullable(v.meanWinRate),
    observedVariance: r5Nullable(v.observedVariance),
    estimatedSamplingVariance: r5Nullable(v.estimatedSamplingVariance),
    estimatedExcessSd: r5Nullable(v.estimatedExcessSd),
  }
}

function roundDamage(d: DamageComposition): DamageComposition {
  return {
    ...d,
    physicalShare: r5Nullable(d.physicalShare),
    magicShare: r5Nullable(d.magicShare),
    trueShare: r5Nullable(d.trueShare),
  }
}

function roundDuration(d: DurationResult): DurationResult {
  return {
    ...d,
    winRate: r5Nullable(d.winRate),
    wilson95: r5Interval(d.wilson95),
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
  }
}

function toInsufficientTuple(c: PairCell): PublishedInsufficientCellTuple {
  return [roleIndex(c.otherRole), c.otherChampionId, c.distinctGames, c.wins]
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
  associationRmse: number
  centeredCorrelation: number | null
  sharedTough: PublishedSharedMatchupHighlight[]
  sharedFavorable: PublishedSharedMatchupHighlight[]
  focalDamage: DamageComposition | undefined
  similarDamage: DamageComposition | undefined
  champions: Record<string, PublishedChampionCatalogEntry>
}): string {
  const {
    commonOpponentDimensions,
    associationRmse,
    centeredCorrelation,
    sharedTough,
    sharedFavorable,
    focalDamage,
    similarDamage,
    champions,
  } = params

  const corrText = centeredCorrelation === null ? '' : `, r = ${centeredCorrelation.toFixed(2)}`
  const parts: string[] = [
    `${commonOpponentDimensions} shared matchups (RMSE ${(associationRmse * 100).toFixed(1)} pp${corrText})`,
  ]

  const fmtOpps = (list: PublishedSharedMatchupHighlight[]) =>
    list.map(o => `${championCatalogEntry(champions, o.otherChampionId).name} (${ROLE_LABELS[o.otherRole]})`).join(' & ')

  if (sharedTough.length > 0 && sharedFavorable.length > 0) {
    parts.push(`both struggle vs ${fmtOpps(sharedTough)} and outperform vs ${fmtOpps(sharedFavorable)}`)
  } else if (sharedTough.length > 0) {
    parts.push(`both struggle into ${fmtOpps(sharedTough)}`)
  } else if (sharedFavorable.length > 0) {
    parts.push(`both outperform into ${fmtOpps(sharedFavorable)}`)
  }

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
      parts.push(`divergent damage type (${domA.label} vs ${domB.label})`)
    }
  }

  return `${parts.join('; ')}.`
}

export async function analyzeNormalizedStream(ndjsonPath: string): Promise<{
  analysis: ChampionAnalysis
  meta: NormalizedStreamMeta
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
  return { analysis, meta }
}

export function buildPublishedArtifacts(params: {
  analysis: ChampionAnalysis
  champions: Record<string, PublishedChampionCatalogEntry>
  caveat: string
  archiveStats?: NormalizedStreamMeta['archiveStats']
  minRoleGames: number
  minSimilarityDimensions: number
  generatedAt?: string
}): {
  index: PublishedChampionsIndex
  details: Map<number, PublishedChampionDetailRaw>
} {
  const { analysis, champions, caveat, archiveStats, minRoleGames, minSimilarityDimensions } = params
  const generatedAt = params.generatedAt ?? new Date().toISOString()
  const minCellGames = analysis.methods.minCellGames
  const keyOf = (role: Role, championId: number) => `${role}:${championId}`

  // Total appearances per role
  const roleAppearances = new Map<Role, number>()
  for (const role of CHAMPION_ROLES) roleAppearances.set(role, 0)
  for (const row of analysis.championRoles) {
    roleAppearances.set(row.role, (roleAppearances.get(row.role) ?? 0) + row.appearances)
  }

  // Index variability, withinRoleVariability, damage, duration, matchups, synergies
  const enemyVarByKey = new Map<string, ChampionVariability>()
  const allyVarByKey = new Map<string, ChampionVariability>()
  for (const v of analysis.variability) {
    const k = keyOf(v.role, v.championId)
    if (v.relation === 'enemy') enemyVarByKey.set(k, v)
    else allyVarByKey.set(k, v)
  }

  const withinEnemyByKey = new Map<string, WithinRoleVariability[]>()
  const withinAllyByKey = new Map<string, WithinRoleVariability[]>()
  const laneExcessByKey = new Map<string, WithinRoleVariability>()
  for (const w of analysis.withinRoleVariability) {
    const k = keyOf(w.role, w.championId)
    const target = w.relation === 'enemy' ? withinEnemyByKey : withinAllyByKey
    let list = target.get(k)
    if (!list) {
      list = []
      target.set(k, list)
    }
    list.push(w)
    if (w.relation === 'enemy' && w.otherRole === w.role) {
      laneExcessByKey.set(k, w)
    }
  }

  const damageByKey = new Map<string, DamageComposition>()
  for (const d of analysis.damageComposition) {
    if (d.role !== null) damageByKey.set(keyOf(d.role, d.championId), d)
  }

  const durationByKey = new Map<string, DurationResult[]>()
  for (const d of analysis.durationResults) {
    const k = keyOf(d.role, d.championId)
    let list = durationByKey.get(k)
    if (!list) {
      list = []
      durationByKey.set(k, list)
    }
    list.push(d)
  }

  const enemySupportedByKey = new Map<string, PublishedSupportedCell[]>()
  const enemyInsufficientByKey = new Map<string, PublishedInsufficientCellTuple[]>()
  const supportedEnemyMapByKey = new Map<string, Map<string, PairCell>>()
  for (const cell of analysis.enemyMatchups) {
    const k = keyOf(cell.focalRole, cell.focalChampionId)
    if (cell.distinctGames >= minCellGames) {
      let list = enemySupportedByKey.get(k)
      if (!list) {
        list = []
        enemySupportedByKey.set(k, list)
      }
      list.push(toSupportedCell(cell))

      let map = supportedEnemyMapByKey.get(k)
      if (!map) {
        map = new Map<string, PairCell>()
        supportedEnemyMapByKey.set(k, map)
      }
      map.set(keyOf(cell.otherRole, cell.otherChampionId), cell)
    } else {
      let list = enemyInsufficientByKey.get(k)
      if (!list) {
        list = []
        enemyInsufficientByKey.set(k, list)
      }
      list.push(toInsufficientTuple(cell))
    }
  }

  const allySupportedByKey = new Map<string, PublishedSupportedCell[]>()
  const allyInsufficientByKey = new Map<string, PublishedInsufficientCellTuple[]>()
  for (const cell of analysis.allySynergies) {
    const k = keyOf(cell.focalRole, cell.focalChampionId)
    if (cell.distinctGames >= minCellGames) {
      let list = allySupportedByKey.get(k)
      if (!list) {
        list = []
        allySupportedByKey.set(k, list)
      }
      list.push(toSupportedCell(cell))
    } else {
      let list = allyInsufficientByKey.get(k)
      if (!list) {
        list = []
        allyInsufficientByKey.set(k, list)
      }
      list.push(toInsufficientTuple(cell))
    }
  }

  // Group profile similarities per focal champion-role (bidirectional from unordered (A, B))
  const similarityCandidates = new Map<string, Array<{ otherId: number; entry: ProfileSimilarity }>>()
  const pushSim = (role: Role, focalId: number, otherId: number, entry: ProfileSimilarity) => {
    const k = keyOf(role, focalId)
    let list = similarityCandidates.get(k)
    if (!list) {
      list = []
      similarityCandidates.set(k, list)
    }
    list.push({ otherId, entry })
  }
  for (const sim of analysis.profileSimilarity) {
    if (sim.associationRmse === null || sim.commonOpponentDimensions < 2) continue
    pushSim(sim.role, sim.championA, sim.championB, sim)
    pushSim(sim.role, sim.championB, sim.championA, sim)
  }

  const buildSimilarList = (role: Role, focalId: number): PublishedSimilarChampion[] => {
    const k = keyOf(role, focalId)
    const focalProfile = supportedEnemyMapByKey.get(k)
    const focalDims = focalProfile?.size ?? 0
    const raw = similarityCandidates.get(k) ?? []
    const adaptiveMinDims = Math.max(minSimilarityDimensions, Math.min(25, Math.floor(focalDims * 0.25)))
    const wide = raw.filter(c => c.entry.commonOpponentDimensions >= adaptiveMinDims)
    const basePool = wide.length >= 3
      ? wide
      : raw.filter(c => c.entry.commonOpponentDimensions >= minSimilarityDimensions)
    const positiveCorr = basePool.filter(c => c.entry.centeredCorrelation !== null && c.entry.centeredCorrelation > 0)
    const pool = [...(positiveCorr.length >= 3 ? positiveCorr : basePool)]
    pool.sort((a, b) =>
      (a.entry.associationRmse! - b.entry.associationRmse!)
      || ((b.entry.centeredCorrelation ?? -2) - (a.entry.centeredCorrelation ?? -2))
      || (b.entry.commonOpponentDimensions - a.entry.commonOpponentDimensions)
      || (a.otherId - b.otherId),
    )

    const top = pool.slice(0, 6)
    const focalDamage = damageByKey.get(k)

    return top.map(({ otherId, entry }) => {
      const otherKey = keyOf(role, otherId)
      const otherProfile = supportedEnemyMapByKey.get(otherKey)
      const tough: Array<PublishedSharedMatchupHighlight & { score: number }> = []
      const favorable: Array<PublishedSharedMatchupHighlight & { score: number }> = []

      if (focalProfile && otherProfile) {
        for (const [oppKey, cellA] of focalProfile) {
          const cellB = otherProfile.get(oppKey)
          if (!cellB) continue
          if (cellA.association <= -0.015 && cellB.association <= -0.015) {
            tough.push({
              otherRole: cellA.otherRole,
              otherChampionId: cellA.otherChampionId,
              focalAssociation: r5(cellA.association),
              similarAssociation: r5(cellB.association),
              score: cellA.association + cellB.association,
            })
          } else if (cellA.association >= 0.015 && cellB.association >= 0.015) {
            favorable.push({
              otherRole: cellA.otherRole,
              otherChampionId: cellA.otherChampionId,
              focalAssociation: r5(cellA.association),
              similarAssociation: r5(cellB.association),
              score: cellA.association + cellB.association,
            })
          }
        }
      }

      tough.sort((a, b) => a.score - b.score || a.otherChampionId - b.otherChampionId)
      favorable.sort((a, b) => b.score - a.score || a.otherChampionId - b.otherChampionId)
      const toHighlight = (item: PublishedSharedMatchupHighlight): PublishedSharedMatchupHighlight => ({
        otherRole: item.otherRole,
        otherChampionId: item.otherChampionId,
        focalAssociation: item.focalAssociation,
        similarAssociation: item.similarAssociation,
      })
      const sharedTough = tough.slice(0, 2).map(toHighlight)
      const sharedFavorable = favorable.slice(0, 2).map(toHighlight)

      const reason = describeSimilarityReason({
        commonOpponentDimensions: entry.commonOpponentDimensions,
        associationRmse: entry.associationRmse!,
        centeredCorrelation: entry.centeredCorrelation,
        sharedTough,
        sharedFavorable,
        focalDamage,
        similarDamage: damageByKey.get(otherKey),
        champions,
      })

      return {
        championId: otherId,
        commonOpponentDimensions: entry.commonOpponentDimensions,
        associationRmse: r5(entry.associationRmse!),
        centeredCorrelation: r5Nullable(entry.centeredCorrelation),
        sharedTough,
        sharedFavorable,
        reason,
      }
    })
  }

  // Build tier rows and group role details by championId
  const tierRows: PublishedTierRow[] = []
  const rolesByChampionId = new Map<number, PublishedChampionRoleDetailRaw[]>()

  for (const cr of analysis.championRoles) {
    const k = keyOf(cr.role, cr.championId)
    const totalRoleApp = roleAppearances.get(cr.role) ?? 0
    const enemyVar = enemyVarByKey.get(k) ?? null
    const allyVar = allyVarByKey.get(k) ?? null
    const laneVar = laneExcessByKey.get(k) ?? null
    const dmg = damageByKey.get(k) ?? null

    const blindSupported = (laneVar !== null && laneVar.estimatedExcessSd !== null)
      || (enemyVar !== null && enemyVar.downsideRms !== null)

    const tierRow: PublishedTierRow = {
      role: cr.role,
      championId: cr.championId,
      distinctGames: cr.distinctGames,
      wins: cr.wins,
      winRate: r5Nullable(cr.winRate),
      wilson95: r5Interval(cr.wilson95),
      pickShare: totalRoleApp > 0 ? r5(cr.appearances / totalRoleApp) : 0,
      presence: analysis.coverage.distinctGames > 0 ? r5(cr.distinctGames / analysis.coverage.distinctGames) : 0,
      supported: cr.distinctGames >= minRoleGames,
      blindPick: {
        laneExcessSd: r5Nullable(laneVar?.estimatedExcessSd ?? null),
        laneObservedSd: laneVar?.observedVariance !== null && laneVar?.observedVariance !== undefined ? r5(Math.sqrt(laneVar.observedVariance)) : null,
        laneSamplingSd: laneVar?.estimatedSamplingVariance !== null && laneVar?.estimatedSamplingVariance !== undefined ? r5(Math.sqrt(laneVar.estimatedSamplingVariance)) : null,
        laneCoverage: laneVar ? r5(laneVar.coverage) : null,
        laneSupportedCells: laneVar?.supportedCells ?? 0,
        allEnemyDownsideRms: r5Nullable(enemyVar?.downsideRms ?? null),
        allEnemyWeightedSd: r5Nullable(enemyVar?.weightedSd ?? null),
        allEnemySupportedCells: enemyVar?.supportedCells ?? 0,
        status: blindSupported ? 'supported' : 'insufficient',
      },
      damage: {
        observedDamageGames: dmg?.observedDamageGames ?? 0,
        missingDamageGames: dmg?.missingDamageGames ?? cr.distinctGames,
        physicalShare: r5Nullable(dmg?.physicalShare ?? null),
        magicShare: r5Nullable(dmg?.magicShare ?? null),
        trueShare: r5Nullable(dmg?.trueShare ?? null),
      },
    }
    tierRows.push(tierRow)

    const roleDetail: PublishedChampionRoleDetailRaw = {
      role: cr.role,
      summary: tierRow,
      enemySupported: (enemySupportedByKey.get(k) ?? []).sort((a, b) => b.association - a.association || b.distinctGames - a.distinctGames || a.otherChampionId - b.otherChampionId),
      enemyInsufficient: enemyInsufficientByKey.get(k) ?? [],
      allySupported: (allySupportedByKey.get(k) ?? []).sort((a, b) => b.association - a.association || b.distinctGames - a.distinctGames || a.otherChampionId - b.otherChampionId),
      allyInsufficient: allyInsufficientByKey.get(k) ?? [],
      variability: {
        enemy: enemyVar ? roundVariability(enemyVar) : null,
        ally: allyVar ? roundVariability(allyVar) : null,
        withinRoleEnemy: (withinEnemyByKey.get(k) ?? []).map(roundWithinRole),
        withinRoleAlly: (withinAllyByKey.get(k) ?? []).map(roundWithinRole),
      },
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
    const interactions = analysis.roleInteractions
      .filter(i => i.focalRole === role)
      .map(i => ({ ...i, meanAbsoluteAssociation: r5Nullable(i.meanAbsoluteAssociation) }))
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
    version: 1,
    meta: {
      version: 1,
      generatedAt,
      source: {
        ...analysis.source,
        caveat,
        ...(archiveStats ? { archiveStats } : {}),
      },
      scope: analysis.scope,
      window: analysis.window,
      thresholds: {
        minRoleGames,
        minCellGames,
        minSimilarityDimensions,
        concentrationThreshold: analysis.methods.concentrationThreshold,
      },
      methods: {
        version: 'rift-delta-champions-1',
        winRate: `Observed win rate across distinct matches with Wilson 95% intervals (${analysis.methods.intervals})`,
        pickShare: 'Share of all known-role picks in the selected role (sums to 100%; equals half of per-match presence because both teams draft one champion per role).',
        association: `Observed win rate minus Jeffreys-smoothed odds baseline (${analysis.methods.baseline} ${analysis.methods.association}) Cells below ${minCellGames} games are marked "Not enough data".`,
        blindPick: `Lane excess SD subtracts plug-in binomial sampling variance across disjoint same-role opponent cells (≥${minCellGames} games); 0 pp means excess spread is unresolved, not proven blind-safe. Downside RMS measures raw game-weighted below-mean enemy spread across all supported enemy cells and includes sampling noise.`,
        similarity: `Within-role distance (association RMSE in pp) and centered correlation across at least ${minSimilarityDimensions} shared supported enemy matchups (≥${minCellGames} games each). Describes observed matchup-profile alignment, not player interchangeability.`,
        damage: 'Summed final champion damage dealt (physical / magic / true) across games with damage telemetry. Missing damage games are excluded from shares. Final totals do not measure DPS or scaling.',
        duration: 'Observed win rates by completed game length (min inclusive, max exclusive) with Wilson 95% intervals. Completed duration is outcome-dependent selection and is NOT evidence of champion scaling or power growth.',
        durationWindows: analysis.methods.durationWindows,
      },
      coverage: analysis.coverage,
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
      version: 1,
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
  const minSimilarityDimensions = options.minSimilarityDimensions ?? 5
  const outputDir = resolve(options.outputDir)

  let normalizedPath: string
  if (options.normalizedInput) {
    normalizedPath = resolve(options.normalizedInput)
  } else {
    if (!options.archiveDir) {
      throw new Error('Either --archive or --normalized-input is required')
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
    })
  }

  const { analysis, meta } = await analyzeNormalizedStream(normalizedPath)
  const { index, details } = buildPublishedArtifacts({
    analysis,
    champions: meta.champions,
    caveat: meta.caveat,
    archiveStats: meta.archiveStats,
    minRoleGames,
    minSimilarityDimensions,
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
  '  [--min-cell-games 20] [--min-role-games 50] [--min-similarity-dims 5] \\',
  '  [--rank-label "Master+"] [--caveat "..."] [--source-id "..."] [--concurrency 4] \\',
  '  [--samples <archive>/samples] [--exclude-regime retrospective_stratified[,...]]',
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

  const rankSnapshotLabel = values.get('--rank-label') ?? (platform.toUpperCase() === 'EUW1' ? 'Master+' : undefined)
  const caveat = values.get('--caveat') ?? (
    platform.toUpperCase() === 'EUW1' && rankSnapshotLabel?.toLowerCase().includes('master')
      ? 'Ladder-seeded Master+ EUW1 archive; not representative of all ranks or all EUW Master+ players.'
      : undefined
  )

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
    rankSnapshotLabel,
    caveat,
    sourceId: values.get('--source-id'),
    concurrency: intFlag('--concurrency'),
    samplesDir: values.get('--samples'),
    excludeRegimes: [...parseExcludedRegimes(values.get('--exclude-regime'))],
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
        + `  Wall time: ${(result.wallMs / 1000).toFixed(2)}s\n`,
      )
    })
    .catch((error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
      process.exitCode = 1
    })
}

export { fmtPp }
