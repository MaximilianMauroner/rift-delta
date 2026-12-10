import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

test('stratified Riot collector passes its offline unit tests', () => {
  const run = spawnSync('python3', ['-B', '-m', 'unittest', 'discover', '-s', fileURLToPath(new URL('../tools/collect', import.meta.url))],
    { encoding: 'utf8', timeout: 120_000 })
  process.stdout.write(run.stdout)
  process.stderr.write(run.stderr)
  assert.equal(run.status, 0, run.error?.message ?? run.stderr)
})
