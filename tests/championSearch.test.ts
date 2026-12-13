import assert from 'node:assert/strict'
import test from 'node:test'
import { searchChampions } from '../src/browser/champions/search.ts'
import type { Role } from '../src/domains/champions/types.ts'

const champions = {
  103: { id: 103, name: 'Ahri', ddragonId: 'Ahri' },
  62: { id: 62, name: 'Wukong', ddragonId: 'MonkeyKing' },
  31: { id: 31, name: "Cho'Gath", ddragonId: 'Chogath' },
  99: { id: 99, name: 'Lux', ddragonId: 'Lux' },
}

const row = (championId: number, role: Role, distinctGames: number) => ({ championId, role, distinctGames })
const index = {
  champions,
  tierRows: [row(103, 'TOP', 2), row(103, 'MIDDLE', 200), row(62, 'JUNGLE', 90), row(62, 'TOP', 20), row(31, 'TOP', 55)],
}

test('the champion search keeps the current observed role and otherwise chooses the most-played role', () => {
  assert.equal(searchChampions(index, 'Ahri', 'TOP')[0]?.href, '/coach/champions?role=TOP&champion=103')
  assert.equal(searchChampions(index, 'Ahri', 'JUNGLE')[0]?.href, '/coach/champions?role=MIDDLE&champion=103')
  assert.equal(searchChampions(index, 'Ahri')[0]?.href, '/coach/champions?role=MIDDLE&champion=103')
  assert.equal(searchChampions(index, 'wukong', 'TOP')[0]?.href, '/coach/champions?role=TOP&champion=62')
})

test('the champion search matches names and catalog aliases with published detail evidence', () => {
  assert.equal(searchChampions(index, ' monkey king ')[0]?.champion.name, 'Wukong')
  assert.equal(searchChampions(index, 'chogath')[0]?.champion.name, "Cho'Gath")
  assert.equal(searchChampions(index, 'AH')[0]?.champion.name, 'Ahri')
  assert.deepEqual(searchChampions(index, 'Lux'), [])
  assert.deepEqual(searchChampions(index, '  '), [])
  assert.deepEqual(searchChampions(index, 'unknown'), [])
})
