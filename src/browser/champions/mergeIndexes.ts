import { groupBy } from '../../shared/groupBy'
import type { PublishedChampionsIndex, PublishedTierRow } from '../../domains/champions/published'
import { ROLES, type Role } from '../../domains/champions/types'
import { wilsonRate } from '../../domains/rankings/field-statistics'
import type { ChampionSet } from './windows'

type CountedRow = PublishedTierRow & { roleAppearances?: number; pickCount?: number; banCount?: number | null }
type RowCounts = Pick<PublishedTierRow, 'role' | 'championId' | 'distinctGames' | 'wins'> & { pickCount: number }

function mergeRows(indexes: PublishedChampionsIndex[], minGames: number, rank?: string) {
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
    // Pick rate and bans are champion-wide and repeated on each observed role.
    for (const [id, row] of new Map(sample.map(row => [row.championId, row]))) {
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

  const tierRows = [...rows.values()].map(row => {
    const counts = presence.get(row.championId)!
    const { value, interval } = wilsonRate(row.wins, row.distinctGames)
    const wilson95: PublishedTierRow['wilson95'] = interval && [interval.low, interval.high]
    const roleAppearances = roles.get(row.role)!
    const pickRate = counts.picks / games
    return {
      ...row, winRate: value, wilson95, naiveWilson95: wilson95, lowerCi: interval?.low ?? null,
      effectiveGames: row.distinctGames, designEffect: 1, supported: row.distinctGames >= minGames,
      roleAppearances, pickShare: roleAppearances ? row.pickCount / roleAppearances : 0, pickRate,
      banCount: withBans ? counts.bans : null, banRate: withBans ? counts.bans / withBans : null,
      presence: withBans ? counts.present / withBans : pickRate,
      // Regional fits and damage shares lack the observations needed for a pooled estimate.
      versusHalf: null,
      blindPick: {
        estimand: 'lane-matchup-spread', weighting: 'faced', status: 'unresolved', spread: null, spread95: null,
        metaSpread: null, metaSpread95: null, dataWeight: null, opponents: 0, includedGames: 0, coverage: 0,
        unresolvedReason: 'Choose a region for matchup estimates.',
      },
      damage: { observedDamageGames: 0, missingDamageGames: row.distinctGames, physicalShare: null,
        magicShare: null, trueShare: null, perGameMean: null },
    } satisfies PublishedTierRow & { lowerCi: number | null; roleAppearances: number; pickCount: number; banCount: number | null }
  })
  return { rows: tierRows, roles }
}

export function mergeIndexes(indexes: PublishedChampionsIndex[], set: ChampionSet) {
  const first = indexes[0]
  const { meta } = first
  const coverage = { ...meta.coverage }
  for (const key of Object.keys(coverage) as (keyof typeof coverage)[]) {
    coverage[key] = indexes.reduce((sum, index) => sum + index.meta.coverage[key], 0)
  }
  const minGames = Math.max(...indexes.map(index => index.meta.thresholds.minRoleGames))
  const { rows, roles } = mergeRows(indexes, minGames)
  const ranks = new Set(indexes.flatMap(index => Object.keys(index.rankTiers ?? {})))
  return {
    version: first.version, regionalIndexes: indexes, detailBaseUrl: first.detailBaseUrl,
    champions: Object.fromEntries(indexes.flatMap(index => Object.entries(index.champions))),
    meta: {
      ...meta,
      scope: { ...meta.scope, platform: 'ALL', patch: set.patches.join(', '), rankSnapshotLabel: 'All ranks' },
      source: { ...meta.source, id: 'ALL', samplingFrame: null, archiveStats: undefined,
        selectionDescription: 'Available regions', caveat: 'Wilson intervals treat games as independent.' },
      methods: { ...meta.methods, winRate: 'Observed wins per game. Wilson intervals treat games as independent.' },
      coverage: { ...coverage, heldOutGames: set.heldOutGames },
      thresholds: { ...meta.thresholds, minRoleGames: minGames },
      window: { start: set.firstStart!, end: set.lastStart! },
      patches: set.patches, heldOutGames: set.heldOutGames, validation: null,
    },
    tierRows: rows,
    rankTiers: Object.fromEntries([...ranks].map(rank => [rank, mergeRows(indexes, minGames, rank).rows])),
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
