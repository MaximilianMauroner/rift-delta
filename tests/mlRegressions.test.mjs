import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { mlPython } from '../tools/dev/prerequisites.mjs'

// Only synthetic cases that never train, export or require a retained checkpoint.
const files = [
  'c5_holdout_and_purge', 'choice_patch_lookup', 'choice_stream_order',
  'decision_files', 'decision_shards', 'hidden_holdout', 'pro_gate',
  'review_empty_values', 'review_moments', 'review_pregame_input',
  'slim_review_events', 'tree_missing',
].map(name => `tests/test_${name}.py`)

test('offline ML regressions', t => {
  const { python, skip } = mlPython()
  if (skip) return t.skip(skip)
  const result = spawnSync(python, ['-B', '-m', 'pytest', '-q', '-p', 'no:cacheprovider', ...files], {
    cwd: 'tools/ml',
    env: { ...process.env, RIFT_ML_THREADS: '1', OMP_NUM_THREADS: '1', OPENBLAS_NUM_THREADS: '1' },
    stdio: 'inherit',
    timeout: 120_000,
  })
  assert.equal(result.status, 0, result.error?.message ?? 'ML regressions failed')
})
