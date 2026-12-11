import assert from 'node:assert/strict'
import test from 'node:test'
import { initialModeFromLocation, showsManifestErrorInAppShell } from '../src/browser/bootstrap.ts'

test('Profile handles old pool links and renders manifest errors in the app shell', () => {
  assert.equal(initialModeFromLocation('#pool', '/'), 'profile')
  assert.equal(initialModeFromLocation('', '/pool'), 'profile')
  assert.equal(showsManifestErrorInAppShell('profile'), true)
})
