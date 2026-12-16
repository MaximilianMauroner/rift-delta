import { useState } from 'react'
import { Check, Plus } from 'lucide-react'
import { Button } from '../../components/ui/button'
import { Input } from '../../components/ui/input'
import { Select } from '../../components/ui/select'
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '../../components/ui/sheet'
import { parseRiotId } from '../../domains/champions/personal'
import { ROLES, type Role } from '../../domains/champions/types'
import { championName, champions, flexFor, roleNames } from '../../domains/coach/catalog'
import { pickTurn } from '../../domains/coach/draftPreview'
import { sides, type DraftBoardState, type DraftPick, type Side } from '../../domains/coach/types'
import { ChampionIcon } from './DraftIcons'
import { percent } from './useCoach'

type Edit = { kind: 'pool' } | { kind: 'ban', index: number } | { kind: 'pick', side: Side, index: number }
type Props = {
  board: DraftBoardState
  update: (patch: Partial<DraftBoardState>) => void
  togglePool: (id: number) => void
  account?: string
  patch?: string
}

const slots = [1, 2, 3, 4, 5]
function roles() {
  return ROLES.map(role => <option key={role} value={role}>{roleNames[role]}</option>)
}

export function DraftBoard(props: Props) {
  const { board, update } = props
  const [edit, setEdit] = useState<Edit>()
  const { side, pickSlot, pickOrder } = board
  function move(order: number) {
    const next = pickOrder.slice()
    next[next.indexOf(pickSlot)] = next[order]
    next[order] = pickSlot
    update({ pickOrder: next })
  }
  return <Sheet open={!!edit} onOpenChange={open => { if (!open) setEdit(undefined) }}>
    <div className="mb-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
      <label>Your role<Select value={board.role} onChange={e => update({ role: e.target.value as Role })}>{roles()}</Select></label>
      <label>Side<Select value={side} onChange={e => update({ side: e.target.value as Side })}>
        {sides.map(team => <option key={team}>{team}</option>)}
      </Select></label>
      <label>Pick slot<Select value={pickSlot} onChange={e => update({ pickSlot: +e.target.value })}>
        {slots.map(slot => <option key={slot}>{slot}</option>)}
      </Select></label>
      <label>Pick order<Select value={pickOrder.indexOf(pickSlot)} onChange={e => move(+e.target.value)}>
        {pickOrder.map((slot, i) => <option key={slot} value={i}>Turn {pickTurn(side, pickOrder, slot)}</option>)}
      </Select></label>
    </div>
    <div className="grid grid-cols-2 gap-3">
      {sides.map(team => <section key={team} aria-label={team + ' team'}>
        <h2 className="mb-2 text-base font-semibold">{team} {side === team && <span className="text-sm text-focus">· Your side</span>}</h2>
        <p className="draft-bans-caption sm:hidden" aria-hidden="true">Bans</p>
        <div className="draft-bans">
          {slots.map(slot => {
            const index = slot - 1 + (team === 'Blue' ? 0 : 5)
            const id = board.bans[index]
            return <Button key={index} size="xs" variant="outline" onClick={() => setEdit({ kind: 'ban', index })}
              aria-label={`${team} ban ${slot}${id ? ' ' + championName(id) : ''}`}>
              {id ? <span className="draft-ban-pill"><ChampionIcon championId={id} patch={props.patch} size="xs" muted /><s>{championName(id)}</s></span> : <><span className="max-sm:hidden">Ban </span>{slot}</>}
            </Button>
          })}
        </div>
        {board[team].map((row, index) => {
          const mine = side === team && pickSlot === index + 1
          const role = mine ? board.role : row.roleOverride
          const order = team === side ? pickOrder : slots
          return <button className="draft-slot" key={index} data-own={mine} onClick={() => setEdit({ kind: 'pick', side: team, index })}>
            <span className="text-muted"><span className="sr-only">{team} slot {index + 1}, turn </span>{pickTurn(team, order, index + 1)}</span>
            <ChampionIcon championId={row.championId} patch={props.patch} size="md" />
            <span className="min-w-0">
              <strong>{row.championId ? championName(row.championId) : 'Choose pick'}</strong>
              {/* "You" goes on the role line, so the name line stays one line in a narrow column. */}
              <small>{mine && <span className="text-focus">You · </span>}{row.championId && (row.hover ? 'Hover · ' : 'Locked · ')}
                {role ? roleNames[role] : row.flex.map(f => roleNames[f.role] + ' ' + percent(f.probability)).join(' / ') || 'Auto role'}
              </small>
              {team === side && row.riotId && <small className="truncate">{row.riotId}</small>}
            </span>
          </button>
        })}
      </section>)}
    </div>
    <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
      <Button variant="outline" onClick={() => setEdit({ kind: 'pool' })}><Plus />Edit pool ({board.pool.length})</Button>
      <span className="text-xs text-muted">Numbers show pick turns</span>
    </div>
    {edit && <BoardEditor {...props} edit={edit} close={() => setEdit(undefined)} />}
  </Sheet>
}

function BoardEditor({ edit, board, update, close, togglePool, account, patch }: Props & { edit: Edit, close: () => void }) {
  const [search, setSearch] = useState('')
  const pick = edit.kind === 'pick' ? board[edit.side][edit.index] : undefined
  const [hover, setHover] = useState(pick?.hover ?? false)
  const [role, setRole] = useState(pick?.roleOverride)
  const [riotId, setRiotId] = useState(pick?.riotId ?? '')
  const teammate = edit.kind === 'pick' && edit.side === board.side && edit.index + 1 !== board.pickSlot
  const parsed = teammate && riotId.trim() ? parseRiotId(riotId) : null
  const invalid = parsed && !parsed.ok ? parsed.error : null
  const current = edit.kind === 'ban' ? board.bans[edit.index] : pick?.championId
  const taken = new Set([...board.bans, ...board.Blue.concat(board.Red).map(p => p.championId)])
  function apply(id: number | null) {
    if (edit.kind === 'ban') {
      update({ bans: board.bans.with(edit.index, id) })
    } else if (edit.kind === 'pick') {
      const champ = champions.find(c => c.id === id)
      const row: DraftPick = { championId: id, hover: !!id && hover, flex: champ ? flexFor(champ) : [],
        roleOverride: role, riotId: teammate ? riotId.trim() || undefined : undefined }
      update({ [edit.side]: board[edit.side].with(edit.index, row) })
    }
    close()
  }
  const inPool = (id: number) => board.pool.some(p => p.championId === id)
  const options = champions.filter(c => c.name.toLowerCase().includes(search.trim().toLowerCase())
    && (edit.kind === 'pool' || c.id === current || !taken.has(c.id)))
  if (edit.kind === 'pool') options.sort((a, b) => +inPool(b.id) - +inPool(a.id))
  return <SheetContent className="gap-3 px-4 pb-4 data-[side=right]:w-full">
    <SheetHeader className="px-0 pb-0">
      <SheetTitle>{edit.kind === 'pool' ? 'Personal pool' : edit.kind === 'ban'
        ? `${edit.index < 5 ? 'Blue' : 'Red'} ban ${edit.index % 5 + 1}` : `${edit.side} slot ${edit.index + 1}`}</SheetTitle>
    </SheetHeader>
    {edit.kind === 'pool' && <p className="text-muted">{account ?? 'This browser'} · {board.pool.length} selected. Changes save locally.</p>}
    {edit.kind === 'pick' && <>
      {teammate && <label className="coach-label">Teammate Riot ID (optional)
        <Input placeholder="Name#tag" value={riotId} onChange={e => setRiotId(e.target.value)} />
        {invalid && <span role="alert">{invalid}</span>}
      </label>}
      {(edit.side !== board.side || edit.index + 1 !== board.pickSlot) && <label className="coach-label">Role override
        <Select value={role ?? ''} onChange={e => setRole(e.target.value as Role || undefined)}>
          <option value="">Auto role</option>{roles()}
        </Select>
      </label>}
      <label className="flex items-center gap-2"><input type="checkbox" checked={hover} onChange={e => setHover(e.target.checked)} />
        Hover instead of lock</label>
      <Button disabled={!!invalid} onClick={() => apply(current ?? null)}>Save slot</Button>
    </>}
    {current && <Button variant="outline" disabled={!!invalid} onClick={() => apply(null)}>Clear {championName(current)}</Button>}
    <Input aria-label="Search champions" placeholder="Search champions" value={search} onChange={e => setSearch(e.target.value)} />
    <div className="min-h-0 overflow-auto p-1">
      {!options.length && <p>No available champions match.</p>}
      {options.map(c => <Button key={c.id} variant="tab" className="w-full justify-between" size="tab"
        aria-pressed={edit.kind === 'pool' ? inPool(c.id) : current === c.id} disabled={!!invalid}
        onClick={() => edit.kind === 'pool' ? togglePool(c.id) : apply(c.id)}>
        <span className="draft-entity-row">
          <ChampionIcon championId={c.id} patch={patch} size="sm" />
          <span>{c.name}</span>
          {edit.kind === 'pool' && inPool(c.id) && <Check />}
        </span>
        <span className="ml-auto text-xs">{c.roles.map(r => roleNames[r]).join(' / ')}</span>
      </Button>)}
    </div>
  </SheetContent>
}
