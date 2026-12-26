import type { Role } from '../../domains/champions/types'
import { championById } from '../../domains/coach/catalog'
import { chooseRole } from '../../domains/coach/draftMoves'
import { emptyBoard } from '../../domains/coach/draftPreview'
import { draftBoardSchema, type DraftBoardState } from '../../domains/coach/types'

const KEY = 'draft.board'
const VERSION = 1

/** Tells one account from another without naming it: 65,536 values, so countless Riot IDs share each one. */
export function accountMark(riotId?: string) {
  if (!riotId) return undefined
  let mark = 0
  for (const char of riotId.toLowerCase()) mark = (mark * 31 + char.codePointAt(0)!) % 0x10000
  return mark
}

export function isEmptyBoard(board: DraftBoardState) {
  return board.bans.every(id => !id) && [...board.Blue, ...board.Red].every(row => !row.championId && !row.roleOverride && !row.riotId)
}

/**
 * The board of this tab, for a reload or the way back. Nothing about an account is kept: no Riot IDs, games or pool.
 * `account` is the mark of the account the role belongs to.
 */
export function saveBoard({ side, role, pickSlot, pickOrder, bans, Blue, Red }: DraftBoardState, account?: number) {
  const rows = (team: DraftBoardState['Blue']) => team.map(row => ({ ...row, riotId: undefined }))
  try {
    sessionStorage.setItem(KEY, JSON.stringify({ version: VERSION, account, side, role, pickSlot, pickOrder, bans, Blue: rows(Blue), Red: rows(Red) }))
  } catch {
    // Without storage the board lasts until the page is left.
  }
}

/** Undefined when nothing usable is saved, such as a board from an older version or with a champion the catalog no longer has. */
export function readBoard(): { board: DraftBoardState, account?: unknown } | undefined {
  try {
    const { version, account, ...saved } = JSON.parse(sessionStorage.getItem(KEY) ?? '{}') as { version?: unknown, account?: unknown }
    const board = version === VERSION ? draftBoardSchema.safeParse({ ...saved, pool: [] }).data : undefined
    const placed = board ? [...board.bans, ...board.Blue, ...board.Red].map(row => typeof row === 'object' ? row?.championId : row) : []
    return board && placed.every(id => !id || championById.has(id)) ? { board, account } : undefined
  } catch {
    return undefined
  }
}

/** The board to start with. A chosen role stays with a board in use, but not on an empty one or for another account. */
export function openBoard(main: Role | undefined, account: number | undefined): DraftBoardState {
  const saved = readBoard()
  const board = saved?.board ?? emptyBoard()
  return main && (isEmptyBoard(board) || saved?.account !== account)
    ? { ...board, ...chooseRole(board, board.side, board.pickSlot - 1, main) } : board
}
