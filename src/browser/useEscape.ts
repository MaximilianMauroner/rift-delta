import { useEffect } from 'react'

/**
 * Escape closes a disclosure panel that is open, and focus returns to the
 * button that opened it, so the panel never traps a keyboard reader.
 */
export function useEscape(open: boolean, close: () => void, triggerSelector: string) {
  useEffect(() => {
    if (!open) return
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      close()
      document.querySelector<HTMLElement>(triggerSelector)?.focus()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, close, triggerSelector])
}
