// Matches keyNotActive in key.go.
const notActive = 'Riot does not accept this key yet'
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

/** Repeats `send` while Riot does not know the new key yet. Other errors end it at once. */
export async function saveWhenActive(
  send: () => Promise<string>,
  waiting: () => void,
  signal: AbortSignal,
  { limit = waitLimit, delay = retryDelay } = {},
): Promise<string> {
  const end = Date.now() + limit
  for (;;) {
    try {
      return await send()
    } catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith(notActive)) throw error
      if (!signal.aborted && Date.now() + delay <= end) {
        waiting()
        await pause(delay, signal)
      } else if (!signal.aborted) {
        throw new Error(
          `${error.message} Copy the newest key from developer.riotgames.com and save it again.`,
          { cause: error },
        )
      }
      if (signal.aborted) throw new Error('Stopped. Key unchanged.', { cause: error })
    }
  }
}
