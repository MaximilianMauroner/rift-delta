import { cn } from '../../shared/utils'

/**
 * The one Compare control for team and region rows: a labelled checkbox that
 * leaves the picked look to its row. Rankings and Regions used
 * to ship two different controls for the same action. On phones the label
 * sits under the checkbox, like the tab bar captions, so the control stays
 * narrow without becoming an unlabelled square.
 */
export function CompareToggle({
  picked,
  onToggle,
  label,
  className,
}: {
  picked: boolean
  onToggle: () => void
  label: string
  className?: string
}) {
  return (
    <label
      className={cn(
        // No box of its own: the row shows the picked state, so the control is
        // a plain checkbox and its word, and a column of them stays quiet.
        'inline-flex h-control-sm cursor-pointer items-center justify-center gap-1.5 rounded-sm px-1 text-xs font-semibold whitespace-nowrap select-none max-sm:[&>span]:sr-only',
        picked ? 'text-text' : 'text-muted hover:text-text',
        className,
      )}
      data-slot="compare-toggle"
      data-row-click-exclude
    >
      <input type="checkbox" className="size-4 accent-[var(--focus)]" checked={picked} onChange={onToggle} aria-label={`Compare ${label}`} />
      <span>Compare</span>
    </label>
  )
}
