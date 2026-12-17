import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  championAsset,
  itemAsset,
  runeAsset,
  runeIdFromValue,
  runeTreeForRunes,
  shardAsset,
  shardIdFromValue,
  spellAsset,
  STAT_SHARD_ROWS,
} from '../src/browser/branding/coachIcons'

describe('coachIcons', () => {
  it('resolves champion portrait icons and names by numeric id', () => {
    const aatrox = championAsset(266, '16.24')
    assert.equal(aatrox.name, 'Aatrox')
    assert.equal(aatrox.iconUrl, 'https://ddragon.leagueoflegends.com/cdn/16.24.1/img/champion/Aatrox.png')
    assert.equal(aatrox.initials, 'Aa')

    const wukong = championAsset(62, '16.24')
    assert.equal(wukong.name, 'Wukong')
    assert.equal(wukong.iconUrl, 'https://ddragon.leagueoflegends.com/cdn/16.24.1/img/champion/MonkeyKing.png')
  })

  it('resolves primary and secondary runes by numeric id and by display name', () => {
    assert.deepEqual(runeAsset('8010'), {
      name: 'Conqueror',
      iconUrl: 'https://ddragon.leagueoflegends.com/cdn/img/perk-images/Styles/Precision/Conqueror/Conqueror.png',
    })
    assert.equal(runeAsset('9111').name, 'Triumph')
    assert.equal(runeAsset('9105').name, 'Legend: Haste')
    assert.equal(runeAsset('8299').name, 'Last Stand')
    assert.equal(runeAsset('8453').name, 'Revitalize')
    assert.equal(runeAsset('8473').name, 'Bone Plating')
    assert.deepEqual(runeAsset('Conqueror'), runeAsset('8010'))
    assert.ok(runeAsset('Phase Rush').iconUrl?.includes('PhaseRush/'))
    assert.deepEqual(runeAsset('999999'), { name: '999999' })
  })

  it('resolves stat shards by numeric id and display name', () => {
    assert.deepEqual(shardAsset('5008'), {
      name: 'Adaptive Force',
      iconUrl: 'https://ddragon.leagueoflegends.com/cdn/img/perk-images/StatMods/StatModsAdaptiveForceIcon.png',
    })
    assert.deepEqual(shardAsset('5001'), {
      name: 'Scaling Health',
      iconUrl: 'https://ddragon.leagueoflegends.com/cdn/img/perk-images/StatMods/StatModsHealthScalingIcon.png',
    })
    assert.deepEqual(shardAsset('Adaptive force'), shardAsset('5008'))
    assert.deepEqual(shardAsset('Health scaling'), shardAsset('5001'))
  })

  it('resolves summoner spells by numeric id and display name', () => {
    assert.deepEqual(spellAsset('4', '16.24'), {
      name: 'Flash',
      iconUrl: 'https://ddragon.leagueoflegends.com/cdn/16.24.1/img/spell/SummonerFlash.png',
    })
    assert.deepEqual(spellAsset('14', '16.24'), {
      name: 'Ignite',
      iconUrl: 'https://ddragon.leagueoflegends.com/cdn/16.24.1/img/spell/SummonerDot.png',
    })
    assert.deepEqual(spellAsset('Flash', '16.23'), {
      name: 'Flash',
      iconUrl: 'https://ddragon.leagueoflegends.com/cdn/16.23.1/img/spell/SummonerFlash.png',
    })
  })

  it('resolves build items by numeric id and display name', () => {
    assert.deepEqual(itemAsset('6692', '16.24'), {
      name: 'Eclipse',
      iconUrl: 'https://ddragon.leagueoflegends.com/cdn/16.24.1/img/item/6692.png',
    })
    assert.deepEqual(itemAsset('6610', '16.24'), {
      name: 'Sundered Sky',
      iconUrl: 'https://ddragon.leagueoflegends.com/cdn/16.24.1/img/item/6610.png',
    })
    assert.deepEqual(itemAsset('Eclipse', '16.24'), itemAsset('6692', '16.24'))
    assert.deepEqual(itemAsset('Unknown Item', '16.24'), { name: 'Unknown Item' })
  })

  it('maps primary, secondary, and stat shard ids to their League rune trees and rows', () => {
    const primaryTree = runeTreeForRunes(['8010', '9111', '9105', '8299'])
    assert.equal(primaryTree?.name, 'Precision')
    assert.ok(primaryTree?.slots[0].includes(8010))
    assert.equal(runeIdFromValue('Conqueror'), 8010)

    const secondaryTree = runeTreeForRunes(['8453', '8473'])
    assert.equal(secondaryTree?.name, 'Resolve')
    assert.ok(secondaryTree?.slots.flat().includes(8453))
    assert.ok(secondaryTree?.slots.flat().includes(8473))

    assert.equal(shardIdFromValue('5008'), 5008)
    assert.equal(shardIdFromValue('Scaling Health'), 5001)
    assert.equal(STAT_SHARD_ROWS.length, 3)
    assert.ok(STAT_SHARD_ROWS[0].includes(5008))
    assert.ok(STAT_SHARD_ROWS[2].includes(5001))
  })
})
