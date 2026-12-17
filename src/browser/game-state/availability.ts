import { useSyncExternalStore } from 'react'
/**
 * Whether the last Scaling visit in this tab found no published game-state
 * data. The navigation reads it to mark Scaling without a request of its own;
 * until Scaling has been opened once, nothing is known and nothing is shown.
 */
const KEY = 'scaling.empty'

export function scalingKnownEmpty(): boolean {
  try { return window.sessionStorage.getItem(KEY) === '1' } catch { return false }
}

export function rememberScalingEmpty(empty: boolean) {
  if (empty === scalingKnownEmpty()) return
  try {
    if (empty) window.sessionStorage.setItem(KEY, '1')
    else window.sessionStorage.removeItem(KEY)
  } catch { /* Storage is optional. */ }
  window.dispatchEvent(new Event(CHANGE))
}

const CHANGE = 'scalingavailability'

function subscribe(listener: () => void) {
  window.addEventListener(CHANGE, listener)
  return () => window.removeEventListener(CHANGE, listener)
}

/** The navigation hint's view of `scalingKnownEmpty`, updated as soon as Scaling learns more. */
export function useScalingKnownEmpty() {
  return useSyncExternalStore(subscribe, scalingKnownEmpty, () => false)
}
