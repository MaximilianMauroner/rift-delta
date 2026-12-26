import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { projectTournamentStandings } from '../src/domains/rankings/internal/evidence/internationalTournaments'
import { artifactMetaFor, PUBLIC_ARTIFACT_SCHEMA_VERSION } from '../src/domains/rankings/internal/published/schema'
import { estimatePublicMatchup } from '../src/domains/rankings/read'
import type { PublicTournamentMovementShard } from '../src/domains/rankings/types'
import { CompareDock } from '../src/views/rankings/CompareDock'
import { TeamDossier } from '../src/views/rankings/TeamDossier'
import { worldsBasis } from './fixtures/worldsFixtures'

test('event comparisons and dossier use endpoint Power even when current P1 has the opposite favourite', () => {
  const basis = worldsBasis()
  const current = basis.snapshot.standings.slice(0, 2).map((row, i) => ({
    ...row, predictiveRating: 1450 + 100 * i, predictiveUncertainty: 25,
  }))
  const model = {
    ...basis.model, version: 'p1-state-space-v1',
    parameters: {
      teams: Object.fromEntries(current.map(row => [row.team, {
        predictiveRating: row.predictiveRating, predictiveUncertainty: row.predictiveUncertainty,
        league: row.league, leagueVariance: 0, rawLogit: 0,
      }])), meta: [0, 0, 0], edge: 0, quadrature: [[0, 1]],
    },
  }
  const generatedAt = '2026-07-12T00:00:00Z'
  const tournament: PublicTournamentMovementShard = {
    artifactKind: 'tournament-movement', schemaVersion: PUBLIC_ARTIFACT_SCHEMA_VERSION,
    artifactMeta: artifactMetaFor({ generatedAt, modelVersion: model.version, modelConfigHash: model.configHash }),
    generatedAt, ratingScale: basis.snapshot.ratingScale, family: 'msi', season: '2026', status: 'completed',
    startDate: '2026-07-01', boundaryDate: '2026-07-10', ratedThroughDate: '2026-07-10',
    participantCount: current.length, dataLag: false,
    id: 'msi:2026', label: 'MSI 2026', modelVersion: model.version, modelConfigHash: model.configHash,
    teams: current.map(({ teamId, team, code }, i) => ({
      teamId, team, code, startRating: 1800, endRating: 1900 - 200 * i, ratingDelta: 100 - 200 * i,
      startRank: 2 - i, endRank: 1 + i, rankMovement: 1 - 2 * i, eligible: true, eligibilityReasons: [], points: [],
    })),
  }
  const standings = projectTournamentStandings(current, tournament)
  const [home, away] = standings
  assert.ok(estimatePublicMatchup(current[0], current[1], model).homeWinProbability < 0.5)
  const odds = estimatePublicMatchup(home, away, model)
  assert.ok(odds.homeWinProbability > 0.5)
  assert.equal(odds.ratingEdge, 200)
  assert.throws(() => estimatePublicMatchup(home, current[1], model), /different model snapshots/)
  const entities = standings.map(row => ({ id: row.teamId, name: row.team, code: row.code }))
  const noop = () => undefined
  const dock = renderToStaticMarkup(createElement(CompareDock, {
    entities, limit: 3, subject: 'teams', matchup: { home, away, model }, onRemove: noop, onClear: noop, onOpen: noop,
  }))
  assert.ok(dock.includes(Math.round(100 * odds.homeWinProbability) + '%'))
  assert.ok(renderToStaticMarkup(createElement(TeamDossier, {
    team: home, standings, rankedStandings: standings, model, tournament, tournamentMovement: tournament.teams[0],
    historyState: { status: 'idle' }, playerLoadState: { status: 'idle' }, players: [], events: [],
    seeded: true, matchesHref: '/matches', onClose: noop, onShow: noop,
  })).includes(home.team))
})
