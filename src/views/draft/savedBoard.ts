import { championById } from '../../domains/coach/catalog'
import { draftBoardSchema, type DraftBoardState } from '../../domains/coach/types'

const KEY = 'draft.board'
const VERSION = 1

/** The board of this tab, for a reload or the way back. Nothing about an account is kept: no Riot IDs, games or pool. */
export function saveBoard({ side, role, pickSlot, pickOrder, bans, Blue, Red }: DraftBoardState) {
  const rows = (team: DraftBoardState['Blue']) => team.map(row => ({ ...row, riotId: undefined }))
  try {
    sessionStorage.setItem(KEY, JSON.stringify({ version: VERSION, side, role, pickSlot, pickOrder, bans, Blue: rows(Blue), Red: rows(Red) }))
  } catch {
    // Without storage the board lasts until the page is left.
  }
}

/** Undefined when nothing usable is saved, such as a board from an older version or with a champion the catalog no longer has. */
export function readBoard(): DraftBoardState | undefined {
  try {
    const { version, ...saved } = JSON.parse(sessionStorage.getItem(KEY) ?? '{}') as { version?: unknown }
    const board = version === VERSION ? draftBoardSchema.safeParse({ ...saved, pool: [] }).data : undefined
    const placed = board ? [...board.bans, ...board.Blue, ...board.Red].map(row => typeof row === 'object' ? row?.championId : row) : []
    return placed.every(id => !id || championById.has(id)) ? board : undefined
  } catch {
    return undefined
  }
}
