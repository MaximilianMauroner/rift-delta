/**
 * Sliding-window limiter for one Riot routing host. Dev keys allow 20 requests per second and
 * 100 per two minutes for each routing value, and other local tools can share the key, so the
 * limiter also adopts the counts Riot reports and blocks the host for any Retry-After.
 */

export interface RateWindow {
  limit: number
  windowMs: number
}

/** Dev-key windows with a small margin for clock skew and the requests of other tools. */
export const DEV_KEY_WINDOWS: readonly RateWindow[] = [
  { limit: 18, windowMs: 1_050 },
  { limit: 95, windowMs: 121_000 },
]

export interface Clock {
  now(): number
  sleep(ms: number): Promise<void>
}

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}

export class HostRateLimiter {
  private readonly sent: number[] = []
  private blockedUntil = 0
  private queue: Promise<void> = Promise.resolve()
  private readonly windows: readonly RateWindow[]
  private readonly clock: Clock

  constructor(windows: readonly RateWindow[] = DEV_KEY_WINDOWS, clock: Clock = systemClock) {
    this.windows = windows
    this.clock = clock
  }

  /** Milliseconds until a request may go out now. */
  delayMs(): number {
    const now = this.clock.now()
    let delay = Math.max(0, this.blockedUntil - now)
    for (const { limit, windowMs } of this.windows) {
      const inWindow = this.sent.filter((at) => at > now - windowMs)
      if (inWindow.length >= limit) {
        const oldestThatMustExpire = inWindow[inWindow.length - limit]!
        delay = Math.max(delay, oldestThatMustExpire + windowMs - now)
      }
    }
    return delay
  }

  /** Resolves when a request slot is reserved. Callers are served in order. */
  acquire(onWait?: (ms: number) => void): Promise<void> {
    const turn = this.queue.then(async () => {
      for (let delay = this.delayMs(); delay > 0; delay = this.delayMs()) {
        onWait?.(delay)
        await this.clock.sleep(delay)
      }
      this.sent.push(this.clock.now())
      this.prune()
    })
    this.queue = turn.catch(() => undefined)
    return turn
  }

  /** Applies Retry-After and Riot's `X-App-Rate-Limit-Count` ("51:120,1:1") to local state. */
  observe(status: number, headers: Pick<Headers, 'get'>): void {
    const now = this.clock.now()
    if (status === 429) {
      const seconds = Number(headers.get('retry-after'))
      this.blockedUntil = Math.max(this.blockedUntil, now + (Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 1_000))
    }
    for (const [count, seconds] of parseRateCounts(headers.get('x-app-rate-limit-count'))) {
      const window = this.windows.find((candidate) => Math.abs(candidate.windowMs - seconds * 1000) <= 2_000)
      if (!window) continue
      const local = this.sent.filter((at) => at > now - window.windowMs).length
      // Requests by other users of the key: count them as sent now, so they expire late rather than early.
      for (let extra = local; extra < count; extra += 1) this.sent.push(now)
    }
    this.sent.sort((a, b) => a - b)
  }

  private prune(): void {
    const horizon = this.clock.now() - Math.max(...this.windows.map((window) => window.windowMs))
    while (this.sent.length > 0 && this.sent[0]! <= horizon) this.sent.shift()
  }
}

export function parseRateCounts(header: string | null): Array<[count: number, seconds: number]> {
  if (!header) return []
  return header.split(',').flatMap((part) => {
    const [count, seconds] = part.split(':').map(Number)
    return Number.isInteger(count) && Number.isInteger(seconds) && seconds! > 0 ? [[count!, seconds!] as [number, number]] : []
  })
}
