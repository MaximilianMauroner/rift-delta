import { BarChart3 } from 'lucide-react'
import type { ReactNode } from 'react'
import { cn } from '@/shared/utils'
import { Card } from './card'
import { Panel } from './panel'
import { Skeleton } from './skeleton'

/** The page each skeleton imitates. Each layout copies its view's grid, panels and row heights, so nothing moves when data arrives. */
export type PageLayout = 'board' | 'ranking' | 'ledger' | 'regions' | 'schedule' | 'scaling'

type LoadingStateProps = {
  label: string
  className?: string
  announce?: boolean
  delay?: boolean
} & (
  | { presentation: 'page'; layout: PageLayout }
  | { presentation?: 'panel' | 'rows' | 'chart' | 'inline'; rowCount?: number }
)

/**
 * The one loading pattern. Every placeholder takes its space at once and
 * becomes visible after a short delay (`.loading-reveal`), so a fast load
 * never flashes a skeleton and a slow one never shifts the layout.
 */
export function LoadingState(props: LoadingStateProps) {
  const { label, className, announce = true, delay = true } = props
  const reveal = delay && 'loading-reveal'
  const status = announce ? { role: 'status', 'aria-live': 'polite' as const } : {}

  if (props.presentation === 'page') {
    return (
      <div className={cn(reveal, className)} {...status} aria-busy="true">
        <span className="sr-only">{label}</span>
        <PageSkeleton layout={props.layout} />
      </div>
    )
  }

  const presentation = props.presentation ?? 'panel'
  const rowCount = props.rowCount ?? 3
  if (presentation === 'inline') {
    return (
      <span className={cn(reveal, 'inline-flex items-center gap-2 text-muted', className)} {...status}>
        <span className="loading-dot" aria-hidden="true" />
        {label}
      </span>
    )
  }

  return (
    <Card
      className={cn(reveal, 'bg-surface p-4', presentation === 'chart' && 'min-h-[260px] p-5', className)}
      {...status}
      aria-busy="true"
    >
      <div className="flex items-center gap-3">
        <BarChart3 className="size-5 shrink-0 text-muted" aria-hidden="true" />
        <p className="text-sm font-bold text-text">{label}</p>
      </div>
      {presentation === 'rows' ? (
        <div className="mt-4 grid gap-1 overflow-hidden rounded-lg" aria-hidden="true">
          {Array.from({ length: rowCount }, (_, index) => (
            <div className="grid min-h-14 grid-cols-[32px_minmax(0,1fr)_64px] items-center gap-3 rounded-lg bg-raised px-3 py-3" key={index}>
              <Skeleton className="size-7" />
              <span className="grid gap-2"><Skeleton className="h-2.5 w-[min(260px,78%)]" /><Skeleton className="h-2 w-[min(180px,54%)]" /></span>
              <Skeleton className="h-3 w-full" />
            </div>
          ))}
        </div>
      ) : presentation === 'chart' ? (
        <div className="relative mt-4 min-h-[210px] overflow-hidden rounded-lg bg-raised" aria-hidden="true">
          <div className="absolute inset-0 grid grid-rows-4 [&>span]:border-b [&>span]:border-dashed [&>span]:border-line"><span /><span /><span /><span /></div>
          <svg className="absolute inset-[12%_5%] h-[76%] w-[90%] text-line" viewBox="0 0 100 60" preserveAspectRatio="none">
            <polyline points="0,48 14,43 28,46 43,27 57,32 72,16 86,22 100,8" fill="none" stroke="currentColor" strokeWidth="2" vectorEffect="non-scaling-stroke" />
          </svg>
          <Skeleton className="absolute bottom-3 left-3 h-2.5 w-24" />
        </div>
      ) : (
        <div className="mt-4 grid gap-2" aria-hidden="true">
          {Array.from({ length: rowCount }, (_, index) => <Skeleton className={cn('h-9 w-full', index === rowCount - 1 && 'w-[72%]')} key={index} />)}
        </div>
      )}
    </Card>
  )
}

/** A bar inside a box that has the line height of the text it stands for. */
function Line({ size, className }: { size: 'xs' | 'sm' | 'base' | 'lg'; className?: string }) {
  const box = { xs: 'h-4', sm: 'h-5', base: 'h-6', lg: 'h-7' }[size]
  const bar = { xs: 'h-2.5', sm: 'h-3', base: 'h-3.5', lg: 'h-4' }[size]
  return <span className={cn('flex items-center', box)}><Skeleton className={cn(bar, className)} /></span>
}

/** Same box as `Panel` with a `PanelHeader`. */
function PanelSkeleton({ titleWidth, children }: { titleWidth: string; children: ReactNode }) {
  return (
    <Panel>
      <div className="px-4 pb-3"><Line size="lg" className={titleWidth} /></div>
      {children}
    </Panel>
  )
}

function Rows({ count, height }: { count: number; height: string }) {
  return (
    <div className="flex flex-col gap-1.5">
      {Array.from({ length: count }, (_, index) => (
        <div className={cn('flex items-center gap-3 rounded-lg bg-[color-mix(in_srgb,var(--raised)_32%,transparent)] px-4', height)} key={index}>
          <Skeleton className="size-7 shrink-0" />
          <span className="grid min-w-0 flex-1 gap-2"><Skeleton className="h-3 w-[min(220px,70%)]" /><Skeleton className="h-2.5 w-[min(140px,45%)]" /></span>
          <Skeleton className="h-3 w-16 shrink-0" />
        </div>
      ))}
    </div>
  )
}

function Control({ className }: { className?: string }) {
  return <Skeleton className={cn('h-[var(--control-h)]', className)} />
}

export function ScalingContentSkeleton() {
  return (
    <div className="@container grid min-w-0 gap-6" aria-hidden="true">
      <Skeleton className="h-3 w-[min(740px,86%)]" />
      <div className="grid min-w-0 gap-6 @[930px]:grid-cols-[1fr_1.18fr]">
        <div className="grid min-w-0 content-start gap-3">
          <Line size="lg" className="w-40" />
          <Control className="w-full" />
          <Control className="w-3/4" />
          <Rows count={6} height="h-14" />
        </div>
        <div className="row-start-1 grid min-w-0 content-start gap-5 @[930px]:row-auto">
          <Line size="lg" className="w-48" />
          <div className="grid grid-cols-2 gap-4 rounded-xl border border-line p-4">
            {[0, 1].map(i => <div key={i} className="flex items-center gap-3">
              <Skeleton className="size-11 shrink-0" />
              <Skeleton className="h-4 w-1/2" />
            </div>)}
            <div className="col-span-2 grid h-[clamp(190px,32cqw,320px)] content-evenly">
              {[0, 1, 2, 3, 4].map(i => <Skeleton key={i} className="h-0.5" />)}
            </div>
            <Control className="col-span-2" />
          </div>
        </div>
      </div>
    </div>
  )
}

function PageSkeleton({ layout }: { layout: PageLayout }) {
  if (layout === 'scaling') {
    return (
      <div className="grid gap-6 px-[var(--page-x)] pt-6" aria-hidden="true">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="grid gap-2"><Skeleton className="h-7 w-28" /><Skeleton className="h-3 w-44" /></div>
          <Skeleton className="h-11 w-[min(360px,100%)]" />
        </div>
        <ScalingContentSkeleton />
      </div>
    )
  }
  if (layout === 'schedule') {
    // TournamentsView: competition picker and view tabs, meta line, event title, bracket.
    return (
      <div className="grid min-w-0 gap-5 px-[var(--page-x)] py-5" aria-hidden="true">
        <div className="grid gap-y-3 pb-4">
          <div className="flex flex-wrap items-end gap-x-4 gap-y-3">
            <div className="grid gap-1"><Line size="sm" className="w-24" /><Control className="w-[min(312px,80vw)]" /></div>
            <div className="flex gap-1.5"><Control className="w-20" /><Control className="w-24" /></div>
          </div>
          <div className="flex flex-wrap items-center gap-3"><Line size="xs" className="w-56" /><Skeleton className="h-8 w-20" /></div>
        </div>
        <Line size="lg" className="w-56" />
        <div className="grid min-h-[340px] grid-cols-[repeat(auto-fill,minmax(212px,1fr))] content-start gap-x-11 gap-y-3 bg-surface p-4">
          {Array.from({ length: 6 }, (_, index) => <Skeleton className="h-[70px]" key={index} />)}
        </div>
      </div>
    )
  }

  if (layout === 'ledger') {
    // MatchesView: count line, filters, then event groups of two-line series rows.
    return (
      <div className="flex min-w-0 flex-col gap-3 px-[var(--page-x)] pt-2" aria-hidden="true">
        <div className="flex items-baseline gap-3 max-lg:order-1"><Line size="lg" className="w-28" /><Line size="xs" className="w-48" /></div>
        <div className="grid items-end gap-2 lg:grid-cols-[minmax(7.5rem,.7fr)_minmax(11.25rem,1fr)_minmax(12.5rem,1.3fr)]">
          <Control className="max-lg:hidden" /><Control /><Control className="max-lg:hidden" />
        </div>
        <div className="grid rounded-md bg-surface max-lg:order-2">
          {[3, 2].map((count, group) => (
            <div className="grid" key={group}>
              <div className="px-4 pt-3 pb-1"><Line size="xs" className="w-32" /></div>
              {Array.from({ length: count }, (_, index) => (
                <div className="grid gap-1 border-t border-line/60 px-4 py-2 first:border-0 lg:grid-cols-[6.5rem_minmax(18rem,30rem)_1fr] lg:gap-x-4" key={index}>
                  <Line size="xs" className="w-20" />
                  <div className="grid gap-1">
                    {[0, 1].map((line) => <div className="flex h-6 items-center gap-2" key={line}><Skeleton className="size-6 shrink-0" /><Skeleton className="h-3 w-1/2" /><Skeleton className="ml-auto h-3 w-20" /></div>)}
                  </div>
                  <Line size="xs" className="w-56 self-center max-lg:hidden" />
                </div>
              ))}
            </div>
          ))}
        </div>
      </div>
    )
  }

  if (layout === 'regions') {
    // RegionsView: view switch, depth choice, headline, the two-region duel, standings.
    return (
      <div className="flex min-w-0 flex-col gap-3 px-[var(--page-x)] pt-2" aria-hidden="true">
        <Skeleton className="h-9 w-full sm:w-72" />
        <div className="flex gap-2">{Array.from({ length: 4 }, (_, index) => <Skeleton className="h-9 w-16" key={index} />)}</div>
        <Line size="lg" className="w-56" />
        <div className="grid gap-3 rounded-xl bg-surface p-4">
          <div className="flex justify-between"><Control className="w-24" /><Control className="w-24" /></div>
          {[0, 1, 2].map(index => <Skeleton className="h-3" key={index} />)}
        </div>
        <PanelSkeleton titleWidth="w-48"><Rows count={6} height="h-[88px]" /></PanelSkeleton>
      </div>
    )
  }

  if (layout === 'ranking') {
    // TeamsView: the scope line, then ranked team rows: rank, mark, name and
    // league, Power history (wide screens), Power and the last five results.
    return (
      <div className="grid min-w-0 gap-3 px-[var(--page-x)]" aria-hidden="true">
        <Line size="xs" className="w-36" />
        <div className="grid gap-2">
          {Array.from({ length: 10 }, (_, index) => (
            <div className="flex h-20 min-w-0 items-center gap-3 rounded-lg border border-line px-3 lg:h-[3.125rem]" key={index}>
              <Skeleton className="h-7 w-6 shrink-0" />
              <Skeleton className="size-7 shrink-0" />
              <div className="grid w-32 shrink-0 gap-1.5"><Skeleton className="h-3 w-full" /><Skeleton className="h-2.5 w-10" /></div>
              <Skeleton className="hidden h-5 flex-1 lg:block" />
              <Skeleton className="ml-auto h-4 w-12 shrink-0 lg:ml-0" />
              <div className="hidden shrink-0 gap-1 sm:flex">{Array.from({ length: 5 }, (_, chip) => <Skeleton className="h-5 w-7" key={chip} />)}</div>
            </div>
          ))}
        </div>
      </div>
    )
  }

  // Lists under a page title: a filter row, then rows.
  return (
    <div className="flex min-w-0 flex-col gap-3 px-[var(--page-x)] pt-2" aria-hidden="true">
      <div className="flex flex-wrap gap-2">
        {Array.from({ length: 5 }, (_, index) => <Control className="w-16" key={index} />)}
        <Control className="min-w-40 flex-1" />
      </div>
      <Line size="xs" className="w-56" />
      <div className="grid rounded-lg bg-surface">
        <Rows count={10} height="h-14" />
      </div>
    </div>
  )
}
