import assert from 'node:assert/strict'
import test from 'node:test'
import { ROLES } from '../src/domains/champions/types'
import { championById, flexFor } from '../src/domains/coach/catalog'
import { toServerDraftRequest } from '../src/domains/coach/client'
import { chooseRole, findChampion, swapChampions, swapRoles, swapTurns, switchSide, teamRoles } from '../src/domains/coach/draftMoves'
import { emptyBoard } from '../src/domains/coach/draftPreview'
import { draftBoardSchema, sides, type DraftBoardState, type DraftPick, type Side } from '../src/domains/coach/types'

const AHRI = 103, VAYNE = 67, VI = 254, DARIUS = 122
const pick = (championId: number, hover = false): DraftPick => ({ championId, hover, flex: flexFor(championById.get(championId)!) })
const shown = (board: DraftBoardState, side: Side) => teamRoles(board, side).map(entry => entry.role)

/** Every move must leave a board the client accepts and a role lineup the server does not call conflicting. */
function after(board: DraftBoardState, patch: Partial<DraftBoardState>) {
  const next = { ...board, ...patch }
  draftBoardSchema.parse(next)
  for (const side of sides) {
    assert.deepEqual(shown(next, side).toSorted(), ROLES.toSorted())
    const pins = next[side].map((row, i) => side === next.side && i === next.pickSlot - 1 ? next.role : row.roleOverride).filter(Boolean)
    assert.equal(new Set(pins).size, pins.length)
  }
  return next
}

test('every slot starts with a role, and only the user role reaches the model as set', () => {
  const board = emptyBoard()
  assert.deepEqual(shown(board, 'Blue'), ['MIDDLE', 'TOP', 'JUNGLE', 'BOTTOM', 'UTILITY'])
  assert.deepEqual(shown(board, 'Red'), [...ROLES])
  assert.deepEqual(teamRoles(board, 'Blue').map(entry => entry.set), [true, false, false, false, false])
  const request = toServerDraftRequest(board)
  assert.ok([...request.blue, ...request.red].every(row => row.roleOverride === null))
})

test('likely roles follow the champions and never override a set role', () => {
  const board = emptyBoard()
  board.Red[0] = pick(AHRI)
  board.Red[1] = pick(VI)
  assert.deepEqual(shown(board, 'Red'), ['MIDDLE', 'JUNGLE', 'TOP', 'BOTTOM', 'UTILITY'])
  const set = after(board, chooseRole(board, 'Red', 0, 'TOP'))
  assert.deepEqual(teamRoles(set, 'Red')[0], { role: 'TOP', set: true })
  assert.deepEqual(shown(after(set, chooseRole(set, 'Red', 0, undefined)), 'Red'), shown(board, 'Red'))
})

test('a role swap trades exactly two roles, including the user role', () => {
  const board = emptyBoard()
  const red = after(board, swapRoles(board, 'Red', 0, 4))
  assert.deepEqual(shown(red, 'Red'), ['UTILITY', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'TOP'])
  const own = after(board, swapRoles(board, 'Blue', 0, 3))
  assert.equal(own.role, 'BOTTOM')
  assert.deepEqual(shown(own, 'Blue'), ['BOTTOM', 'TOP', 'JUNGLE', 'MIDDLE', 'UTILITY'])
  // Taking a teammate's set role hands them the old one.
  const back = after(own, chooseRole(own, 'Blue', 0, 'MIDDLE'))
  assert.deepEqual([back.role, back.Blue[3].roleOverride], ['MIDDLE', 'BOTTOM'])
})

test('a turn swap carries champion, role, Riot ID and the user slot', () => {
  const board = emptyBoard()
  board.Blue[0] = pick(AHRI, true)
  board.Blue[2] = { ...pick(VI), riotId: 'Player#EUW' }
  const next = after(board, swapTurns(board, 'Blue', 0, 2))
  assert.equal(next.pickSlot, 3)
  assert.equal(next.role, 'MIDDLE')
  assert.deepEqual([next.Blue[2].championId, next.Blue[2].hover, next.Blue[0].championId, next.Blue[0].riotId], [AHRI, true, VI, 'Player#EUW'])
  assert.deepEqual(shown(next, 'Blue'), ['JUNGLE', 'TOP', 'MIDDLE', 'BOTTOM', 'UTILITY'])
  // An empty slot still moves its role.
  assert.deepEqual(shown(after(board, swapTurns(board, 'Red', 1, 4)), 'Red'), ['TOP', 'UTILITY', 'MIDDLE', 'BOTTOM', 'JUNGLE'])
})

test('champions trade places between slots, teams and bans', () => {
  const board = emptyBoard()
  board.Red[0] = { ...pick(VAYNE), roleOverride: 'TOP' }
  board.Blue[1] = { ...pick(DARIUS, true), riotId: 'Player#EUW' }
  board.bans[7] = AHRI
  // Inside a team the champion takes the role of the slot it lands on.
  const inside = after(board, swapChampions(board, { kind: 'pick', side: 'Red', index: 0 }, { kind: 'pick', side: 'Red', index: 3 }))
  assert.equal(inside.Red[0].championId, null)
  assert.deepEqual([inside.Red[3].championId, inside.Red[3].roleOverride], [VAYNE, 'BOTTOM'])
  assert.deepEqual(shown(inside, 'Red'), shown(board, 'Red'))
  // The Riot ID belongs to the player, so it stays.
  const across = after(board, swapChampions(board, { kind: 'pick', side: 'Blue', index: 1 }, { kind: 'pick', side: 'Red', index: 0 }))
  assert.deepEqual([across.Red[0].championId, across.Red[0].hover, across.Blue[1].championId, across.Blue[1].riotId], [DARIUS, true, VAYNE, 'Player#EUW'])
  const banned = after(board, swapChampions(board, { kind: 'pick', side: 'Blue', index: 1 }, { kind: 'ban', index: 7 }))
  assert.deepEqual([banned.bans[7], banned.Blue[1].championId, banned.Blue[1].hover], [DARIUS, AHRI, false])
  const bans = after(board, swapChampions(board, { kind: 'ban', index: 7 }, { kind: 'ban', index: 0 }))
  assert.deepEqual([bans.bans[0], bans.bans[7]], [AHRI, null])
  assert.deepEqual([AHRI, DARIUS, VAYNE, VI].map(id => findChampion(board, id)), [
    { kind: 'ban', index: 7 }, { kind: 'pick', side: 'Blue', index: 1 }, { kind: 'pick', side: 'Red', index: 0 }, undefined,
  ])
})

test('switching sides leaves the old role behind and clears a clash on the new team', () => {
  const board = emptyBoard()
  board.Red[3] = { ...pick(AHRI), roleOverride: 'MIDDLE' }
  const next = after(board, switchSide(board, 'Red'))
  assert.equal(next.side, 'Red')
  assert.equal(next.Blue[0].roleOverride, 'MIDDLE')
  assert.equal(next.Red[3].roleOverride, undefined)
  assert.deepEqual(switchSide(board, 'Blue'), {})
})
