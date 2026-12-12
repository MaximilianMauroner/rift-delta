import { modeForPath } from '../src/shared/routes.ts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { showsManifestErrorInAppShell } from '../src/browser/bootstrap.ts'

test('Champion scaling has a Coach path and renders manifest errors in the app shell', () => {
  assert.equal(modeForPath('/coach/scaling'), 'scaling')
  assert.equal(showsManifestErrorInAppShell('scaling'), true)
})
