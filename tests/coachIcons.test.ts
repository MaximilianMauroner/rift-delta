import { describe, expect, it } from 'vitest'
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
    expect(aatrox.name).toBe('Aatrox')
    expect(aatrox.iconUrl).toBe('https://ddragon.leagueoflegends.com/cdn/16.24.1/img/champion/Aatrox.png')
    expect(aatrox.initials).toBe('Aa')

    const wukong = championAsset(62, '16.24')
    expect(wukong.name).toBe('Wukong')
    expect(wukong.iconUrl).toBe('https://ddragon.leagueoflegends.com/cdn/16.24.1/img/champion/MonkeyKing.png')
  })

  it('resolves primary and secondary runes by numeric id and by display name', () => {
    expect(runeAsset('8010')).toEqual({
      name: 'Conqueror',
      iconUrl: 'https://ddragon.leagueoflegends.com/cdn/img/perk-images/Styles/Precision/Conqueror/Conqueror.png',
    })
    expect(runeAsset('9111').name).toBe('Triumph')
    expect(runeAsset('9105').name).toBe('Legend: Haste')
    expect(runeAsset('8299').name).toBe('Last Stand')
    expect(runeAsset('8453').name).toBe('Revitalize')
    expect(runeAsset('8473').name).toBe('Bone Plating')
    expect(runeAsset('Conqueror')).toEqual(runeAsset('8010'))
    expect(runeAsset('Phase Rush').iconUrl).toContain('PhaseRush/')
    expect(runeAsset('999999')).toEqual({ name: '999999' })
  })

  it('resolves stat shards by numeric id and display name', () => {
    expect(shardAsset('5008')).toEqual({
      name: 'Adaptive Force',
      iconUrl: 'https://ddragon.leagueoflegends.com/cdn/img/perk-images/StatMods/StatModsAdaptiveForceIcon.png',
    })
    expect(shardAsset('5001')).toEqual({
      name: 'Scaling Health',
      iconUrl: 'https://ddragon.leagueoflegends.com/cdn/img/perk-images/StatMods/StatModsHealthScalingIcon.png',
    })
    expect(shardAsset('Adaptive force')).toEqual(shardAsset('5008'))
    expect(shardAsset('Health scaling')).toEqual(shardAsset('5001'))
  })

  it('resolves summoner spells by numeric id and display name', () => {
    expect(spellAsset('4', '16.24')).toEqual({
      name: 'Flash',
      iconUrl: 'https://ddragon.leagueoflegends.com/cdn/16.24.1/img/spell/SummonerFlash.png',
    })
    expect(spellAsset('14', '16.24')).toEqual({
      name: 'Ignite',
      iconUrl: 'https://ddragon.leagueoflegends.com/cdn/16.24.1/img/spell/SummonerDot.png',
    })
    expect(spellAsset('Flash', '16.23')).toEqual({
      name: 'Flash',
      iconUrl: 'https://ddragon.leagueoflegends.com/cdn/16.23.1/img/spell/SummonerFlash.png',
    })
  })

  it('resolves build items by numeric id and display name', () => {
    expect(itemAsset('6692', '16.24')).toEqual({
      name: 'Eclipse',
      iconUrl: 'https://ddragon.leagueoflegends.com/cdn/16.24.1/img/item/6692.png',
    })
    expect(itemAsset('6610', '16.24')).toEqual({
      name: 'Sundered Sky',
      iconUrl: 'https://ddragon.leagueoflegends.com/cdn/16.24.1/img/item/6610.png',
    })
    expect(itemAsset('Eclipse', '16.24')).toEqual(itemAsset('6692', '16.24'))
    expect(itemAsset('Unknown Item', '16.24')).toEqual({ name: 'Unknown Item' })
  })

  it('maps primary, secondary, and stat shard ids to their League rune trees and rows', () => {
    const primaryTree = runeTreeForRunes(['8010', '9111', '9105', '8299'])
    expect(primaryTree?.name).toBe('Precision')
    expect(primaryTree?.slots[0]).toContain(8010)
    expect(runeIdFromValue('Conqueror')).toBe(8010)

    const secondaryTree = runeTreeForRunes(['8453', '8473'])
    expect(secondaryTree?.name).toBe('Resolve')
    expect(secondaryTree?.slots.flat()).toContain(8453)
    expect(secondaryTree?.slots.flat()).toContain(8473)

    expect(shardIdFromValue('5008')).toBe(5008)
    expect(shardIdFromValue('Scaling Health')).toBe(5001)
    expect(STAT_SHARD_ROWS).toHaveLength(3)
    expect(STAT_SHARD_ROWS[0]).toContain(5008)
    expect(STAT_SHARD_ROWS[2]).toContain(5001)
  })
})
