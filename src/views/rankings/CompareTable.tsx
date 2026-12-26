import type { ReactNode } from 'react'
import { X } from 'lucide-react'
import { focusNextRemoval } from '../../browser/focus'
import { Button } from '../../components/ui/button'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/table'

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
  /** What the value rests on, such as "13 teams". It stands beside the value and does not decide the best. */
  sample?: (entity: E) => string | undefined
  score?: (entity: E) => number
  better?: 'high' | 'low'
}

/** One column per entity and one row per measure. A best value that also reads as the best carries a Best mark. */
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
                    data-remove
                    onClick={(event) => {
                      focusNextRemoval(event.currentTarget, event.currentTarget.closest('table'))
                      onRemove(column.id)
                    }}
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
                  {/* The notes wrap below a value that fills its column. */}
                  <span className="inline-flex max-w-full flex-wrap items-baseline gap-x-2">
                  <span className="min-w-0">{row.cell(entity)}</span>
                  {row.sample?.(entity) ? <small className="text-xs font-normal whitespace-nowrap text-muted">{row.sample(entity)}</small> : null}
                  {best.has(columns[index].id) ? (
                    <span className="text-xs font-semibold text-up">
                      Best<span className="sr-only"> {row.label.toLowerCase()} value</span>
                    </span>
                  ) : null}
                  </span>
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
  const scored = entities.map((entity, index) => ({ entity, id: columns[index].id, value: row.score!(entity) }))
  const valid = scored.filter((entry) => Number.isFinite(entry.value))
  if (valid.length < 2) return ids
  const target =
    row.better === 'low'
      ? Math.min(...valid.map((entry) => entry.value))
      : Math.max(...valid.map((entry) => entry.value))
  const winners = valid.filter((entry) => entry.value === target)
  if (winners.length !== 1) return ids
  // 67.7% and 68.4% both read 68%: a tie on screen has no best.
  const shown = row.cell(winners[0].entity)
  if (typeof shown === 'string' && valid.some((entry) => entry !== winners[0] && row.cell(entry.entity) === shown)) return ids
  ids.add(winners[0].id)
  return ids
}
