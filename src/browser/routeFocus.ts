import type { AppMode } from '../shared/routes'
import { readMode } from './navigation'

let stopWatching = () => {}

/**
 * After an in-app route change, moves focus to <main> once the control that had
 * it is gone. Pages arrive in steps, so it watches until the reader's next
 * input. Focus that a view or the search field already holds stays there.
 */
export function keepRouteFocus(from: AppMode) {
  stopWatching()
  // Champions returns focus to the champion's name or its row in the list.
  if (from === 'champions' && readMode() === from) return
  const check = () => requestAnimationFrame(() => requestAnimationFrame(() => {
    if (document.activeElement === document.body) document.getElementById('main-content')?.focus({ preventScroll: true })
  }))
  const observer = new MutationObserver(check)
  stopWatching = () => {
    observer.disconnect()
    window.removeEventListener('pointerdown', stopWatching, true)
    window.removeEventListener('keydown', stopWatching, true)
  }
  observer.observe(document.body, { childList: true, subtree: true })
  check()
  window.addEventListener('pointerdown', stopWatching, true)
  window.addEventListener('keydown', stopWatching, true)
}
