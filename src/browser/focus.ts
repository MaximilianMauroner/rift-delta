/**
 * For a control that goes away or turns off when it is used. If focus goes with
 * it in the next frames, focuses the first of `selectors` that is on screen.
 * Call it from the event handler. Safari does not focus a button on a mouse
 * click, so nothing had focus and there is none to restore.
 */
export function focusIfLost(...selectors: string[]) {
  if (document.activeElement === document.body) return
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
  if (document.activeElement !== button) return
  const buttons = [...list?.querySelectorAll<HTMLElement>('[data-remove]') ?? []]
  const index = buttons.indexOf(button)
  ;(buttons[index + 1] ?? buttons[index - 1])?.focus()
}

/** After a list row is removed, focuses the row that took its place, the new last row, or `fallback`. */
export function focusAfterRemoval(list: Element | null | undefined, index: number, fallback?: HTMLElement | null) {
  if (document.activeElement === document.body) return
  requestAnimationFrame(() => {
    const buttons = list?.querySelectorAll<HTMLElement>('[data-remove]')
    const next = buttons?.length ? buttons[Math.min(index, buttons.length - 1)] : fallback
    next?.focus()
  })
}

/**
 * Before a Retry button goes with its message, moves focus to the section
 * heading above it, or to <main>. The page heading can remount with the data.
 */
export function focusSectionHeading(button: HTMLElement) {
  if (document.activeElement !== button) return
  const message = button.closest('.md-data-state') ?? button
  const heading = [...document.querySelectorAll<HTMLElement>('main :is(h2, h3)')].findLast(entry => !message.contains(entry)
    && entry.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING && entry.getClientRects().length > 0)
  if (heading) heading.tabIndex = -1
  ;(heading ?? document.getElementById('main-content'))?.focus({ preventScroll: true })
}
