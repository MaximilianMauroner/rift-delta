/** After a list row is removed, focuses the row that took its place, the new last row, or `fallback`. */
export function focusAfterRemoval(list: Element | null | undefined, index: number, fallback?: HTMLElement | null) {
  requestAnimationFrame(() => {
    const buttons = list?.querySelectorAll<HTMLElement>('[data-remove]')
    const next = buttons?.length ? buttons[Math.min(index, buttons.length - 1)] : fallback
    next?.focus()
  })
}
