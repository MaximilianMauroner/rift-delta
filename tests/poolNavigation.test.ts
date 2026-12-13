import { modeForPath } from '../src/shared/routes.ts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { showsManifestErrorInAppShell } from '../src/browser/bootstrap.ts'

test('My pool has Coach paths and renders manifest errors in the app shell', () => {
  assert.equal(modeForPath('/coach/pool'), 'profile')
  assert.equal(modeForPath('/coach/profile'), 'profile')
  assert.equal(showsManifestErrorInAppShell('profile'), true)
})
