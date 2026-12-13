import { modeForPath } from '../src/shared/routes.ts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { showsManifestErrorInAppShell } from '../src/browser/bootstrap.ts'
import { championIconUrlById } from '../src/browser/branding/championIcons.ts'
import { championsHref } from '../src/browser/champions/navigation.ts'

test('Champion evidence owns the /coach/champions route and renders manifest errors in the app shell', () => {
  assert.equal(modeForPath('/coach/champions'), 'champions')
  assert.equal(showsManifestErrorInAppShell('champions'), true)
  assert.equal(championsHref({ role: 'MIDDLE', championId: 103 }), '/coach/champions?role=MIDDLE&champion=103')
  assert.equal(championsHref({ role: 'TOP' }), '/coach/champions?role=TOP')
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
