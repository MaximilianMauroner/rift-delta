// These match keyNotActive and tryLater in key.go.
const notActive = 'Riot does not accept this key yet'
const tryLater = 'Key unchanged. Try again later.'
export const waitLimit = 5 * 60_000
const retryDelay = 5_000

function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    if (signal.aborted) return resolve()
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done)
  })
}

/**
 * Repeats `send` while Riot does not know the new key yet. Once waiting, Riot outages do not
 * end it either. Other errors do, and no check starts after the limit or after `signal` aborts.
 */
export async function saveWhenActive(
  send: () => Promise<string>,
  waiting: () => void,
  signal: AbortSignal,
  { limit = waitLimit, delay = retryDelay } = {},
): Promise<string> {
  const end = Date.now() + limit
  let started = false
  for (;;) {
    try {
      return await send()
    } catch (error) {
      if (!(error instanceof Error)) throw error
      const inactive = error.message.startsWith(notActive)
      if (!inactive && !(started && error.message.endsWith(tryLater))) throw error
      if (!signal.aborted && Date.now() + delay <= end) {
        started = true
        waiting()
        await pause(delay, signal)
      } else if (!signal.aborted) throw error
      if (signal.aborted) throw new Error('Stopped. ' + error.message, { cause: error })
      // A suspended computer can sleep through the limit.
      if (Date.now() > end) throw error
    }
  }
}
