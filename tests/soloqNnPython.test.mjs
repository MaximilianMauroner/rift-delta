import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

// Packing, split and comparison tests need NumPy. The model tests need PyTorch and are skipped without it.
test('timeline Transformer tools pass their Python unit tests', () => {
  const run = spawnSync('python3', ['-B', '-m', 'unittest', 'discover', '-s', fileURLToPath(new URL('../tools/soloq/nn', import.meta.url)), '-p', 'test_*.py'],
    { encoding: 'utf8', timeout: 300_000 })
  assert.equal(run.status, 0, run.error?.message ?? run.stderr)
  assert.match(run.stderr, /Ran \d+ tests/)
})
