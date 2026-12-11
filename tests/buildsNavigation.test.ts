import assert from 'node:assert/strict'
import test from 'node:test'
import { initialModeFromLocation, showsManifestErrorInAppShell } from '../src/browser/bootstrap.ts'

test('Old build addresses select Champions', () => {
  assert.equal(initialModeFromLocation('#builds', '/'), 'champions')
  assert.equal(initialModeFromLocation('', '/builds'), 'champions')
  assert.equal(showsManifestErrorInAppShell('champions'), true)
})
