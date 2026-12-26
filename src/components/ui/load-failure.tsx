import type { ReactNode } from 'react'
import { focusSectionHeading } from '../../browser/focus'
import { plainError } from '../../shared/errors'
import { cn } from '../../shared/utils'
import { Button } from './button'

/** Loads failed data again. The button goes while it loads, so focus moves to the section heading first. */
export function RetryButton({ onRetry, children = 'Retry' }: { onRetry: () => void; children?: ReactNode }) {
  return (
    <Button type="button" variant="outline" onClick={(event) => {
      focusSectionHeading(event.currentTarget)
      onRetry()
    }}>{children}</Button>
  )
}

/** One failed part of a page: what went wrong in plain words, and Retry when asking again can help. */
export function LoadFailure({ failure, note, className }: {
  failure: { message: string; retry?: () => void }
  note?: string
  className?: string
}) {
  return (
    <div role="alert" className={cn('grid justify-items-start gap-2 text-sm text-muted', className)}>
      <p>{plainError(failure.message)}{note ? ` ${note}` : ''}</p>
      {failure.retry ? <RetryButton onRetry={failure.retry} /> : null}
    </div>
  )
}
