import { wilsonInterval } from '../../../shared/statistics.ts'
import { ROLE_INDEX, ROLES, type ChampionMatch, type Role } from '../types.ts'

/**
 * Numeric inference core for champion-role rows and directed pair cells.
 *
 * One table of participant slots feeds every estimate, so the published analysis and the
 * validation runs (permuted outcomes, time halves, sensitivity subsets) share one code path.
 */

export const Z95 = 1.959963984540054
const MAX_CHAMPION_ID = 1_000_000
const MAX_LEVERAGE = 0.5
const ENEMY = 0
const ALLY = 1

export type Relation = 'enemy' | 'ally'
export type Evidence = 'above' | 'below' | 'unclear'

const logit = (p: number) => Math.log(p / (1 - p))
const sigmoid = (x: number) => 1 / (1 + Math.exp(-x))

/**
 * Side-neutral log-odds strength α of a marginal record: the value with
 * red · σ(α + δ) + (1 − red) · σ(α − δ) = p, where red is the record's share of red-side games and δ
 * the red-side log-odds. p is Jeffreys-smoothed, (winRate * games + 0.5)/(games + 1). δ = 0 gives logit(p).
 */
function sideNeutralStrength(record: RowCount, delta: number): number {
  const weight = record.weight ?? record.games
  const weightedWins = record.weightedWins ?? record.wins
  const weightedRed = record.weightedRedGames ?? record.redGames
  const p = ((weight > 0 ? weightedWins / weight : 0.5) * record.games + 0.5) / (record.games + 1)
  const red = weight > 0 ? weightedRed / weight : 0.5
  let alpha = logit(p) - delta * (2 * red - 1)
  for (let i = 0; i < 4; i++) {
    const up = sigmoid(alpha + delta)
    const down = sigmoid(alpha - delta)
    const slope = red * up * (1 - up) + (1 - red) * down * (1 - down)
    alpha -= (red * up + (1 - red) * down - p) / slope
  }
  return alpha
}

/** Deterministic 32-bit PRNG (mulberry32). */
export function seededRandom(seed: number): () => number {
  // A typed-array cell instead of a captured `let` keeps the call inlinable (about 4x faster).
  const state = new Uint32Array([seed >>> 0])
  return () => {
    const next = (state[0]! + 0x6D2B79F5) >>> 0
    state[0] = next
    let t = next
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function hashSeed(...parts: number[]): number {
  let h = 2166136261
  for (const part of parts) {
    h = Math.imul(h ^ (part >>> 0), 16777619)
    h = Math.imul(h ^ (Math.floor(part / 4294967296) >>> 0), 16777619)
  }
  return h >>> 0
}

// ---------------------------------------------------------------------------
// Match table

export interface MatchTable {
  games: number
  /** Distinct opaque player keys. Slots without a key are singleton clusters. */
  players: number
  /** Per slot (game * 10 + i): role index 0-4, or -1 when unknown. */
  role: Int8Array
  champion: Int32Array
  /** Per slot: 0 for team 100, 1 for team 200. */
  team: Uint8Array
  /** Per slot: player index, or -1 when the record has no player key. */
  player: Int32Array
  /** Per game: 0 when team 100 won, 1 when team 200 won. */
  winner: Uint8Array
  /** Per game: positive match weight (1 when unweighted). */
  weight: Float64Array
  /** True when at least one match has weight !== 1. */
  weighted: boolean
  startMs: Float64Array
  durationSeconds: Float64Array
}

export interface MatchTableBuilder {
  add: (match: ChampionMatch) => void
  finish: () => MatchTable
}

export function createMatchTableBuilder(): MatchTableBuilder {
  let capacity = 1024
  let games = 0
  let weighted = false
  let role = new Int8Array(capacity * 10)
  let champion = new Int32Array(capacity * 10)
  let team = new Uint8Array(capacity * 10)
  let player = new Int32Array(capacity * 10)
  let winner = new Uint8Array(capacity)
  let weight = new Float64Array(capacity)
  let startMs = new Float64Array(capacity)
  let durationSeconds = new Float64Array(capacity)
  const playerIndex = new Map<string, number>()

  function grow() {
    capacity *= 2
    const copy = <T extends Int8Array | Int32Array | Uint8Array | Float64Array>(source: T, length: number): T => {
      const next = new (source.constructor as new (n: number) => T)(length)
      next.set(source)
      return next
    }
    role = copy(role, capacity * 10)
    champion = copy(champion, capacity * 10)
    team = copy(team, capacity * 10)
    player = copy(player, capacity * 10)
    winner = copy(winner, capacity)
    weight = copy(weight, capacity)
    startMs = copy(startMs, capacity)
    durationSeconds = copy(durationSeconds, capacity)
  }

  return {
    add(match) {
      if (games === capacity) grow()
      const base = games * 10
      match.participants.forEach((p, i) => {
        if (p.championId >= MAX_CHAMPION_ID) throw new Error(`Champion ID ${p.championId} exceeds the inference key range`)
        role[base + i] = p.role === null ? -1 : ROLE_INDEX[p.role]
        champion[base + i] = p.championId
        team[base + i] = p.teamId === 100 ? 0 : 1
        if (p.playerKey === undefined) {
          player[base + i] = -1
        } else {
          let index = playerIndex.get(p.playerKey)
          if (index === undefined) {
            index = playerIndex.size
            playerIndex.set(p.playerKey, index)
          }
          player[base + i] = index
        }
      })
      winner[games] = match.winnerTeamId === 100 ? 0 : 1
      const w = match.weight ?? 1
      if (w !== 1) weighted = true
      weight[games] = w
      startMs[games] = Date.parse(match.startedAt)
      durationSeconds[games] = match.durationSeconds
      games++
    },
    finish() {
      return {
        games,
        players: playerIndex.size,
        role: role.slice(0, games * 10),
        champion: champion.slice(0, games * 10),
        team: team.slice(0, games * 10),
        player: player.slice(0, games * 10),
        winner: winner.slice(0, games),
        weight: weight.slice(0, games),
        weighted,
        startMs: startMs.slice(0, games),
        durationSeconds: durationSeconds.slice(0, games),
      }
    },
  }
}

// ---------------------------------------------------------------------------
// Counting

export interface RowCount {
  role: Role
  championId: number
  games: number
  wins: number
  /** Distinct player clusters (keyless slots count as singletons). */
  clusters: number
  /** Sums over player clusters c of n_c², n_c³, w_c², n_c·w_c (unweighted counts). */
  sumN2: number
  sumN3: number
  sumW2: number
  sumNW: number
  /** Games on the red side (team 200). */
  redGames: number
  /** Weighted sums (optional for unweighted test fixtures; always populated by countTable). */
  weight?: number
  weightedWins?: number
  weightedRedGames?: number
  /** Sum of squared match weights Σ w_g² across appearances in this row. */
  sumWeight2?: number
  /** Weighted cluster sums Σ_c u_c², Σ_c v_c², Σ_c u_c·v_c where u_c = Σ w_g, v_c = Σ w_g y_g. */
  clusterSumU2?: number
  clusterSumV2?: number
  clusterSumUV?: number
}

export interface CellCount {
  relation: Relation
  focal: number
  other: number
  games: number
  wins: number
  /** Sum over focal-player clusters of n_c² within this cell. */
  focalSumN2: number
  /** Games with the focal champion on the red side (team 200). */
  focalRedGames: number
  /** Index of the same games seen from the other champion. */
  reverse: number
  /** Weighted sums (always populated by countTable). */
  weight?: number
  weightedWins?: number
  weightedFocalRedGames?: number
  /** Sum of squared match weights Σ w_g² within this cell. */
  sumWeight2?: number
  /** Sum over focal-player clusters of u_c² = (Σ w_g)² within this cell. */
  focalSumU2?: number
}

export interface CountedTable {
  /** Included games and how many of them the red side (team 200) won. */
  games: number
  redWins: number
  /** Weighted totals across included games (equal to games / redWins / games when unweighted). */
  totalWeight: number
  redWeight: number
  sumWeight2: number
  rows: RowCount[]
  cells: CellCount[]
  /** Multiplier P used in the packed incidence keys. */
  playerSpace: number
}

export interface CountOptions {
  /** Replacement winner vector (0 = team 100 won), e.g. permuted outcomes. */
  winner?: Uint8Array
  /** Per game include flag. Omitted means every game. */
  include?: Uint8Array
}

class GrowableFloat64 {
  data = new Float64Array(1 << 16)
  length = 0
  push(value: number) {
    if (this.length === this.data.length) {
      const next = new Float64Array(this.data.length * 2)
      next.set(this.data)
      this.data = next
    }
    this.data[this.length++] = value
  }
  sorted(): Float64Array {
    return this.data.slice(0, this.length).sort()
  }
}

/**
 * Maps a (cell, player) pair to a cluster index. One JavaScript Map holds at most 2^24 (16.8 million) entries and
 * a 30-day period reached half of that in December 2026, so the pairs are spread over several maps by cell.
 */
class CellClusterIndex {
  private readonly parts = Array.from({ length: 32 }, () => new Map<number, number>())
  private readonly playerSpace: number
  constructor(playerSpace: number) {
    this.playerSpace = playerSpace
  }

  /** Returns the stored index, or stores and returns `next` for a new pair. */
  getOrAdd(cell: number, player: number, next: number): number {
    const part = this.parts[cell % this.parts.length]!
    const key = cell * this.playerSpace + player
    const index = part.get(key)
    if (index !== undefined) return index
    part.set(key, next)
    return next
  }
}

export function countTable(table: MatchTable, options: CountOptions = {}): CountedTable {
  const winner = options.winner ?? table.winner
  const include = options.include
  const weights = table.weight
  const hasWeights = table.weighted
  const playerSpace = table.players + table.games * 10
  const rowIndex = new Map<number, number>()
  const rows: RowCount[] = []
  const slotRowAll = new Int32Array(table.games * 10).fill(-1)

  let games = 0
  let redWins = 0
  let totalWeight = 0
  let redWeight = 0
  let sumWeight2 = 0

  const rowIncidence = hasWeights ? null : new GrowableFloat64()
  const rowClusterMap = hasWeights ? new Map<number, number>() : null
  const cRow: number[] = []
  const cN: number[] = []
  const cW: number[] = []
  const cU: number[] = []
  const cV: number[] = []

  for (let g = 0; g < table.games; g++) {
    if (include && !include[g]) continue
    const wg = hasWeights ? weights[g]! : 1
    const wg2 = wg * wg
    const winRed = winner[g]!
    games++
    redWins += winRed
    totalWeight += wg
    if (winRed) redWeight += wg
    sumWeight2 += wg2
    const base = g * 10
    for (let i = 0; i < 10; i++) {
      const s = base + i
      const r = table.role[s]!
      if (r < 0) continue
      const key = r * MAX_CHAMPION_ID + table.champion[s]!
      let row = rowIndex.get(key)
      if (row === undefined) {
        row = rows.length
        rowIndex.set(key, row)
        rows.push({
          role: ROLES[r]!, championId: table.champion[s]!, games: 0, wins: 0, clusters: 0,
          sumN2: 0, sumN3: 0, sumW2: 0, sumNW: 0, redGames: 0,
          weight: 0, weightedWins: 0, weightedRedGames: 0, sumWeight2: 0,
          clusterSumU2: 0, clusterSumV2: 0, clusterSumUV: 0,
        })
      }
      const won = table.team[s] === winRed ? 1 : 0
      const isRed = table.team[s]!
      const p = table.player[s]!
      const sp = p >= 0 ? p : table.players + s
      slotRowAll[s] = row
      const rw = rows[row]!
      rw.games++
      rw.wins += won
      rw.redGames += isRed
      rw.weight! += wg
      if (won) rw.weightedWins! += wg
      if (isRed) rw.weightedRedGames! += wg
      rw.sumWeight2! += wg2
      const rpKey = row * playerSpace + sp
      if (rowIncidence) {
        rowIncidence.push(rpKey * 2 + won)
      } else {
        let ci = rowClusterMap!.get(rpKey)
        if (ci === undefined) {
          ci = cRow.length
          rowClusterMap!.set(rpKey, ci)
          cRow.push(row)
          cN.push(0)
          cW.push(0)
          cU.push(0)
          cV.push(0)
        }
        cN[ci]!++
        cW[ci]! += won
        cU[ci]! += wg
        if (won) cV[ci]! += wg
      }
    }
  }

  // Player clusters per champion-role row. Track (row, player) keys with >= 2 games so singleton
  // player-row pairs skip the large cell-cluster aggregation (their cell cluster size is always 1).
  const multiRowPlayers = new Set<number>()
  if (rowIncidence) {
    const sortedRows = rowIncidence.sorted()
    for (let k = 0; k < sortedRows.length;) {
      const group = Math.floor(sortedRows[k]! / 2)
      let n = 0
      let w = 0
      while (k < sortedRows.length && Math.floor(sortedRows[k]! / 2) === group) {
        n++
        w += sortedRows[k]! % 2
        k++
      }
      if (n >= 2) multiRowPlayers.add(group)
      const row = rows[Math.floor(group / playerSpace)]!
      row.clusters++
      const n2 = n * n
      const w2 = w * w
      const nw = n * w
      row.sumN2 += n2
      row.sumN3 += n2 * n
      row.sumW2 += w2
      row.sumNW += nw
      row.clusterSumU2! += n2
      row.clusterSumV2! += w2
      row.clusterSumUV! += nw
    }
  } else {
    for (const [rpKey, ci] of rowClusterMap!) {
      const n = cN[ci]!
      if (n >= 2) multiRowPlayers.add(rpKey)
      const w = cW[ci]!
      const u = cU[ci]!
      const v = cV[ci]!
      const row = rows[cRow[ci]!]!
      row.clusters++
      row.sumN2 += n * n
      row.sumN3 += n * n * n
      row.sumW2 += w * w
      row.sumNW += n * w
      row.clusterSumU2! += u * u
      row.clusterSumV2! += v * v
      row.clusterSumUV! += u * v
    }
  }

  const cellIndex = new Map<number, number>()
  const cells: CellCount[] = []
  const cellIncidence = hasWeights ? null : new GrowableFloat64()
  const cellClusters = hasWeights ? new CellClusterIndex(playerSpace) : null
  const ccCell: number[] = []
  const ccN: number[] = []
  const ccU: number[] = []
  const slotPlayer = new Float64Array(10)
  const slotWon = new Uint8Array(10)
  const slotMulti = new Uint8Array(10)

  for (let g = 0; g < table.games; g++) {
    if (include && !include[g]) continue
    const wg = hasWeights ? weights[g]! : 1
    const wg2 = wg * wg
    const base = g * 10
    for (let i = 0; i < 10; i++) {
      const s = base + i
      const row = slotRowAll[s]!
      if (row < 0) continue
      const p = table.player[s]!
      const sp = p >= 0 ? p : table.players + s
      slotPlayer[i] = sp
      slotWon[i] = table.team[s] === winner[g] ? 1 : 0
      slotMulti[i] = multiRowPlayers.has(row * playerSpace + sp) ? 1 : 0
    }
    for (let i = 0; i < 10; i++) {
      const focal = slotRowAll[base + i]!
      if (focal < 0) continue
      const focalWon = slotWon[i]!
      const focalTeam = table.team[base + i]!
      const isMulti = slotMulti[i]! === 1
      const focalPlayer = slotPlayer[i]!
      for (let j = 0; j < 10; j++) {
        if (i === j) continue
        const other = slotRowAll[base + j]!
        if (other < 0) continue
        const relation = focalTeam === table.team[base + j] ? ALLY : ENEMY
        const key = (relation * 1_048_576 + focal) * 1_048_576 + other
        let cell = cellIndex.get(key)
        if (cell === undefined) {
          cell = cells.length
          cellIndex.set(key, cell)
          cells.push({
            relation: relation === ENEMY ? 'enemy' : 'ally', focal, other,
            games: 0, wins: 0, focalSumN2: 0, focalRedGames: 0, reverse: -1,
            weight: 0, weightedWins: 0, weightedFocalRedGames: 0, sumWeight2: 0, focalSumU2: 0,
          })
        }
        const c = cells[cell]!
        c.games++
        c.wins += focalWon
        c.focalRedGames += focalTeam
        c.weight! += wg
        if (focalWon) c.weightedWins! += wg
        if (focalTeam) c.weightedFocalRedGames! += wg
        c.sumWeight2! += wg2
        if (isMulti) {
          if (cellIncidence) {
            cellIncidence.push(cell * playerSpace + focalPlayer)
          } else {
            const ci = cellClusters!.getOrAdd(cell, focalPlayer, ccCell.length)
            if (ci === ccCell.length) {
              ccCell.push(cell)
              ccN.push(0)
              ccU.push(0)
            }
            ccN[ci]!++
            ccU[ci]! += wg
          }
        } else {
          c.focalSumN2 += 1
          c.focalSumU2! += wg2
        }
      }
    }
  }

  // Focal-player cluster sizes per directed cell for multi-game (focal, player) clusters.
  if (cellIncidence) {
    const sortedCells = cellIncidence.sorted()
    for (let k = 0; k < sortedCells.length;) {
      const group = sortedCells[k]!
      let n = 0
      while (k < sortedCells.length && sortedCells[k]! === group) {
        n++
        k++
      }
      const c = cells[Math.floor(group / playerSpace)]!
      c.focalSumN2 += n * n
      c.focalSumU2! += n * n
    }
  } else {
    for (let ci = 0; ci < ccCell.length; ci++) {
      const c = cells[ccCell[ci]!]!
      const n = ccN[ci]!
      const u = ccU[ci]!
      c.focalSumN2 += n * n
      c.focalSumU2! += u * u
    }
  }

  for (const [key, index] of cellIndex) {
    const other = key % 1_048_576
    const rest = (key - other) / 1_048_576
    const focal = rest % 1_048_576
    const relation = (rest - focal) / 1_048_576
    const reverse = cellIndex.get((relation * 1_048_576 + other) * 1_048_576 + focal)
    if (reverse === undefined) throw new Error('Directed cell without its reverse view')
    cells[index]!.reverse = reverse
  }

  return { games, redWins, totalWeight, redWeight, sumWeight2, rows, cells, playerSpace }
}

/**
 * Where every slot and every canonical slot pair of a table lands in its full count. Shuffled
 * match winners change only the wins, so `recount` reuses this layout instead of rebuilding the
 * rows, cells and player clusters on every validation run.
 */
export interface CountLayout {
  counted: CountedTable
  games: number
  weighted: boolean
  matchWeight: Float64Array
  team0SlotOffset: Int32Array
  team0SlotRow: Int32Array
  /** Multi-game cluster index (0..multiClusterRow.length-1), or -1 for singleton clusters. */
  team0SlotMulti: Int32Array
  team1SlotOffset: Int32Array
  team1SlotRow: Int32Array
  team1SlotMulti: Int32Array
  multiClusterRow: Int32Array
  multiClusterGames: Float64Array
  multiClusterWeight: Float64Array
  team0CanonOffset: Int32Array
  team0CanonCell: Int32Array
  team1CanonOffset: Int32Array
  team1CanonCell: Int32Array
  canonIndices: Int32Array
  canonReverse: Int32Array
  canonIsAlly: Uint8Array
  canonGames: Int32Array
  canonWeight: Float64Array
}

export interface RecountScratch {
  counted: CountedTable
  rowWins: Int32Array
  rowWeightedWins: Float64Array
  singletonRowWins: Int32Array
  singletonRowWeight2Wins: Float64Array
  multiClusterWins: Int32Array
  multiClusterWeightedWins: Float64Array
  cellWins: Int32Array
  cellWeightedWins: Float64Array
  sumW2: Float64Array
  sumNW: Float64Array
  clusterSumV2: Float64Array
  clusterSumUV: Float64Array
}

export interface SubsetCellLayout {
  team0Offset: Int32Array
  team0Cell: Int32Array
  team1Offset: Int32Array
  team1Cell: Int32Array
  canonIndices: Int32Array
  canonReverse: Int32Array
  canonGames: Int32Array
  canonWeight: Float64Array
  /** Every directed cell (canonical + reverse) covered by this subset. */
  allCells: Int32Array
}

export function countLayout(table: MatchTable): CountLayout {
  const counted = countTable(table)
  const rowIndex = new Map(counted.rows.map((row, index) => [ROLE_INDEX[row.role] * MAX_CHAMPION_ID + row.championId, index]))
  const cellIndex = new Map(counted.cells.map((cell, index) => [((cell.relation === 'enemy' ? ENEMY : ALLY) * 1_048_576 + cell.focal) * 1_048_576 + cell.other, index]))
  const isCanonCell = new Uint8Array(counted.cells.length)
  const canonIndicesArr: number[] = []
  const canonReverseArr: number[] = []
  const canonIsAllyArr: number[] = []
  const canonGamesArr: number[] = []
  const canonWeightArr: number[] = []
  for (let i = 0; i < counted.cells.length; i++) {
    const c = counted.cells[i]!
    if (isCanonical(counted, c)) {
      isCanonCell[i] = 1
      canonIndicesArr.push(i)
      canonReverseArr.push(c.reverse)
      canonIsAllyArr.push(c.relation === 'ally' ? 1 : 0)
      canonGamesArr.push(c.games)
      canonWeightArr.push(c.weight ?? c.games)
    }
  }

  const slotRow = new Int32Array(table.games * 10).fill(-1)
  const slotCluster = new Int32Array(table.games * 10).fill(-1)
  const clusterIndex = new Map<number, number>()
  const clusterRow: number[] = []
  const clusterGames: number[] = []
  const clusterWeight: number[] = []
  let team0Slots = 0
  let team1Slots = 0

  for (let g = 0; g < table.games; g++) {
    const wg = table.weighted ? table.weight[g]! : 1
    const base = g * 10
    for (let i = 0; i < 10; i++) {
      const s = base + i
      const r = table.role[s]!
      if (r < 0) continue
      const row = rowIndex.get(r * MAX_CHAMPION_ID + table.champion[s]!)!
      const p = table.player[s]!
      const key = row * counted.playerSpace + (p >= 0 ? p : table.players + s)
      let cluster = clusterIndex.get(key)
      if (cluster === undefined) {
        cluster = clusterRow.length
        clusterIndex.set(key, cluster)
        clusterRow.push(row)
        clusterGames.push(0)
        clusterWeight.push(0)
      }
      clusterGames[cluster]!++
      clusterWeight[cluster]! += wg
      slotRow[s] = row
      slotCluster[s] = cluster
      if (table.team[s] === 0) team0Slots++
      else team1Slots++
    }
  }

  // Separate multi-game clusters (games >= 2) from singletons so recount skips singleton cluster state.
  const clusterToMulti = new Int32Array(clusterRow.length).fill(-1)
  const multiClusterRowArr: number[] = []
  const multiClusterGamesArr: number[] = []
  const multiClusterWeightArr: number[] = []
  for (let c = 0; c < clusterRow.length; c++) {
    if (clusterGames[c]! >= 2) {
      clusterToMulti[c] = multiClusterRowArr.length
      multiClusterRowArr.push(clusterRow[c]!)
      multiClusterGamesArr.push(clusterGames[c]!)
      multiClusterWeightArr.push(clusterWeight[c]!)
    }
  }

  const team0SlotOffset = new Int32Array(table.games + 1)
  const team0SlotRow = new Int32Array(team0Slots)
  const team0SlotMulti = new Int32Array(team0Slots)
  const team1SlotOffset = new Int32Array(table.games + 1)
  const team1SlotRow = new Int32Array(team1Slots)
  const team1SlotMulti = new Int32Array(team1Slots)

  const team0CanonOffset = new Int32Array(table.games + 1)
  const team1CanonOffset = new Int32Array(table.games + 1)
  const team0CanonList: number[] = []
  const team1CanonList: number[] = []
  let t0 = 0
  let t1 = 0

  for (let g = 0; g < table.games; g++) {
    const base = g * 10
    for (let i = 0; i < 10; i++) {
      const s = base + i
      const row = slotRow[s]!
      if (row < 0) continue
      const multi = clusterToMulti[slotCluster[s]!]!
      if (table.team[s] === 0) {
        team0SlotRow[t0] = row
        team0SlotMulti[t0] = multi
        t0++
      } else {
        team1SlotRow[t1] = row
        team1SlotMulti[t1] = multi
        t1++
      }
    }
    team0SlotOffset[g + 1] = t0
    team1SlotOffset[g + 1] = t1

    for (let i = 0; i < 10; i++) {
      const focal = slotRow[base + i]!
      if (focal < 0) continue
      const focalTeam = table.team[base + i]!
      for (let j = 0; j < 10; j++) {
        if (i === j) continue
        const other = slotRow[base + j]!
        if (other < 0) continue
        const relation = focalTeam === table.team[base + j] ? ALLY : ENEMY
        const cell = cellIndex.get((relation * 1_048_576 + focal) * 1_048_576 + other)!
        if (!isCanonCell[cell]) continue
        if (focalTeam === 0) team0CanonList.push(cell)
        else team1CanonList.push(cell)
      }
    }
    team0CanonOffset[g + 1] = team0CanonList.length
    team1CanonOffset[g + 1] = team1CanonList.length
  }

  return {
    counted,
    games: table.games,
    weighted: table.weighted,
    matchWeight: table.weight,
    team0SlotOffset,
    team0SlotRow,
    team0SlotMulti,
    team1SlotOffset,
    team1SlotRow,
    team1SlotMulti,
    multiClusterRow: Int32Array.from(multiClusterRowArr),
    multiClusterGames: Float64Array.from(multiClusterGamesArr),
    multiClusterWeight: Float64Array.from(multiClusterWeightArr),
    team0CanonOffset,
    team0CanonCell: Int32Array.from(team0CanonList),
    team1CanonOffset,
    team1CanonCell: Int32Array.from(team1CanonList),
    canonIndices: Int32Array.from(canonIndicesArr),
    canonReverse: Int32Array.from(canonReverseArr),
    canonIsAlly: Uint8Array.from(canonIsAllyArr),
    canonGames: Int32Array.from(canonGamesArr),
    canonWeight: Float64Array.from(canonWeightArr),
  }
}

export function createRecountScratch(layout: CountLayout): RecountScratch {
  const { counted } = layout
  return {
    counted: {
      games: counted.games,
      redWins: counted.redWins,
      totalWeight: counted.totalWeight,
      redWeight: counted.redWeight,
      sumWeight2: counted.sumWeight2,
      rows: counted.rows.map(row => ({ ...row })),
      cells: counted.cells.map(cell => ({ ...cell })),
      playerSpace: counted.playerSpace,
    },
    rowWins: new Int32Array(counted.rows.length),
    rowWeightedWins: new Float64Array(counted.rows.length),
    singletonRowWins: new Int32Array(counted.rows.length),
    singletonRowWeight2Wins: new Float64Array(counted.rows.length),
    multiClusterWins: new Int32Array(layout.multiClusterRow.length),
    multiClusterWeightedWins: new Float64Array(layout.multiClusterRow.length),
    cellWins: new Int32Array(counted.cells.length),
    cellWeightedWins: new Float64Array(counted.cells.length),
    sumW2: new Float64Array(counted.rows.length),
    sumNW: new Float64Array(counted.rows.length),
    clusterSumV2: new Float64Array(counted.rows.length),
    clusterSumUV: new Float64Array(counted.rows.length),
  }
}

function recountRowsInto(layout: CountLayout, winner: Uint8Array, scratch: RecountScratch): { redWins: number; redWeight: number } {
  const {
    games, weighted, matchWeight, team0SlotOffset, team0SlotRow, team0SlotMulti,
    team1SlotOffset, team1SlotRow, team1SlotMulti, multiClusterRow, multiClusterGames, multiClusterWeight,
  } = layout
  const {
    rowWins, rowWeightedWins, singletonRowWins, singletonRowWeight2Wins,
    multiClusterWins, multiClusterWeightedWins, sumW2, sumNW, clusterSumV2, clusterSumUV,
  } = scratch
  rowWins.fill(0)
  singletonRowWins.fill(0)
  multiClusterWins.fill(0)
  let redWins = 0
  let redWeight = 0

  if (!weighted) {
    for (let g = 0; g < games; g++) {
      const w = winner[g]!
      redWins += w
      if (w === 0) {
        for (let p = team0SlotOffset[g]!, end = team0SlotOffset[g + 1]!; p < end; p++) {
          const row = team0SlotRow[p]!
          rowWins[row]!++
          const mc = team0SlotMulti[p]!
          if (mc >= 0) multiClusterWins[mc]!++
          else singletonRowWins[row]!++
        }
      } else {
        for (let p = team1SlotOffset[g]!, end = team1SlotOffset[g + 1]!; p < end; p++) {
          const row = team1SlotRow[p]!
          rowWins[row]!++
          const mc = team1SlotMulti[p]!
          if (mc >= 0) multiClusterWins[mc]!++
          else singletonRowWins[row]!++
        }
      }
    }
    redWeight = redWins
    for (let r = 0; r < rowWins.length; r++) {
      const sw = singletonRowWins[r]!
      rowWeightedWins[r] = rowWins[r]!
      sumW2[r] = sw
      sumNW[r] = sw
    }
    for (let c = 0; c < multiClusterRow.length; c++) {
      const w = multiClusterWins[c]!
      if (w === 0) continue
      const r = multiClusterRow[c]!
      sumW2[r]! += w * w
      sumNW[r]! += multiClusterGames[c]! * w
    }
    for (let r = 0; r < rowWins.length; r++) {
      clusterSumV2[r] = sumW2[r]!
      clusterSumUV[r] = sumNW[r]!
    }
    return { redWins, redWeight }
  }

  rowWeightedWins.fill(0)
  singletonRowWeight2Wins.fill(0)
  multiClusterWeightedWins.fill(0)
  for (let g = 0; g < games; g++) {
    const w = winner[g]!
    const wg = matchWeight[g]!
    const wg2 = wg * wg
    if (w === 0) {
      for (let p = team0SlotOffset[g]!, end = team0SlotOffset[g + 1]!; p < end; p++) {
        const row = team0SlotRow[p]!
        rowWins[row]!++
        rowWeightedWins[row]! += wg
        const mc = team0SlotMulti[p]!
        if (mc >= 0) {
          multiClusterWins[mc]!++
          multiClusterWeightedWins[mc]! += wg
        } else {
          singletonRowWins[row]!++
          singletonRowWeight2Wins[row]! += wg2
        }
      }
    } else {
      redWins++
      redWeight += wg
      for (let p = team1SlotOffset[g]!, end = team1SlotOffset[g + 1]!; p < end; p++) {
        const row = team1SlotRow[p]!
        rowWins[row]!++
        rowWeightedWins[row]! += wg
        const mc = team1SlotMulti[p]!
        if (mc >= 0) {
          multiClusterWins[mc]!++
          multiClusterWeightedWins[mc]! += wg
        } else {
          singletonRowWins[row]!++
          singletonRowWeight2Wins[row]! += wg2
        }
      }
    }
  }
  for (let r = 0; r < rowWins.length; r++) {
    const sw = singletonRowWins[r]!
    const sw2 = singletonRowWeight2Wins[r]!
    sumW2[r] = sw
    sumNW[r] = sw
    clusterSumV2[r] = sw2
    clusterSumUV[r] = sw2
  }
  for (let c = 0; c < multiClusterRow.length; c++) {
    const w = multiClusterWins[c]!
    if (w === 0) continue
    const r = multiClusterRow[c]!
    sumW2[r]! += w * w
    sumNW[r]! += multiClusterGames[c]! * w
    const v = multiClusterWeightedWins[c]!
    clusterSumV2[r]! += v * v
    clusterSumUV[r]! += multiClusterWeight[c]! * v
  }
  return { redWins, redWeight }
}

/** Mutates `scratch.counted` with the exact counts for `winner` without allocating per-cell objects. */
export function recountInto(layout: CountLayout, winner: Uint8Array, scratch: RecountScratch): CountedTable {
  const {
    games, weighted, matchWeight, team0CanonOffset, team0CanonCell, team1CanonOffset, team1CanonCell,
    canonIndices, canonReverse, canonIsAlly, canonGames, canonWeight,
  } = layout
  const { redWins, redWeight } = recountRowsInto(layout, winner, scratch)
  const { rowWins, rowWeightedWins, cellWins, cellWeightedWins, sumW2, sumNW, clusterSumV2, clusterSumUV, counted } = scratch
  cellWins.fill(0)
  if (!weighted) {
    for (let g = 0; g < games; g++) {
      if (winner[g] === 0) {
        for (let p = team0CanonOffset[g]!, end = team0CanonOffset[g + 1]!; p < end; p++) {
          cellWins[team0CanonCell[p]!]!++
        }
      } else {
        for (let p = team1CanonOffset[g]!, end = team1CanonOffset[g + 1]!; p < end; p++) {
          cellWins[team1CanonCell[p]!]!++
        }
      }
    }
  } else {
    cellWeightedWins.fill(0)
    for (let g = 0; g < games; g++) {
      const wg = matchWeight[g]!
      if (winner[g] === 0) {
        for (let p = team0CanonOffset[g]!, end = team0CanonOffset[g + 1]!; p < end; p++) {
          const c = team0CanonCell[p]!
          cellWins[c]!++
          cellWeightedWins[c]! += wg
        }
      } else {
        for (let p = team1CanonOffset[g]!, end = team1CanonOffset[g + 1]!; p < end; p++) {
          const c = team1CanonCell[p]!
          cellWins[c]!++
          cellWeightedWins[c]! += wg
        }
      }
    }
  }
  const rows = counted.rows
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r]!
    row.wins = rowWins[r]!
    row.sumW2 = sumW2[r]!
    row.sumNW = sumNW[r]!
    row.weightedWins = rowWeightedWins[r]!
    row.clusterSumV2 = clusterSumV2[r]!
    row.clusterSumUV = clusterSumUV[r]!
  }
  const cells = counted.cells
  for (let i = 0; i < canonIndices.length; i++) {
    const c = canonIndices[i]!
    const rev = canonReverse[i]!
    const cw = cellWins[c]!
    cells[c]!.wins = cw
    cells[rev]!.wins = canonIsAlly[i]! ? cw : canonGames[i]! - cw
    if (!weighted) {
      cells[c]!.weightedWins = cw
      cells[rev]!.weightedWins = cells[rev]!.wins
    } else {
      const cww = cellWeightedWins[c]!
      cells[c]!.weightedWins = cww
      cells[rev]!.weightedWins = canonIsAlly[i]! ? cww : Math.max(0, canonWeight[i]! - cww)
    }
  }
  counted.redWins = redWins
  counted.redWeight = redWeight
  return counted
}

/** Builds a compact recount index for a subset of enemy cells (used by extended spread shuffles). */
export function createSubsetCellLayout(layout: CountLayout, neededDirectedCells: ReadonlySet<number>): SubsetCellLayout {
  const canonNeeded = new Uint8Array(layout.counted.cells.length)
  const canonIndices: number[] = []
  const canonReverse: number[] = []
  const canonGames: number[] = []
  const canonWeight: number[] = []
  const allCellsSet = new Set<number>()
  for (const idx of neededDirectedCells) {
    const cell = layout.counted.cells[idx]!
    const canon = isCanonical(layout.counted, cell) ? idx : cell.reverse
    if (canonNeeded[canon]) continue
    canonNeeded[canon] = 1
    const c = layout.counted.cells[canon]!
    canonIndices.push(canon)
    canonReverse.push(c.reverse)
    canonGames.push(c.games)
    canonWeight.push(c.weight ?? c.games)
    allCellsSet.add(canon)
    allCellsSet.add(c.reverse)
  }
  const team0Offset = new Int32Array(layout.games + 1)
  const team1Offset = new Int32Array(layout.games + 1)
  const team0Cell: number[] = []
  const team1Cell: number[] = []
  for (let g = 0; g < layout.games; g++) {
    for (let p = layout.team0CanonOffset[g]!, end = layout.team0CanonOffset[g + 1]!; p < end; p++) {
      const c = layout.team0CanonCell[p]!
      if (canonNeeded[c]) team0Cell.push(c)
    }
    team0Offset[g + 1] = team0Cell.length
    for (let p = layout.team1CanonOffset[g]!, end = layout.team1CanonOffset[g + 1]!; p < end; p++) {
      const c = layout.team1CanonCell[p]!
      if (canonNeeded[c]) team1Cell.push(c)
    }
    team1Offset[g + 1] = team1Cell.length
  }
  return {
    team0Offset,
    team0Cell: Int32Array.from(team0Cell),
    team1Offset,
    team1Cell: Int32Array.from(team1Cell),
    canonIndices: Int32Array.from(canonIndices),
    canonReverse: Int32Array.from(canonReverse),
    canonGames: Int32Array.from(canonGames),
    canonWeight: Float64Array.from(canonWeight),
    allCells: Int32Array.from(allCellsSet),
  }
}

/** Recounts all rows plus only the canonical enemy cells in `subset`. */
export function recountSubsetInto(layout: CountLayout, subset: SubsetCellLayout, winner: Uint8Array, scratch: RecountScratch): CountedTable {
  const { redWins, redWeight } = recountRowsInto(layout, winner, scratch)
  const { rowWins, rowWeightedWins, cellWins, cellWeightedWins, sumW2, sumNW, clusterSumV2, clusterSumUV, counted } = scratch
  const { canonIndices, canonReverse, canonGames, canonWeight, team0Offset, team0Cell, team1Offset, team1Cell } = subset
  const { weighted, matchWeight } = layout
  for (let i = 0; i < canonIndices.length; i++) {
    const c = canonIndices[i]!
    cellWins[c] = 0
    if (weighted) cellWeightedWins[c] = 0
  }
  if (!weighted) {
    for (let g = 0; g < layout.games; g++) {
      if (winner[g] === 0) {
        for (let p = team0Offset[g]!, end = team0Offset[g + 1]!; p < end; p++) cellWins[team0Cell[p]!]!++
      } else {
        for (let p = team1Offset[g]!, end = team1Offset[g + 1]!; p < end; p++) cellWins[team1Cell[p]!]!++
      }
    }
  } else {
    for (let g = 0; g < layout.games; g++) {
      const wg = matchWeight[g]!
      if (winner[g] === 0) {
        for (let p = team0Offset[g]!, end = team0Offset[g + 1]!; p < end; p++) {
          const c = team0Cell[p]!
          cellWins[c]!++
          cellWeightedWins[c]! += wg
        }
      } else {
        for (let p = team1Offset[g]!, end = team1Offset[g + 1]!; p < end; p++) {
          const c = team1Cell[p]!
          cellWins[c]!++
          cellWeightedWins[c]! += wg
        }
      }
    }
  }
  const rows = counted.rows
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r]!
    row.wins = rowWins[r]!
    row.sumW2 = sumW2[r]!
    row.sumNW = sumNW[r]!
    row.weightedWins = rowWeightedWins[r]!
    row.clusterSumV2 = clusterSumV2[r]!
    row.clusterSumUV = clusterSumUV[r]!
  }
  const cells = counted.cells
  for (let i = 0; i < canonIndices.length; i++) {
    const c = canonIndices[i]!
    const rev = canonReverse[i]!
    const cw = cellWins[c]!
    cells[c]!.wins = cw
    cells[rev]!.wins = canonGames[i]! - cw
    if (!weighted) {
      cells[c]!.weightedWins = cw
      cells[rev]!.weightedWins = cells[rev]!.wins
    } else {
      const cww = cellWeightedWins[c]!
      cells[c]!.weightedWins = cww
      cells[rev]!.weightedWins = Math.max(0, canonWeight[i]! - cww)
    }
  }
  counted.redWins = redWins
  counted.redWeight = redWeight
  return counted
}

/** The full count of the layout's table with a replacement winner vector; equal to countTable(table, { winner }). */
export function recount(_table: MatchTable, layout: CountLayout, winner: Uint8Array): CountedTable {
  const scratch = createRecountScratch(layout)
  return recountInto(layout, winner, scratch)
}

// ---------------------------------------------------------------------------
// Repeated players

/**
 * Pooled intra-player correlation of results on the same champion-role (moment estimator).
 * For a cluster of n_c games, Var(w_c) = n_c σ²[1 + (n_c − 1)ρ]. The centred squares
 * S_r = Σ_c (w_c − n_c p̂)² around the estimated row mean have the exact expectation
 * E[S_r] = σ²_r[(n − M/n) + ρ(M − n − 2(T − M)/n + M(M − n)/n²)], with M = Σ n_c² and T = Σ n_c³.
 * The plug-in q = p̂(1 − p̂) has E[q] = σ²[1 − (n + ρ(M − n))/n²], so σ²_r = q/(that factor);
 * because that factor depends on ρ, the pooled equation is solved by fixed-point iteration.
 */
export function pooledPlayerCorrelation(rows: readonly RowCount[]): number {
  const usable = rows.flatMap(row => {
    const n = row.games
    if (n < 2 || row.sumN2 === n) return []
    const p = row.wins / n
    const q = p * (1 - p)
    if (q === 0) return []
    const m = row.sumN2
    return [{
      n,
      m,
      q,
      centred: row.sumW2 - 2 * p * row.sumNW + p * p * m,
      a: n - m / n,
      b: m - n - 2 * (row.sumN3 - m) / n + m * (m - n) / (n * n),
    }]
  })
  let rho = 0
  for (let iteration = 0; iteration < 100; iteration++) {
    let numerator = 0
    let denominator = 0
    for (const r of usable) {
      const sigma2 = r.q / (1 - (r.n + rho * (r.m - r.n)) / (r.n * r.n))
      numerator += r.centred - sigma2 * r.a
      denominator += sigma2 * r.b
    }
    const next = denominator > 0 ? Math.min(0.5, Math.max(0, numerator / denominator)) : 0
    if (Math.abs(next - rho) < 1e-12) return next
    rho = next
  }
  return rho
}

/** Kish design effect for one clustering dimension with unequal match weights: n/W² · [Σ w_g² + ρ(Σ u_c² − Σ w_g²)]. */
export function weightedKishDesignEffect(rho: number, sumU2: number, sumW2: number, totalWeight: number, games: number): number {
  if (games <= 0 || !(totalWeight > 0)) return 1
  return (games / (totalWeight * totalWeight)) * (sumW2 + rho * Math.max(0, sumU2 - sumW2))
}

/** Kish design effect for one clustering dimension: 1 + ρ(m − 1), m = Σ n_c² / n. */
export function kishDesignEffect(rho: number, sumN2: number, games: number): number {
  if (games <= 0) return 1
  return 1 + rho * Math.max(0, sumN2 / games - 1)
}

/**
 * Cluster-robust (CR1) design effect for a weighted rate: the weighted CR1 variance over the
 * unbiased independent-games variance p(1-p)/(n-1). Equal-weight singletons give exactly 1.
 */
function sandwichDesignEffect(row: Pick<RowCount, 'games' | 'wins' | 'clusters' | 'sumN2' | 'sumW2' | 'sumNW' | 'weight' | 'weightedWins' | 'clusterSumU2' | 'clusterSumV2' | 'clusterSumUV'>): number {
  const n = row.games
  const c = row.clusters
  if (n < 2 || c < 2) return 1
  const weight = row.weight ?? n
  if (!(weight > 0)) return 1
  const p = (row.weightedWins ?? row.wins) / weight
  const q = p * (1 - p)
  if (q === 0) return 1
  const sumU2 = row.clusterSumU2 ?? row.sumN2
  const sumV2 = row.clusterSumV2 ?? row.sumW2
  const sumUV = row.clusterSumUV ?? row.sumNW
  const centred = Math.max(0, sumV2 - 2 * p * sumUV + p * p * sumU2)
  const clusterVariance = (c / (c - 1)) * centred / (weight * weight)
  return clusterVariance / (q / (n - 1))
}

export interface ClusteredRate {
  games: number
  wins: number
  winRate: number | null
  /** Wilson interval at the effective sample size n / designEffect. */
  wilson95: [number, number] | null
  /** Wilson interval that treats every game as independent and unweighted. */
  naiveWilson95: [number, number] | null
  designEffect: number
  effectiveGames: number
}

export function clusteredRate(row: RowCount, rho: number): ClusteredRate {
  if (row.games === 0) {
    return { games: 0, wins: 0, winRate: null, wilson95: null, naiveWilson95: null, designEffect: 1, effectiveGames: 0 }
  }
  const weight = row.weight ?? row.games
  const sumW2 = row.sumWeight2 ?? row.games
  const sumU2 = row.clusterSumU2 ?? row.sumN2
  const p = weight > 0 ? (row.weightedWins ?? row.wins) / weight : row.wins / row.games
  const kish = row.weight !== undefined
    ? weightedKishDesignEffect(rho, sumU2, sumW2, weight, row.games)
    : kishDesignEffect(rho, row.sumN2, row.games)
  const designEffect = Math.max(1, sandwichDesignEffect(row), kish)
  const effectiveGames = row.games / designEffect
  return {
    games: row.games,
    wins: row.wins,
    winRate: p,
    wilson95: wilsonInterval(p, effectiveGames, Z95),
    naiveWilson95: wilsonInterval(p, row.games, Z95),
    designEffect,
    effectiveGames,
  }
}

// ---------------------------------------------------------------------------
// Hierarchical shrinkage of cell associations

export interface Observation {
  estimate: number
  variance: number
}

/** Upper end of the uniform prior on the prior SD τ (probability scale). */
export const PRIOR_SD_MAX = 0.1
const PRIOR_SD_STEP = 0.001
const NEGLIGIBLE_WEIGHT = 1e-9

/**
 * Posterior of the prior SD τ on a grid, under a uniform prior on [0, PRIOR_SD_MAX] and the
 * zero-mean normal-normal marginal likelihood y_i ~ N(0, v_i + τ²). Components with negligible
 * weight are dropped.
 */
export interface PriorSdPosterior extends PriorSdGrid {
  mean: number
  upper95: number
}

/** The τ grid and its posterior weights: all that shrinking a cell needs. */
export interface PriorSdGrid {
  tau: ArrayLike<number>
  weight: ArrayLike<number>
}

const PRIOR_SD_STEPS = Math.round(PRIOR_SD_MAX / PRIOR_SD_STEP)
const PRIOR_TAU2 = Float64Array.from({ length: PRIOR_SD_STEPS + 1 }, (_, j) => (j * PRIOR_SD_STEP) ** 2)

function fitPriorSdArrays(est2: Float64Array, variances: Float64Array, count: number): PriorSdPosterior {
  const logLikelihood = new Float64Array(PRIOR_SD_STEPS + 1)
  let best = -Infinity
  for (let j = 0; j <= PRIOR_SD_STEPS; j++) {
    const tau2 = PRIOR_TAU2[j]!
    let sum = 0
    for (let k = 0; k < count; k++) {
      const total = variances[k]! + tau2
      sum -= 0.5 * (Math.log(total) + est2[k]! / total)
    }
    logLikelihood[j] = sum
    if (sum > best) best = sum
  }
  let total = 0
  const raw = new Float64Array(PRIOR_SD_STEPS + 1)
  for (let j = 0; j <= PRIOR_SD_STEPS; j++) {
    const w = Math.exp(logLikelihood[j]! - best)
    raw[j] = w
    total += w
  }
  const tau: number[] = []
  const weight: number[] = []
  for (let j = 0; j <= PRIOR_SD_STEPS; j++) {
    const w = raw[j]!
    if (w / total < NEGLIGIBLE_WEIGHT) continue
    tau.push(j * PRIOR_SD_STEP)
    weight.push(w)
  }
  const kept = weight.reduce((sum, w) => sum + w, 0)
  let mean = 0
  let cumulative = 0
  let upper95 = PRIOR_SD_MAX
  for (let j = 0; j < tau.length; j++) {
    weight[j]! /= kept
    mean += weight[j]! * tau[j]!
    cumulative += weight[j]!
    if (cumulative >= 0.95 && upper95 === PRIOR_SD_MAX) upper95 = tau[j]!
  }
  return { tau: Float64Array.from(tau), weight: Float64Array.from(weight), mean, upper95 }
}

export function fitPriorSd(observations: readonly Observation[]): PriorSdPosterior {
  const count = observations.length
  const est2 = new Float64Array(count)
  const variances = new Float64Array(count)
  for (let k = 0; k < count; k++) {
    const o = observations[k]!
    est2[k] = o.estimate * o.estimate
    variances[k] = o.variance
  }
  return fitPriorSdArrays(est2, variances, count)
}

/** Standard normal CDF (Abramowitz-Stegun 26.2.17, absolute error < 7.5e-8). */
export function normalCdf(z: number): number {
  const t = 1 / (1 + 0.2316419 * Math.abs(z))
  const tail = Math.exp(-0.5 * z * z) / Math.sqrt(2 * Math.PI)
    * t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))))
  return z >= 0 ? 1 - tail : tail
}

export interface Posterior {
  mean: number
  sd: number
  /**
   * Share of the estimate that comes from the cell's own games: mean = dataWeight · y, with
   * dataWeight = Σ w_j τ_j²/(τ_j² + v). 0 means the role prior alone, 1 means no shrinkage.
   */
  dataWeight: number
  /** Central 95% interval, or null when the caller skipped it (cells below the interval threshold). */
  interval: [number, number] | null
  evidence: Evidence
}

const TAIL = 0.025

/**
 * Posterior of one cell's true association θ, integrated over the prior SD posterior: a mixture
 * of N(B·y, B·v) with B = τ²/(τ²+v); the τ = 0 component is a point mass at zero. "above" and
 * "below" mean the posterior probability of the other sign (zero included) is below 2.5%, which
 * matches the central 95% interval excluding zero.
 */
export function shrink(observation: Observation, prior: PriorSdGrid, withInterval = true, priorTau2?: Float64Array): Posterior {
  const { estimate: y, variance: v } = observation
  let mean = 0
  let dataWeight = 0
  let second = 0
  let belowZero = 0
  let aboveZero = 0
  let pointMass = 0
  const len = prior.tau.length
  for (let j = 0; j < len; j++) {
    const tau2 = priorTau2 ? priorTau2[j]! : prior.tau[j]! ** 2
    const w = prior.weight[j]!
    const factor = tau2 / (tau2 + v)
    const m = factor * y
    const s2 = factor * v
    mean += w * m
    dataWeight += w * factor
    second += w * (s2 + m * m)
    if (s2 === 0) {
      pointMass += w
    } else if (m === 0) {
      const c = normalCdf(0)
      belowZero += w * c
      aboveZero += w * c
    } else {
      const bz = normalCdf(-m / Math.sqrt(s2))
      belowZero += w * bz
      aboveZero += w * (1 - bz)
    }
  }
  const sd = Math.sqrt(Math.max(0, second - mean * mean))
  return {
    mean,
    sd,
    dataWeight,
    interval: withInterval ? mixtureInterval(observation, prior, mean, sd, belowZero, pointMass) : null,
    evidence: belowZero + pointMass < TAIL ? 'above' : aboveZero + pointMass < TAIL ? 'below' : 'unclear',
  }
}

/**
 * Central 95% interval of the normal mixture. The CDF jumps by pointMass at zero and is smooth
 * elsewhere, so Newton steps kept inside a bisection bracket converge on each side.
 */
function mixtureInterval(
  { estimate: y, variance: v }: Observation,
  prior: PriorSdGrid,
  mean: number,
  sd: number,
  belowZero: number,
  pointMass: number,
): [number, number] {
  const count = prior.tau.length
  const means = new Float64Array(count)
  const sds = new Float64Array(count)
  for (let j = 0; j < count; j++) {
    const tau2 = prior.tau[j]! ** 2
    const factor = tau2 / (tau2 + v)
    means[j] = factor * y
    sds[j] = Math.sqrt(factor * v)
  }
  const quantile = (alpha: number): number => {
    if (alpha > belowZero && alpha <= belowZero + pointMass) return 0
    let lo = alpha <= belowZero ? -1 : 0
    let hi = alpha <= belowZero ? 0 : 1
    let x = Math.min(hi, Math.max(lo, mean + (alpha < 0.5 ? -Z95 : Z95) * sd))
    for (let i = 0; i < 100; i++) {
      let cdf = x >= 0 ? pointMass : 0
      let density = 0
      for (let j = 0; j < count; j++) {
        const s = sds[j]!
        if (s === 0) continue
        const z = (x - means[j]!) / s
        cdf += prior.weight[j]! * normalCdf(z)
        density += prior.weight[j]! * Math.exp(-0.5 * z * z) / (s * Math.sqrt(2 * Math.PI))
      }
      const f = cdf - alpha
      if (Math.abs(f) < 1e-10) break
      if (f > 0) hi = x
      else lo = x
      let next = density > 0 ? x - f / density : Number.NaN
      if (!(next > lo && next < hi)) next = (lo + hi) / 2
      if (Math.abs(next - x) < 1e-10) return next
      x = next
    }
    return x
  }
  return [quantile(TAIL), quantile(1 - TAIL)]
}

export interface CellInference {
  expectedProbability: number
  association: number
  designEffect: number
  /** Sampling variance of the cell rate: e(1-e)/n times the two-way player design effect. */
  rateVariance: number
  /**
   * Share of the cell's games in the two marginal rows that set its baseline:
   * n/n_focal + n/n_other, capped at MAX_LEVERAGE.
   */
  leverage: number
  /**
   * Sampling variance of the association d = rate − baseline. The baseline is fitted on the same
   * games and co-varies with the cell rate, so this is (1 − leverage) · rateVariance.
   */
  samplingVariance: number
  posterior: Posterior
}

export interface GroupPrior {
  relation: Relation
  roleA: Role
  roleB: Role
  /** Canonical cells (one per unordered champion pair) used to fit the prior. */
  estimationCells: number
  /** Posterior mean of the prior SD τ. */
  priorSd: number
  /** One-sided 95% upper bound of τ. */
  priorSdUpper95: number
  /** Game-weighted mean raw association of the estimation cells, a check on the zero-mean prior. */
  meanAssociation: number
  /** The grid posterior of τ that shrinks this group's cells. */
  posterior: PriorSdPosterior
}

export interface InferenceOptions {
  /** Canonical cells need at least this many games to inform the prior variance. */
  priorMinGames: number
  /** Cells below this many games get no posterior interval (quantiles dominate the cost). */
  intervalMinGames: number
  /** Cells below this many games skip posterior shrinkage (validation only reads >= minCellGames). */
  shrinkMinGames?: number
  /** When false, cell variances assume independent games (sensitivity runs). */
  clusterAdjust?: boolean
  /** When false, the baseline has no map-side term (sensitivity runs). */
  sideAdjust?: boolean
}

export interface SideEffect {
  /** Share of included games the red side (team 200) won, Jeffreys-smoothed. */
  redWinShare: number
  /** Red-side log-odds δ = logit(redWinShare) used in the baseline; 0 when the side term is off. */
  logOdds: number
}

export interface TableInference {
  playerCorrelation: number
  side: SideEffect
  rows: ClusteredRate[]
  cells: CellInference[]
  groups: GroupPrior[]
}

/** One directed view per unordered champion pair: the focal side sorts first by (role, championId). */
export function isCanonical(counted: CountedTable, cell: CellCount): boolean {
  const a = counted.rows[cell.focal]!
  const b = counted.rows[cell.other]!
  const ra = ROLE_INDEX[a.role]
  const rb = ROLE_INDEX[b.role]
  return ra < rb || (ra === rb && a.championId < b.championId)
}

function groupKey(counted: CountedTable, cell: CellCount): string {
  const ra = ROLE_INDEX[counted.rows[cell.focal]!.role]
  const rb = ROLE_INDEX[counted.rows[cell.other]!.role]
  return `${cell.relation}|${Math.min(ra, rb)}|${Math.max(ra, rb)}`
}

function cellGroupIndex(counted: CountedTable, cell: CellCount): number {
  const ra = ROLE_INDEX[counted.rows[cell.focal]!.role]
  const rb = ROLE_INDEX[counted.rows[cell.other]!.role]
  const lo = ra < rb ? ra : rb
  const hi = ra < rb ? rb : ra
  return (cell.relation === 'enemy' ? 0 : 25) + lo * 5 + hi
}

function cellTwoWayDesignEffect(cell: CellCount, reverse: CellCount, rho: number, clusterAdjust: boolean): number {
  const weight = cell.weight ?? cell.games
  const sumW2 = cell.sumWeight2 ?? cell.games
  if (!(weight > 0)) return 1
  if (!clusterAdjust) {
    return Math.max(1, cell.games * sumW2 / (weight * weight))
  }
  const focalU2 = cell.focalSumU2 ?? cell.focalSumN2
  const otherU2 = reverse.focalSumU2 ?? reverse.focalSumN2
  const numerator = sumW2 + rho * Math.max(0, focalU2 - sumW2) + rho * Math.max(0, otherU2 - sumW2)
  return Math.max(1, (cell.games / (weight * weight)) * numerator)
}

export function inferTable(counted: CountedTable, options: InferenceOptions): TableInference {
  const clusterAdjust = options.clusterAdjust ?? true
  const shrinkMinGames = options.shrinkMinGames ?? 0
  const rho = clusterAdjust ? pooledPlayerCorrelation(counted.rows) : 0
  const rows = counted.rows.map(row => clusteredRate(
    clusterAdjust
      ? row
      : {
          ...row,
          clusters: row.games,
          sumN2: row.games,
          sumW2: row.wins,
          sumNW: row.wins,
          clusterSumU2: row.sumWeight2 ?? row.games,
          clusterSumV2: row.weightedWins ?? row.wins,
          clusterSumUV: row.weightedWins ?? row.wins,
        },
    rho,
  ))
  const redWinShare = ((counted.totalWeight > 0 ? counted.redWeight / counted.totalWeight : 0.5) * counted.games + 0.5) / (counted.games + 1)
  const delta = options.sideAdjust ?? true ? logit(redWinShare) : 0
  const side: SideEffect = { redWinShare, logOdds: delta }

  const rowCount = counted.rows.length
  const rowAlpha = new Float64Array(rowCount)
  for (let r = 0; r < rowCount; r++) {
    rowAlpha[r] = sideNeutralStrength(counted.rows[r]!, delta)
  }

  const cellCount = counted.cells.length
  const minNeeded = shrinkMinGames > 0 ? Math.min(options.priorMinGames, shrinkMinGames) : 0
  const expectedArr = new Float64Array(cellCount)
  const assocArr = new Float64Array(cellCount)
  const deffArr = new Float64Array(cellCount)
  const rateVarArr = new Float64Array(cellCount)
  const leverageArr = new Float64Array(cellCount)
  const sampVarArr = new Float64Array(cellCount)
  const canonicalMask = new Uint8Array(cellCount)

  const groupMembers: number[][] = Array.from({ length: 50 }, () => [])

  for (let index = 0; index < cellCount; index++) {
    const cell = counted.cells[index]!
    if (cell.games < minNeeded) continue
    const canon = isCanonical(counted, cell)
    if (!canon && cell.games < shrinkMinGames) continue
    const focalRow = counted.rows[cell.focal]!
    const otherRow = counted.rows[cell.other]!
    const cellW = cell.weight ?? cell.games
    const focalRowW = focalRow.weight ?? focalRow.games
    const otherRowW = otherRow.weight ?? otherRow.games
    const x = cell.relation === 'enemy'
      ? rowAlpha[cell.focal]! - rowAlpha[cell.other]!
      : rowAlpha[cell.focal]! + rowAlpha[cell.other]!
    const red = (cell.weightedFocalRedGames ?? cell.focalRedGames) / cellW
    const expected = red * sigmoid(x + delta) + (1 - red) * sigmoid(x - delta)
    const association = (cell.weightedWins ?? cell.wins) / cellW - expected
    const reverse = counted.cells[cell.reverse]!
    const designEffect = cellTwoWayDesignEffect(cell, reverse, rho, clusterAdjust)
    const rateVariance = expected * (1 - expected) / cell.games * designEffect
    const leverage = Math.min(MAX_LEVERAGE, cellW / focalRowW + cellW / otherRowW)
    const samplingVariance = rateVariance * (1 - leverage)

    expectedArr[index] = expected
    assocArr[index] = association
    deffArr[index] = designEffect
    rateVarArr[index] = rateVariance
    leverageArr[index] = leverage
    sampVarArr[index] = samplingVariance

    if (canon) {
      canonicalMask[index] = 1
      if (cell.games >= options.priorMinGames && leverage < MAX_LEVERAGE) {
        groupMembers[cellGroupIndex(counted, cell)]!.push(index)
      }
    }
  }

  const priorByGroup = new Array<PriorSdPosterior | undefined>(50)
  const priorTau2ByGroup = new Array<Float64Array | undefined>(50)
  const groups: GroupPrior[] = []
  for (const relation of ['enemy', 'ally'] as const) {
    const relOffset = relation === 'enemy' ? 0 : 25
    for (let a = 0; a < 5; a++) {
      for (let b = a; b < 5; b++) {
        if (relation === 'ally' && a === b) continue
        const gIdx = relOffset + a * 5 + b
        const members = groupMembers[gIdx]!
        const mLen = members.length
        const est2 = new Float64Array(mLen)
        const vars = new Float64Array(mLen)
        let weight = 0
        let weightedAssoc = 0
        for (let k = 0; k < mLen; k++) {
          const i = members[k]!
          const e = assocArr[i]!
          est2[k] = e * e
          vars[k] = sampVarArr[i]!
          const g = counted.cells[i]!.weight ?? counted.cells[i]!.games
          weight += g
          weightedAssoc += e * g
        }
        const prior = fitPriorSdArrays(est2, vars, mLen)
        priorByGroup[gIdx] = prior
        priorTau2ByGroup[gIdx] = Float64Array.from(prior.tau, t => t * t)
        groups.push({
          relation,
          roleA: ROLES[a]!,
          roleB: ROLES[b]!,
          estimationCells: mLen,
          priorSd: prior.mean,
          priorSdUpper95: prior.upper95,
          meanAssociation: weight ? weightedAssoc / weight : 0,
          posterior: prior,
        })
      }
    }
  }

  const cells: CellInference[] = new Array(cellCount)
  for (let index = 0; index < cellCount; index++) {
    if (!canonicalMask[index]) continue
    const cell = counted.cells[index]!
    if (cell.games < shrinkMinGames) continue
    const rev = cell.reverse
    const gIdx = cellGroupIndex(counted, cell)
    const prior = priorByGroup[gIdx]
    if (!prior) throw new Error(`No prior for role group ${groupKey(counted, cell)}: clear duplicate team roles before inference`)
    const posterior = shrink(
      { estimate: assocArr[index]!, variance: sampVarArr[index]! },
      prior,
      cell.games >= options.intervalMinGames,
      priorTau2ByGroup[gIdx],
    )
    cells[index] = {
      expectedProbability: expectedArr[index]!,
      association: assocArr[index]!,
      designEffect: deffArr[index]!,
      rateVariance: rateVarArr[index]!,
      leverage: leverageArr[index]!,
      samplingVariance: sampVarArr[index]!,
      posterior,
    }
    const mirrored: Posterior = cell.relation === 'ally'
      ? posterior
      : {
          // 0 - x keeps +0 (JSON cannot represent -0).
          mean: 0 - posterior.mean,
          sd: posterior.sd,
          dataWeight: posterior.dataWeight,
          interval: posterior.interval && [0 - posterior.interval[1], 0 - posterior.interval[0]],
          evidence: posterior.evidence === 'above' ? 'below' : posterior.evidence === 'below' ? 'above' : 'unclear',
        }
    cells[rev] = {
      expectedProbability: expectedArr[rev]!,
      association: assocArr[rev]!,
      designEffect: deffArr[rev]!,
      rateVariance: rateVarArr[rev]!,
      leverage: leverageArr[rev]!,
      samplingVariance: sampVarArr[rev]!,
      posterior: mirrored,
    }
  }

  return { playerCorrelation: rho, side, rows, cells, groups }
}

/**
 * Computes only association and rateVariance for the requested subset of directed cells.
 * Used by extended spread-signal shuffles, which never read group priors or shrunk posteriors.
 */
export function inferSpreadCellsInto(
  counted: CountedTable,
  subsetCells: Int32Array,
  assocOut: Float64Array,
  rateVarOut: Float64Array,
): void {
  const rho = pooledPlayerCorrelation(counted.rows)
  const redWinShare = ((counted.totalWeight > 0 ? counted.redWeight / counted.totalWeight : 0.5) * counted.games + 0.5) / (counted.games + 1)
  const delta = logit(redWinShare)
  const rowCount = counted.rows.length
  const rowAlpha = new Float64Array(rowCount)
  for (let r = 0; r < rowCount; r++) {
    rowAlpha[r] = sideNeutralStrength(counted.rows[r]!, delta)
  }
  const cells = counted.cells
  for (let k = 0; k < subsetCells.length; k++) {
    const index = subsetCells[k]!
    const cell = cells[index]!
    const cellW = cell.weight ?? cell.games
    const x = cell.relation === 'enemy'
      ? rowAlpha[cell.focal]! - rowAlpha[cell.other]!
      : rowAlpha[cell.focal]! + rowAlpha[cell.other]!
    const red = (cell.weightedFocalRedGames ?? cell.focalRedGames) / cellW
    const expected = red * sigmoid(x + delta) + (1 - red) * sigmoid(x - delta)
    const reverse = cells[cell.reverse]!
    const designEffect = cellTwoWayDesignEffect(cell, reverse, rho, true)
    assocOut[index] = (cell.weightedWins ?? cell.wins) / cellW - expected
    rateVarOut[index] = expected * (1 - expected) / cell.games * designEffect
  }
}
