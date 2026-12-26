import { useEffect, useLayoutEffect, useRef, type MouseEvent, type ReactNode } from 'react'
import { cn } from '../../shared/utils'
import './segmented.css'

export type SegmentedOption<T extends string> = {
  value: T
  label: ReactNode
  title?: string
  disabled?: boolean
  /** Names an option whose label is not text, such as an icon. */
  ariaLabel?: string
  /** Small trailing mark, such as the live dot on an ongoing split. */
  marker?: ReactNode
  /** Makes the option a link to another view; the switch becomes navigation. */
  href?: string
}

/**
 * The one row of mutually exclusive options: page views, chart measures,
 * filters. A raised track; the chosen option sits on `--active`.
 *
 * Options with `href` are links marked `aria-current="page"` inside a `<nav>`;
 * otherwise they are toggle buttons marked `aria-pressed` inside a group.
 * `size="sm"` is the compact row for panel toolbars. `fill` stretches the row
 * to its container, always or on phones only.
 *
 * `kind="view"` switches what the page shows (Results / Upcoming, Bracket /
 * Schedule). It draws as underlined tabs with no track, so a reader can tell
 * a change of view from a filter or measure, which keep the raised track.
 */
export function Segmented<T extends string>({
  value,
  options,
  onChange,
  onIntent,
  ariaLabel = 'Filter options',
  ariaLabelledBy,
  size = 'md',
  fill,
  wrap,
  kind = 'filter',
  className,
}: {
  value: T | undefined
  options: readonly SegmentedOption<T>[]
  /** Called on click. Link options receive the event, so a caller can route in place. */
  onChange?: (value: T, event: MouseEvent<HTMLElement>) => void
  /** Hover or focus on an option, for prefetching what it would show. */
  onIntent?: (value: T) => void
  ariaLabel?: string
  ariaLabelledBy?: string
  size?: 'sm' | 'md'
  fill?: boolean | 'phone'
  /** Lets a long row wrap onto more lines instead of scrolling. */
  wrap?: boolean
  /** `view` for a switch between page views, `filter` for everything else. */
  kind?: 'filter' | 'view'
  className?: string
}) {
  const row = useRef<HTMLElement>(null)
  // A long row scrolls sideways, so bring the chosen option into view when the page opens on it.
  function showChosen() {
    const track = row.current
    const item = track?.querySelector('[aria-pressed="true"], [aria-current]')
    if (!track || !item || track.scrollWidth <= track.clientWidth) return
    const outer = track.getBoundingClientRect()
    const inner = item.getBoundingClientRect()
    // Clears the fade at the edge as well as the edge itself.
    const fade = 32
    if (inner.left < outer.left + fade) track.scrollLeft += inner.left - outer.left - fade
    else if (inner.right > outer.right - fade) track.scrollLeft += inner.right - outer.right + fade
  }
  useLayoutEffect(showChosen, [value])
  // A narrower window can push it out of view again.
  useEffect(() => {
    if (!row.current) return
    const resized = new ResizeObserver(showChosen)
    resized.observe(row.current)
    return () => resized.disconnect()
  }, [])
  const links = options.some((option) => option.href !== undefined)
  const props = {
    className: cn('segmented', className),
    'data-size': size,
    'data-fill': fill === true ? 'always' : fill || undefined,
    'data-wrap': wrap || undefined,
    'data-kind': kind === 'view' ? 'view' : undefined,
    'aria-label': ariaLabelledBy ? undefined : ariaLabel,
    'aria-labelledby': ariaLabelledBy,
  }
  const items = options.map((option) => {
    const shared = {
      className: 'segmented-item',
      title: option.title,
      'aria-label': option.ariaLabel,
      onClick: onChange ? (event: MouseEvent<HTMLElement>) => onChange(option.value, event) : undefined,
      onPointerEnter: onIntent ? () => onIntent(option.value) : undefined,
      onFocus: onIntent ? () => onIntent(option.value) : undefined,
    }
    const content = <>{option.label}{option.marker}</>
    return links ? (
      <a key={option.value} {...shared} href={option.href} aria-current={value === option.value ? 'page' : undefined}>{content}</a>
    ) : (
      <button key={option.value} {...shared} type="button" disabled={option.disabled} aria-pressed={value === option.value}>{content}</button>
    )
  })
  return links ? <nav ref={row} {...props}>{items}</nav>
    : <div ref={node => { row.current = node }} role="group" {...props}>{items}</div>
}
