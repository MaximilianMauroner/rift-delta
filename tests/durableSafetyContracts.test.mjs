import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { IMPLEMENTATION_EVIDENCE_CONTRACTS } from '../scripts/rollout-implementation-evidence.mjs'

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url))
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')

test('stored rollout evidence keeps its exact path, command and assertion contract', () => {
  assert.equal(digest(JSON.stringify(IMPLEMENTATION_EVIDENCE_CONTRACTS)),
    '7b2fb7f98ba387b738a6b6c5a5b22e611d578dd76339ed2b895bf512782b7a04',
    'Restore the stored evidence contract or review an explicit evidence migration')
})

test('historical ranking baseline stays byte-identical', () => {
  assert.equal(digest(read('ops/ranking-restart/baseline-receipt.json')),
    'fceb1a3e321a4a9164d1ed6b6137ca53d24c58bcde63842bef44d6916e6dcf09',
    'Restore the historical baseline receipt; capture new evidence separately')
})

test('incident ledger paths change only with an explicit compatibility migration', () => {
  const { entries } = JSON.parse(read('ops/ranking-restart/incident-ledger.json'))
  assert.equal(digest(JSON.stringify(entries.map(({ id, currentPaths }) => [id, currentPaths]))),
    'dd2184dd311bab85e18aed17e3564725c60df5769d54867fb7d377369780ef2d',
    'Restore the incident paths or review their migration and update this pin')
})

test('the deployed refresh service still starts the Node authority', () => {
  assert.match(read('railway.refresh.toml').toString(), /^startCommand = "node scripts\/refresh-once\.mjs"$/m,
    'Keep Node as the refresh authority until the reviewed native cutover')
})
