// Request guards shared by the Railway web server. Kept free of server side effects so they can be unit tested.
import { posix } from 'node:path'

/** No handler decodes a path more than twice. The bound keeps a long nested encoding cheap. */
const MAX_DECODES = 4

/**
 * The paths a request could stand for as its percent-encoding is undone, starting with the path as sent.
 *
 * Handlers decode at different points, so an access check must hold for all of these, not only for the
 * raw spelling. A segment that cannot be decoded stays as it is.
 */
export function accessPaths(pathname) {
  const paths = []
  let path = pathname
  for (let pass = 0; ; pass += 1) {
    paths.push(posix.normalize(path.replaceAll('\\', '/')))
    const decoded = path.split('/').map(decodeSegment).join('/')
    if (decoded === path || pass === MAX_DECODES) return paths
    path = decoded
  }
}

function decodeSegment(segment) {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

/** Paths that need a signed-in session before they may reach a handler or wake inference. */
export function requiresSession(pathname) {
  return accessPaths(pathname).some(isSessionPath)
}

function isSessionPath(pathname) {
  return pathname.startsWith('/api/champion-setup/')
    || pathname.startsWith('/api/coach/')
    || pathname === '/api/pro/draft/grade'
    || pathname === '/api/pool/lookup'
}

export function sessionTokenFromCookie(cookieHeader, cookieName) {
  if (typeof cookieHeader !== 'string') return undefined
  const prefix = cookieName + '='
  const part = cookieHeader.split(';').map((entry) => entry.trim()).find((entry) => entry.startsWith(prefix))
  return part?.slice(prefix.length)
}

export function trustedProxyHops(value, fallback = 1) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : fallback
}

/**
 * Client IP for rate limiting.
 *
 * Each trusted proxy appends the address it received the connection from, so only the rightmost
 * `trustedHops` entries of X-Forwarded-For are trustworthy. Entries to the left are client-supplied.
 * With `trustedHops = 0` the header is ignored and the socket peer is used.
 */
export function requestClientIp(request, { trustedHops = 1 } = {}) {
  const socketAddress = request.socket?.remoteAddress ?? 'unknown'
  if (trustedHops <= 0) return socketAddress
  const header = request.headers?.['x-forwarded-for']
  const raw = Array.isArray(header) ? header.join(',') : header
  if (typeof raw !== 'string') return socketAddress
  const entries = raw.split(',').map((entry) => entry.trim()).filter(Boolean)
  if (entries.length === 0) return socketAddress
  // Fewer entries than trusted hops means the request did not traverse the whole proxy chain; use the
  // leftmost entry, which a trusted proxy still wrote.
  return entries[Math.max(0, entries.length - trustedHops)]
}

/**
 * Shares one result of `read` between callers: while it runs, and for `ttlMs` after it succeeds.
 * A failure is not kept, so the next call reads again.
 */
export function reuseResult(ttlMs, read, now = Date.now) {
  let running
  let latest
  return () => {
    if (running) return running
    if (latest && now() < latest.until) return Promise.resolve(latest.value)
    running = Promise.resolve().then(read).then((value) => {
      latest = { value, until: now() + ttlMs }
      return value
    }).finally(() => { running = undefined })
    return running
  }
}
