import type { IncomingHttpHeaders } from 'node:http'

export function accessPaths(pathname: string): string[]
export function requiresSession(pathname: string): boolean
export function sessionTokenFromCookie(cookieHeader: string | undefined, cookieName: string): string | undefined
export function trustedProxyHops(value: unknown, fallback?: number): number
export function requestClientIp(
  request: { headers?: IncomingHttpHeaders; socket?: { remoteAddress?: string } | null },
  options?: { trustedHops?: number },
): string
