import assert from 'node:assert/strict'
import test from 'node:test'
import { accessPaths, requestClientIp, requiresSession, reuseResult, sessionTokenFromCookie, trustedProxyHops } from '../scripts/railway-request-guards.mjs'

test('draft grading, Coach, pool lookup and champion setup require a session; public inference status does not', () => {
  for (const path of ['/api/pro/draft/grade', '/api/coach/draft/recommend', '/api/coach/review/match', '/api/champion-setup/regions.json', '/api/pool/lookup']) {
    assert.equal(requiresSession(path), true, path)
  }
  for (const path of ['/api/models/health', '/api/models/capabilities', '/api/models/ready', '/api/live', '/data/ranking-summary.json']) {
    assert.equal(requiresSession(path), false, path)
  }
  // Exact match: a sibling path must not slip past the guard by prefix.
  assert.equal(requiresSession('/api/pro/draft/grade/'), false)
})

test('an encoded spelling needs the same session as the plain path', () => {
  for (const path of ['/api/%63oach/draft/recommend', '/api/%2563oach/review/match', '/api%2fcoach%2Freview', '/api/x%2f..%2fcoach/review', '/api%5ccoach%5Creview', '/api/pool/%6Cookup', '/api/pro/draft/%67rade', '/api/champion%2Dsetup/regions.json']) {
    assert.equal(requiresSession(path), true, path)
  }
  for (const path of ['/data/scopes/a%20b.json', '/data/scopes/100%25%20Team.json', '/api/live%', '/api/%zz/coach']) {
    assert.equal(requiresSession(path), false, path)
  }
  assert.deepEqual(accessPaths('/data/%2563hampions/%zz'), ['/data/%2563hampions/%zz', '/data/%63hampions/%zz', '/data/champions/%zz'])
  assert.ok(accessPaths('/data/%' + '25'.repeat(8_000)).length <= 5, 'a long nested encoding costs a fixed number of passes')
})

test('a shared result is read once while it runs and for a while after it succeeds', async () => {
  let time = 0
  const reads: { done: (value: number) => void; fail: (error: Error) => void }[] = []
  const get = reuseResult(15, () => new Promise<number>((done, fail) => { reads.push({ done, fail }) }), () => time)
  const slow = [get(), get()]
  await Promise.resolve()
  time = 100
  slow.push(get())
  assert.equal(reads.length, 1, 'a read slower than the time limit is still shared')
  reads[0].done(1)
  assert.deepEqual(await Promise.all(slow), [1, 1, 1])
  time = 114
  assert.equal(await get(), 1)
  time = 115
  const failed = [get(), get()]
  await Promise.resolve()
  assert.equal(reads.length, 2, 'the time limit starts when the read ends')
  reads[1].fail(new Error('made up'))
  for (const result of failed) await assert.rejects(result, /made up/)
  const retry = get()
  await Promise.resolve()
  reads[2].done(3)
  assert.equal(await retry, 3)
})

test('session cookie is read by exact name', () => {
  assert.equal(sessionTokenFromCookie('a=1; rift_delta_session=tok; b=2', 'rift_delta_session'), 'tok')
  assert.equal(sessionTokenFromCookie('xrift_delta_session=forged', 'rift_delta_session'), undefined)
  assert.equal(sessionTokenFromCookie(undefined, 'rift_delta_session'), undefined)
})

test('client IP ignores client-supplied X-Forwarded-For entries left of the trusted proxy hop', () => {
  const socket = { remoteAddress: '10.0.0.5' }
  const request = (xff?: string | string[]) => ({ headers: xff === undefined ? {} : { 'x-forwarded-for': xff }, socket })

  // The edge proxy appends the real peer; anything before it came from the client.
  assert.equal(requestClientIp(request('203.0.113.10')), '203.0.113.10')
  assert.equal(requestClientIp(request('1.1.1.1, 203.0.113.10')), '203.0.113.10')
  assert.equal(requestClientIp(request('9.9.9.9, 8.8.8.8, 203.0.113.10')), '203.0.113.10')
  assert.equal(requestClientIp(request(['1.1.1.1', '203.0.113.10'])), '203.0.113.10')

  // Rotating the spoofed prefix cannot mint new rate-limit keys.
  const keys = new Set(['1.1.1.1', '2.2.2.2', '3.3.3.3'].map((spoof) => requestClientIp(request(`${spoof}, 203.0.113.10`))))
  assert.deepEqual([...keys], ['203.0.113.10'])

  // Two trusted hops: the second-to-last entry is the client.
  assert.equal(requestClientIp(request('6.6.6.6, 203.0.113.10, 10.1.1.1'), { trustedHops: 2 }), '203.0.113.10')

  // No proxy header, an empty one, or zero trusted hops fall back to the socket peer.
  assert.equal(requestClientIp(request()), '10.0.0.5')
  assert.equal(requestClientIp(request(' , ')), '10.0.0.5')
  assert.equal(requestClientIp(request('203.0.113.10'), { trustedHops: 0 }), '10.0.0.5')
  assert.equal(requestClientIp({ headers: {}, socket: null }), 'unknown')
})

test('trusted proxy hop configuration accepts non-negative integers only', () => {
  assert.equal(trustedProxyHops(undefined), 1)
  assert.equal(trustedProxyHops(''), 1)
  assert.equal(trustedProxyHops('0'), 0)
  assert.equal(trustedProxyHops('2'), 2)
  assert.equal(trustedProxyHops('-1'), 1)
  assert.equal(trustedProxyHops('abc'), 1)
})
