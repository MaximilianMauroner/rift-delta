import { afterAll, beforeAll, expect, test } from 'vitest'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { handleDpsRequest, loginClientAddress } from '../../scripts/dps/http.ts'
import { isCoachPath, loginDestination, routes } from '../../src/shared/routes.ts'
import { sessionCookie } from '../../scripts/dps/auth/login.ts'
import { createSessionToken, SESSION_COOKIE } from '../../scripts/dps/auth/session.ts'

const saved = {
  PROTOTYPE_ACCESS_PASSWORD: process.env.PROTOTYPE_ACCESS_PASSWORD,
  PROTOTYPE_SESSION_SECRET: process.env.PROTOTYPE_SESSION_SECRET,
}
const password = randomUUID()
const server = createServer((request, response) => {
  void handleDpsRequest(request, response).then((handled) => {
    if (!handled) { response.statusCode = 404; response.end() }
  }, () => { response.statusCode = 500; response.end() })
})
let base = ''

beforeAll(async () => {
  process.env.PROTOTYPE_ACCESS_PASSWORD = password
  process.env.PROTOTYPE_SESSION_SECRET = randomUUID()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No fixture address')
  base = `http://127.0.0.1:${address.port}`
})

afterAll(async () => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  await new Promise<void>((done) => server.close(() => done()))
})

test('the simulator endpoints are gone', async () => {
  const cookie = `${SESSION_COOKIE}=${await createSessionToken()}`
  for (const path of ['cohort', 'progression', 'simulate']) {
    for (const session of ['', cookie]) {
      const response = await fetch(`${base}/api/dps/${path}`, {
        method: path === 'progression' ? 'GET' : 'POST',
        headers: { cookie: session },
      })
      expect(response.status).toBe(404)
    }
  }
})

test('missing, altered, and expired cookies cannot open Champions', async () => {
  const expired = await createSessionToken(Date.now() - 9 * 60 * 60 * 1000)
  for (const token of ['', 'invalid', expired]) {
    const response = await fetch(`${base}/coach/champions`, { redirect: 'manual', headers: { cookie: `${SESSION_COOKIE}=${token}` } })
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe('/login?next=%2Fcoach%2Fchampions')
  }
})

test('every Coach page requires a session and preserves its complete query through login', async () => {
  const cookie = `${SESSION_COOKIE}=${await createSessionToken()}`
  for (const path of Object.values(routes).filter(isCoachPath)) {
    const target = path + '?role=TOP&champion=799&find=a%26b'
    const response = await fetch(base + target, { redirect: 'manual' })
    expect(response.status).toBe(302)
    const login = new URL(response.headers.get('location')!, base)
    expect(login.pathname).toBe('/login')
    expect(loginDestination(login.search)).toBe(target)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect((await fetch(base + target, { redirect: 'manual', headers: { cookie } })).status).toBe(404)
  }
  expect((await fetch(base + '/coach/new-page', { redirect: 'manual' })).status).toBe(302)
})

test('SoloQ data needs a session, and other published data stays public', async () => {
  for (const path of ['/data/champions/index.json', '/data/champions/champions/1.json', '/data/game-state/manifest.json']) {
    const response = await fetch(`${base}${path}`)
    expect(response.status).toBe(401)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(await response.json()).toEqual({ error: 'Prototype authentication required.' })
  }
  for (const path of ['/data/%63hampions/index.json', '/data/%2563hampions/index.json', '/data/game%2Dstate/x.json', '/data/champions%2Findex.json']) {
    expect((await fetch(`${base}${path}`)).status).toBe(401)
  }
  expect((await fetch(`${base}/%63oach/champions`, { redirect: 'manual' })).status).toBe(302)
  const cookie = `${SESSION_COOKIE}=${await createSessionToken()}`
  expect((await fetch(`${base}/data/champions/index.json`, { headers: { cookie } })).status).toBe(404)
  for (const path of ['/data/scopes/index.json', '/data/championship/x.json', '/', '/rankings']) {
    expect((await fetch(`${base}${path}`, { redirect: 'manual' })).status).toBe(404)
  }
})

test('login sets the retained HttpOnly cookie and logout expires it', async () => {
  const response = await fetch(`${base}/api/dps/auth/login`, { method: 'POST', body: JSON.stringify({ password }) })
  expect(response.status).toBe(200)
  expect(response.headers.get('set-cookie')).toContain(`${SESSION_COOKIE}=`)
  expect(response.headers.get('set-cookie')).toContain('HttpOnly')
  expect(response.headers.get('set-cookie')).toContain('SameSite=Lax')
  const logout = await fetch(`${base}/api/dps/auth/logout`, { method: 'POST' })
  expect(logout.headers.get('set-cookie')).toContain('Max-Age=0')
})

test('missing credentials report unavailable without locking out a later login', async () => {
  const secret = process.env.PROTOTYPE_SESSION_SECRET
  try {
    delete process.env.PROTOTYPE_ACCESS_PASSWORD
    for (let attempt = 0; attempt < 5; attempt++) {
      const response = await fetch(`${base}/api/dps/auth/login`, { method: 'POST', body: JSON.stringify({ password }) })
      expect(response.status).toBe(503)
      expect(await response.json()).toEqual({ error: 'Coach sign-in is not configured.' })
    }
    process.env.PROTOTYPE_ACCESS_PASSWORD = password
    delete process.env.PROTOTYPE_SESSION_SECRET
    const response = await fetch(`${base}/api/dps/auth/login`, { method: 'POST', body: JSON.stringify({ password }) })
    expect(response.status).toBe(503)
  } finally {
    process.env.PROTOTYPE_ACCESS_PASSWORD = password
    if (secret === undefined) delete process.env.PROTOTYPE_SESSION_SECRET
    else process.env.PROTOTYPE_SESSION_SECRET = secret
  }
  const configured = await fetch(`${base}/api/dps/auth/login`, { method: 'POST', body: JSON.stringify({ password }) })
  expect(configured.status).toBe(200)
})

test('body limits apply to streamed requests without content-length', async () => {
  const token = await createSessionToken()
  const init = {
    method: 'POST', headers: { cookie: `${SESSION_COOKIE}=${token}` },
    body: new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('x'.repeat(40_000))); controller.close() } }),
    duplex: 'half' as const,
  }
  const response = await fetch(`${base}/api/dps/auth/login`, init)
  expect(response.status).toBe(413)
})

test('cross-origin login and unsupported methods fail before data access', async () => {
  const crossOrigin = await fetch(`${base}/api/dps/auth/login`, { method: 'POST', headers: { origin: 'https://other.invalid' }, body: JSON.stringify({ password }) })
  expect(crossOrigin.status).toBe(403)
  const method = await fetch(`${base}/api/dps/auth/login`)
  expect(method.status).toBe(405)
})

test('five failed logins trigger the retained attempt limit', async () => {
  for (let attempt = 0; attempt < 5; attempt++) {
    const response = await fetch(`${base}/api/dps/auth/login`, { method: 'POST', body: JSON.stringify({ password: 'wrong' }) })
    expect(response.status).toBe(401)
  }
  const limited = await fetch(`${base}/api/dps/auth/login`, { method: 'POST', body: JSON.stringify({ password }) })
  expect(limited.status).toBe(429)
})

test('production cookies are Secure even when NODE_ENV is unset', () => {
  const saved = process.env.NODE_ENV
  try {
    delete process.env.NODE_ENV
    expect(sessionCookie('test', 60)).toContain('; Secure')
  } finally {
    if (saved === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = saved
  }
})


test('forwarded identities require explicit trust and select the nearest valid IP', () => {
  const savedTrust = process.env.DPS_TRUST_PROXY
  try {
    delete process.env.DPS_TRUST_PROXY
    expect(loginClientAddress('203.0.113.10', '127.0.0.1')).toBe('127.0.0.1')
    process.env.DPS_TRUST_PROXY = 'true'
    expect(loginClientAddress('198.51.100.1, 203.0.113.10', '127.0.0.1')).toBe('203.0.113.10')
    expect(loginClientAddress('not-an-ip', '127.0.0.1')).toBe('127.0.0.1')
    expect(loginClientAddress(undefined, '127.0.0.1')).toBe('127.0.0.1')
  } finally {
    if (savedTrust === undefined) delete process.env.DPS_TRUST_PROXY
    else process.env.DPS_TRUST_PROXY = savedTrust
  }
})

test('trusted proxy clients have separate limits and cannot spoof an earlier address', async () => {
  const savedTrust = process.env.DPS_TRUST_PROXY
  process.env.DPS_TRUST_PROXY = 'true'
  const attempt = (forwarded: string, supplied: string) => fetch(`${base}/api/dps/auth/login`, {
    method: 'POST', headers: { 'x-forwarded-for': forwarded }, body: JSON.stringify({ password: supplied }),
  })
  try {
    for (let index = 0; index < 5; index++) {
      expect((await attempt(`198.51.100.${index + 1}, 203.0.113.20`, 'wrong')).status).toBe(401)
    }
    expect((await attempt('198.51.100.99, 203.0.113.20', password)).status).toBe(429)
    expect((await attempt('203.0.113.21', password)).status).toBe(200)
  } finally {
    if (savedTrust === undefined) delete process.env.DPS_TRUST_PROXY
    else process.env.DPS_TRUST_PROXY = savedTrust
  }
})

test('private pages and API errors retain the security headers', async () => {
  const token = await createSessionToken()
  for (const path of ['/coach/champions', '/login', '/api/dps/auth/login']) {
    for (const session of ['', token]) {
      const headers: Record<string, string> = session ? { cookie: `${SESSION_COOKIE}=${session}` } : {}
      const response = await fetch(`${base}${path}`, { redirect: 'manual', headers })
      expect(response.headers.get('x-frame-options')).toBe('DENY')
      expect(response.headers.get('referrer-policy')).toBe('same-origin')
      expect(response.headers.get('permissions-policy')).toBe('camera=(), microphone=(), geolocation=()')
      expect(response.headers.get('cross-origin-opener-policy')).toBe('same-origin')
      expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    }
  }
})


test('opaque and malformed origins are rejected without a server error', async () => {
  for (const origin of ['null', 'not-a-url']) {
    const response = await fetch(`${base}/api/dps/auth/login`, {
      method: 'POST', headers: { origin }, body: JSON.stringify({ password }),
    })
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ error: 'Same-origin request required.' })
  }
})
