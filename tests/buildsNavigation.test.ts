import assert from 'node:assert/strict'
import test from 'node:test'
import { initialModeFromLocation, showsManifestErrorInAppShell } from '../src/browser/bootstrap.ts'

test('Build evidence owns the top-level builds route and renders manifest errors in the app shell', () => {
  assert.equal(initialModeFromLocation('#builds', '/'), 'builds')
  assert.equal(initialModeFromLocation('', '/builds'), 'builds')
  assert.equal(showsManifestErrorInAppShell('builds'), true)
})
