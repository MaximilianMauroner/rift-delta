import type { ComponentProps } from 'react'
import { ChevronDown, CircleHelp } from 'lucide-react'

/**
 * The text controls: small accent text that opens, adds or acts on content in
 * place, without the weight of a bordered Button. One look for all of them
 * (colour, size, weight, height, hover, focus); the icon says which role:
 *
 * - TextToggle / TextSummary open and close content in place. A trailing
 *   chevron points down while closed and flips when open.
 * - TextToggle also ends a list as "Show N more": the same chevron says more
 *   rows open below. Leave `expanded` unset when the rows cannot fold back.
 * - With `help`, a leading help icon replaces the chevron, for the "how to
 *   read this" explainers (Explain uses it too).
 * - TextButton is an inline action ("Unpin"), with no icon.
 *
 * Two roles differ on purpose. TextSwitch turns a display option on or off,
 * so it shows its state as a track and stays muted until on. SectionSummary
 * is the title of a closed section, so it reads as a heading (body size, text
 * colour, chevron at the row's end) rather than as a link. All of them share
 * the height (--control-h), weight and the global focus ring.
 */
type Marks = { help?: boolean }

/** Joined, not merged with cn: tailwind-merge reads `text-toggle` as a text
    colour and would drop it when a caller passes one. */
const classes = (base: string, className?: string) => className ? base + ' ' + className : base

function Label({ help, children }: Marks & { children: ComponentProps<'button'>['children'] }) {
  return help
    ? <><CircleHelp size={14} aria-hidden="true" />{children}</>
    : <>{children}<ChevronDown size={14} className="text-chevron" aria-hidden="true" /></>
}

/** Opens or closes content in place, or shows more rows of a list. */
export function TextToggle({ expanded, help, className, children, type = 'button', ...props }: Omit<ComponentProps<'button'>, 'aria-expanded'> & Marks & { expanded?: boolean }) {
  return (
    <button type={type} className={classes('text-toggle', className)} aria-expanded={expanded} {...props}>
      <Label help={help}>{children}</Label>
    </button>
  )
}

/** The summary of a small <details> that opens extra detail in place. */
export function TextSummary({ help, className, children, ...props }: ComponentProps<'summary'> & Marks) {
  return <summary className={classes('text-toggle', className)} {...props}><Label help={help}>{children}</Label></summary>
}

/** An inline text action. */
export function TextButton({ className, type = 'button', ...props }: ComponentProps<'button'>) {
  return <button type={type} className={classes('text-toggle', className)} {...props} />
}

/** Turns a display option on or off. */
export function TextSwitch({ pressed, className, type = 'button', ...props }: Omit<ComponentProps<'button'>, 'aria-pressed'> & { pressed: boolean }) {
  return <button type={type} className={classes('text-switch', className)} aria-pressed={pressed} {...props} />
}

/** The title row of a closed-by-default section. */
export function SectionSummary({ className, children, ...props }: ComponentProps<'summary'>) {
  return (
    <summary className={classes('section-summary', className)} {...props}>
      {children}<ChevronDown size={16} className="text-chevron" aria-hidden="true" />
    </summary>
  )
}
