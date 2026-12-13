import assert from 'node:assert/strict'
import test from 'node:test'
import { peerDensity } from '../src/components/estimateDensity.ts'

test('small and constant fields retain individual observations', () => {
  assert.equal(peerDensity([]), null)
  assert.equal(peerDensity(Array.from({ length: 9 }, (_, i) => i)), null)
  assert.equal(peerDensity(Array(30).fill(50)), null)
})

test('the curve stays on the observation range, keeps separate modes and reverses with the scale', () => {
  const values = [3, 5, 6, 8, 8, 9, 10, 11, 12, 12, 85, 85, 86, 87, 90, 92, 97]
  const curve = peerDensity(values)!
  const reversed = peerDensity(values.map(x => 100 - x))!
  const xs = Array.from(curve.line.matchAll(/[ML]([\d.]+)/g), match => Number(match[1]))
  assert.equal(Math.min(...xs), 3)
  assert.equal(Math.max(...xs), 97)
  assert.ok(curve.at(9) < curve.at(50) && curve.at(88) < curve.at(50))
  assert.ok(curve.at(9) < curve.at(88))
  assert.ok(Math.abs(curve.at(9) - reversed.at(91)) < .001)
})

test('tied quartiles still give a finite distribution when an outlier is present', () => {
  const curve = peerDensity([...Array(20).fill(2), 98])!
  assert.ok(Number.isFinite(curve.at(98)))
  assert.ok(curve.at(2) < curve.at(98))
})
