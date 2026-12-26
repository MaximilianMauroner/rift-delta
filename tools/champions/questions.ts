/**
 * Estimates behind the Lane bullies and First-time or main? lists. Lane leads are measured per
 * platform and period. Experience needs players seen many times, so it pools every platform over
 * the last EXPERIENCE_DAYS and reads the same whatever the visitor selects.
 */
import { readFile, rename, writeFile } from 'node:fs/promises'
import type { PublishedChampionsIndex, PublishedTierRow } from '../../src/domains/champions/published.ts'
import { ROLE_INDEX, ROLES, type ChampionMatch, type Role } from '../../src/domains/champions/types.ts'
import type { StoredGame } from './games.ts'

export type QuestionResults = Pick<PublishedTierRow, 'lane14' | 'newcomers' | 'mains'>
/** Results by `ROLE:championId`. */
export type Questions = Record<string, QuestionResults>

export const MAIN_GAMES = 20
/** A player's first game on a champion counts only after this many earlier games by them are in the store. */
export const NEWCOMER_HISTORY = 20
export const EXPERIENCE_DAYS = 60
const MIN_GAMES = 50
/** Players after discounting uneven weights and repeats (Kish). Below this a few people decide the average and its variance is unreliable. */
const MIN_EFFECTIVE_PLAYERS = 15

interface Slot { player: number; champion: number; role: number; team: number; won: number; gold: number; xp: number; prior: number; seen: number }
interface PlayedGame { id: string; start: number; slots: Slot[] }

/** Every game of one platform in time order, with what each player had played before it. */
export class PlayerHistory {
  private readonly players = new Map<string, number>()
  readonly games: PlayedGame[] = []

  add(id: string, start: number, match: ChampionMatch, at14: StoredGame['at14']) {
    this.games.push({ id, start, slots: match.participants.map(p => {
      let player = -1
      if (p.playerKey) {
        player = this.players.get(p.playerKey) ?? this.players.size
        this.players.set(p.playerKey, player)
      }
      const [gold, xp] = at14?.[p.participantId] ?? [NaN, NaN]
      return { player, champion: p.championId, role: p.role ? ROLE_INDEX[p.role] : -1, team: p.teamId, won: Number(p.won), gold, xp, prior: 0, seen: 0 }
    }) })
  }

  /** Counts earlier games. Call once after the last `add`. */
  finish() {
    this.games.sort((a, b) => a.start - b.start || (a.id < b.id ? -1 : 1))
    const seen = new Map<number, number>()
    const onChampion = new Map<number, number>()
    for (const { slots } of this.games) {
      for (const slot of slots) {
        if (slot.player < 0) continue
        const pair = slot.player * 100_000 + slot.champion
        slot.seen = seen.get(slot.player) ?? 0
        slot.prior = onChampion.get(pair) ?? 0
        seen.set(slot.player, slot.seen + 1)
        onChampion.set(pair, slot.prior + 1)
      }
    }
    return this
  }
}

/** Weighted sums per champion and role, split by player so repeated players widen the uncertainty. */
class Cells {
  private readonly cells = new Map<string, { games: number; players: Map<number, number[]> }>()

  add(key: string, player: number, weight: number, values: number[]) {
    let cell = this.cells.get(key)
    if (!cell) this.cells.set(key, cell = { games: 0, players: new Map() })
    cell.games++
    const sums = cell.players.get(player)
    if (!sums) cell.players.set(player, [weight, ...values.map(v => v * weight)])
    else {
      sums[0]! += weight
      values.forEach((v, i) => { sums[i + 1]! += v * weight })
    }
  }

  /** Means with the player-clustered variance of the sum of `values`. */
  *means(role: Role) {
    for (const [key, { games, players }] of this.cells) {
      if (!key.startsWith(role) || games < MIN_GAMES) continue
      const totals: number[] = []
      for (const sums of players.values()) sums.forEach((v, i) => { totals[i] = (totals[i] ?? 0) + v })
      const [weight, ...sums] = totals as [number, ...number[]]
      if (weight ** 2 / [...players.values()].reduce((total, [w]) => total + w! ** 2, 0) < MIN_EFFECTIVE_PLAYERS) continue
      const means = sums.map(sum => sum / weight)
      const mean = means.reduce((a, b) => a + b, 0)
      let squares = 0
      for (const [w, ...own] of players.values()) squares += (own.reduce((a, b) => a + b, 0) - mean * w!) ** 2
      const variance = squares / weight ** 2 * players.size / (players.size - 1)
      if (variance > 0) yield { key, games, players: players.size, means, mean, variance }
    }
  }
}

/** Upper tail of chi-square by the Wilson-Hilferty cube-root approximation, as a normal score. */
const chiSquareScore = (q: number, df: number) => (Math.cbrt(q / df) - (1 - 2 / (9 * df))) / Math.sqrt(2 / (9 * df))

/**
 * Random-effects shrinkage (DerSimonian-Laird). Returns null when the champions differ no more than
 * sampling noise would make them (heterogeneity test at 1%), so noise never becomes a ranking.
 */
export function shrinkage(cells: { mean: number; variance: number }[], fixedCenter?: number) {
  if (cells.length < 5) return null
  const w = cells.map(c => 1 / c.variance)
  const total = w.reduce((a, b) => a + b, 0)
  const pooled = fixedCenter ?? cells.reduce((sum, c, i) => sum + w[i]! * c.mean, 0) / total
  const q = cells.reduce((sum, c, i) => sum + w[i]! * (c.mean - pooled) ** 2, 0)
  const df = fixedCenter === undefined ? cells.length - 1 : cells.length
  if (chiSquareScore(q, df) < 2.326) return null
  const scale = fixedCenter === undefined ? total - w.reduce((a, b) => a + b * b, 0) / total : total
  const tau2 = (q - df) / scale
  const random = cells.map(c => 1 / (c.variance + tau2))
  const center = fixedCenter ?? cells.reduce((sum, c, i) => sum + random[i]! * c.mean, 0) / random.reduce((a, b) => a + b, 0)
  return { center, tau2, keep: (variance: number) => tau2 / (tau2 + variance) }
}

const round = (value: number, digits: number) => Number(value.toFixed(digits))

/** Average gold and XP lead at 14 minutes in the games that `weights` or `selected` names. */
export function measureLane(history: PlayerHistory, selected: ReadonlySet<string>, weights?: ReadonlyMap<string, number> | null): Questions {
  const lane = new Cells()
  for (const { id, slots } of history.games) {
    const weight = weights ? weights.get(id) : 1
    if (!selected.has(id) || weight === undefined) continue
    const at = (team: number, role: number) => slots.find(s => s.team === team && s.role === role)
    for (const slot of slots) {
      if (slot.role < 0 || slot.player < 0) continue
      const role = ROLES[slot.role]!
      // Bot and support share a lane, so a support is measured by what the pair gained on the other pair.
      const roles = role === 'UTILITY' ? [ROLE_INDEX.BOTTOM, ROLE_INDEX.UTILITY] : [slot.role]
      const lead = (field: 'gold' | 'xp') => roles.reduce((sum, r) => sum + (at(slot.team, r)?.[field] ?? NaN) - (at(300 - slot.team, r)?.[field] ?? NaN), 0)
      const gold = lead('gold'), xp = lead('xp')
      if (Number.isFinite(gold + xp)) lane.add(`${role}:${slot.champion}`, slot.player, weight, [gold, xp])
    }
  }
  const results: Questions = {}
  for (const role of ROLES) {
    // Leads cancel out between the two sides, so the average champion sits at zero.
    const leads = [...lane.means(role)]
    const fit = shrinkage(leads, 0)
    if (fit) for (const { key, games, means, variance } of leads) {
      const keep = fit.keep(variance)
      results[key] = { lane14: { gold: Math.round(means[0]! * keep), xp: Math.round(means[1]! * keep), games } }
    }
  }
  return results
}

/**
 * Win rates of players new to a champion and of its mains. Add every platform, then call `results`.
 * Games count equally. Ladder weights would shrink the Master+ histories that hold most of these
 * players until a few people decided each champion's rate.
 */
export class Experience {
  private readonly mains = new Cells()
  private readonly newcomers = new Cells()
  private platforms = 0

  add(history: PlayerHistory, from: number) {
    const offset = this.platforms++ * 1e8
    for (const { start, slots } of history.games) {
      if (start < from) continue
      for (const slot of slots) {
        if (slot.role < 0 || slot.player < 0) continue
        const cells = slot.prior >= MAIN_GAMES ? this.mains
          : slot.prior === 0 && slot.seen >= NEWCOMER_HISTORY ? this.newcomers : null
        cells?.add(`${ROLES[slot.role]!}:${slot.champion}`, offset + slot.player, 1, [slot.won])
      }
    }
  }

  results(): Questions {
    const results: Questions = {}
    const put = (key: string, value: QuestionResults) => { results[key] = { ...results[key], ...value } }
    for (const role of ROLES) {
      for (const [name, cells] of [['mains', this.mains], ['newcomers', this.newcomers]] as const) {
        const rates = [...cells.means(role)]
        const fit = shrinkage(rates)
        if (fit) for (const { key, games, players, mean, variance } of rates) {
          put(key, { [name]: { winRate: round(fit.center + (mean - fit.center) * fit.keep(variance), 5), games, players } })
        }
      }
    }
    return results
  }
}

/**
 * Writes the results into a finished period's index. Lane leads join their tier row. Experience stays a
 * separate list, because its tiers compare champions that this region and period may not have. The file may be a hard link into the set cache, so it is replaced, not edited.
 */
export async function addQuestions(indexPath: string, lanes: Questions, experience: Questions) {
  const index = JSON.parse(await readFile(indexPath, 'utf8')) as PublishedChampionsIndex
  for (const row of index.tierRows) Object.assign(row, lanes[`${row.role}:${row.championId}`])
  index.experience = Object.entries(experience).map(([key, result]) => {
    const [role, championId] = key.split(':') as [Role, string]
    return { role, championId: Number(championId), ...result }
  })
  const temporary = `${indexPath}.tmp-${process.pid}`
  await writeFile(temporary, `${JSON.stringify(index)}\n`)
  await rename(temporary, indexPath)
}
