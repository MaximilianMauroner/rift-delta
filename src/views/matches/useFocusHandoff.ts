import { useCallback, useEffect, useRef, useState, type RefObject, type SyntheticEvent } from 'react'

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
    // A dialog takes focus that is lost inside it, so focus on the dialog itself still counts as lost.
    if (control.current.isConnected || (active && active !== document.body && !active.matches('[role=dialog]'))) {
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

/**
 * Retry for a view whose data hooks load once per mount. The parent gives the
 * view `attempt` as its key, so Retry mounts it again, and passes it `heldRef`.
 */
export function useRemountRetry() {
  const [attempt, setAttempt] = useState(0)
  const heldRef = useRef(false)
  const retry = useCallback((event: SyntheticEvent<HTMLElement>) => {
    heldRef.current = document.activeElement === event.currentTarget
    setAttempt((value) => value + 1)
  }, [])
  return { attempt, heldRef, retry }
}

/** In the view that Retry mounted again: takes back the focus Retry held, once `find` returns where it belongs. */
export function useHeldFocus(heldRef: RefObject<boolean>, find: () => HTMLElement | null | undefined) {
  const focused = useRef<HTMLElement | null>(null)
  useEffect(() => {
    if (!heldRef.current) return
    const active = document.activeElement
    if (active && active !== document.body) {
      // The old Retry button is gone by now, so any other focus is where the reader moved it.
      if (active !== focused.current) heldRef.current = false
      return
    }
    const target = find()
    if (!target) return
    focused.current = target
    // A stored failure can show its Retry for one render before the new load removes it, so only other targets end this.
    if (target.tagName !== 'BUTTON') heldRef.current = false
    if (target.tabIndex < 0) target.tabIndex = -1
    target.focus()
  })
}
