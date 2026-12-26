import assert from 'node:assert/strict'
import test from 'node:test'
import { eventTierConfig } from '../src/domains/rankings/policy.ts'
import { formatEventName } from '../src/shared/display.ts'
import { eventTierText } from '../src/views/rankings/eventTierText.ts'

test('event names spell out the source short forms', () => {
  assert.equal(formatEventName('WLDs 2025'), 'Worlds 2025')
  assert.equal(formatEventName('FST 2025'), 'First Stand 2025')
  assert.equal(formatEventName('LCK 2025'), 'LCK 2025')
})

test('a tier recorded for matches without a stage claims no stage', () => {
  assert.equal(eventTierText('worlds-main').label, 'Worlds')
  assert.equal(eventTierText('msi-play-in').label, 'MSI / First Stand')
  assert.equal(eventTierText('worlds-playoffs').label, eventTierConfig['worlds-playoffs'].label)
})
