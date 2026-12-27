import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import test from 'node:test'

// Only synthetic cases that never train, export or require a retained checkpoint.
const files = [
  'c5_holdout_and_purge', 'choice_patch_lookup', 'choice_stream_order',
  'decision_files', 'decision_shards', 'hidden_holdout', 'pro_gate',
  'review_empty_values', 'review_moments', 'review_pregame_input',
  'slim_review_events', 'tree_missing',
].map(name => `tests/test_${name}.py`)

test('offline ML regressions', t => {
  const common = spawnSync('git', ['rev-parse', '--git-common-dir'], { encoding: 'utf8' })
  const root = common.status === 0 ? resolve(common.stdout.trim(), '..') : process.cwd()
  const candidates = [
    process.env.RIFT_ML_PYTHON,
    resolve(root, '.agents/artifacts/ml-venv/bin/python'),
    'python3',
  ].filter(Boolean)
  const probe = `
import sys
from importlib.util import find_spec
packages = 'pytest numpy scipy sklearn torch pyarrow orjson lightgbm onnxruntime threadpoolctl'.split()
print(', '.join(p for p in packages if find_spec(p) is None) if sys.version_info[:2] == (3, 12) else 'Python 3.12')
`
  let reason = 'Python 3.12'
  for (const python of candidates) {
    const check = spawnSync(python, ['-c', probe], { encoding: 'utf8' })
    if (check.status !== 0) continue
    if (check.stdout.trim()) {
      reason = check.stdout.trim()
      continue
    }
    const result = spawnSync(python, ['-B', '-m', 'pytest', '-q', '-p', 'no:cacheprovider', ...files], {
      cwd: 'tools/ml',
      env: { ...process.env, RIFT_ML_THREADS: '1', OMP_NUM_THREADS: '1', OPENBLAS_NUM_THREADS: '1' },
      stdio: 'inherit',
      timeout: 120_000,
    })
    assert.equal(result.status, 0, result.error?.message ?? 'ML regressions failed')
    return
  }
  t.skip(`Missing ${reason}. Set RIFT_ML_PYTHON to a Python 3.12 environment with tools/ml dependencies.`)
})
