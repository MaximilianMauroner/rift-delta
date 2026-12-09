import assert from 'node:assert/strict'
import test from 'node:test'
import { patchLabel } from '../src/shared/patch.ts'

test('both providers show one patch scheme for the same patch', () => {
  // Oracle's Elixir reports the game version, Leaguepedia the year name.
  assert.equal(patchLabel('16.13'), patchLabel('26.13'))
  assert.equal(patchLabel('16.13'), '26.13')
  assert.equal(patchLabel('15.24'), '25.24')
  assert.equal(patchLabel('25.S1.3'), '25.S1.3')
  assert.equal(patchLabel('14.18'), '14.18')
})
