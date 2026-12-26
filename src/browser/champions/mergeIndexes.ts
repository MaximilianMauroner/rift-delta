import { groupBy } from '../../shared/groupBy'
import { wilsonInterval } from '../../shared/statistics'
import type { PublishedChampionsIndex, PublishedTierRow, PublishedWeighting } from '../../domains/champions/published'
import { ROLES, type Role } from '../../domains/champions/types'
import { wilsonRate } from '../../domains/rankings/field-statistics'
import type { ChampionSet } from './windows'

const Z95 = 1.959963984540054

type CountedRow = PublishedTierRow & { roleAppearances?: number; pickCount?: number; banCount?: number | null }
type PresenceRow = Pick<CountedRow, 'championId' | 'pickRate' | 'banRate' | 'presence' | 'banCount'>
type RowCounts = Pick<PublishedTierRow, 'role' | 'championId' | 'distinctGames' | 'wins'> & { pickCount: number }
type MergedTierRow = PublishedTierRow & { lowerCi: number | null; roleAppearances: number; pickCount: number; banCount: number | null }

function makeBaseRow(row: RowCounts, roleAppearances: number, minGames: number): Omit<MergedTierRow, 'winRate' | 'wilson95' | 'naiveWilson95' | 'lowerCi' | 'effectiveGames' | 'designEffect' | 'pickShare' | 'pickRate' | 'banCount' | 'banRate' | 'presence'> {
  return {
    ...row,
    supported: row.distinctGames >= minGames,
    roleAppearances,
    // Regional fits and damage shares lack the observations needed for a pooled estimate.
    versusHalf: null,
    blindPick: {
      estimand: 'lane-matchup-spread', weighting: 'faced', status: 'unresolved', spread: null, spread95: null,
      metaSpread: null, metaSpread95: null, dataWeight: null, opponents: 0, includedGames: 0, coverage: 0,
      unresolvedReason: 'Choose a region for matchup estimates.',
    },
    damage: { observedDamageGames: 0, missingDamageGames: row.distinctGames, physicalShare: null,
      magicShare: null, trueShare: null, perGameMean: null },
  }
}

/** One row per champion. Pick rate and bans are champion-wide and repeated on each observed role. */
const championWide = (sample: CountedRow[], presenceOnly: PresenceRow[] = []) =>
  new Map([...presenceOnly, ...sample].map(row => [row.championId, row]))

function mergeRowsUnweighted(indexes: PublishedChampionsIndex[], minGames: number, rank?: string) {
  const roles = new Map<Role, number>()
  const rows = new Map<string, RowCounts>()
  const presence = new Map<number, { picks: number; bans: number; present: number }>()
  let games = 0, withBans = 0
  for (const index of indexes) {
    const sample: CountedRow[] | undefined = rank ? index.rankTiers?.[rank] : index.tierRows
    if (!sample) continue
    const { distinctGames, gamesWithBans } = index.meta.coverage
    games += distinctGames
    withBans += gamesWithBans
    for (const [id, row] of championWide(sample, rank ? [] : index.presenceOnly)) {
      const counts = presence.get(id) ?? { picks: 0, bans: 0, present: 0 }
      counts.picks += Math.round(row.pickRate * distinctGames)
      counts.bans += row.banCount ?? Math.round((row.banRate ?? 0) * gamesWithBans)
      counts.present += Math.round(row.presence * gamesWithBans)
      presence.set(id, counts)
    }
    const byRole = groupBy(sample, row => row.role)
    for (const role of ROLES) {
      const entries = byRole.get(role) ?? []
      const total = entries[0]?.roleAppearances ?? (rank ? undefined : index.roles.find(r => r.role === role)?.totalAppearances)
        ?? entries.reduce((sum, row) => sum + (row.pickCount ?? row.distinctGames), 0)
      roles.set(role, (roles.get(role) ?? 0) + total)
      for (const row of entries) {
        const key = role + row.championId
        const merged = rows.get(key) ?? { role, championId: row.championId, distinctGames: 0, wins: 0, pickCount: 0 }
        merged.distinctGames += row.distinctGames
        merged.wins += row.wins
        // Published v6 indexes round pick shares to five decimal places.
        merged.pickCount += row.pickCount ?? Math.round(row.pickShare * total)
        rows.set(key, merged)
      }
    }
  }

  const tierRows: MergedTierRow[] = [...rows.values()].map(row => {
    const counts = presence.get(row.championId)!
    const { value, interval } = wilsonRate(row.wins, row.distinctGames)
    const wilson95: PublishedTierRow['wilson95'] = interval && [interval.low, interval.high]
    const roleAppearances = roles.get(row.role)!
    const pickRate = games ? counts.picks / games : 0
    return {
      ...makeBaseRow(row, roleAppearances, minGames),
      winRate: value, wilson95, naiveWilson95: wilson95, lowerCi: interval?.low ?? null,
      effectiveGames: row.distinctGames, designEffect: 1,
      pickShare: roleAppearances ? row.pickCount / roleAppearances : 0, pickRate,
      banCount: withBans ? counts.bans : null, banRate: withBans ? counts.bans / withBans : null,
      presence: withBans ? counts.present / withBans : pickRate,
    }
  })
  return { rows: tierRows, roles }
}

interface WeightedRowAcc extends RowCounts {
  weightedPickShare: number
  contributions: Array<{ weight: number; winRate: number; effectiveGames: number }>
}

function mergeRowsWeighted(indexes: PublishedChampionsIndex[], minGames: number) {
  const volumes = indexes.map(index => {
    const vol = index.meta.weighting?.ladderGameVolume
    return typeof vol === 'number' && vol > 0 ? vol : index.meta.coverage.distinctGames
  })
  const totalVolume = volumes.reduce((sum, v) => sum + v, 0)
  const banVolume = indexes.reduce((sum, index, i) => sum + (index.meta.coverage.gamesWithBans > 0 ? volumes[i]! : 0), 0)

  const roles = new Map<Role, number>()
  const rows = new Map<string, WeightedRowAcc>()
  const presence = new Map<number, { pickRate: number; banRate: number; presence: number; rawBans: number }>()

  for (let i = 0; i < indexes.length; i++) {
    const index = indexes[i]!
    const sample = index.tierRows as CountedRow[]
    const { gamesWithBans } = index.meta.coverage
    const alpha = totalVolume > 0 ? volumes[i]! / totalVolume : 0
    const beta = banVolume > 0 && gamesWithBans > 0 ? volumes[i]! / banVolume : 0

    for (const [id, row] of championWide(sample, index.presenceOnly)) {
      const acc = presence.get(id) ?? { pickRate: 0, banRate: 0, presence: 0, rawBans: 0 }
      acc.pickRate += alpha * row.pickRate
      if (beta > 0) {
        acc.banRate += beta * (row.banRate ?? 0)
        acc.presence += beta * row.presence
        acc.rawBans += row.banCount ?? Math.round((row.banRate ?? 0) * gamesWithBans)
      }
      presence.set(id, acc)
    }

    const byRole = groupBy(sample, row => row.role)
    for (const role of ROLES) {
      const entries = byRole.get(role) ?? []
      const total = entries[0]?.roleAppearances ?? index.roles.find(r => r.role === role)?.totalAppearances
        ?? entries.reduce((sum, row) => sum + (row.pickCount ?? row.distinctGames), 0)
      roles.set(role, (roles.get(role) ?? 0) + total)
      for (const row of entries) {
        const key = role + row.championId
        const merged = rows.get(key) ?? {
          role, championId: row.championId, distinctGames: 0, wins: 0, pickCount: 0,
          weightedPickShare: 0, contributions: [],
        }
        merged.distinctGames += row.distinctGames
        merged.wins += row.wins
        merged.pickCount += row.pickCount ?? Math.round(row.pickShare * total)
        merged.weightedPickShare += alpha * row.pickShare
        if (row.winRate !== null && row.distinctGames > 0) {
          const roleShare = row.pickShare > 0 ? row.pickShare : row.distinctGames / Math.max(1, total)
          const eff = row.effectiveGames > 0 ? row.effectiveGames : row.distinctGames
          merged.contributions.push({ weight: alpha * roleShare, winRate: row.winRate, effectiveGames: eff })
        }
        rows.set(key, merged)
      }
    }
  }

  const tierRows: MergedTierRow[] = [...rows.values()].map(row => {
    const counts = presence.get(row.championId)!
    const roleAppearances = roles.get(row.role)!
    const totalW = row.contributions.reduce((sum, c) => sum + c.weight, 0)
    let winRate: number | null = null
    let effectiveGames = row.distinctGames
    let designEffect = 1
    let wilson95: PublishedTierRow['wilson95'] = null
    let naiveWilson95: PublishedTierRow['naiveWilson95'] = null

    if (row.distinctGames > 0 && totalW > 0) {
      winRate = row.contributions.reduce((sum, c) => sum + c.weight * c.winRate, 0) / totalW
      const invEff = row.contributions.reduce((sum, c) => {
        const share = c.weight / totalW
        return sum + (share * share) / c.effectiveGames
      }, 0)
      effectiveGames = invEff > 0 ? Math.min(row.distinctGames, 1 / invEff) : row.distinctGames
      designEffect = effectiveGames > 0 ? row.distinctGames / effectiveGames : 1
      wilson95 = wilsonInterval(winRate, effectiveGames, Z95)
      naiveWilson95 = wilsonInterval(winRate, row.distinctGames, Z95)
    }

    const pickRate = counts.pickRate
    return {
      ...makeBaseRow(row, roleAppearances, minGames),
      winRate, wilson95, naiveWilson95, lowerCi: wilson95 ? wilson95[0] : null,
      effectiveGames, designEffect,
      pickShare: row.weightedPickShare, pickRate,
      banCount: banVolume > 0 ? counts.rawBans : null,
      banRate: banVolume > 0 ? counts.banRate : null,
      presence: banVolume > 0 ? counts.presence : pickRate,
    }
  })
  return { rows: tierRows, roles, totalVolume }
}

/** Lane leads average over the regions by games. Older data also has experience results here. They pool every region, so any copy will do. */
function mergeQuestions(rows: MergedTierRow[], indexes: PublishedChampionsIndex[]) {
  const sources = groupBy(indexes.flatMap(index => index.tierRows), row => row.role + row.championId)
  return rows.map(row => {
    const same = sources.get(row.role + row.championId) ?? []
    const lanes = same.flatMap(({ lane14 }) => lane14 ?? [])
    const games = lanes.reduce((sum, lane) => sum + lane.games, 0)
    const mean = (field: 'gold' | 'xp') => Math.round(lanes.reduce((sum, lane) => sum + lane[field] * lane.games, 0) / games)
    const mains = same.find(source => source.mains)?.mains
    const newcomers = same.find(source => source.newcomers)?.newcomers
    return { ...row, ...(games && { lane14: { gold: mean('gold'), xp: mean('xp'), games } }), ...(mains && { mains }), ...(newcomers && { newcomers }) }
  })
}

export function mergeIndexes(indexes: PublishedChampionsIndex[], set: ChampionSet) {
  const first = indexes[0]
  const { meta } = first
  const coverage = { ...meta.coverage }
  for (const key of Object.keys(coverage) as (keyof typeof coverage)[]) {
    coverage[key] = indexes.reduce((sum, index) => sum + index.meta.coverage[key], 0)
  }
  const minGames = Math.max(...indexes.map(index => index.meta.thresholds.minRoleGames))
  const allWeighted = indexes.length > 0 && indexes.every(index => index.meta.weighting?.weighted === true)
  const someWeighted = indexes.some(index => index.meta.weighting !== undefined)

  const merged = allWeighted ? mergeRowsWeighted(indexes, minGames) : mergeRowsUnweighted(indexes, minGames)
  const { rows, roles } = merged
  const ranks = new Set(indexes.flatMap(index => Object.keys(index.rankTiers ?? {})))

  let weighting: PublishedWeighting | undefined
  if (allWeighted) {
    const volumes = indexes.map(index => {
      const vol = index.meta.weighting?.ladderGameVolume
      return typeof vol === 'number' && vol > 0 ? vol : index.meta.coverage.distinctGames
    })
    const totalVolume = volumes.reduce((sum, v) => sum + v, 0)
    const invEff = indexes.reduce((sum, index, i) => {
      const share = totalVolume > 0 ? volumes[i]! / totalVolume : 0
      const eff = index.meta.weighting?.effectiveGames ?? index.meta.coverage.distinctGames
      return sum + (eff > 0 ? (share * share) / eff : 0)
    }, 0)
    const combinedEff = invEff > 0 ? Math.min(coverage.distinctGames, 1 / invEff) : coverage.distinctGames
    const designEffect = combinedEff > 0 ? coverage.distinctGames / combinedEff : 1
    const allHavePlayers = indexes.every(index => typeof index.meta.weighting?.ladderPlayers === 'number')
    const ladderPlayers = allHavePlayers
      ? indexes.reduce((sum, index) => sum + (index.meta.weighting?.ladderPlayers ?? 0), 0)
      : undefined
    const rawPeriodGames = indexes.reduce((sum, index) => sum + (index.meta.weighting?.rawPeriodGames ?? index.meta.coverage.distinctGames), 0)
    const excludedGames = indexes.reduce((sum, index) => sum + (index.meta.weighting?.excludedGames ?? 0), 0)
    const sinceDates = indexes
      .map(index => index.meta.weighting?.allRanksSince)
      .filter((v): v is string => typeof v === 'string' && Number.isFinite(Date.parse(v)))
    const allRanksSince = sinceDates.length === indexes.length && sinceDates.length > 0
      ? sinceDates.reduce((latest, d) => Date.parse(d) > Date.parse(latest) ? d : latest)
      : undefined
    const limits = [...new Set(indexes.map(index => index.meta.weighting?.limits).filter((v): v is string => Boolean(v)))].join(' ')
    weighting = {
      weighted: true,
      method: 'Regions combined by estimated ranked ladder game volume; each region is post-stratified to its own ranked ladder.',
      estimand: first.meta.weighting!.estimand,
      designEffect: Math.round(designEffect * 100_000) / 100_000,
      effectiveGames: Math.round(combinedEff * 100_000) / 100_000,
      rawPeriodGames,
      gamesUsed: coverage.distinctGames,
      excludedGames,
      ...(allRanksSince ? { allRanksSince } : {}),
      ladderGameVolume: Math.round(totalVolume * 100) / 100,
      ...(ladderPlayers !== undefined ? { ladderPlayers } : {}),
      ...(limits ? { limits } : {}),
    }
  } else if (someWeighted) {
    weighting = {
      weighted: false,
      method: 'Unweighted: not all regions in this period carry ranked-ladder weights, so wins were summed across regions, and pick and ban rates average each region’s own rates by its games.',
      estimand: 'Unweighted regional sum over distinct sampled games.',
      designEffect: 1,
      effectiveGames: coverage.distinctGames,
    }
  }

  const mergedMeta = {
    ...meta,
    scope: { ...meta.scope, platform: 'ALL', patch: set.patches.join(', '), rankSnapshotLabel: 'All ranks' },
    source: {
      ...meta.source,
      id: 'ALL',
      samplingFrame: null,
      archiveStats: undefined,
      selectionDescription: 'Available regions',
      caveat: allWeighted
        ? 'Rates are weighted by each region’s estimated ranked ladder game volume; 95% Wilson intervals combine each region’s effective sample size (accounting for unequal rank/region weights and repeated players within regions).'
        : 'Wilson intervals treat games as independent.',
    },
    methods: {
      ...meta.methods,
      winRate: allWeighted
        ? 'Ladder-weighted win rate combined across regions by estimated ranked ladder game volume. Wilson 95% intervals use combined effective sample size accounting for unequal rank/region weights and repeated players.'
        : 'Observed wins per game. Wilson intervals treat games as independent.',
    },
    coverage: { ...coverage, heldOutGames: set.heldOutGames },
    thresholds: { ...meta.thresholds, minRoleGames: minGames },
    window: { start: set.firstStart!, end: set.lastStart! },
    patches: set.patches, heldOutGames: set.heldOutGames, validation: null,
  }
  if (weighting) mergedMeta.weighting = weighting

  return {
    version: first.version, regionalIndexes: indexes, detailBaseUrl: first.detailBaseUrl,
    champions: Object.fromEntries(indexes.flatMap(index => Object.entries(index.champions))),
    meta: mergedMeta,
    tierRows: mergeQuestions(rows, indexes),
    experience: indexes.find(index => index.experience)?.experience,
    rankTiers: Object.fromEntries([...ranks].map(rank => [rank, mergeRowsUnweighted(indexes, minGames, rank).rows])),
    roles: ROLES.map(role => {
      const observed = rows.filter(row => row.role === role)
      return {
        role, totalAppearances: roles.get(role) ?? 0, observedChampions: observed.length,
        supportedChampions: observed.filter(row => row.supported).length,
        concentration: { threshold: meta.thresholds.concentrationThreshold, poolSize: null, cumulativeShare: null },
        roleInteractions: [], laneSpread: null,
      }
    }),
  }
}
