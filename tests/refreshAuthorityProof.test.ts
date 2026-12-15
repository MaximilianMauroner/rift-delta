import assert from 'node:assert/strict'
import test from 'node:test'
type PointerRead = { found: boolean; etag?: string; value?: unknown } | undefined
type AuthorityProof = {
  read(options: { config: unknown; client: unknown }): Promise<{ found: boolean; verification?: number }>
  unchangedPointer(options: { config: unknown; client: unknown }): Promise<PointerRead>
}
const refreshScript: string = '../scripts/refresh-data-if-changed.mjs'
const { createRunAuthorityProof } = await import(refreshScript) as {
  createRunAuthorityProof(read: (options: { config: unknown; client: unknown }) => Promise<unknown>): AuthorityProof
}

const config = { enabled: true, bucket: 'fixture-bucket', prefix: 'rankings' }

function pointerBucket(initial: Record<string, unknown>) {
  const state = { value: initial, etag: '"pointer-1"', gets: 0, failing: false }
  const client = {
    async send(command: { constructor: { name: string }; input: { Key?: string } }) {
      assert.equal(command.constructor.name, 'GetObjectCommand')
      assert.equal(command.input.Key, 'rankings/active-generation.json')
      state.gets += 1
      if (state.failing) throw new Error('transient bucket failure')
      return { ETag: state.etag, Body: JSON.stringify(state.value) }
    },
  }
  return { state, client }
}

function countingReader(active: () => Record<string, unknown>) {
  const calls = { count: 0 }
  const read = async () => {
    calls.count += 1
    return { found: true, active: active(), receipt: { generationId: active().generationId }, verification: calls.count }
  }
  return { calls, read }
}

test('a run reuses its verified raw authority while the active pointer is unchanged', async () => {
  const { state, client } = pointerBucket({ generationId: 'g1', rawReceiptKey: 'raw/r1' })
  const reader = countingReader(() => state.value)
  const proof = createRunAuthorityProof(reader.read)
  const first = await proof.read({ config, client })
  const second = await proof.read({ config, client })
  assert.equal(reader.calls.count, 1)
  assert.equal(second, first)
  const pointer = await proof.unchangedPointer({ config, client })
  assert.equal(pointer?.etag, '"pointer-1"')
  assert.deepEqual(pointer?.value, state.value)
})

test('a promoted, rewritten, or unreadable pointer forces a fresh full verification', async () => {
  const { state, client } = pointerBucket({ generationId: 'g1', rawReceiptKey: 'raw/r1' })
  const reader = countingReader(() => state.value)
  const proof = createRunAuthorityProof(reader.read)
  await proof.read({ config, client })

  state.value = { generationId: 'g2', rawReceiptKey: 'raw/r2' }
  state.etag = '"pointer-2"'
  assert.equal(await proof.unchangedPointer({ config, client }), undefined)
  assert.equal((await proof.read({ config, client })).verification, 2)

  state.value = { generationId: 'g3', rawReceiptKey: 'raw/r3' }
  assert.equal(await proof.unchangedPointer({ config, client }), undefined, 'same ETag with different content')
  assert.equal((await proof.read({ config, client })).verification, 3)

  state.failing = true
  assert.equal(await proof.unchangedPointer({ config, client }), undefined)
  assert.equal((await proof.read({ config, client })).verification, 4)
  assert.equal((await proof.read({ config, client })).verification, 5, 'no proof is kept without a readable pointer')
})

test('missing authority, a pointer that moved during verification, and other clients are not reused', async () => {
  const { state, client } = pointerBucket({ generationId: 'g1', rawReceiptKey: 'raw/r1' })
  let calls = 0
  const missing = createRunAuthorityProof(async () => { calls += 1; return { found: false, reason: 'active-generation-missing' } })
  await missing.read({ config, client })
  await missing.read({ config, client })
  assert.equal(calls, 2)

  const moving = countingReader(() => ({ generationId: 'promoted-mid-read', rawReceiptKey: 'raw/other' }))
  const raced = createRunAuthorityProof(moving.read)
  await raced.read({ config, client })
  await raced.read({ config, client })
  assert.equal(moving.calls.count, 2)

  const reader = countingReader(() => state.value)
  const proof = createRunAuthorityProof(reader.read)
  await proof.read({ config, client })
  const other = pointerBucket(state.value).client
  assert.equal(await proof.unchangedPointer({ config, client: other }), undefined)
  await proof.read({ config, client: other })
  assert.equal(reader.calls.count, 2)
})
