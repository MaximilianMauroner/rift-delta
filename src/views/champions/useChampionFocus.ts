import { useLayoutEffect, type RefObject } from 'react'
import type { ChampionsRouteState } from '../../browser/champions/navigation'
import { noteInHistory } from '../../browser/navigation'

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
 * `loading` is set until the champion's page has arrived and taken focus.
 */
export type FocusedState = Pick<ChampionsRouteState, 'role' | 'championId'>
  & { filter?: string; roleTab?: boolean; held?: FocusOptions; loading?: boolean }

/**
 * `name` is the control's `data-opener`, which tells it apart when several on one page open the same champion.
 * `held` is how it held focus, if it did.
 */
type Opener = { role: string; championId: number; name: string; held?: FocusOptions }

/** Notes the control that opens a champion in the list's own history entry, where it survives a reload. Call it before leaving the list. */
export function noteOpener(role: string, championId: number) {
  const name = document.activeElement?.closest<HTMLElement>('[data-champion]')?.dataset.opener ?? ''
  noteInHistory({ championOpener: { role, championId, name, held: heldFocus() } satisfies Opener })
}

function notedOpener(championId: number | null) {
  const noted = window.history.state?.championOpener as Opener | undefined
  return noted?.championId === championId ? noted : undefined
}

/** How the control that opened the champion held focus, once its list is the current history entry again. */
export const notedFocus = (championId: number) => notedOpener(championId)?.held

const championControls = (key: string) => [...document.querySelectorAll<HTMLElement>(`[data-champion="${key}"]`)]

/** The control in the current list that opened the champion, or else another one that opens it. */
function findOpener(from: FocusedState) {
  const { role, name } = notedOpener(from.championId) ?? { role: from.role, name: '' }
  const controls = championControls(championFocusKey(role, from.championId!))
  const named = (wanted: string) => controls.find(control => (control.dataset.opener ?? '') === wanted)
  return named(name) ?? named('') ?? controls[0]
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
    if (moved && championId !== null) previousRef.current = { role, championId, held, loading: true }
    if (!ready) return
    let stopWaiting: (() => void) | undefined

    /** Returns false while the list that should hold the control is still loading. */
    function focusOpener() {
      const opener = from.championId === null ? undefined : findOpener(from)
      if (!opener && document.querySelector('[data-list-loading]')) return false
      const listed = from.championId === null ? undefined : championControls(championFocusKey(role, from.championId))[0]
      ;(opener ?? listed ?? listHeading.current)?.focus(held)
      return true
    }

    // Going back remounts the list in the same turn, so wait for the frame that shows the final rows.
    const frame = requestAnimationFrame(() => {
      // Changing the role on the champion's page keeps the row it was opened from.
      previousRef.current = { role: moved ? role : from.role, championId }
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
