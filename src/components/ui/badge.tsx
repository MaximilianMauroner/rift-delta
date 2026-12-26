import * as React from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { cva, type VariantProps } from 'class-variance-authority'
import { cn } from '../../shared/utils'

/**
 * Every small labelled chip in the product, in three looks with one meaning
 * each: neutral (a status or label), preview (dashed: provisional, forecast or
 * hypothetical content, never a recorded result) and emphasis (filled: the one
 * chip a row leads with, such as Live or a podium rank). Win and loss are result
 * marks, not chips: they always carry their W or L letter, so colour is never
 * the only cue. Tier chips are a separate data mark (TierChip below).
 */
const badgeVariants = cva(
  'inline-flex max-w-full items-center gap-1 overflow-hidden rounded-md border px-1.5 py-0.5 text-xs font-semibold whitespace-nowrap',
  {
    variants: {
      variant: {
        neutral: 'border-transparent bg-raised text-text',
        preview: 'border-dashed border-[var(--forecast)] bg-transparent text-[var(--forecast)]',
        emphasis: 'border-transparent bg-text font-bold text-ground',
        /* Match outcome marks. Always carry their W or L letter. */
        win: 'border-transparent bg-own font-bold text-[var(--own-ink)]',
        loss: 'border-transparent bg-other font-bold text-[var(--other-ink)]',
      },
      size: {
        default: '',
        /* Square tier and result marks, sized to align with a table row. */
        mark: 'grid size-[var(--mark-size,1.375rem)] place-items-center px-0 py-0 text-center [--mark-size:1.375rem]',
      },
    },
    defaultVariants: { variant: 'neutral', size: 'default' },
  },
)

function Badge({ className, variant, size, ...props }: React.ComponentProps<'span'> & VariantProps<typeof badgeVariants>) {
  return <span data-slot="badge" className={cn(badgeVariants({ variant, size, className }))} {...props} />
}

export function CountBadge({ children }: { children: ReactNode }) {
  return (
    <Badge className="w-fit shrink-0 justify-self-start text-xs text-muted tabular-nums">
      {children}
    </Badge>
  )
}

export function TierChip({ tier }: { tier: 'S' | 'A' | 'B' | 'C' }) {
  return <span className="tier-chip inline-grid h-[1.375rem] min-w-7 place-items-center px-1.5 text-xs" aria-label={`${tier} tier`} style={{ '--tier-color': `var(--tier-${tier.toLowerCase()})` } as CSSProperties}>{tier}</span>
}

export { Badge }
