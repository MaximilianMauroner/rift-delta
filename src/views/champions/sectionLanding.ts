import type { MouseEvent } from 'react'
import { replaceFragment } from '../../browser/navigation'
import { headingIn } from './useChampionFocus'

/** How long the page may still grow above a section before we stop holding it in place. */
const SETTLE_MS = 10_000
const READER_MOVES = ['wheel', 'touchmove', 'pointerdown', 'keydown'] as const

let stop = () => {}

/**
 * Scrolls to a section and keeps it at the top while builds and matchups above it
 * are still loading, or until the reader scrolls. A section that is not there yet is
 * reached when it arrives. Returns the function that ends it.
 */
export function landOnSection(id: string, onLand?: (section: HTMLElement) => void) {
  stop()
  const page = document.querySelector('.ch-detail')
  if (!page) return
  let landed = false
  let held = { y: 0, height: 0 }
  const now = () => ({ y: window.scrollY, height: page.getBoundingClientRect().height })
  const align = () => {
    const section = document.getElementById(id)
    if (!section || !page.contains(section)) return
    section.scrollIntoView({ block: 'start', behavior: 'instant' })
    if (!landed) onLand?.(section)
    landed = true
    held = now()
  }
  const growth = new ResizeObserver(align)
  // A scrollbar or a screen reader scrolls without any of READER_MOVES. While the page is a new size, the browser moved it.
  const scrolled = () => {
    const { y, height } = now()
    if (landed && height === held.height && Math.abs(y - held.y) > 1) end()
  }
  const end = () => {
    window.removeEventListener('scroll', scrolled)
    growth.disconnect()
    window.clearTimeout(timer)
    for (const type of READER_MOVES) window.removeEventListener(type, end)
  }
  const timer = window.setTimeout(end, SETTLE_MS)
  for (const type of READER_MOVES) window.addEventListener(type, end, { passive: true })
  window.addEventListener('scroll', scrolled, { passive: true })
  stop = end
  align()
  growth.observe(page)
  return end
}

/** Follows a section link in place: the hash can be shared, but adds no Back step and does not restart the page. */
export function jumpToSection(event: MouseEvent) {
  const link = event.target instanceof Element ? event.target.closest('a') : null
  if (!link || event.button || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return
  event.preventDefault()
  replaceFragment(link.hash)
  landOnSection(link.hash.slice(1), section => headingIn(section)?.focus({ preventScroll: true }))
}
