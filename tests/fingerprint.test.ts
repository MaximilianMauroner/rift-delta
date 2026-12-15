import assert from 'node:assert/strict'
import test from 'node:test'
import { createFingerprint, fnv1a64 } from '../src/domains/rankings/internal/replay/fingerprint.ts'

// The original BigInt definition published fingerprints were computed with.
function referenceFnv1a64(chunks: string[]) {
  let hash = 0xcbf29ce484222325n
  for (const text of chunks) {
    for (let i = 0; i < text.length; i++) {
      hash ^= BigInt(text.charCodeAt(i))
      hash = BigInt.asUintN(64, hash * 0x100000001b3n)
    }
  }
  return `fnv1a64-${hash.toString(16).padStart(16, '0')}`
}

test('fnv1a64 matches the published 64-bit FNV-1a vectors', () => {
  assert.equal(fnv1a64(''), 'fnv1a64-cbf29ce484222325')
  assert.equal(fnv1a64('a'), 'fnv1a64-af63dc4c8601ec8c')
  assert.equal(fnv1a64('foobar'), 'fnv1a64-85944171f73967e8')
})

test('fnv1a64 is identical to the BigInt reference for UTF-16 code units, surrogates and chunking', () => {
  let seed = 0x2545f491
  const random = () => {
    seed ^= seed << 13
    seed ^= seed >>> 17
    seed ^= seed << 5
    return (seed >>> 0) / 4_294_967_296
  }
  const fixed = ['{"team":"Cupid Esports","rank":31}', 'Ünïcödé 🐉 LoL', '\ud83d', '￿\u0000￿', 'x'.repeat(10_000)]
  for (const text of fixed) assert.equal(fnv1a64(text), referenceFnv1a64([text]), JSON.stringify(text.slice(0, 40)))
  for (let round = 0; round < 500; round += 1) {
    const chunks = Array.from({ length: 1 + Math.floor(random() * 4) }, () => String.fromCharCode(
      ...Array.from({ length: Math.floor(random() * 64) }, () => Math.floor(random() * 0x10000)),
    ))
    const fingerprint = createFingerprint()
    for (const chunk of chunks) fingerprint.update(chunk)
    assert.equal(fingerprint.digest(), referenceFnv1a64(chunks))
  }
})
