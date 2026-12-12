import assert from 'node:assert/strict'
import test from 'node:test'
import { backToOpener, replaceHashForModeAndScope, writeNavigationHash } from '../src/browser/navigation'

test('Back returns to an app opener and never follows an external or missing entry', () => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const location = new URL('https://example.test/#rankings?teamDetail=T1')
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
    writeNavigationHash('#rankings?teamDetail=T1', 'push')
    writeNavigationHash('#rankings?teamDetail=BLG', 'replace')
    assert.equal(backToOpener(), true)
    history.state = null
    const entry = { url: 'https://other.test/#rankings' }
    Object.assign(browser, { navigation: { currentEntry: { index: 1 }, entries: () => [entry] } })
    assert.equal(backToOpener(), false)
    entry.url = 'https://example.test/#rankings?team=Gen'
    assert.equal(backToOpener({ preserveBoardFilters: true }), false)
    entry.url = 'https://example.test/#matches?scope=all'
    assert.equal(backToOpener({ preserveBoardFilters: true }), true)
    assert.equal(backCount, 2)
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow)
    else Reflect.deleteProperty(globalThis, 'window')
  }
})

test('scope normalization belongs to the active shell route', () => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const location = { hash: '#tournaments?scope=season%3A2026&event=worlds', pathname: '/' }
  let writes = 0
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      location,
      history: {
        replaceState: (_state: unknown, _title: string, hash: string) => {
          location.hash = hash
          writes += 1
        },
      },
      dispatchEvent: () => true,
    },
  })
  try {
    replaceHashForModeAndScope('rankings', 'all')
    assert.equal(writes, 0, 'a departing shell must preserve the destination address')
    assert.equal(location.hash, '#tournaments?scope=season%3A2026&event=worlds')
    location.hash = '#rankings?scope=all&team=T1'
    replaceHashForModeAndScope('rankings', 'season:2026')
    assert.equal(writes, 1)
    assert.equal(location.hash, '#rankings?scope=season%3A2026&team=T1')
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow)
    else Reflect.deleteProperty(globalThis, 'window')
  }
})
