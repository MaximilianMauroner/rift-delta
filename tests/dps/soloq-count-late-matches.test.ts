import { gzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { classifyArchive, headerExclusion } from '../../tools/soloq/count-late-matches'

const options = { platform: 'EUW1', patch: '16.24', after: 1_000 }

function archive(info: Record<string, unknown>, frameTimestamps: number[]) {
  return {
    schemaVersion: 'riot-match-timeline-v1',
    match: {
      metadata: { matchId: 'EUW1_1' },
      info: {
        gameCreation: 2_000, gameDuration: 2_500, gameVersion: '16.24.123.4567', endOfGameResult: 'GameComplete',
        mapId: 11, participants: [], platformId: 'EUW1', queueId: 420, teams: [], ...info,
      },
    },
    timeline: { info: { frames: frameTimestamps.map((timestamp) => ({ timestamp })) } },
  }
}

const minutes = (last: number) => Array.from({ length: last + 1 }, (_, m) => m * 60_000 + 300)

describe('count-late-matches', () => {
  it('counts a match as late only from a whole-minute frame at 40 or later, ignoring the end snapshot', () => {
    expect(classifyArchive(archive({}, [...minutes(40), 2_430_000]), options)).toEqual({ kind: 'eligible', late: true })
    // The end snapshot at 40:30 is dropped, so the last real frame is minute 39.
    expect(classifyArchive(archive({}, [...minutes(39), 2_430_000]), options)).toEqual({ kind: 'eligible', late: false })
  })

  it('excludes other patches, earlier games, remakes and early surrenders', () => {
    const frames = minutes(41)
    expect(classifyArchive(archive({ gameVersion: '16.23.1.1' }, frames), options)).toMatchObject({ reason: 'otherPatch' })
    expect(classifyArchive(archive({ gameCreation: 1_000 }, frames), options)).toMatchObject({ reason: 'beforeCutoff' })
    expect(classifyArchive(archive({ gameDuration: 200 }, frames), options)).toMatchObject({ reason: 'remakeOrShort' })
    expect(classifyArchive(archive({ gameEndedInEarlySurrender: true }, frames), options)).toMatchObject({ reason: 'earlySurrender' })
  })

  it('rules out other patches from the compressed header without a full parse', () => {
    const bytes = gzipSync(Buffer.from(JSON.stringify(archive({ gameVersion: '16.23.1.1' }, minutes(41)))))
    expect(headerExclusion(bytes, 'EUW1_1.json.gz', options)).toMatchObject({ reason: 'otherPatch' })
    expect(headerExclusion(bytes, 'NA1_1.json.gz', options)).toMatchObject({ reason: 'otherPlatform' })
    const inPatch = gzipSync(Buffer.from(JSON.stringify(archive({}, minutes(41)))))
    expect(headerExclusion(inPatch, 'EUW1_1.json.gz', options)).toBeUndefined()
  })
})
