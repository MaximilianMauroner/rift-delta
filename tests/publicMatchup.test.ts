import assert from 'node:assert/strict'
import test from 'node:test'
import { publishedRatingScale } from '../src/domains/rankings/internal/policy/modelConfig.ts'
import { estimatePublicMatchup, gameWinChanceForGap } from '../src/domains/rankings/internal/queries/publicMatchup.ts'
import { toPublishedRating, toPublishedRatingDelta } from '../src/domains/rankings/internal/replay/ratingCalculations.ts'
import type { RankingSummaryStanding } from '../src/domains/rankings/internal/projections/snapshot.ts'

test('public matchup defaults preserve game probability compatibility', () => {
  const estimate = estimatePublicMatchup(
    standing('Alpha', 1600, 40),
    standing('Beta', 1500, 40),
    { version: 'model-v1', configHash: 'hash-v1', ratingScale: publishedRatingScale },
  )

  assert.equal(estimate.bestOf, 1)
  assert.equal(estimate.sideAssumption, 'neutral')
  assert.equal(estimate.homeWinProbability, estimate.homeGameWinProbability)
  assert.equal(estimate.homeSeriesWinProbability, estimate.homeGameWinProbability)
  assert.equal(estimate.awaySeriesWinProbability, estimate.awayGameWinProbability)
  assert.equal(estimate.modelVersion, 'model-v1')
  assert.equal(estimate.modelConfigHash, 'hash-v1')
})

test('public matchup best-of options amplify a favorite edge', () => {
  const home = standing('Alpha', 1600, 40)
  const away = standing('Beta', 1500, 40)
  const bo1 = estimatePublicMatchup(home, away, { bestOf: 1 })
  const bo5 = estimatePublicMatchup(home, away, { bestOf: 5 })

  assert.equal(bo5.bestOf, 5)
  assert.equal(bo1.homeGameWinProbability, bo5.homeGameWinProbability)
  assert.ok(bo5.homeSeriesWinProbability > bo1.homeSeriesWinProbability)
})

test('public matchup applies explicit side assumptions as rating edge adjustments', () => {
  const home = standing('Alpha', 1500, 30)
  const away = standing('Beta', 1500, 30)
  const neutral = estimatePublicMatchup(home, away)
  const blue = estimatePublicMatchup(home, away, { sideAssumption: 'home-blue', blueSideRatingEdge: 50 })
  const red = estimatePublicMatchup(home, away, { sideAssumption: 'home-red', blueSideRatingEdge: 50 })

  assert.equal(neutral.homeGameWinProbability, 0.5)
  assert.equal(blue.homeSide, 'blue')
  assert.equal(red.homeSide, 'red')
  assert.ok(blue.homeGameWinProbability > neutral.homeGameWinProbability)
  assert.ok(red.homeGameWinProbability < neutral.homeGameWinProbability)
  assert.equal(blue.sideRatingEdge, toPublishedRatingDelta(50))
  assert.equal(red.sideRatingEdge, toPublishedRatingDelta(-50))
})

test('public matchup uncertainty bands bracket game and series estimates', () => {
  const estimate = estimatePublicMatchup(
    standing('Alpha', 1610, 90),
    standing('Beta', 1500, 80),
    { bestOf: 5, uncertaintyBands: { sigma: 1 } },
  )

  assert.ok(estimate.uncertaintyBand)
  assert.ok(estimate.uncertaintyBand.homeGameWinProbability.lower < estimate.homeGameWinProbability)
  assert.equal(estimate.uncertaintyBand.homeGameWinProbability.estimate, estimate.homeGameWinProbability)
  assert.ok(estimate.uncertaintyBand.homeGameWinProbability.upper > estimate.homeGameWinProbability)
  assert.ok(estimate.uncertaintyBand.homeSeriesWinProbability.lower < estimate.homeSeriesWinProbability)
  assert.equal(estimate.uncertaintyBand.homeSeriesWinProbability.estimate, estimate.homeSeriesWinProbability)
  assert.ok(estimate.uncertaintyBand.homeSeriesWinProbability.upper > estimate.homeSeriesWinProbability)
  assert.equal(estimate.uncertaintyBand.awaySeriesWinProbability.estimate, estimate.awaySeriesWinProbability)
})

function standing(team: string, rating: number, uncertainty: number): RankingSummaryStanding {
  return {
    team,
    code: team.slice(0, 3).toUpperCase(),
    rating: Math.round(toPublishedRating(rating)),
    uncertainty: Math.round(toPublishedRatingDelta(uncertainty)),
  } as RankingSummaryStanding
}

test('published model calibration controls examples and game/series estimates', () => {
  const model = {
    version: 'calibrated-fixture', configHash: 'calibration-100',
    ratingScale: { ...publishedRatingScale, spreadMultiplier: 1 },
    parameters: { winProbabilityEloScale: 100, winProbabilityUncertaintyScale: 200, winProbabilityUncertaintyFloor: 0.2 },
  }
  const home = { team: 'Higher', rating: 1900, uncertainty: 0 } as RankingSummaryStanding
  const away = { team: 'Lower', rating: 1800, uncertainty: 0 } as RankingSummaryStanding
  const estimate = estimatePublicMatchup(home, away, model, { bestOf: 3, uncertaintyBands: true })
  assert.equal(estimate.homeGameWinProbability, 0.9091)
  assert.equal(estimate.homeSeriesWinProbability, 0.9767)
  assert.equal(gameWinChanceForGap(model), 91)
  const uncertain = estimatePublicMatchup({ ...home, uncertainty: 200 }, away, model, { uncertaintyBands: true })
  assert.equal(uncertain.uncertaintyPenalty, 0.2)
  assert.equal(uncertain.homeGameWinProbability, 0.5818)
  assert.equal(uncertain.uncertaintyBand?.homeGameWinProbability.estimate, 0.5818)
  assert.ok(uncertain.uncertaintyBand!.homeGameWinProbability.lower < uncertain.homeGameWinProbability)
})
