import { useCallback, useEffect, useRef, useState, type MouseEvent, type PointerEvent } from 'react'
import type { Spot } from '../../domains/coach/draftMoves'
import type { Side } from '../../domains/coach/types'

export type DragItem = { kind: 'champion', from: Spot } | { kind: 'role' | 'turn', from: Extract<Spot, { kind: 'pick' }> }

export const spotKey = (spot: Spot) => spot.kind === 'ban' ? `ban-${spot.index}` : `${spot.side}-${spot.index}`
function readSpot(key: string): Spot {
  const [place, index] = key.split('-')
  return place === 'ban' ? { kind: 'ban', index: +index } : { kind: 'pick', side: place as Side, index: +index }
}

/** Champions go anywhere on the board. Roles and pick turns only trade inside a team. */
export function accepts(item: DragItem, to: Spot) {
  if (spotKey(item.from) === spotKey(to)) return false
  return item.kind === 'champion' || (to.kind === 'pick' && to.side === item.from.side)
}

const MOUSE_SLOP = 5
const TOUCH_SLOP = 10
const TOUCH_HOLD_MS = 220

/**
 * Pointer drag for mouse, pen and touch (native HTML drag has no touch
 * support). A mouse drags after a few pixels. A finger holds first, so a swipe
 * that starts on a slot still scrolls the page.
 */
export function useBoardDrag(onDrop: (item: DragItem, to: Spot) => void) {
  const [drag, setDrag] = useState<{ item: DragItem, over?: string }>()
  const ghost = useRef<HTMLElement>(null)
  const point = useRef({ x: 0, y: 0 })
  const stop = useRef<() => void>(undefined)
  const suppressClick = useRef(false)
  const drop = useRef(onDrop)
  useEffect(() => { drop.current = onDrop })
  const dragging = useRef(false)
  useEffect(() => {
    const listeners = new AbortController()
    const { signal } = listeners
    // Not every drag ends in a click, so the next press always starts clean.
    window.addEventListener('pointerdown', () => { suppressClick.current = false }, { capture: true, signal })
    // Once a finger holds an item, its moves must not scroll the page. Safari
    // ignores a blocker added after the touch started, so it stays registered.
    window.addEventListener('touchmove', move => { if (dragging.current) move.preventDefault() }, { signal, passive: false })
    return () => { listeners.abort(); stop.current?.() }
  }, [])

  const place = useCallback(() => {
    if (!ghost.current) return
    // It stops at the right edge, so a phone's right-hand team still shows the whole name.
    const x = Math.max(0, Math.min(point.current.x + 12, document.documentElement.clientWidth - ghost.current.offsetWidth))
    ghost.current.style.transform = `translate(${x}px, ${point.current.y + 12}px)`
  }, [])

  /** Ref for the element that follows the pointer. */
  const ghostRef = useCallback((node: HTMLElement | null) => { ghost.current = node; place() }, [place])

  function start(event: PointerEvent, item: DragItem) {
    if (event.button !== 0 || !event.isPrimary) return
    // The innermost handle wins: a role chip sits inside a draggable row.
    event.stopPropagation()
    stop.current?.()
    const { pointerId, clientX, clientY } = event
    const touch = event.pointerType === 'touch'
    const listeners = new AbortController()
    const { signal } = listeners
    let active = false
    let over: string | undefined
    point.current = { x: clientX, y: clientY }

    function end() {
      clearTimeout(hold)
      listeners.abort()
      stop.current = undefined
      dragging.current = false
      document.documentElement.removeAttribute('data-draft-dragging')
      setDrag(undefined)
    }
    function begin() {
      active = true
      dragging.current = true
      document.documentElement.setAttribute('data-draft-dragging', '')
      setDrag({ item })
    }
    /** Finds the slot under the pointer. It also moves when the page scrolls under a still pointer. */
    function aim() {
      const key = document.elementFromPoint(point.current.x, point.current.y)?.closest<HTMLElement>('[data-spot]')?.dataset.spot
      const next = key && accepts(item, readSpot(key)) ? key : undefined
      if (next !== over) { over = next; setDrag({ item, over }) }
    }
    const hold = touch ? setTimeout(begin, TOUCH_HOLD_MS) : undefined
    stop.current = end

    window.addEventListener('pointermove', move => {
      if (move.pointerId !== pointerId) return
      // The release was lost, for example to a native menu.
      if (!touch && move.buttons === 0) { end(); return }
      point.current = { x: move.clientX, y: move.clientY }
      const distance = Math.hypot(move.clientX - clientX, move.clientY - clientY)
      if (!active) {
        if (touch) { if (distance > TOUCH_SLOP) end(); return }
        if (distance < MOUSE_SLOP) return
        begin()
      }
      // A long press without a drag still counts as a tap.
      if (!touch || distance > TOUCH_SLOP) suppressClick.current = true
      place()
      aim()
    }, { signal })
    window.addEventListener('scroll', () => { if (active) aim() }, { signal, capture: true })
    window.addEventListener('pointerup', up => {
      if (up.pointerId !== pointerId) return
      const target = active ? over : undefined
      end()
      if (target) drop.current(item, readSpot(target))
    }, { signal })
    window.addEventListener('pointercancel', cancel => { if (cancel.pointerId === pointerId) end() }, { signal })
    window.addEventListener('blur', end, { signal })
    window.addEventListener('keydown', key => { if (active && key.key === 'Escape') { key.preventDefault(); end() } }, { signal })
    window.addEventListener('contextmenu', menu => { if (touch) menu.preventDefault() }, { signal })
  }

  /** The release of a drag also clicks the element it started on. */
  function onClickCapture(event: MouseEvent) {
    // A keyboard click has no detail and never follows a drag.
    if (!suppressClick.current || event.detail === 0) return
    suppressClick.current = false
    event.preventDefault()
    event.stopPropagation()
  }

  return { drag, start, ghostRef, onClickCapture }
}
