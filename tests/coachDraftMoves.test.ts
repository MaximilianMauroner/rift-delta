import assert from 'node:assert/strict'
import test from 'node:test'
import { ROLES } from '../src/domains/champions/types'
import { championById, flexFor } from '../src/domains/coach/catalog'
import { toServerDraftRequest } from '../src/domains/coach/client'
import { chooseRole, findChampion, swapChampions, swapRoles, swapTurns, switchSide, teamRoles } from '../src/domains/coach/draftMoves'
import { emptyBoard } from '../src/domains/coach/draftPreview'
import { draftBoardSchema, sides, type DraftBoardState, type DraftPick, type Side } from '../src/domains/coach/types'
import { accountMark, openBoard, readBoard, saveBoard } from '../src/views/draft/savedBoard'

const AHRI = 103, VAYNE = 67, VI = 254, DARIUS = 122, THRESH = 412, JINX = 222, SMOLDER = 901, SENNA = 235, YASUO = 157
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

test('a champion with several roles is guessed in the one it is played most', () => {
  const alone = (id: number) => { const board = emptyBoard(); board.Red[0] = pick(id); return shown(board, 'Red')[0] }
  assert.deepEqual([SMOLDER, SENNA, YASUO].map(alone), ['BOTTOM', 'UTILITY', 'MIDDLE'])
})

test('no move turns a guessed role into a set one while a champion can still tell', () => {
  const next = (board: DraftBoardState, side: Side, index: number, id: number) => after(board, { [side]: board[side].with(index, pick(id)) })
  const empty = emptyBoard()
  // The user moves to the third pick, then a support is picked where they were.
  const turn = next(after(empty, swapTurns(empty, 'Blue', 0, 2)), 'Blue', 0, THRESH)
  assert.deepEqual(teamRoles(turn, 'Blue')[0], { role: 'UTILITY', set: false })
  // A champion moves within the team, then a jungler is picked in the slot it left.
  const ahri = next(empty, 'Red', 0, AHRI)
  const champion = next(after(ahri, swapChampions(ahri, { kind: 'pick', side: 'Red', index: 0 }, { kind: 'pick', side: 'Red', index: 1 })), 'Red', 0, VI)
  assert.deepEqual(shown(champion, 'Red').slice(0, 2), ['JUNGLE', 'MIDDLE'])
  // The user looks at the other side and comes back.
  const red = after(empty, switchSide(empty, 'Red'))
  const side = next(after(red, switchSide(red, 'Blue')), 'Red', 0, JINX)
  assert.deepEqual(teamRoles(side, 'Red')[0], { role: 'BOTTOM', set: false })
  for (const board of [turn, champion, side]) {
    const request = toServerDraftRequest(board)
    assert.ok([...request.blue, ...request.red].every(row => row.roleOverride === null))
  }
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
  // Inside a team a set role stays with its slot.
  const inside = after(board, swapChampions(board, { kind: 'pick', side: 'Red', index: 0 }, { kind: 'pick', side: 'Red', index: 3 }))
  assert.equal(inside.Red[0].championId, null)
  assert.deepEqual([inside.Red[3].championId, inside.Red[0].roleOverride, inside.Red[3].roleOverride], [VAYNE, 'TOP', undefined])
  assert.deepEqual(teamRoles(inside, 'Red')[3], { role: 'BOTTOM', set: false })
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

test('switching sides frees the old slot and clears a clash on the new team', () => {
  const board = emptyBoard()
  board.Red[3] = { ...pick(AHRI), roleOverride: 'MIDDLE' }
  const next = after(board, switchSide(board, 'Red'))
  assert.equal(next.side, 'Red')
  assert.equal(next.Blue[0].roleOverride, undefined)
  assert.equal(next.Red[3].roleOverride, undefined)
  assert.deepEqual(switchSide(board, 'Blue'), {})
})

test('the saved board comes back without Riot IDs or pool, and an unusable one is ignored', t => {
  const storage = new Map<string, string>()
  const before = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
    getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value),
  } })
  t.after(() => {
    if (before) Object.defineProperty(globalThis, 'sessionStorage', before)
    else Reflect.deleteProperty(globalThis, 'sessionStorage')
  })
  assert.equal(readBoard(), undefined)
  const empty = emptyBoard()
  const board: DraftBoardState = { ...empty, side: 'Red', role: 'TOP', pickSlot: 2, bans: empty.bans.with(0, VI),
    Red: empty.Red.with(0, { ...pick(AHRI, true), riotId: 'Mate#TAG' }).with(1, pick(DARIUS)) }
  saveBoard({ ...board, pool: [{ championId: JINX, games: 3, wins: 1 }] })
  const [[key, text]] = storage
  assert.doesNotMatch(text, /Mate|pool|personalMatches/)
  assert.deepEqual(readBoard()?.board, { ...board, Red: board.Red.with(0, pick(AHRI, true)) })
  for (const bad of ['{', 'null', '[]', text.replace('"version":1', '"version":0'), text.replace(`[${VI},`, `[${AHRI},`), text.replace(`[${VI},`, '[999999,')]) {
    storage.set(key, bad)
    assert.equal(readBoard(), undefined, bad)
  }
  // The role chosen on a board in use stays for its account, and follows the main role of another.
  const mark = accountMark('Sample#TAG')
  assert.equal(mark, accountMark('sample#tag'))
  assert.notEqual(mark, accountMark('Other#TAG'))
  saveBoard(board, mark)
  assert.doesNotMatch(storage.get(key)!, /sample|#TAG/i)
  assert.equal(openBoard('UTILITY', mark).role, 'TOP')
  assert.equal(openBoard(undefined, undefined).role, 'TOP')
  const other = openBoard('UTILITY', accountMark('Other#TAG'))
  assert.deepEqual([other.role, other.bans[0], other.Red[1].championId], ['UTILITY', VI, DARIUS])
  // An empty board keeps the side but no role once an account has a main one.
  saveBoard({ ...empty, side: 'Red', role: 'TOP' }, mark)
  assert.deepEqual([openBoard('UTILITY', mark).role, openBoard('UTILITY', mark).side], ['UTILITY', 'Red'])
  assert.equal(openBoard(undefined, undefined).role, 'TOP')
})
