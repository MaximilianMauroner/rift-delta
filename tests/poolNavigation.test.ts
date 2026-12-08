import assert from 'node:assert/strict'
import test from 'node:test'
import { initialModeFromLocation, showsManifestErrorInAppShell } from '../src/browser/bootstrap.ts'

test('Your pool owns the /pool route and renders manifest errors in the app shell', () => {
  assert.equal(initialModeFromLocation('#pool', '/'), 'pool')
  assert.equal(initialModeFromLocation('', '/pool'), 'pool')
  assert.equal(showsManifestErrorInAppShell('pool'), true)
})
