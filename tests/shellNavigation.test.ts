import assert from 'node:assert/strict'
import test from 'node:test'
import { backToOpener, installNavigation, replaceScope, writeAddress } from '../src/browser/navigation'

test('Back returns to an app opener and never follows an external or missing entry', () => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const location = new URL('https://example.test/pro/rankings?teamDetail=T1')
  let backCount = 0
  const history = {
    state: null as unknown,
    pushState(state: unknown) { this.state = state },
    replaceState(state: unknown) { this.state = state },
    back() { backCount++ },
  }
  const browser = { location, history, dispatchEvent: () => true }
  Object.defineProperty(globalThis, 'window', { configurable: true, value: browser })
  try {
    assert.equal(backToOpener(), false)
    writeAddress('/pro/rankings?teamDetail=T1', 'push')
    writeAddress('/pro/rankings?teamDetail=BLG', 'replace')
    assert.equal(backToOpener(), true)
    history.state = null
    const entry = { url: 'https://other.test/pro/rankings' }
    Object.assign(browser, { navigation: { currentEntry: { index: 1 }, entries: () => [entry] } })
    assert.equal(backToOpener(), false)
    entry.url = 'https://example.test/pro/rankings?team=Gen'
    assert.equal(backToOpener({ preserveBoardFilters: true }), false)
    entry.url = 'https://example.test/pro/matches?scope=all'
    assert.equal(backToOpener({ preserveBoardFilters: true }), true)
    assert.equal(backCount, 2)
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow)
    else Reflect.deleteProperty(globalThis, 'window')
  }
})

test('scope normalization belongs to the active shell route', () => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const location = new URL('https://example.test/pro/tournaments?scope=season%3A2026&event=worlds')
  let writes = 0
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      location,
      history: {
        replaceState: (_state: unknown, _title: string, hash: string) => {
          location.href = new URL(hash, location).href
          writes += 1
        },
      },
      dispatchEvent: () => true,
    },
  })
  try {
    replaceScope('rankings', 'all')
    assert.equal(writes, 0, 'a departing shell must preserve the destination address')
    assert.equal((location.pathname + location.search), '/pro/tournaments?scope=season%3A2026&event=worlds')
    location.href = 'https://example.test/pro/rankings?scope=all&team=T1'
    replaceScope('rankings', 'season:2026')
    assert.equal(writes, 1)
    assert.equal((location.pathname + location.search), '/pro/rankings?scope=season%3A2026&team=T1')
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow)
    else Reflect.deleteProperty(globalThis, 'window')
  }
})

test('startup replaces unknown SPA paths before data loads and only keeps a root query', t => {
  const location = new URL('https://example.test/')
  const writes: string[] = []
  const history = {
    replaceState(_state: unknown, _title: string, href: string) {
      writes.push(href)
      location.href = new URL(href, location).href
    },
  }
  for (const [key, value] of Object.entries({ window: { location, history }, document: new EventTarget() })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original)
      else Reflect.deleteProperty(globalThis, key)
    })
  }
  for (const path of ['/champions?find=Jinx#champions', '/unknown', '/?scope=all', '/coach/champions?role=TOP']) {
    location.href = new URL(path, location).href
    installNavigation()()
  }
  assert.deepEqual(writes, ['/pro/rankings', '/pro/rankings', '/pro/rankings?scope=all'])
})
