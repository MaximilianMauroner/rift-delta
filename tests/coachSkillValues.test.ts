import assert from 'node:assert/strict'
import test from 'node:test'
import { skillPlan, type SkillCell } from '../src/domains/coach/skillOrders'
import { skillValuesSchema, skillVerdicts } from '../src/domains/coach/skillValues'

const [Q, W, E, R] = [1, 2, 3, 4]
const row = { games: 900, thanGames: 300 }
const clear = { verdict: 'clear' as const, points: 1.8, low: .4, high: 3.2 }
const values = (rows: unknown[]) => skillValuesSchema.parse({ version: 1, queueId: 420, games: 1000, patches: ['16.23'], champions: { 121: { JUNGLE: rows } } })
const planOf = (cell: Partial<SkillCell> = {}) => skillPlan({
  games: 100, startGames: 100, maxedGames: 100, path: [Q, W, E, Q, Q, R, Q, W, Q, W, R, W, W, E, E, R, E, E],
  starts: [{ order: [Q, W, E], games: 60, wins: 0 }, { order: [W, Q, E], games: 40, wins: 0 }],
  maxed: [{ order: [Q, W], games: 60, wins: 0 }, { order: [Q, E], games: 40, wins: 0 }], ...cell,
})

test('each alternative shown gets one verdict, with the better order first', () => {
  const rows = [{ ...row, kind: 'start', given: [], order: [Q, W, E], than: [W, Q, E], verdict: 'even' },
    { ...row, kind: 'second', given: [Q], order: [W], than: [E], ...clear, points: -1.8, low: -3.2, high: -.4 }]
  assert.deepEqual(skillVerdicts(values(rows), 121, 'JUNGLE', planOf()), [
    { label: 'Start', order: 'Q W E', than: 'W Q E', games: 1200, verdict: 'even' },
    { label: 'Max second', order: 'E', than: 'W', games: 1200, verdict: 'clear', points: 1.8, low: .4, high: 3.2 },
  ])
})

test('a comparison written the other way round reads the same', () => {
  const [, second] = skillVerdicts(values([{ ...row, kind: 'second', given: [Q], order: [E], than: [W], ...clear }]), 121, 'JUNGLE', planOf())
  assert.deepEqual(second, { label: 'Max second', order: 'E', than: 'W', games: 1200, verdict: 'clear', points: 1.8, low: .4, high: 3.2 })
})

test('a comparison after another first skill, or none at all, is not a finding', () => {
  const verdicts = skillVerdicts(values([{ ...row, kind: 'second', given: [W], order: [W], than: [E], ...clear }]), 121, 'JUNGLE', planOf())
  assert.deepEqual(verdicts.map(({ verdict }) => verdict), ['unsupported', 'unsupported'])
  assert.deepEqual(skillVerdicts(values([]), 121, 'JUNGLE', planOf({ starts: [{ order: [Q, W, E], games: 99, wins: 0 }], maxed: [{ order: [Q, W], games: 99, wins: 0 }] })), [])
})

test('Kha\'Zix\'s evolutions are compared after the ones before them', () => {
  const at = (after: number[], level: number, ...options: [number, number][]) => ({ after, level, games: 100, options: options.map(([slot, games]) => ({ slot, games })) })
  const plan = planOf({ evolutions: [at([], 6, [Q, 100]), at([Q], 11, [W, 50], [R, 45]), at([Q, W], 16, [R, 52], [E, 48]), at([Q, R], 16, [W, 80])] })
  const verdicts = skillVerdicts(values([{ ...row, kind: 'evolve', given: [Q], order: [W], than: [R], ...clear }]), 121, 'JUNGLE', plan).slice(2)
  assert.deepEqual(verdicts.map(({ label, order, than, verdict }) => [label, order, than, verdict]), [
    ['Evolve at 11', 'W', 'R', 'clear'], ['Evolve at 16, after W', 'R', 'E', 'unsupported']])
})

test('a clear verdict needs a range that leaves out zero, and an unclear one may not carry a number', () => {
  const base = { ...row, kind: 'first', given: [], order: [Q], than: [E] }
  assert.throws(() => values([{ ...base, ...clear, low: -.2 }]))
  assert.doesNotThrow(() => values([{ ...base, ...clear, low: .04 }]))
  assert.throws(() => values([{ ...base, verdict: 'unclear', points: 1.8 }]))
})
