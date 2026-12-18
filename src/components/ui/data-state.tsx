import type { ComponentProps, ReactNode } from 'react'
import { cn } from '../../shared/utils'

/**
 * The one empty, missing and error state: an outlined plate with an optional
 * icon, a title, a line of text and actions. `StatePlate` in matchday.tsx is
 * this component with a `<b>` title for states inside a table or list.
 */
export function DataState({
  icon,
  title,
  titleAs: Title = 'h3',
  action,
  children,
  className,
  ...props
}: {
  icon?: ReactNode
  title: ReactNode
  /** The title element. A state that opens a page section is an h2; one inside a table or list is plain bold text. */
  titleAs?: 'h2' | 'h3' | 'b'
  action?: ReactNode
  children?: ReactNode
  className?: string
} & Omit<ComponentProps<'div'>, 'title' | 'children'>) {
  return (
    <div className={cn('md-data-state', className)} data-icon={icon ? '' : undefined} {...props}>
      {icon ? <span className="md-data-state-icon" aria-hidden="true">{icon}</span> : null}
      <Title className="md-data-state-title">{title}</Title>
      {children ? <p>{children}</p> : null}
      {action ? <div className="md-data-state-actions">{action}</div> : null}
    </div>
  )
}
