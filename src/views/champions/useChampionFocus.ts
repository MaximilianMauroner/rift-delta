import { useLayoutEffect, type RefObject } from 'react'
import type { ChampionsRouteState } from '../../browser/champions/navigation'

/**
 * How the control being used holds focus, as the options to hand that focus on
 * with. Read it in the event handler. Undefined when nothing holds focus:
 * Safari does not focus a button on a mouse click, so there is none to restore.
 * Only a reader who sees the focus ring is scrolled to where it goes.
 */
export function heldFocus(): FocusOptions | undefined {
  const active = document.activeElement
  if (!active || active === document.body) return undefined
  return { preventScroll: !active.matches(':focus-visible') }
}

/** After the next render, moves focus to `target` when the pressed control took it along by leaving the page or closing for input. */
export function focusIfLost(target: () => HTMLElement | null | undefined, held = heldFocus()) {
  if (!held) return
  requestAnimationFrame(() => {
    const active = document.activeElement
    // A control that was just disabled still counts as active in this frame.
    if (!active || active === document.body || active.matches(':disabled')) target()?.focus(held)
  })
}

/** The first heading in `root`, made focusable by script. */
export function headingIn(root: ParentNode | null | undefined) {
  const heading = root?.querySelector<HTMLElement>('h1, h2, h3, h4')
  if (heading) heading.tabIndex = -1
  return heading
}

export const filterTrigger = (label: string) =>
  document.querySelector<HTMLElement>(`button.ch-filter-trigger[aria-label^="${label}"]`)

export const championFocusKey = (role: string, championId: number) => `${role}-${championId}`

/**
 * What the reader last opened. `filter` names a filter that was just changed and may reload the page under itself.
 * `roleTab` says that it was one of the champion's roles.
 * `held` is the focus at that moment; without it, none moves.
 * `nth` tells the control apart when several on one page open the same champion.
 * `loading` is set until the champion's page has arrived and taken focus.
 */
export type FocusedState = Pick<ChampionsRouteState, 'role' | 'championId'>
  & { filter?: string; roleTab?: boolean; held?: FocusOptions; nth?: number; loading?: boolean }

const championControls = (key: string) => [...document.querySelectorAll<HTMLElement>(`[data-champion="${key}"]`)]

/** Which of the champion's controls holds focus. Read it before the list leaves. */
export function openedControl() {
  const control = document.activeElement?.closest<HTMLElement>('[data-champion]')
  return control ? championControls(control.dataset.champion!).indexOf(control) : 0
}

const focusIsFree = () => !document.activeElement || document.activeElement.matches('body, #main-content')

/**
 * Opening a champion or going back replaces the control that had focus. Moves
 * focus to the champion's name, or back to the control that opened it. Focus
 * that is still somewhere, such as in the search field, stays where it is.
 * A changed period or region filter gets its focus back after the reload.
 * `previousRef` lives in the route, because going back remounts the content.
 */
export function useChampionFocus(
  { role, championId }: ChampionsRouteState, previousRef: RefObject<FocusedState>,
  ready: boolean, listHeading: RefObject<HTMLHeadingElement | null>,
) {
  // With the render, not after it: a reader can go back as soon as the page is visible.
  useLayoutEffect(() => {
    const from = previousRef.current
    const { held } = from
    const moved = from.championId !== championId
    if (!moved && !from.filter && !from.roleTab && !from.loading) return
    // Noted before the page arrives, so going back early still finds the way.
    if (moved && championId !== null) previousRef.current = { role, championId, nth: from.nth, held, loading: true }
    if (!ready) return
    let stopWaiting: (() => void) | undefined

    /** Returns false while the list that should hold the control is still loading. */
    function focusOpener() {
      const controls = from.championId === null ? [] : championControls(championFocusKey(from.role, from.championId))
      const opener = controls[from.nth ?? 0] ?? controls[0]
      if (!opener && document.querySelector('[data-list-loading]')) return false
      const listed = from.championId === null ? undefined : championControls(championFocusKey(role, from.championId))[0]
      ;(opener ?? listed ?? listHeading.current)?.focus(held)
      return true
    }

    // Going back remounts the list in the same turn, so wait for the frame that shows the final rows.
    const frame = requestAnimationFrame(() => {
      // Changing the role on the champion's page keeps the row it was opened from.
      previousRef.current = { role: moved ? role : from.role, championId, nth: from.nth }
      if (!held || !focusIsFree()) return
      const control = moved ? null
        : from.roleTab ? document.querySelector<HTMLElement>('.setup-roles [aria-pressed="true"]')
          : from.filter && filterTrigger(from.filter)
      if (control) control.focus({ preventScroll: true })
      else if (championId !== null) {
        // Without data the message takes the place of the champion's name.
        const target = headingIn(document.querySelector('.ch-detail .md-head')) ?? document.querySelector<HTMLElement>('[data-champion-failed]')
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
