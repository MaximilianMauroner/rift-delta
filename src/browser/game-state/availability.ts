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
  try {
    if (empty) window.sessionStorage.setItem(KEY, '1')
    else window.sessionStorage.removeItem(KEY)
  } catch { /* Storage is optional. */ }
}
