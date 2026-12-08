import assert from 'node:assert/strict'
import test from 'node:test'
import { initialModeFromLocation, showsManifestErrorInAppShell } from '../src/browser/bootstrap.ts'
import { championIconUrlById } from '../src/browser/branding/championIcons.ts'
import { championsHashFor } from '../src/browser/champions/navigation.ts'

test('Champion evidence owns the /champions route and renders manifest errors in the app shell', () => {
  assert.equal(initialModeFromLocation('#champions', '/'), 'champions')
  assert.equal(initialModeFromLocation('#champions?role=TOP&champion=266', '/'), 'champions')
  assert.equal(initialModeFromLocation('', '/champions'), 'champions')
  assert.equal(showsManifestErrorInAppShell('champions'), true)
  assert.equal(championsHashFor({ role: 'MIDDLE', championId: 103 }), '#champions?role=MIDDLE&champion=103')
  assert.equal(championsHashFor({ role: 'TOP' }), '#champions?role=TOP')
})

test('championIconUrlById resolves explicit Data Dragon ids including edge cases', () => {
  assert.equal(
    championIconUrlById('Fiddlesticks', '16.23'),
    'https://ddragon.leagueoflegends.com/cdn/16.23.1/img/champion/Fiddlesticks.png',
  )
  assert.equal(
    championIconUrlById('MonkeyKing', '16.23'),
    'https://ddragon.leagueoflegends.com/cdn/16.23.1/img/champion/MonkeyKing.png',
  )
  assert.equal(championIconUrlById('bad/id', '16.23'), undefined)
})
