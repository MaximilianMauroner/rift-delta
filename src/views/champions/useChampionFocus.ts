import { useLayoutEffect, type RefObject } from 'react'
import type { ChampionsRouteState } from '../../browser/champions/navigation'

export const championFocusKey = (role: string, championId: number) => `${role}-${championId}`

/** What the reader last opened. `loading` is set until the champion's page has arrived and taken focus. */
export type FocusedState = Pick<ChampionsRouteState, 'role' | 'championId'> & { loading?: boolean }

/** `name` is the control's `data-opener`, which tells it apart when several on one page open the same champion. */
type Opener = { role: string; championId: number; name: string }

/** Notes the control that opens a champion in the list's own history entry, where it survives a reload. Call it before leaving the list. */
export function noteOpener(role: string, championId: number) {
  const name = document.activeElement?.closest<HTMLElement>('[data-champion]')?.dataset.opener ?? ''
  window.history.replaceState({ ...window.history.state, championOpener: { role, championId, name } satisfies Opener }, '')
}

/** The control in the current list that opened the champion, or else another one that opens it. */
function findOpener(from: FocusedState) {
  const noted = window.history.state?.championOpener as Opener | undefined
  const { role, name } = noted && noted.championId === from.championId ? noted : { role: from.role, name: '' }
  const controls = [...document.querySelectorAll<HTMLElement>(`[data-champion="${championFocusKey(role, from.championId!)}"]`)]
  const named = (wanted: string) => controls.find(control => (control.dataset.opener ?? '') === wanted)
  return named(name) ?? named('') ?? controls[0]
}

const focusIsFree = () => !document.activeElement || document.activeElement === document.body

/**
 * Opening a champion or going back replaces the control that had focus. Moves
 * focus to the champion's name, or back to the control that opened it. Focus
 * that is still somewhere, such as in the search field, stays where it is.
 * `previousRef` lives in the route, because going back remounts the content.
 */
export function useChampionFocus(
  { role, championId }: ChampionsRouteState, previousRef: RefObject<FocusedState>,
  ready: boolean, listHeading: RefObject<HTMLHeadingElement | null>,
) {
  // With the render, not after it: a reader can go back as soon as the page is visible.
  useLayoutEffect(() => {
    const from = previousRef.current
    if (from.championId === championId && !from.loading) return
    // Noted before the page arrives, so going back early still finds the way.
    if (championId !== null) previousRef.current = { role, championId, loading: true }
    if (!ready) return
    let stopWaiting: (() => void) | undefined

    /** Returns false while the list that should hold the control is still loading. */
    function focusOpener() {
      const opener = from.championId === null ? undefined : findOpener(from)
      if (!opener && document.querySelector('[data-list-loading]')) return false
      ;(opener ?? listHeading.current)?.focus()
      return true
    }

    // Going back remounts the list in the same turn, so wait for the frame that shows the final rows.
    const frame = requestAnimationFrame(() => {
      previousRef.current = { role, championId }
      if (!focusIsFree()) return
      if (championId !== null) {
        // Without data the message takes the place of the champion's name.
        const target = document.querySelector<HTMLElement>('.ch-detail h1') ?? document.querySelector<HTMLElement>('[data-champion-failed]')
        if (target) target.tabIndex = -1
        target?.focus({ preventScroll: true })
      } else if (!focusOpener()) {
        const list = new MutationObserver(() => { if (focusOpener()) stopWaiting?.() })
        stopWaiting = () => {
          list.disconnect()
          document.removeEventListener('focusin', stopWaiting!)
        }
        list.observe(document.body, { childList: true, subtree: true })
        // A reader who moves on in the meantime is not pulled back.
        document.addEventListener('focusin', stopWaiting)
      }
    })
    return () => {
      cancelAnimationFrame(frame)
      stopWaiting?.()
    }
  }, [championId, listHeading, previousRef, ready, role])
}
