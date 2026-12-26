import { Popover } from '@base-ui/react/popover'
import { CalendarDays, Check, ChevronDown, Globe2, LayoutGrid, Medal, Search } from 'lucide-react'
import type { KeyboardEvent, ReactNode } from 'react'
import { periodName } from '../../browser/champions/windows'
import { addressWithParam, writeAddress } from '../../browser/navigation'
import { Input } from '../../components/ui/input'
import { PLATFORMS, regionName } from '../../domains/champions/personal'
import { ROLE_LABELS } from '../../domains/champions/published'
import { ROLES, type Role } from '../../domains/champions/types'
import type { Role as Lane } from '../../domains/rankings/types'
import { RoleIcon } from '../rankings/RoleLeaders'

const ranks = [
  'Challenger', 'Grandmaster', 'Master+', 'Master', 'Diamond+', 'Diamond', 'Emerald+', 'Emerald',
  'Platinum+', 'Platinum', 'Gold+', 'Gold', 'Silver+', 'Bronze', 'Iron',
]

function moveFocus(event: KeyboardEvent, columns: number) {
  const keys: Record<string, number> = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: columns, ArrowUp: -columns }
  if (!(Object.hasOwn(keys, event.key) || event.key === 'Home' || event.key === 'End')) return
  const buttons = Array.from(event.currentTarget.querySelectorAll('button'))
  const current = buttons.findIndex(button => button === event.target)
  const step = event.key === 'Home' ? 1 : event.key === 'End' ? -1 : keys[event.key]
  const start = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : current + step
  event.preventDefault()
  for (let i = start; buttons[i]; i += step) {
    if (!buttons[i].disabled) {
      buttons[i].focus()
      return
    }
  }
}

function Filter({ label, icon, value, children }: {
  label: string; icon: ReactNode; value: string; children: ReactNode
}) {
  return <Popover.Root>
    <Popover.Trigger className="ch-filter-trigger" aria-label={label + ', ' + value}>
      {icon}<span>{value}</span><ChevronDown size={14} aria-hidden />
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Positioner sideOffset={6} align="start" className="ch-filter-position">
        <Popover.Popup aria-label={label} className="ch-filter-popup" onKeyDown={event => moveFocus(event, 3)}>
          {children}
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  </Popover.Root>
}

export function RoleMark({ role }: { role: Role }) {
  return <RoleIcon role={ROLE_LABELS[role] as Lane} />
}

export function RoleFilter({ value, onChange }: { value: Role | '*'; onChange: (value: Role | '*') => void }) {
  return <div className="ch-role-tabs" role="group" aria-label="Role filter" onKeyDown={event => moveFocus(event, 1)}>
    <button type="button" aria-label="All roles" aria-pressed={value === '*'} onClick={() => onChange('*')}>
      <LayoutGrid aria-hidden /><span>All</span>
    </button>
    {ROLES.map(role => <button key={role} type="button" aria-label={ROLE_LABELS[role]}
      aria-pressed={value === role} onClick={() => onChange(role)}>
      <RoleMark role={role} /><span>{ROLE_LABELS[role]}</span>
    </button>)}
  </div>
}

export function RankFilter({ value, available, loading, onChange }: {
  value: string; loading: boolean; available: string[]; onChange: (rank: string) => void
}) {
  const tiers = [...new Set([...ranks, ...available])]
  return <Filter label="Rank tier" value={value || 'All ranks'} icon={<Medal size={16} aria-hidden />}>
    <div className="ch-filter-grid">
      {tiers.map(tier => {
        const disabled = !available.includes(tier)
        return <Popover.Close key={tier} disabled={disabled} aria-pressed={tier === value}
          title={disabled && !loading ? 'Not stratified in this sample' : undefined} onClick={() => onChange(tier)}>{tier}</Popover.Close>
      })}
      <Popover.Close className="ch-all-ranks" aria-pressed={!value} onClick={() => onChange('')}>ALL</Popover.Close>
    </div>
    {tiers.length > available.length && <p>{loading ? 'Loading the available ranks…' : 'Dimmed ranks are not stratified in this sample.'}</p>}
  </Filter>
}

export function RegionFilter({ value, regions, onChange }: {
  value: string; regions: string[]; onChange: (region: string) => void
}) {
  const options = [...new Set([...regions, ...PLATFORMS.map(regionName)])]
  return <Filter label="Region" value={value} icon={<Globe2 size={16} aria-hidden />}>
    <div className="ch-filter-grid ch-region-list">
      {options.map(region => <Popover.Close key={region} disabled={!regions.includes(region)} aria-pressed={value === region} onClick={() => onChange(region)}>
        {region}{region === 'ALL' && <span>All regions</span>}{value === region && <Check size={15} aria-hidden />}
      </Popover.Close>)}
    </div>
    {options.length > regions.length && <p>Dimmed regions have no published games.</p>}
  </Filter>
}

export function PeriodFilter({ value, patches, reasons, onChange }: {
  value: string; patches: string[]; reasons: Map<string, string | undefined>; onChange: (period: string) => void
}) {
  function option(key: string) {
    const reason = reasons.has(key) ? reasons.get(key) : 'No sample for this region.'
    return <Popover.Close key={key} disabled={Boolean(reason)} title={reason}
      aria-pressed={value === key} onClick={() => onChange(key)}>{periodName(key)}</Popover.Close>
  }
  return <Filter label="Time period" value={periodName(value)} icon={<CalendarDays size={16} aria-hidden />}>
    <h3>Period</h3>
    <div className="ch-filter-grid ch-days">{['7d', '14d', '30d'].map(option)}</div>
    <h3>Patch</h3>
    <div className="ch-filter-grid">{patches.map(option)}</div>
    {!patches.length && <p>No patch data available.</p>}
  </Filter>
}

export function ChampionFilterSearch({ value }: { value: string }) {
  return <label className="ch-search-box">
    <span className="sr-only">Filter champions</span>
    <Search size={15} aria-hidden />
    <Input type="search" value={value} placeholder="Search champion..." onChange={event =>
      writeAddress(addressWithParam('find', event.target.value || null), 'replace')} />
  </label>
}
