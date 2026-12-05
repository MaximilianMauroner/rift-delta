import assert from 'node:assert/strict'
import test from 'node:test'
import { groupedMatchEvents } from '../src/domains/rankings/internal/queries/matchEventGroups.ts'
import { compatibleMatchEvents } from '../src/domains/rankings/internal/queries/matchLedger.ts'

test('grouping is complete and stable across duplicate rows, source order, ambiguous events and league filters', () => {
  const refs = [
    { league: 'LCK', event: 'Spring 2026' },
    { league: 'LCK', event: 'Spring 2026' },
    { league: 'Unknown', event: 'Unmapped Invitational 2026' },
    { league: 'LCK', event: 'Mixed competition 2026' },
    { league: 'LPL', event: 'Mixed competition 2026' },
    { league: 'Unmapped league', event: 'New regional event 2026' },
    { league: 'EWC', event: 'Esports World Cup 2026/Online Qualifiers/EMEA' },
  ]
  const groups = groupedMatchEvents(refs, 'All')
  assert.deepEqual(groups, groupedMatchEvents(refs.toReversed(), 'All'))
  assert.deepEqual(groups.flatMap((group) => group.events).sort(), compatibleMatchEvents(refs, 'All'))
  assert.deepEqual(groups.find((group) => group.label === 'Other events')?.events, [
    'Mixed competition 2026', 'New regional event 2026', 'Unmapped Invitational 2026',
  ])
  assert.deepEqual(groupedMatchEvents(refs, 'LCK').flatMap((group) => group.events).sort(), compatibleMatchEvents(refs, 'LCK'))
  assert.deepEqual(groupedMatchEvents(refs, 'Missing'), [])
  assert.deepEqual(groupedMatchEvents([], 'All'), [])
})
