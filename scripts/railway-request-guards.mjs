// Request guards shared by the Railway web server. Kept free of server side effects so they can be unit tested.

/** Paths that need a signed-in session before they may reach a handler or wake inference. */
export function requiresSession(pathname) {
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
