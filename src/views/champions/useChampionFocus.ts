import { useEffect, type RefObject } from 'react'
import type { ChampionsRouteState } from '../../browser/champions/navigation'

/** After the next render, moves focus to `target` when the pressed control took it along by leaving the page or closing for input. */
export function focusIfLost(target: () => HTMLElement | null | undefined) {
  requestAnimationFrame(() => {
    const active = document.activeElement
    // A control that was just disabled still counts as active in this frame.
    if (!active || active === document.body || active.matches(':disabled')) target()?.focus()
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

/** What the reader last opened. `filter` names a filter that was just changed and may reload the page under itself. */
export type FocusedState = Pick<ChampionsRouteState, 'role' | 'championId'> & { filter?: string }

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
    if (!ready || (from.championId === championId && !from.filter)) return
    // Going back remounts the list in the same turn, so wait for the frame that shows the final rows.
    const frame = requestAnimationFrame(() => {
      previous.current = { role, championId }
      if (document.activeElement && document.activeElement !== document.body) return
      const filter = from.championId === championId && from.filter && filterTrigger(from.filter)
      if (filter) filter.focus({ preventScroll: true })
      else if (championId !== null) {
        headingIn(document.querySelector('.ch-detail .md-head'))?.focus({ preventScroll: true })
      } else {
        const row = from.championId === null ? null
          : document.querySelector<HTMLElement>(`[data-champion="${championFocusKey(from.role, from.championId)}"]`)
        ;(row ?? listHeading.current)?.focus()
      }
    })
    return () => cancelAnimationFrame(frame)
  }, [championId, listHeading, previous, ready, role])
}
