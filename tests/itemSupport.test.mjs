import assert from 'node:assert/strict'
import test from 'node:test'
import { qualifies, reopen } from '../tools/research/item-support.mjs'

const arm = { funded: 10000, supported: 9812, buyerWeight: 19624, buyerWeightSquared: 39248 }
const pair = { champion: 'Ahri', role: 'middle', items: [2503, 3118], arms: [arm, arm], maxImbalance: 0.1 }

test('a qualifying pair reopens only the blocked item request, once', () => {
  const before = '| items | Item value | blocked | leave this |\n| builds | Item value | blocked |'
  const after = before.replace('blocked', 'active')
  assert.equal(reopen(before, []), before)
  assert.equal(reopen(before, [pair]), after)
  assert.equal(reopen(after, [pair]), after)
  assert.equal(reopen(before.replace('blocked', 'rejected'), [pair]), before.replace('blocked', 'rejected'))
})

test('raw counts cannot substitute for choice share, support, balance or independent buyers', () => {
  assert.throws(() => qualifies({ ...pair, items: [1, 1] }))
  assert.equal(qualifies({ ...pair, maxImbalance: 0.11 }), false)
  for (const change of [{ funded: 19625 }, { supported: 9811 }, { buyerWeightSquared: 39249 }, { buyerWeight: NaN }]) {
    assert.equal(qualifies({ ...pair, arms: [arm, { ...arm, ...change }] }), false)
  }
  const large = { ...arm, funded: 40001, supported: 22000 }
  assert.equal(qualifies({ ...pair, arms: [arm, large] }), false)
})

test('incomplete summaries stay blocked even with large raw counts', () => {
  const funded = { funded: 50000 }
  assert.equal(qualifies({ ...pair, arms: [funded, funded] }), false)
  assert.equal(qualifies({ ...pair, maxImbalance: undefined }), false)
  assert.equal(qualifies({ ...pair, arms: [arm, { ...arm, buyerWeightSquared: 1 }] }), false)
})
