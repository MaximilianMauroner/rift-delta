import { useEffect, type RefObject } from 'react'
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

/**
 * What the reader last opened. `filter` names a filter that was just changed and may reload the page under itself.
 * `roleTab` says that it was one of the champion's roles.
 * `held` is the focus at that moment; without it, none moves.
 * `nth` tells the opened row apart when two lists on one page name the champion.
 */
export type FocusedState = Pick<ChampionsRouteState, 'role' | 'championId'> & { filter?: string; roleTab?: boolean; held?: FocusOptions; nth?: number }

const championRows = (key: string) => [...document.querySelectorAll<HTMLElement>(`[data-champion="${key}"]`)]

/** Which of the champion's rows holds focus. Read it before the list leaves. */
export function openedRow() {
  const row = document.activeElement?.closest<HTMLElement>('[data-champion]')
  return row ? championRows(row.dataset.champion!).indexOf(row) : 0
}

export const championFocusKey = (role: string, championId: number) => `${role}-${championId}`

/**
 * Opening a champion or going back replaces the control that had focus. Moves
 * focus to the champion's name, or back to its row in the list. Focus that is
 * still somewhere, such as in the search field, stays where it is.
 * A changed period or region filter gets its focus back after the reload.
 * `previous` lives in the route, because going back remounts the content.
 */
export function useChampionFocus(
  { role, championId }: ChampionsRouteState, previous: RefObject<FocusedState>,
  ready: boolean, listHeading: RefObject<HTMLHeadingElement | null>,
) {
  useEffect(() => {
    const from = previous.current
    if (!ready || (from.championId === championId && !from.filter && !from.roleTab)) return
    // Going back remounts the list in the same turn, so wait for the frame that shows the final rows.
    const frame = requestAnimationFrame(() => {
      // Changing the role on the champion's page keeps the row it was opened from.
      previous.current = { role: from.championId === championId ? from.role : role, championId, nth: from.nth }
      const { held } = from
      if (!held) return
      if (document.activeElement && !document.activeElement.matches('body, #main-content')) return
      const control = from.championId !== championId ? null
        : from.roleTab ? document.querySelector<HTMLElement>('.setup-roles [aria-pressed="true"]')
          : from.filter && filterTrigger(from.filter)
      if (control) control.focus({ preventScroll: true })
      else if (championId !== null) {
        // Without data the message takes the place of the champion's name.
        const target = headingIn(document.querySelector('.ch-detail .md-head')) ?? document.querySelector<HTMLElement>('[data-champion-failed]')
        target?.focus({ preventScroll: true })
      } else {
        const rows = from.championId === null ? [] : championRows(championFocusKey(from.role, from.championId))
        const listed = from.championId === null ? undefined : championRows(championFocusKey(role, from.championId))[0]
        ;(rows[from.nth ?? 0] ?? rows[0] ?? listed ?? listHeading.current)?.focus(held)
      }
    })
    return () => cancelAnimationFrame(frame)
  }, [championId, listHeading, previous, ready, role])
}
