import type { CSSProperties, ReactNode } from 'react'
import { cn } from '../shared/utils'
import type { Verdict } from '../shared/verdict'

/**
 * Matchday parts shared by every view: the header that leads a page with the
 * selected champion or team, head-to-head bars that carry their interval, and
 * the plain verdict words.
 *
 * Colour rule for all of them: a fill appears only where the interval of the
 * data supports it. Blue is the row's own side of a result, red is the other
 * side, and neither ever means map side.
 */

const VERDICT_WORDS: Record<Verdict, string> = {
  edge: 'Clear edge',
  loss: 'Clear loss',
  close: 'Too close to call',
  thin: 'Not enough games',
}

export function VerdictPlate({ verdict, words, className }: { verdict: Verdict; words?: Partial<Record<Verdict, string>>; className?: string }) {
  return <span className={cn('md-verdict', className)} data-verdict={verdict}>{words?.[verdict] ?? VERDICT_WORDS[verdict]}</span>
}

const clamp = (value: number) => Math.max(0, Math.min(100, value))

/**
 * A result split on a 0 to 100% axis. Blue is the row's own share and red the
 * other side's. The edge between them blurs across the interval, so a sharp
 * edge is a sure number and a long blur is not. The marker is the expected
 * split. A thin sample is drawn hollow.
 */
export function SplitBar({ low, high, expected, thin = false, label, className }: {
  low: number
  high: number
  expected?: number | null
  thin?: boolean
  label: string
  className?: string
}) {
  const start = clamp(low * 100)
  const end = clamp(high * 100)
  return (
    <span className={cn('md-split', className)} data-thin={thin || undefined} role="img" aria-label={label}>
      <i className="md-split-own" style={{ width: `${start}%` }} />
      <i className="md-split-blur" style={{ left: `${start}%`, width: `${Math.max(0, end - start)}%` }} />
      <i className="md-split-other" style={{ left: `${end}%` }} />
      {expected === null || expected === undefined ? null : <i className="md-split-mark" style={{ left: `${clamp(expected * 100)}%` }} />}
    </span>
  )
}

/**
 * A rate against a reference on a zoomed axis. When the interval clears the
 * reference, the bar is solid from the reference to the near bound and fades
 * out to the far bound. When the interval includes the reference, the bar is
 * the plain interval with no side colour. A thin sample is an outline.
 */
export function HazeBar({ value, low, high, min, max, reference = 0.5, thin = false, plain = false, label, className }: {
  value: number
  low: number
  high: number
  min: number
  max: number
  reference?: number
  thin?: boolean
  /** Draws the open interval even when it clears the reference: for results that carry no verdict. */
  plain?: boolean
  label: string
  className?: string
}) {
  const at = (point: number) => max > min ? clamp(((point - min) / (max - min)) * 100) : 50
  const [a, b, mid] = [at(low), at(high), at(reference)]
  const state = thin ? 'thin' : plain ? 'open' : low > reference ? 'own' : high < reference ? 'other' : 'open'
  // An end past the zoomed axis gets an arrow cap, so a cut bar is not read as the range's end.
  const clipLow = low < min
  const clipHigh = high > max
  const clipped = clipLow || clipHigh ? ` The range runs past the ${clipLow && clipHigh ? 'both ends' : clipLow ? 'left end' : 'right end'} of the zoomed scale.` : ''
  return (
    <span className={cn('md-haze', className)} data-state={state} role="img" aria-label={label + clipped} style={{ '--md-ref': `${mid}%` } as CSSProperties}>
      {state === 'own' ? <><i className="md-haze-solid" style={{ left: `${mid}%`, width: `${a - mid}%` }} /><i className="md-haze-fade" style={{ left: `${a}%`, width: `${b - a}%` }} /></> : null}
      {state === 'other' ? <><i className="md-haze-fade" style={{ left: `${a}%`, width: `${b - a}%` }} /><i className="md-haze-solid" style={{ left: `${b}%`, width: `${mid - b}%` }} /></> : null}
      {state === 'open' || state === 'thin' ? <i className="md-haze-open" style={{ left: `${a}%`, width: `${Math.max(1, b - a)}%` }} /> : null}
      <i className="md-haze-point" style={{ left: `${at(value)}%` }} />
      {clipLow ? <i className="md-haze-clip" data-end="low" /> : null}
      {clipHigh ? <i className="md-haze-clip" data-end="high" /> : null}
    </span>
  )
}

/** Tick labels for the axis a column of `HazeBar`s shares. */
export function HazeAxis({ ticks, min, max, format, className }: { ticks: number[]; min: number; max: number; format: (tick: number) => string; className?: string }) {
  return (
    <span className={cn('md-haze-axis', className)} aria-hidden="true">
      {ticks.map((tick) => <i key={tick} style={{ left: `${clamp(((tick - min) / (max - min)) * 100)}%` }}>{format(tick)}</i>)}
    </span>
  )
}

/**
 * The header that leads a page: who is selected, one plain sentence about
 * them, and their numbers on a rail. `selected` draws the gold frame, which is
 * reserved for the reader's selection.
 */
export function MatchdayHeader({ media, selected = false, title, tags, say, rail, children, className, headingLevel = 2, ...props }: {
  media?: ReactNode
  selected?: boolean
  title: ReactNode
  tags?: ReactNode
  say?: ReactNode
  rail?: ReactNode
  children?: ReactNode
  className?: string
  headingLevel?: 1 | 2 | 3
} & Omit<React.ComponentProps<'section'>, 'title' | 'children'>) {
  const Heading = `h${headingLevel}` as const
  return (
    <section className={cn('md-head', className)} {...props}>
      {media ? <div className="md-head-media" data-selected={selected || undefined}>{media}</div> : null}
      <div className="md-head-main">
        <Heading className="md-head-title"><span>{title}</span>{tags}</Heading>
        {say ? <p className="md-head-say">{say}</p> : null}
        {children}
      </div>
      {rail ? <dl className="md-rail">{rail}</dl> : null}
    </section>
  )
}

export function RailStat({ value, label, lead = false }: { value: ReactNode; label: ReactNode; lead?: boolean }) {
  return (
    <div className="md-rail-stat" data-lead={lead || undefined}>
      <dd>{value}</dd>
      <dt>{label}</dt>
    </div>
  )
}

/** A skewed ink plate for a short code: a role, a tier letter, a team code. */
export function TagPlate({ children, className, ...props }: React.ComponentProps<'span'>) {
  return <span className={cn('md-tag', className)} {...props}>{children}</span>
}

/** Section heading: condensed capitals, with a plain note beside it. */
export function SectionHead({ title, note, action, id, level = 3, className }: {
  title: ReactNode
  note?: ReactNode
  action?: ReactNode
  id?: string
  level?: 2 | 3 | 4
  className?: string
}) {
  const Heading = level === 2 ? 'h2' : level === 3 ? 'h3' : 'h4'
  return (
    <div className={cn('md-section-head', className)}>
      <Heading id={id}>{title}</Heading>
      {note ? <span className="md-section-note">{note}</span> : null}
      {action ? <span className="md-section-action">{action}</span> : null}
    </div>
  )
}

/** An outlined plate that says why there is nothing to show and what to do. */
export function StatePlate({ title, children, actions, className, ...props }: {
  title: ReactNode
  children?: ReactNode
  actions?: ReactNode
  className?: string
} & Omit<React.ComponentProps<'div'>, 'title' | 'children'>) {
  return (
    <div className={cn('md-state', className)} {...props}>
      <b>{title}</b>
      {children ? <p>{children}</p> : null}
      {actions ? <div className="md-state-actions">{actions}</div> : null}
    </div>
  )
}

/** The reading key or caveat under a section. */
export function KeyNote({ children, className, ...props }: React.ComponentProps<'p'>) {
  return <p className={cn('md-key', className)} {...props}>{children}</p>
}

/** Placeholder head-to-head rows. The bars arrive in place. */
export function HeadToHeadSkeleton({ rows = 3, label }: { rows?: number; label: string }) {
  return (
    <div className="md-h2h loading-reveal" role="status" aria-busy="true">
      <span className="sr-only">{label}</span>
      {Array.from({ length: rows }, (_, index) => (
        <div className="md-h2h-row md-h2h-skeleton" key={index} aria-hidden="true">
          <i className="md-sk" style={{ width: 28 }} />
          <i className="md-sk md-sk-bar" />
          <i className="md-sk" style={{ width: `${[60, 44, 72][index % 3]}%` }} />
        </div>
      ))}
    </div>
  )
}
