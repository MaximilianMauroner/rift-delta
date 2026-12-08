import assert from 'node:assert/strict'
import test from 'node:test'
import { initialModeFromLocation, showsManifestErrorInAppShell } from '../src/browser/bootstrap.ts'

test('Game-state scaling owns the top-level scaling route and renders manifest errors in the app shell', () => {
  assert.equal(initialModeFromLocation('#scaling', '/'), 'scaling')
  assert.equal(initialModeFromLocation('#scaling?dataset=euw1-16.23', '/'), 'scaling')
  assert.equal(initialModeFromLocation('', '/scaling'), 'scaling')
  assert.equal(showsManifestErrorInAppShell('scaling'), true)
})
