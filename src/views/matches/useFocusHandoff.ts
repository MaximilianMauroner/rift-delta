import { useEffect, useRef, type SyntheticEvent } from 'react'

/**
 * For a control that goes away when it is used, such as Retry or Clear filters.
 * Call the returned function in its click handler. Once the control is gone and
 * nothing else has taken focus, focus moves to what `find` returns. `find` can
 * return null while the new content loads. A control without focus never moves it.
 */
export function useFocusHandoff(find: () => HTMLElement | null | undefined) {
  const control = useRef<HTMLElement | null>(null)
  useEffect(() => {
    const active = document.activeElement
    if (!control.current || active === control.current) return
    if (control.current.isConnected || (active && active !== document.body)) {
      control.current = null
      return
    }
    const target = find()
    if (!target) return
    control.current = null
    // A heading is not focusable by itself.
    if (target.tabIndex < 0) target.tabIndex = -1
    target.focus()
  })
  return (event: SyntheticEvent<HTMLElement>) => {
    control.current = document.activeElement === event.currentTarget ? event.currentTarget : null
  }
}
