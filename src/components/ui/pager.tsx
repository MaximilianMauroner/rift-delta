import { ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight } from 'lucide-react'
import { Button } from './button'
import { Select } from './select'
import { focusIfLost } from '@/browser/focus'
import { cn } from '@/shared/utils'

/**
 * `rangeLabel` is shown alongside the page counter rather than instead of it.
 * Both answers matter: which page you are on, and which rows you are looking at.
 */
export function Pager({
  page,
  pageCount,
  onPage,
  onIntent,
  pageSize,
  pageSizes,
  onPageSize,
  rangeLabel,
  label,
  density = 'default',
  className,
}: {
  page: number
  pageCount: number
  onPage: (page: number) => void
  onIntent?: (page: number) => void
  pageSize?: number
  pageSizes?: readonly number[]
  onPageSize?: (size: number) => void
  rangeLabel?: string
  label: string
  density?: 'default' | 'compact'
  className?: string
}) {
  const showSize = Boolean(pageSizes && onPageSize && pageSize)
  const atStart = page <= 1
  const atEnd = page >= pageCount
  /** At either end the pressed button turns off, so focus moves to its counterpart. */
  const go = (next: number) => {
    onPage(next)
    focusIfLost(`[aria-label="${label}"] [aria-label="${next < page ? 'Next' : 'Previous'} page"]`)
  }

  return (
    <div
      className={cn(
        'flex flex-wrap items-center gap-x-4 gap-y-2 text-sm text-muted',
        '[--pager-h:var(--control-h)]',
        density === 'compact' && '[--pager-h:var(--control-h-sm)] text-xs',
        className,
      )}
      aria-label={label}
    >
      {showSize ? (
        <label className="inline-flex items-center gap-2 [&_[data-slot=select]]:h-[var(--pager-h)] [&_[data-slot=select]]:min-w-[4.625rem] [&_[data-slot=select]]:pl-3 [&_[data-slot=select]]:text-xs">
          <span className="whitespace-nowrap font-semibold text-text">Rows</span>
          <Select value={String(pageSize)} onChange={(event) => onPageSize?.(Number(event.target.value))} aria-label="Rows per page">
            {pageSizes?.map((option) => (
              <option key={option} value={option}>
                {option}
              </option>
            ))}
          </Select>
        </label>
      ) : null}

      {rangeLabel ? <span className="whitespace-nowrap tabular-nums">{rangeLabel}</span> : null}

      <div className="ml-auto flex items-center gap-2">
        <span className="inline-flex h-[var(--pager-h)] items-center justify-center whitespace-nowrap px-1 font-semibold text-text tabular-nums">
          Page {page} of {pageCount}
        </span>
        <div className="inline-flex items-center gap-1.5 [&_[data-slot=button]]:size-[var(--pager-h)]">
          <Button type="button" variant="outline" size="icon" className="max-md:hidden" onClick={() => go(1)} onPointerEnter={() => onIntent?.(1)} onFocus={() => onIntent?.(1)} onTouchStart={() => onIntent?.(1)} disabled={atStart} aria-label="First page">
            <ChevronsLeft aria-hidden="true" />
          </Button>
          <Button type="button" variant="outline" size="icon" onClick={() => go(page - 1)} onPointerEnter={() => onIntent?.(page - 1)} onFocus={() => onIntent?.(page - 1)} onTouchStart={() => onIntent?.(page - 1)} disabled={atStart} aria-label="Previous page">
            <ChevronLeft aria-hidden="true" />
          </Button>
          <Button type="button" variant="outline" size="icon" onClick={() => go(page + 1)} onPointerEnter={() => onIntent?.(page + 1)} onFocus={() => onIntent?.(page + 1)} onTouchStart={() => onIntent?.(page + 1)} disabled={atEnd} aria-label="Next page">
            <ChevronRight aria-hidden="true" />
          </Button>
          <Button type="button" variant="outline" size="icon" className="max-md:hidden" onClick={() => go(pageCount)} onPointerEnter={() => onIntent?.(pageCount)} onFocus={() => onIntent?.(pageCount)} onTouchStart={() => onIntent?.(pageCount)} disabled={atEnd} aria-label="Last page">
            <ChevronsRight aria-hidden="true" />
          </Button>
        </div>
      </div>
    </div>
  )
}
