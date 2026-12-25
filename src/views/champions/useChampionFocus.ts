import { useEffect, type RefObject } from 'react'
import type { ChampionsRouteState } from '../../browser/champions/navigation'

export const championFocusKey = (role: string, championId: number) => `${role}-${championId}`

/**
 * Opening a champion or going back replaces the control that had focus. Moves
 * focus to the champion's name, or back to its row in the list. Focus that is
 * still somewhere, such as in the search field, stays where it is.
 * `previous` lives in the route, because going back remounts the content.
 */
export function useChampionFocus(
  { role, championId }: ChampionsRouteState, previous: RefObject<Pick<ChampionsRouteState, 'role' | 'championId'>>,
  ready: boolean, listHeading: RefObject<HTMLHeadingElement | null>,
) {
  useEffect(() => {
    const from = previous.current
    if (!ready || from.championId === championId) return
    // Going back remounts the list in the same turn, so wait for the frame that shows the final rows.
    const frame = requestAnimationFrame(() => {
      previous.current = { role, championId }
      if (document.activeElement && document.activeElement !== document.body) return
      if (championId !== null) {
        const title = document.querySelector<HTMLElement>('.ch-detail h1')
        if (title) title.tabIndex = -1
        title?.focus({ preventScroll: true })
      } else {
        const row = from.championId === null ? null
          : document.querySelector<HTMLElement>(`[data-champion="${championFocusKey(from.role, from.championId)}"]`)
        ;(row ?? listHeading.current)?.focus()
      }
    })
    return () => cancelAnimationFrame(frame)
  }, [championId, listHeading, previous, ready, role])
}
