import { useId, useRef, useState, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { Ban, Check, GripVertical, Plus } from 'lucide-react'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { Input } from '../../components/ui/input'
import { Select } from '../../components/ui/select'
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '../../components/ui/sheet'
import { parseRiotId } from '../../domains/champions/personal'
import { ROLES, type Role } from '../../domains/champions/types'
import { championName, champions, flexFor, roleNames } from '../../domains/coach/catalog'
import { chooseRole, findChampion, swapChampions, swapRoles, swapTurns, switchSide, teamRoles, type Spot } from '../../domains/coach/draftMoves'
import { pickTurn } from '../../domains/coach/draftPreview'
import { sides, type DraftBoardState, type DraftPick, type Side } from '../../domains/coach/types'
import type { Role as Lane } from '../../domains/rankings/types'
import { RoleIcon } from '../rankings/RoleLeaders'
import { ChampionIcon } from './DraftIcons'
import type { ChampionPool } from '../pool/storage'
import { accepts, spotKey, useBoardDrag, type DragItem } from './useBoardDrag'

type Edit = { kind: 'pool' } | Spot
type Props = {
  board: DraftBoardState
  update: (patch: Partial<DraftBoardState>) => void
  /** The account's whole pool. `board.pool` is only what the adviser gets for the role. */
  pool: ChampionPool
  togglePool: (id: number) => void
  account?: string
  patch?: string
}

const slots = [1, 2, 3, 4, 5]
function roles() {
  return ROLES.map(role => <option key={role} value={role}>{roleNames[role]}</option>)
}
const RoleGlyph = ({ role }: { role: Role }) => <RoleIcon role={roleNames[role] as Lane} />

export function DraftBoard(props: Props) {
  const { board, update } = props
  // The closing sheet keeps the board it closed on, so its content holds still while it slides out.
  const [sheet, setSheet] = useState<{ edit: Edit, key: number, closedOn?: DraftBoardState }>()
  const open = (edit: Edit) => setSheet(last => ({ edit, key: (last?.key ?? 0) + 1 }))
  const close = () => setSheet(last => last && !last.closedOn ? { ...last, closedOn: board } : last)
  const [moved, setMoved] = useState('')
  const root = useRef<HTMLDivElement>(null)
  const { side, pickSlot, pickOrder } = board
  const lineup = { Blue: teamRoles(board, 'Blue'), Red: teamRoles(board, 'Red') }
  const turnOf = (team: Side, index: number) => pickTurn(team, team === side ? pickOrder : slots, index + 1)
  const spotName = (spot: Spot) => spot.kind === 'ban'
    ? `${spot.index < 5 ? 'Blue' : 'Red'} ban ${spot.index % 5 + 1}` : `${spot.side} turn ${turnOf(spot.side, spot.index)}`
  const championAt = (spot: Spot) => spot.kind === 'ban' ? board.bans[spot.index] : board[spot.side][spot.index].championId

  function move(item: DragItem, to: Spot) {
    if (item.kind === 'champion') {
      const id = championAt(item.from), other = championAt(to)
      update(swapChampions(board, item.from, to))
      setMoved(`${id ? championName(id) : 'Empty slot'} moved to ${spotName(to)}${other ? `, ${championName(other)} to ${spotName(item.from)}` : ''}.`)
    } else if (to.kind === 'pick') {
      const { side: team, index } = item.from
      const patch = (item.kind === 'role' ? swapRoles : swapTurns)(board, team, index, to.index)
      update(patch)
      const next = { ...board, ...patch }
      const id = next[team][to.index].championId
      setMoved(`${spotName(to)} is now ${id ? championName(id) + ', ' : ''}${roleNames[teamRoles(next, team)[to.index].role]}.`)
    }
  }
  const { drag, start, ghostRef, onClickCapture } = useBoardDrag(move)

  /** Up and down do what a drag to the next slot does, and focus follows the item. */
  function nudge(event: KeyboardEvent, item: Exclude<DragItem, { kind: 'champion' }>) {
    const step = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0
    if (!step || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
    event.preventDefault()
    const to = { ...item.from, index: item.from.index + step }
    if (to.index < 0 || to.index > 4) return
    move(item, to)
    root.current?.querySelector<HTMLElement>(`[data-spot="${spotKey(to)}"] [data-handle="${item.kind}"]`)?.focus()
  }
  const dropState = (spot: Spot) => !drag ? undefined
    : spotKey(drag.item.from) === spotKey(spot) ? 'source' : drag.over === spotKey(spot) ? 'over' : accepts(drag.item, spot) ? 'open' : 'closed'

  return <Sheet open={!!sheet && !sheet.closedOn} onOpenChange={open => { if (!open) close() }}
    onOpenChangeComplete={() => setSheet(last => last?.closedOn ? undefined : last)}>
    <div className="draft-board" ref={root} onClickCapture={onClickCapture} onDragStart={event => event.preventDefault()}>
      <div className="draft-setup">
        <label>Your role<Select value={board.role} onChange={e => update(chooseRole(board, side, pickSlot - 1, e.target.value as Role))}>{roles()}</Select></label>
        <label>Your side<Select value={side} onChange={e => update(switchSide(board, e.target.value as Side))}>
          {sides.map(team => <option key={team}>{team}</option>)}
        </Select></label>
        <label>Your pick<Select value={pickSlot} onChange={e => update(swapTurns(board, side, pickSlot - 1, +e.target.value - 1))}>
          {slots.map(slot => <option key={slot} value={slot}>Turn {turnOf(side, slot - 1)}</option>)}
        </Select></label>
      </div>
      <div className="draft-teams">
        {sides.map(team => <section key={team} className="draft-team" data-own={side === team} aria-label={team + ' team'}>
          <header className="draft-team-head">
            <h2 className="group-title">{team}</h2>
            {side === team && <Badge>Your team</Badge>}
          </header>
          <div className="draft-bans" role="group" aria-label={`${team} bans`}>
            {slots.map(slot => {
              const spot: Spot = { kind: 'ban', index: slot - 1 + (team === 'Blue' ? 0 : 5) }
              const id = championAt(spot)
              return <button type="button" className="draft-ban" key={slot} data-spot={spotKey(spot)} data-drop={dropState(spot)} data-filled={!!id}
                title={id ? championName(id) : undefined} aria-label={`${team} ban ${slot}${id ? ' ' + championName(id) : ''}`}
                onPointerDown={id ? event => start(event, { kind: 'champion', from: spot }) : undefined} onClick={() => open(spot)}>
                {id ? <ChampionIcon championId={id} patch={props.patch} size="lg" muted /> : <Ban aria-hidden="true" />}
              </button>
            })}
          </div>
          <ol className="draft-slots">
            {board[team].map((row, index) => {
              const spot = { kind: 'pick', side: team, index } as const
              const mine = side === team && pickSlot === index + 1
              const { role, set } = lineup[team][index]
              const turn = turnOf(team, index)
              const turnItem = { kind: 'turn', from: spot } as const
              const roleItem = { kind: 'role', from: spot } as const
              return <li className="draft-slot" key={index} data-own={mine} data-filled={!!row.championId} data-spot={spotKey(spot)} data-drop={dropState(spot)}>
                <button type="button" className="draft-turn" data-handle="turn" onPointerDown={event => start(event, turnItem)} onKeyDown={event => nudge(event, turnItem)}
                  title="Drag to trade pick turns" aria-label={`${team} turn ${turn}, ${roleNames[role]}. Arrow up or down trades pick turns.`}>
                  <GripVertical aria-hidden="true" /><span>{turn}</span>
                </button>
                <button type="button" className="draft-role" data-handle="role" data-set={set} onPointerDown={event => start(event, roleItem)}
                  onKeyDown={event => nudge(event, roleItem)} onClick={() => open(spot)} title={`${roleNames[role]}${set ? '' : ' (likely)'}. Drag to trade roles`}
                  aria-label={`${team} turn ${turn} role: ${roleNames[role]}${set ? '' : ', likely'}. Arrow up or down trades roles.`}>
                  <RoleGlyph role={role} /><span className="draft-role-name">{roleNames[role]}</span>
                </button>
                <button type="button" className="draft-pick" onPointerDown={event => start(event, row.championId ? { kind: 'champion', from: spot } : turnItem)}
                  onClick={() => open(spot)}>
                  <span className="sr-only">{team} turn {turn} </span>
                  <ChampionIcon championId={row.championId} patch={props.patch} size="lg" />
                  <span className="draft-pick-text">
                    <strong>{row.championId ? championName(row.championId) : <>Choose<span className="draft-pick-long"> pick</span></>}</strong>
                    <small>{mine && <span className="text-focus">You</span>}<span className="draft-pick-role">{roleNames[role]}</span>
                      {row.championId && <span className="draft-pick-state">{row.hover ? 'Hover' : 'Locked'}</span>}</small>
                    {team === side && row.riotId && <small>{row.riotId}</small>}
                  </span>
                </button>
              </li>
            })}
          </ol>
        </section>)}
      </div>
      <div className="draft-board-foot">
        <p>Drag champions, roles or turn numbers to swap them. On touch, hold first. A dashed role is a guess that the model does not rely on until you set it.</p>
        <Button variant="outline" onClick={() => open({ kind: 'pool' })}><Plus />Edit pool ({props.pool.length})</Button>
      </div>
      <p className="sr-only" role="status">{moved}</p>
    </div>
    {drag && createPortal(<div className="draft-ghost" ref={ghostRef} aria-hidden="true">
      <Ghost item={drag.item} championId={championAt(drag.item.from)} role={drag.item.kind === 'champion' ? undefined : lineup[drag.item.from.side][drag.item.from.index].role}
        turn={drag.item.kind === 'turn' ? turnOf(drag.item.from.side, drag.item.from.index) : undefined} patch={props.patch} />
    </div>, document.body)}
    {/* A new key per opening, so no form state carries over. */}
    {sheet && <BoardEditor {...props} key={sheet.key} edit={sheet.edit} board={sheet.closedOn ?? board} closing={!!sheet.closedOn} spotName={spotName} close={close} />}
  </Sheet>
}

function Ghost({ item, championId, role, turn, patch }: { item: DragItem, championId: number | null, role?: Role, turn?: number, patch?: string }) {
  if (item.kind === 'champion' || !role) return <><ChampionIcon championId={championId} patch={patch} size="lg" />{championId && championName(championId)}</>
  return <><RoleGlyph role={role} />{turn ? `Turn ${turn} · ` : ''}{roleNames[role]}{turn && championId ? ` · ${championName(championId)}` : ''}</>
}

function BoardEditor({ edit, board, closing, update, close, pool, togglePool, account, patch, spotName }: Props & { edit: Edit, closing: boolean, close: () => void, spotName: (spot: Spot) => string }) {
  const [search, setSearch] = useState('')
  // The champions chosen on opening come first. The order then holds, so a pressed champion never moves away from the reader.
  const [listedFirst] = useState(() => new Set(pool.map(row => row.championId)))
  const pick = edit.kind === 'pick' ? board[edit.side][edit.index] : undefined
  const [hover, setHover] = useState(pick?.hover ?? false)
  const mine = edit.kind === 'pick' && edit.side === board.side && edit.index + 1 === board.pickSlot
  const shownRole = mine ? board.role : pick?.roleOverride
  // Set only once the field is edited, so a pick never writes back a role that changed meanwhile.
  const [roleEdit, setRoleEdit] = useState<{ role?: Role }>()
  const role = roleEdit ? roleEdit.role : shownRole
  const [riotId, setRiotId] = useState(pick?.riotId ?? '')
  const riotIdError = useId()
  const sheet = useRef<HTMLDivElement>(null)
  const searchField = useRef<HTMLInputElement>(null)
  const teammate = edit.kind === 'pick' && edit.side === board.side && !mine
  const parsed = teammate && riotId.trim() ? parseRiotId(riotId) : null
  const invalid = parsed && !parsed.ok ? parsed.error : null
  const current = edit.kind === 'ban' ? board.bans[edit.index] : pick?.championId
  /** Applies the form and the champion. A champion already on the board trades places with this slot. */
  function apply(id: number | null) {
    if (edit.kind === 'pool' || closing) return
    let next = board
    const patches: Partial<DraftBoardState> = {}
    const add = (part: Partial<DraftBoardState>) => { Object.assign(patches, part); next = { ...next, ...part } }
    const setRow = (part: Partial<DraftPick>) => {
      if (edit.kind === 'pick') add({ [edit.side]: next[edit.side].with(edit.index, { ...next[edit.side][edit.index], ...part }) })
    }
    const from = id && id !== current ? findChampion(board, id) : undefined
    if (from) add(swapChampions(next, from, edit))
    else if (edit.kind === 'ban') add({ bans: board.bans.with(edit.index, id) })
    else {
      const champ = champions.find(c => c.id === id)
      setRow({ championId: id, flex: champ ? flexFor(champ) : [] })
    }
    // An unfinished Riot ID never blocks a pick: the slot keeps the last valid one.
    setRow({ hover: !!id && hover, riotId: !teammate ? undefined : invalid ? pick?.riotId : riotId.trim() || undefined })
    if (edit.kind === 'pick' && roleEdit && role !== shownRole) add(chooseRole(next, edit.side, edit.index, role))
    update(patches)
    close()
  }
  const inPool = (id: number) => pool.some(row => row.championId === id)
  const options = champions.filter(c => c.name.toLowerCase().includes(search.trim().toLowerCase()))
  const likely = edit.kind === 'pick' ? teamRoles(board, edit.side)[edit.index].role : undefined
  const placeOf = (id: number) => {
    const spot = edit.kind === 'pool' || id === current ? undefined : findChampion(board, id)
    return spot && spotName(spot)
  }
  if (edit.kind === 'pool') options.sort((a, b) => +listedFirst.has(b.id) - +listedFirst.has(a.id))
  // Typing finds a champion at once. On touch the sheet itself takes focus, so no keyboard covers the list.
  return <SheetContent ref={sheet} className="gap-3 px-4 pb-4 data-[side=right]:w-full" initialFocus={() => matchMedia('(pointer: coarse)').matches ? sheet.current : searchField.current}>
    <SheetHeader className="px-0 pb-0">
      <SheetTitle>{edit.kind === 'pool' ? 'Personal pool' : spotName(edit)}</SheetTitle>
    </SheetHeader>
    <div className="draft-sheet-body">
    {edit.kind === 'pool' && <p className="text-muted">{account ?? 'This browser'} · {pool.length} selected. The same list as in My pool, saved on this browser.</p>}
    {edit.kind === 'pick' && <div className="draft-sheet-fields">
      {teammate && <div className="grid gap-1">
        <label className="coach-label">Teammate Riot ID (optional)
          <Input placeholder="Name#tag" value={riotId} onChange={e => setRiotId(e.target.value)}
            aria-invalid={invalid ? true : undefined} aria-describedby={invalid ? riotIdError : undefined} />
        </label>
        {invalid && <p id={riotIdError} role="alert" className="field-error">{invalid} You can still pick a champion; this ID is not saved until it is complete.</p>}
      </div>}
      <label className="coach-label">{mine ? 'Your role' : 'Role'}
        <Select value={role ?? ''} onChange={e => setRoleEdit({ role: e.target.value as Role || undefined })}>
          {!mine && <option value="">{shownRole || !likely ? 'Likely role' : `Likely: ${roleNames[likely]}`}</option>}{roles()}
        </Select>
      </label>
      <label className="flex items-center gap-2"><input type="checkbox" checked={hover} onChange={e => setHover(e.target.checked)} />
        Hover instead of lock</label>
      <Button disabled={!!invalid} onClick={() => apply(current ?? null)}>Save slot</Button>
    </div>}
    {current && <Button variant="outline" onClick={() => apply(null)}>Clear {championName(current)}</Button>}
    <div className="draft-sheet-search"><Input ref={searchField} aria-label="Search champions" placeholder="Search champions" value={search} onChange={e => setSearch(e.target.value)} /></div>
    <div className="draft-sheet-list">
      {!options.length && <p>No available champions match.</p>}
      {options.map(c => <Button key={c.id} variant="tab" className="w-full justify-between" size="tab"
        aria-pressed={edit.kind === 'pool' ? inPool(c.id) : current === c.id}
        onClick={() => edit.kind !== 'pool' ? apply(c.id) : closing ? undefined : togglePool(c.id)}>
        <span className="draft-entity-row">
          <ChampionIcon championId={c.id} patch={patch} size="sm" />
          <span>{c.name}</span>
          {edit.kind === 'pool' && inPool(c.id) && <Check />}
        </span>
        <span className="ml-auto text-xs">{placeOf(c.id) ? `Swap with ${placeOf(c.id)}` : c.roles.map(r => roleNames[r]).join(' / ')}</span>
      </Button>)}
    </div>
    </div>
  </SheetContent>
}
