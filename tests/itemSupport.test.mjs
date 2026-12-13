import assert from 'node:assert/strict'
import test from 'node:test'
import {
  classifySupport,
  computeEffectiveBuyers,
  powerRequiredPerArm,
  qualifies,
  reopen,
} from '../tools/research/item-support.mjs'

const strongArm = { funded: 400, supported: 240, buyerWeight: 480, buyerWeightSquared: 960 }
const leanArm = { funded: 160, supported: 64, buyerWeight: 128, buyerWeightSquared: 256 }
const thinArm = { funded: 100, supported: 20, buyerWeight: 40, buyerWeightSquared: 80 }

const strongPair = {
  champion: 'Ahri',
  role: 'middle',
  items: [2503, 3118],
  arms: [strongArm, strongArm],
  maxImbalance: 0.08,
}

test('a qualifying pair reopens only the blocked item request, once', () => {
  const before = '| items | Item value | blocked | leave this |\n| builds | Item value | blocked |'
  const after = before.replace('blocked', 'active')
  assert.equal(reopen(before, []), before)
  assert.equal(reopen(before, [strongPair]), after)
  assert.equal(reopen(after, [strongPair]), after)
  assert.equal(reopen(before.replace('blocked', 'rejected'), [strongPair]), before.replace('blocked', 'rejected'))
})

test('tiered support classifies Strong, Lean, Transferred, and Descriptive without a 9,812 deadlock', () => {
  const strong = classifySupport(strongPair)
  assert.equal(strong.tier, 'Strong')
  assert.equal(strong.qualifies, true)
  assert.ok(strong.minEffectiveBuyers >= 150 && strong.minEffectiveBuyers < 500)

  const lean = classifySupport({ ...strongPair, arms: [leanArm, leanArm], maxImbalance: 0.12 })
  assert.equal(lean.tier, 'Lean')
  assert.equal(lean.qualifies, true)

  const transferred = classifySupport({
    ...strongPair,
    arms: [thinArm, thinArm],
    maxImbalance: 0.14,
    transferred: true,
    analogSupport: 120,
  })
  assert.equal(transferred.tier, 'Transferred')
  assert.equal(transferred.qualifies, false)

  const descriptive = classifySupport({ ...strongPair, arms: [thinArm, thinArm], maxImbalance: 0.08 })
  assert.equal(descriptive.tier, 'Descriptive')
  assert.equal(descriptive.qualifies, false)
})

test('raw counts cannot substitute for choice share, support, balance or independent buyers', () => {
  assert.throws(() => qualifies({ ...strongPair, items: [1, 1] }))
  assert.equal(qualifies({ ...strongPair, maxImbalance: 0.16 }), false)
  for (const change of [
    { supported: 10 },
    { buyerWeightSquared: 20000 },
    { buyerWeight: Number.NaN },
  ]) {
    assert.equal(qualifies({ ...strongPair, arms: [strongArm, { ...strongArm, ...change }] }), false)
  }
  const tinyShare = { funded: 10000, supported: 8000, buyerWeight: 16000, buyerWeightSquared: 32000 }
  assert.equal(qualifies({ ...strongPair, arms: [strongArm, tinyShare] }), false)
})

test('incomplete summaries stay Descriptive even with large raw counts', () => {
  const funded = { funded: 50000 }
  assert.equal(qualifies({ ...strongPair, arms: [funded, funded] }), false)
  assert.equal(classifySupport({ ...strongPair, arms: [funded, funded] }).tier, 'Descriptive')
  assert.equal(qualifies({ ...strongPair, maxImbalance: undefined }), false)
  assert.equal(computeEffectiveBuyers({ ...strongArm, buyerWeightSquared: 1 }), null)
  assert.equal(qualifies({ ...strongPair, arms: [strongArm, { ...strongArm, buyerWeightSquared: 1 }] }), false)
})

test('powerRequiredPerArm scales cleanly with target effect size', () => {
  const n5pp = powerRequiredPerArm({ targetEffectPp: 5.0 })
  const n3pp = powerRequiredPerArm({ targetEffectPp: 3.0 })
  assert.ok(n5pp > 500 && n5pp < 2000)
  assert.ok(n3pp > n5pp)
})
