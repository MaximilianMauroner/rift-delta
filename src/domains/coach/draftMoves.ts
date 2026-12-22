import { ROLES, type Role } from '../champions/types.ts'
import { championById, flexFor } from './catalog.ts'
import { laneShare } from './laneShares.ts'
import type { DraftBoardState, DraftPick, Side } from './types.ts'

/** A place on the board that holds a champion. */
export type Spot = { kind: 'ban', index: number } | { kind: 'pick', side: Side, index: number }
type Patch = Partial<DraftBoardState>

function permutations<T>(values: readonly T[]): T[][] {
  return values.length < 2 ? [[...values]]
    : values.flatMap((value, i) => permutations(values.filter((_, j) => j !== i)).map(rest => [value, ...rest]))
}
// In role order, so an empty team reads Top, Jungle, Mid, Bot, Support.
const lineups = permutations(ROLES)

const isOwn = (board: DraftBoardState, side: Side, index: number) => side === board.side && index === board.pickSlot - 1

/**
 * One role for every slot of a team. `set` marks the roles someone chose. The
 * rest are the likeliest fit for the champions on the board. They fill the
 * board but stay out of `roleOverride`, because the model treats an override as
 * certain and would stop weighing the other roles a champion can play.
 */
export function teamRoles(board: DraftBoardState, side: Side): { role: Role, set: boolean }[] {
  const pins = board[side].map((row, i) => isOwn(board, side, i) ? board.role : row.roleOverride)
  let best = lineups[0], bestScore = -Infinity
  for (const lineup of lineups) {
    if (pins.some((pin, i) => pin && pin !== lineup[i])) continue
    const score = board[side].reduce((sum, { championId }, i) => championId
      ? sum + Math.log((laneShare(championId, lineup[i]) ?? 0) + 0.01) : sum, 0)
    if (score > bestScore + 1e-9) { best = lineup; bestScore = score }
  }
  return best.map((role, i) => ({ role, set: !!pins[i] }))
}

/** Sets roles on a team. The user's own role lives on the board, not on the row. */
function pinRoles(board: DraftBoardState, side: Side, roles: [index: number, role: Role][]): Patch {
  const rows = board[side].slice()
  const patch: Patch = { [side]: rows }
  for (const [index, role] of roles) {
    if (isOwn(board, side, index)) patch.role = role
    else rows[index] = { ...rows[index], roleOverride: role }
  }
  return patch
}

export function swapRoles(board: DraftBoardState, side: Side, a: number, b: number): Patch {
  const roles = teamRoles(board, side)
  return pinRoles(board, side, [[a, roles[b].role], [b, roles[a].role]])
}

/** Gives one slot a role. A teammate who was set to that role takes the old one, so no role is set twice. */
export function chooseRole(board: DraftBoardState, side: Side, index: number, role: Role | undefined): Patch {
  if (!role) return { [side]: board[side].with(index, { ...board[side][index], roleOverride: undefined }) }
  const roles = teamRoles(board, side)
  const holder = roles.findIndex(entry => entry.role === role)
  return pinRoles(board, side, holder !== index && roles[holder].set
    ? [[index, role], [holder, roles[index].role]] : [[index, role]])
}

/**
 * Two players trade pick turns and take their champion, set role and Riot ID
 * along. A guessed role is not carried as set, because it follows the champion.
 * Two empty teammates have nothing but their roles to trade, so that sets them.
 */
export function swapTurns(board: DraftBoardState, side: Side, a: number, b: number): Patch {
  const roles = teamRoles(board, side)
  const rolesOnly = [a, b].every(index => !isOwn(board, side, index) && !board[side][index].championId)
  const moved = (index: number): DraftPick => ({
    ...board[side][index],
    roleOverride: isOwn(board, side, index) ? undefined : rolesOnly ? roles[index].role : board[side][index].roleOverride,
  })
  return {
    [side]: board[side].with(a, moved(b)).with(b, moved(a)),
    ...(isOwn(board, side, a) ? { pickSlot: b + 1 } : isOwn(board, side, b) ? { pickSlot: a + 1 } : {}),
  }
}

type Held = Pick<DraftPick, 'championId' | 'hover' | 'flex'>
function held(board: DraftBoardState, spot: Spot): Held {
  if (spot.kind === 'pick') {
    const { championId, hover, flex } = board[spot.side][spot.index]
    return { championId, hover, flex }
  }
  const champion = championById.get(board.bans[spot.index] ?? 0)
  return { championId: champion?.id ?? null, hover: false, flex: champion ? flexFor(champion) : [] }
}

/** Two spots trade champions. A set role stays with its slot, and a guessed role follows the champion. */
export function swapChampions(board: DraftBoardState, from: Spot, to: Spot): Patch {
  const next = { ...board }
  for (const [spot, content] of [[from, held(board, to)], [to, held(board, from)]] as const) {
    if (spot.kind === 'ban') next.bans = next.bans.with(spot.index, content.championId)
    else next[spot.side] = next[spot.side].with(spot.index, { ...next[spot.side][spot.index], ...content })
  }
  return { bans: next.bans, Blue: next.Blue, Red: next.Red }
}

/** Moves the user to the other team. The slot they leave goes back to a guessed role, and nobody they join is set to theirs. */
export function switchSide(board: DraftBoardState, side: Side): Patch {
  if (side === board.side) return {}
  const own = board.pickSlot - 1
  return {
    side,
    [board.side]: board[board.side].with(own, { ...board[board.side][own], roleOverride: undefined }),
    [side]: board[side].map((row, i) => i === own || row.roleOverride === board.role ? { ...row, roleOverride: undefined } : row),
  }
}

export function findChampion(board: DraftBoardState, id: number): Spot | undefined {
  const ban = board.bans.indexOf(id)
  if (ban >= 0) return { kind: 'ban', index: ban }
  for (const side of ['Blue', 'Red'] as const) {
    const index = board[side].findIndex(row => row.championId === id)
    if (index >= 0) return { kind: 'pick', side, index }
  }
  return undefined
}
