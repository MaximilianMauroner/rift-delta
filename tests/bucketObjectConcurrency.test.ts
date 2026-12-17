import assert from 'node:assert/strict'
import test from 'node:test'
import { BUCKET_OBJECT_CONCURRENCY, mapBucketObjectsWithinBytes } from '../scripts/bucket-object-concurrency.mjs'

const tick = () => new Promise((resolve) => setTimeout(resolve, 1))

test('byte-budgeted map runs small items concurrently but never over the budget', async () => {
  const weights = [...Array(40).fill(10), 95, ...Array(20).fill(30), 500, 5]
  let active = 0
  let activeWeight = 0
  let maxActive = 0
  let maxWeightWithOthers = 0
  const results = await mapBucketObjectsWithinBytes(weights, (weight) => weight, async (weight, index) => {
    active += 1
    activeWeight += weight
    maxActive = Math.max(maxActive, active)
    if (active > 1) maxWeightWithOthers = Math.max(maxWeightWithOthers, activeWeight)
    // The oversized item must be alone for its whole duration.
    if (weight === 500) assert.equal(active, 1)
    await tick()
    if (weight === 500) assert.equal(active, 1)
    active -= 1
    activeWeight -= weight
    return index
  }, 100)
  assert.deepEqual(results, weights.map((_, index) => index))
  assert.ok(maxActive > 1, 'small items should overlap')
  assert.ok(maxActive <= BUCKET_OBJECT_CONCURRENCY)
  assert.ok(maxWeightWithOthers <= 100, `overlapping items weighed ${maxWeightWithOthers}`)
})

test('byte-budgeted map surfaces the first failure after in-flight work settles', async () => {
  let inFlight = 0
  let settledAfterFailure = false
  await assert.rejects(mapBucketObjectsWithinBytes(Array.from({ length: 30 }, (_, index) => index), () => 1, async (index) => {
    inFlight += 1
    try {
      await tick()
      if (index === 3) throw new Error('member mismatch')
      await tick()
    } finally {
      inFlight -= 1
      if (index !== 3) settledAfterFailure = inFlight === 0 || settledAfterFailure
    }
  }), /member mismatch/)
  assert.equal(inFlight, 0)
  assert.equal(settledAfterFailure, true)
})
