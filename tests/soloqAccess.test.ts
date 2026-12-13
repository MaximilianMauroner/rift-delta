import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import test from 'node:test'
import { isCoachPath, loginDestination, modeForPath, reviewMatchIdFromPath, routeHref, routes } from '../src/shared/routes.ts'

test('all workspace addresses round trip with repeated and encoded query values', () => {
  const params = new URLSearchParams('scope=season:2026&compare=A&compare=B&find=a%26b')
  for (const [mode, path] of Object.entries(routes)) {
    const page = modeForPath(path)
    assert.ok(page)
    assert.equal(page, mode)
    const address = new URL(routeHref(page, params), 'https://example.test')
    assert.equal(address.pathname, path)
    assert.deepEqual([...address.searchParams], [...params])
    assert.equal(address.hash, '')
    if (isCoachPath(path)) {
      const next = address.pathname + address.search
      assert.equal(loginDestination('?' + new URLSearchParams({ next })), next)
    }
  }
})

test('login accepts only known Coach pages on this site', () => {
  assert.equal(modeForPath('/coach/draft'), 'draft')
  assert.equal(modeForPath('/coach/review'), 'review')
  assert.equal(modeForPath('/coach/review/EUW1_7001'), 'review')
  assert.equal(reviewMatchIdFromPath('/coach/review/EUW1_7001'), 'EUW1_7001')
  assert.equal(reviewMatchIdFromPath('/coach/review'), undefined)
  assert.equal(modeForPath('/coach/profile'), 'profile')
  assert.equal(modeForPath('/coach/pool'), 'profile')
  assert.equal(loginDestination('?' + new URLSearchParams({ next: '/coach/draft' })), '/coach/draft')
  assert.equal(loginDestination('?' + new URLSearchParams({ next: '/coach/review/EUW1_7001' })), '/coach/review/EUW1_7001')
  assert.equal(loginDestination('?' + new URLSearchParams({ next: '/coach/profile' })), '/coach/profile')
  for (const next of ['', '//other.example', 'https://other.example', '/\\other.example', '/%2Fevil.example',
    '/coach/../login', '/coach/unknown', '/coach/review/..', '/coach/review/a/b', '/coach/pool#section', '/coach/pool\n', '/pro/rankings']) {
    assert.equal(loginDestination('?' + new URLSearchParams({ next })), routes.champions)
  }
})

test('only browser navigation may write history or a location fragment', () => {
  for (const file of readdirSync('src', { recursive: true, encoding: 'utf8' })) {
    if (!/\.tsx?$/.test(file) || file === 'browser/navigation.ts') continue
    const code = readFileSync('src/' + file, 'utf8')
    assert.doesNotMatch(code, /\blocation\s*\.\s*hash\s*=(?!=)|\bhistory\s*\.\s*(pushState|replaceState|go|back|forward)\s*\(/, file)
  }
})
