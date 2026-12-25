/**
 * For a control that goes away or turns off when it is used. If focus goes with
 * it in the next frames, focuses the first of `selectors` that is on screen.
 */
export function focusIfLost(...selectors: string[]) {
  let frames = 12
  const check = () => {
    if (document.activeElement !== document.body) {
      if (--frames) requestAnimationFrame(check)
      return
    }
    for (const selector of selectors) {
      document.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true })
      if (document.activeElement !== document.body) return
    }
  }
  requestAnimationFrame(check)
}

/** Before a remove button goes, moves focus to the next one in `list`, or the one before the last. A dialog would take lost focus itself. */
export function focusNextRemoval(button: HTMLElement, list: Element | null) {
  const buttons = [...list?.querySelectorAll<HTMLElement>('[data-remove]') ?? []]
  const index = buttons.indexOf(button)
  ;(buttons[index + 1] ?? buttons[index - 1])?.focus()
}

/** After a list row is removed, focuses the row that took its place, the new last row, or `fallback`. */
export function focusAfterRemoval(list: Element | null | undefined, index: number, fallback?: HTMLElement | null) {
  requestAnimationFrame(() => {
    const buttons = list?.querySelectorAll<HTMLElement>('[data-remove]')
    const next = buttons?.length ? buttons[Math.min(index, buttons.length - 1)] : fallback
    next?.focus()
  })
}
