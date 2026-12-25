import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { assignLeagueColorSlots } from '../src/shared/colorSlots'
import { REPEAT_COLORS } from '../src/views/rankings/compareAnalysisData'

const css = readFileSync(new URL('../src/styles/base.css', import.meta.url), 'utf8')

/** Every value a token takes across the workspace themes, with aliases followed. */
function values(token: string): string[] {
  const found = [...css.matchAll(new RegExp(`^\\s*${token}:\\s*([^;]+);`, 'gm'))].map((match) => match[1].trim())
  assert.ok(found.length, `${token} is declared`)
  return found.flatMap((value) => /^var\((--[\w-]+)\)$/.test(value) ? values(value.slice(4, -1)) : [value.toUpperCase()])
}

test('repeat colours never resolve to the same value', () => {
  const resolved = REPEAT_COLORS.map((color) => new Set(values(color.slice(4, -1))))
  resolved.forEach((left, index) => resolved.slice(index + 1).forEach((right) => assert.ok(![...left].some((value) => right.has(value)))))
})

test('five teams from one league each hold their own slot', () => {
  const teams = ['a', 'b', 'c', 'd', 'e'].map((key) => ({ key, league: 'LCK' }))
  const slots = assignLeagueColorSlots(new Map(), teams, 1 + REPEAT_COLORS.length)
  assert.equal(new Set(teams.map(({ key }) => slots.get(key) ?? 0)).size, teams.length)
})
