import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { analyzeChampions } from '../src/domains/champions/analyze'
import { parsePublishedChampionDetail, type PublishedSupportedCell } from '../src/domains/champions/published'
import { LaneMatchups } from '../src/views/champions/LaneMatchups'
import { demoDataset } from '../tools/champions/demo'
import { buildPublishedArtifacts } from '../tools/champions/publish'

const { index, details } = buildPublishedArtifacts({
  analysis: analyzeChampions(demoDataset), caveat: '', samplingFrame: null, minRoleGames: 1, validation: null, generatedAt: '2026-12-23T00:00:00.000Z',
  champions: Object.fromEntries([901, 902, 903].map(id => [id, { id, name: `Opponent ${id}`, ddragonId: '' }])),
})
const row = index.tierRows[0]!

/** The "Lane matchups" card for lane opponents given as [id, estimate, evidence]. */
function card(opponents: [number, number, PublishedSupportedCell['evidence']][]) {
  const detail = parsePublishedChampionDetail(JSON.parse(JSON.stringify(details.get(row.championId))))
  const lane = detail.roles.find(entry => entry.role === row.role)!
  lane.enemySupported = opponents.map(([otherChampionId, shrunkAssociation, evidence]) => ({
    otherRole: row.role, otherChampionId, distinctGames: 100, wins: 50, winRate: .5, wilson95: [.4, .6], expectedProbability: .5, association: shrunkAssociation,
    designEffect: 1, shrunkAssociation, dataWeight: .5, shrunk95: evidence === 'unclear' ? [-.1, .1] : [shrunkAssociation - .01, shrunkAssociation + .01], evidence,
  }))
  return renderToStaticMarkup(createElement(LaneMatchups, { index, roleDetail: lane, onSelectChampion: () => {} }))
}

test('the matchup card names only clear matchups as counters', () => {
  const mixed = card([[901, .05, 'above'], [902, -.04, 'unclear'], [903, -.03, 'unclear']])
  assert.match(mixed, /Counters<\/h3>.*Opponent 901/s)
  assert.doesNotMatch(mixed, /Opponent 90[23]/)
  assert.match(mixed, /Countered by<\/h3><p>No clear matchup in this direction\.<\/p>/)

  const both = card([[901, .05, 'above'], [902, -.04, 'below']])
  assert.match(both, /Counters<\/h3>.*Opponent 901.*Countered by<\/h3>.*Opponent 902/s)

  const unclear = card([[901, .05, 'unclear'], [902, -.04, 'unclear']])
  assert.match(unclear, /No matchup shows a clear advantage/)
  assert.doesNotMatch(unclear, /Opponent 90|Counter/)
})
