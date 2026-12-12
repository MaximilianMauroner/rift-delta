import './workspacePreview.css'

const root = document.documentElement
let current: AbortController | undefined

export function cancelPreview() {
  current?.abort()
  current = undefined
  delete root.dataset.sheet
  delete root.dataset.incoming
  root.style.removeProperty('--sheet-left')
  root.style.removeProperty('--sheet-top')
}

function waitForPage(coach: boolean, signal: AbortSignal) {
  const section = coach ? 'soloq' : 'esports'
  const selector = coach ? '.ch-tier-table tbody tr, .ch-body[role=status]' : '.ranking-board tbody tr'
  return new Promise<void>(resolve => {
    const finish = () => {
      observer.disconnect()
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    const check = () => {
      if (document.querySelector('.site-rail[data-section=' + section + ']') &&
        (document.querySelector(selector) || document.querySelector('.app-main [role=alert]'))) finish()
    }
    const observer = new MutationObserver(check)
    const timer = setTimeout(finish, 3400)
    signal.addEventListener('abort', finish, { once: true })
    observer.observe(document.body, { childList: true, subtree: true })
    check()
  })
}

export async function showWorkspace(href: string, variant: string, coach: boolean, visit: () => void) {
  cancelPreview()
  current = new AbortController()
  const { signal } = current
  // The opt-in preview must go through the same server gate as an ordinary visit.
  try {
    const response = await fetch(href, { headers: { accept: 'text/html' }, redirect: 'manual', cache: 'no-store', signal })
    if (!response.ok || !response.headers.get('content-type')?.includes('text/html')) throw new Error('Full navigation required')
    await response.body?.cancel()
  } catch (error) {
    if (signal.aborted) return
    throw error
  }
  if (signal.aborted) return
  const swap = async () => {
    if (signal.aborted) return
    visit()
    window.scrollTo({ top: 0, behavior: 'instant' })
    await waitForPage(coach, signal)
    if (signal.aborted) return
    document.querySelector<HTMLElement>('.rail-profiles [aria-current]')?.focus({ preventScroll: true })
  }
  try {
    if (!document.startViewTransition || matchMedia('(prefers-reduced-motion: reduce)').matches) {
      await swap()
      return
    }
    const main = document.querySelector('.app-main')?.getBoundingClientRect()
    root.style.setProperty('--sheet-left', (main?.left ?? 0) + 'px')
    root.style.setProperty('--sheet-top', Math.max(0, main?.top ?? 0) + 'px')
    root.dataset.sheet = variant
    root.dataset.incoming = coach ? 'coach' : 'pro'
    const transition = document.startViewTransition(swap)
    signal.addEventListener('abort', () => transition.skipTransition(), { once: true })
    await transition.finished
  } finally {
    if (!signal.aborted) cancelPreview()
  }
}
