import * as React from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { cva, type VariantProps } from 'class-variance-authority'
import { cn } from '../../shared/utils'

/**
 * Every small labelled chip in the product. If a chip needs styling that no
 * variant here provides, add the variant rather than overriding one at the call
 * site: four distinct chip treatments used to be built inline because this file
 * only offered three.
 */
const badgeVariants = cva(
  'inline-flex max-w-full items-center gap-1 overflow-hidden rounded-md border px-1.5 py-0.5 text-xs font-semibold whitespace-nowrap',
  {
    variants: {
      variant: {
        secondary: 'border-transparent bg-raised text-text',
        warning: 'border-muted bg-transparent text-text',
        rank: 'border-transparent bg-text font-bold text-ground',
        /* Competition and event labels. */
        event: 'border-line text-muted',
        /* Match outcome. Always carries its W or L letter. */
        win: 'border-transparent bg-own font-bold text-[var(--own-ink)]',
        loss: 'border-transparent bg-other font-bold text-[var(--other-ink)]',
        /* A series in progress. Always carries the word Live. */
        live: 'border-[var(--live)] bg-[var(--live)] text-ground',
        /* Hypothetical scenario content, never a live result. */
        preview: 'border-dashed border-[var(--forecast)] bg-transparent text-[var(--forecast)]',
      },
      size: {
        default: '',
        /* Square tier and result marks, sized to align with a table row. */
        mark: 'grid size-[var(--mark-size,22px)] place-items-center px-0 py-0 text-center [--mark-size:22px]',
      },
    },
    defaultVariants: { variant: 'secondary', size: 'default' },
  },
)

function Badge({ className, variant, size, ...props }: React.ComponentProps<'span'> & VariantProps<typeof badgeVariants>) {
  return <span data-slot="badge" className={cn(badgeVariants({ variant, size, className }))} {...props} />
}

export function CountBadge({ children, variant = 'secondary' }: { children: ReactNode; variant?: 'secondary' | 'warning' }) {
  return (
    <Badge variant={variant} className="w-fit justify-self-start text-xs text-muted tabular-nums">
      {children}
    </Badge>
  )
}

export function TierChip({ tier }: { tier: 'S' | 'A' | 'B' | 'C' }) {
  return <span className="tier-chip inline-grid h-[22px] min-w-7 place-items-center px-1.5 text-xs" aria-label={`${tier} tier`} style={{ '--tier-color': `var(--tier-${tier.toLowerCase()})` } as CSSProperties}>{tier}</span>
}

export { Badge }
