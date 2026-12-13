import assert from 'node:assert/strict'
import test from 'node:test'
import { seriesSwingStateProbability } from '../src/domains/rankings/internal/projections/matchupMath.ts'
import { neutralWinProbability } from '../src/domains/rankings/internal/queries/winProbability.ts'

test('neutral win probability is symmetric for equal ratings', () => {
  const prediction = neutralWinProbability(
    { team: 'Alpha', rating: 1500, uncertainty: 50 },
    { team: 'Beta', rating: 1500, uncertainty: 50 },
    5,
  )

  assert.equal(prediction.teamAGameWinProbability, 0.5)
  assert.equal(prediction.teamASeriesWinProbability, 0.5)
  assert.equal(prediction.teamBSeriesWinProbability, 0.5)
})

test('uncertainty shrinks a rating edge toward fifty percent', () => {
  const lowUncertainty = neutralWinProbability(
    { team: 'Alpha', rating: 1600, uncertainty: 30 },
    { team: 'Beta', rating: 1500, uncertainty: 30 },
  )
  const highUncertainty = neutralWinProbability(
    { team: 'Alpha', rating: 1600, uncertainty: 140 },
    { team: 'Beta', rating: 1500, uncertainty: 140 },
  )

  assert.ok(lowUncertainty.teamAGameWinProbability > highUncertainty.teamAGameWinProbability)
  assert.ok(highUncertainty.teamAGameWinProbability > 0.5)
})

test('MacKay Bayesian attenuation keeps favorites well-calibrated and preserves exact antisymmetry and monotonicity', () => {
  const prediction = neutralWinProbability(
    { team: 'Alpha', rating: 1600, uncertainty: 98 },
    { team: 'Beta', rating: 1500, uncertainty: 98 },
  )
  const reversed = neutralWinProbability(
    { team: 'Beta', rating: 1500, uncertainty: 98 },
    { team: 'Alpha', rating: 1600, uncertainty: 98 },
  )

  assert.equal(prediction.uncertaintyPenalty, 0.9418)
  assert.equal(prediction.teamAGameWinProbability, 0.8413)
  assert.equal(Number((prediction.teamAGameWinProbability + reversed.teamAGameWinProbability).toFixed(4)), 1)
  assert.equal(prediction.uncertaintyPenalty, reversed.uncertaintyPenalty)

  // Antisymmetry across unequal uncertainties and monotonicity across sigma
  const sigmas = [0, 20, 50, 98, 140, 220]
  const probs = sigmas.map((sigma) => neutralWinProbability(
    { team: 'Alpha', rating: 1580, uncertainty: sigma },
    { team: 'Beta', rating: 1500, uncertainty: 35 },
  ))
  for (let index = 1; index < probs.length; index += 1) {
    assert.ok(probs[index].uncertaintyPenalty < probs[index - 1].uncertaintyPenalty)
    assert.ok(probs[index].teamAGameWinProbability < probs[index - 1].teamAGameWinProbability)
    assert.ok(probs[index].teamAGameWinProbability > 0.5)
  }
  const asymA = neutralWinProbability({ team: 'Alpha', rating: 1580, uncertainty: 110 }, { team: 'Beta', rating: 1500, uncertainty: 25 })
  const asymB = neutralWinProbability({ team: 'Beta', rating: 1500, uncertainty: 25 }, { team: 'Alpha', rating: 1580, uncertainty: 110 })
  assert.equal(Number((asymA.teamAGameWinProbability + asymB.teamAGameWinProbability).toFixed(4)), 1)
})

test('Bo2 prediction separates decisive win probability from expected series points', () => {
  const prediction = neutralWinProbability(
    { team: 'Alpha', rating: 1600, uncertainty: 30 },
    { team: 'Beta', rating: 1500, uncertainty: 30 },
    2,
  )

  assert.equal(prediction.bestOf, 2)
  assert.ok(prediction.teamASeriesWinProbability < prediction.teamAExpectedSeriesPoints)
  assert.ok(prediction.teamASeriesWinProbability + prediction.teamBSeriesWinProbability < 1)
  assert.equal(prediction.teamAExpectedSeriesPoints + prediction.teamBExpectedSeriesPoints, 1)
})

test('series swing states price current Bo3 and Bo5 scores', () => {
  const bo3Lead = seriesSwingStateProbability({
    bestOf: 3,
    teamAWins: 1,
    teamBWins: 0,
    teamAGameWinProbability: 0.6,
  })
  const bo5Deficit = seriesSwingStateProbability({
    bestOf: 5,
    teamAWins: 1,
    teamBWins: 2,
    teamAGameWinProbability: 0.6,
  })
  const bo5Terminal = seriesSwingStateProbability({
    bestOf: 5,
    teamAWins: 3,
    teamBWins: 1,
    teamAGameWinProbability: 0.6,
  })

  assert.equal(bo3Lead.teamASeriesWinProbability, 0.84)
  assert.equal(bo5Deficit.teamASeriesWinProbability, 0.36)
  assert.equal(bo5Terminal.teamASeriesWinProbability, 1)
  assert.equal(bo5Terminal.terminal, true)
})
