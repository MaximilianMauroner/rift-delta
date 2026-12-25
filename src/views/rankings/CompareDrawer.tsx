import { useState, type ReactNode } from 'react'
import { Plus, X } from 'lucide-react'
import { DataState } from '../../components/ui/data-state'
import { Button } from '../../components/ui/button'
import { Select } from '../../components/ui/select'
import { Sheet, SheetClose, SheetContent, SheetHeader, SheetTitle } from '../../components/ui/sheet'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/table'
import type { RegionStrength } from '../../domains/rankings/read'

export type CompareColumn = {
  id: string
  name: string
  sub?: string
  badge?: ReactNode
  /** Chart colour for this entity, from its league. */
  color?: string
}

export type CompareRow<E> = {
  key: string
  label: string
  cell: (entity: E) => ReactNode
  score?: (entity: E) => number
  better?: 'high' | 'low'
}

export type CompareDrawerProps<E> = {
  open: boolean
  title: string
  entities: E[]
  columns: CompareColumn[]
  rows: CompareRow<E>[]
  /** Shown above the table, for the answer most people open a comparison for. */
  before?: ReactNode
  after?: ReactNode
  onClose: () => void
  onRemove: (id: string) => void
}

export function CompareDrawer<E>({
  open,
  title,
  entities,
  columns,
  rows,
  before,
  after,
  onClose,
  onRemove,
}: CompareDrawerProps<E>) {
  return (
    <Sheet open={open} onOpenChange={(nextOpen) => {
      if (!nextOpen) onClose()
    }}>
      <SheetContent
        side="right"
        showCloseButton={false}
        className="compare-sheet data-[side=right]:w-[min(980px,100vw)] data-[side=right]:max-w-none gap-0 border-l border-line bg-surface p-0 text-text shadow-[var(--overlay-shadow)] data-[side=right]:sm:w-[min(980px,94vw)] data-[side=right]:sm:max-w-none"
      >
        <SheetHeader className="flex-row items-center gap-3 border-b border-line px-5 py-4 text-left">
          <SheetTitle className="mr-auto text-base font-semibold text-text">{title}</SheetTitle>
          <SheetClose asChild>
            <Button type="button" variant="ghost">
              <X size={16} aria-hidden="true" />
              Close
            </Button>
          </SheetClose>
        </SheetHeader>
        <div className="min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain p-0">
          {entities.length === 0 ? (
            <DataState icon={<Plus size={26} aria-hidden="true" />} title="Nothing selected yet" />
          ) : (
            <>
              {before}
              <div className="px-5 py-4 max-sm:px-4">
                <CompareTable entities={entities} columns={columns} rows={rows} onRemove={onRemove} />
              </div>
              {after ? <div className="grid min-w-0 gap-4 px-5 pt-4 pb-6 max-sm:p-4">{after}</div> : null}
            </>
          )}
        </div>
      </SheetContent>
    </Sheet>
  )
}

type RegionCompareDrawerProps = CompareDrawerProps<RegionStrength> & {
  regions: RegionStrength[]
  onChange: (selection: RegionStrength[]) => void
}

export function RegionCompareDrawer(latest: RegionCompareDrawerProps) {
  // Closing clears the comparison at once, so the sheet slides out with what it last showed.
  const [shown, setShown] = useState(latest)
  if (latest.open && shown !== latest) setShown(latest)
  const { regions, onChange, ...props } = latest.open ? latest : { ...shown, open: false }
  const { entities } = props
  function choose(index: number, name: string) {
    const region = regions.find((entry) => entry.region === name)
    if (!region) return
    const next = [...entities]
    const otherIndex = entities.indexOf(region)
    if (otherIndex !== -1) next[otherIndex] = entities[index]
    next[index] = region
    onChange(next)
  }
  const sides = entities.length > 2 ? entities.map((_, index) => `Region ${index + 1}`) : ['Left region', 'Right region']
  return <CompareDrawer {...props} before={
    <div className="grid grid-cols-2 gap-3 px-5 pt-4 max-sm:px-4 sm:flex">
      {sides.map((label, index) => (
        <label key={label} className="grid min-w-0 gap-1 text-xs font-semibold text-muted sm:flex-1">
          {label}
          <Select
            value={entities[index]?.region ?? ''}
            className="w-full min-w-0 max-w-none"
            onChange={(event) => choose(index, event.target.value)}
          >
            {!entities[index] && <option value="" disabled>Choose region</option>}
            {regions.map((region) => (
              <option key={region.region} value={region.region} disabled={!entities[index] && entities.includes(region)}>
                {region.region} · #{region.rank}
              </option>
            ))}
          </Select>
        </label>
      ))}
    </div>
  } />
}

/** One column per entity and one row per measure. A unique best value carries a Best mark. */
export function CompareTable<E>({
  entities,
  columns,
  rows,
  onRemove,
}: {
  entities: E[]
  columns: CompareColumn[]
  rows: CompareRow<E>[]
  onRemove: (id: string) => void
}) {
  return (
    <Table
      containerClassName="max-w-full rounded-md border border-line [contain:paint] [overscroll-behavior-x:contain]"
      className="compare-table w-full border-collapse"
      data-compare-count={columns.length}
    >
      <TableHeader>
        <TableRow>
          <TableHead aria-label="Metric" />
          {columns.map((column) => (
            <TableHead key={column.id}>
              <div className="compare-entity-heading">
                <span className="inline-flex min-w-0 items-center gap-2 font-semibold text-text">
                  {column.badge}
                  <b>{column.name}</b>
                </span>
                <div className="flex min-w-0 items-center justify-between gap-1">
                  {column.sub ? <small className="text-xs text-muted">{column.sub}</small> : null}
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    className="ml-auto rounded-md"
                    onClick={() => onRemove(column.id)}
                    aria-label={`Remove ${column.name} from comparison`}
                    title={`Remove ${column.name}`}
                  >
                    <X size={14} aria-hidden="true" />
                  </Button>
                </div>
              </div>
            </TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((row) => {
          const best = bestIds(entities, columns, row)
          return (
            <TableRow key={row.key}>
              <TableHead scope="row">{row.label}</TableHead>
              {entities.map((entity, index) => (
                <TableCell key={columns[index].id} className={best.has(columns[index].id) ? 'best' : ''}>
                  {row.cell(entity)}
                  {best.has(columns[index].id) ? (
                    <span className="ml-2 text-xs font-semibold text-up">
                      Best<span className="sr-only"> {row.label.toLowerCase()} value</span>
                    </span>
                  ) : null}
                </TableCell>
              ))}
            </TableRow>
          )
        })}
      </TableBody>
    </Table>
  )
}

function bestIds<E>(entities: E[], columns: CompareColumn[], row: CompareRow<E>) {
  const ids = new Set<string>()
  if (!row.score || entities.length < 2) return ids
  const scored = entities.map((entity, index) => ({ id: columns[index].id, value: row.score!(entity) }))
  const valid = scored.filter((entry) => Number.isFinite(entry.value))
  if (valid.length < 2) return ids
  const target =
    row.better === 'low'
      ? Math.min(...valid.map((entry) => entry.value))
      : Math.max(...valid.map((entry) => entry.value))
  const winners = valid.filter((entry) => entry.value === target)
  if (winners.length !== 1) return ids
  ids.add(winners[0].id)
  return ids
}
