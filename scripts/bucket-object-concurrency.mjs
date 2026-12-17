export const BUCKET_OBJECT_CONCURRENCY = 48

export async function mapBucketObjects(items, operation) {
  const values = [...items]
  const results = new Array(values.length)
  let next = 0
  let failed = false
  let firstError
  async function worker() {
    while (!failed && next < values.length) {
      const index = next++
      try {
        results[index] = await operation(values[index], index)
      } catch (error) {
        if (!failed) firstError = error
        failed = true
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(BUCKET_OBJECT_CONCURRENCY, values.length) }, worker))
  if (failed) throw firstError
  return results
}

/** Compressed bytes that may be buffered at once by mapBucketObjectsWithinBytes. */
export const BUCKET_OBJECT_BYTE_BUDGET = 32 * 1024 * 1024

/**
 * Like mapBucketObjects, but also caps the summed weight (e.g. compressed bytes) of
 * operations in flight. An item heavier than the whole budget runs alone, so large
 * objects such as full checkpoints are still buffered one at a time.
 */
export async function mapBucketObjectsWithinBytes(items, weightOf, operation, budget = BUCKET_OBJECT_BYTE_BUDGET) {
  const values = [...items]
  const results = new Array(values.length)
  let next = 0
  let active = 0
  let activeWeight = 0
  let failed = false
  let firstError
  const waiters = []
  const wake = () => { while (waiters.length) waiters.shift()() }
  const fits = (weight) => active === 0 || (active < BUCKET_OBJECT_CONCURRENCY && activeWeight + weight <= budget)
  async function worker() {
    while (!failed && next < values.length) {
      const index = next++
      const weight = Math.max(0, Number(weightOf(values[index])) || 0)
      while (!fits(weight)) await new Promise((resolve) => waiters.push(resolve))
      if (failed) break
      active += 1
      activeWeight += weight
      try {
        results[index] = await operation(values[index], index)
      } catch (error) {
        if (!failed) firstError = error
        failed = true
      } finally {
        active -= 1
        activeWeight -= weight
        wake()
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(BUCKET_OBJECT_CONCURRENCY, values.length) }, worker))
  if (failed) throw firstError
  return results
}
