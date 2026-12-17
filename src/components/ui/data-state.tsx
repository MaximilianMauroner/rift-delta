import type { ReactNode } from 'react'

export function DataState({
  icon,
  title,
  action,
  children,
}: {
  icon: ReactNode
  title: string
  action?: ReactNode
  children?: ReactNode
}) {
  return (
    <div className="md-data-state">
      <span className="md-data-state-icon" aria-hidden="true">{icon}</span>
      <h3>{title}</h3>
      {children ? <p>{children}</p> : null}
      {action ? <div className="mt-2 flex flex-wrap gap-2">{action}</div> : null}
    </div>
  )
}
