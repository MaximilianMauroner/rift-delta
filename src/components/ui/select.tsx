import * as React from 'react'
import { ChevronDown } from 'lucide-react'
import { cn } from '../../shared/utils'

function Select({ className, children, ...props }: React.ComponentProps<'select'>) {
  return (
    <span className="relative inline-flex min-w-0">
      <select
        data-slot="select"
        className={cn(
          'h-control min-w-[7.5rem] max-w-[min(16.25rem,100vw-2rem)] appearance-none rounded-md border border-field-line bg-raised px-3 py-1 pr-8 text-sm text-text transition-colors duration-150 hover:border-muted aria-invalid:border-down disabled:cursor-not-allowed disabled:opacity-45',
          className,
        )}
        {...props}
      >
        {children}
      </select>
      <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted" aria-hidden="true" />
    </span>
  )
}

export { Select }
