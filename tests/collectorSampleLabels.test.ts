import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { convertArchiveToChampions } from '../tools/champions/convert-archive.ts'
import { findSamplesDir, readSampleLabels } from '../tools/collect/sample-labels.ts'

const ROLES = ['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY']

function rawMatch(matchId: string, startMs: number) {
  return {
    metadata: { matchId },
    info: {
      gameVersion: '16.23.100.200',
      queueId: 420,
      mapId: 11,
      platformId: 'NA1',
      gameStartTimestamp: startMs,
      gameEndTimestamp: startMs + 1_800_000,
      gameDuration: 1800,
      endOfGameResult: 'GameComplete',
      participants: [100, 200].flatMap((teamId, team) => ROLES.map((role, index) => ({
        participantId: team * 5 + index + 1,
        teamId,
        championId: [266, 62, 103, 145, 412, 897, 9, 4, 236, 1][team * 5 + index],
        championName: 'Champ',
        teamPosition: role,
        win: teamId === 100,
      }))),
    },
  }
}

function sampleRow(matchId: string, regime: string, tier: string, kind = 'archive') {
  return JSON.stringify({ schemaVersion: 'riot-match-sample-v1', kind, matchId, regime, tier, division: 'I', stratum: tier })
}

test('collector sample labels drive the champions regime mix and retrospective exclusion', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'sample-labels-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'matches'))
  await mkdir(join(root, 'samples'))
  for (const [index, id] of ['NA1_1', 'NA1_2', 'NA1_3'].entries()) {
    const envelope = { schemaVersion: 'riot-match-timeline-v1', match: rawMatch(id, Date.parse('2026-12-06T12:00:00Z') + index * 3_600_000), timeline: {} }
    await writeFile(join(root, 'matches', `${id}.json.gz`), gzipSync(JSON.stringify(envelope)))
  }
  await writeFile(join(root, 'samples', 'samples-NA1-20261206.jsonl'), [
    sampleRow('NA1_1', 'forward_stratified', 'GOLD'),
    sampleRow('NA1_2', 'retrospective_stratified', 'DIAMOND'),
    // A rediscovery by another seed never relabels the archived match.
    sampleRow('NA1_2', 'forward_stratified', 'IRON', 'rediscovery'),
  ].join('\n') + '\n')

  assert.equal(findSamplesDir(join(root, 'matches')), join(root, 'samples'))
  assert.equal(findSamplesDir(root), join(root, 'samples'))
  const { labels } = await readSampleLabels(findSamplesDir(root))
  assert.deepEqual(labels.get('NA1_2'), { regime: 'retrospective_stratified', tier: 'DIAMOND', division: 'I', stratum: 'DIAMOND' })

  const all = await convertArchiveToChampions({ archiveDir: root, outputPath: join(root, 'all.ndjson'), platform: 'NA1', patch: '16.23', playerKeySecretPath: null })
  assert.equal(all.archiveStats.matchesKept, 3)
  assert.deepEqual(all.archiveStats.sampling, {
    regimes: { forward_stratified: 1, retrospective_stratified: 1, unknown: 1 },
    tiers: { GOLD: 1, DIAMOND: 1, unknown: 1 },
    excludedRegimes: [],
  })
  assert.match(all.source.selectionDescription, /regimes: forward_stratified 1 · retrospective_stratified 1 · unknown 1/)

  const forward = await convertArchiveToChampions({
    archiveDir: root,
    outputPath: join(root, 'forward.ndjson'),
    platform: 'NA1',
    patch: '16.23',
    excludeRegimes: ['retrospective_stratified'],
    playerKeySecretPath: null,
  })
  assert.equal(forward.archiveStats.matchesKept, 2)
  assert.equal(forward.archiveStats.excluded.excludedRegime, 1)
  assert.deepEqual(forward.archiveStats.sampling.regimes, { forward_stratified: 1, unknown: 1 })
})

test('a sample file that relabels an archived match is rejected', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'sample-labels-conflict-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, 'a.jsonl'), `${sampleRow('NA1_9', 'forward_stratified', 'GOLD')}\n${sampleRow('NA1_9', 'retrospective_stratified', 'GOLD')}\n`)
  await assert.rejects(readSampleLabels(dir), /relabels NA1_9/)
})

test('labels after the NUL bytes of a machine crash are kept, other damage is rejected', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'sample-labels-crash-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const nul = '\0'.repeat(700)
  const file = join(dir, 'a.jsonl')
  await writeFile(file, `${sampleRow('NA1_1', 'forward_stratified', 'GOLD')}\n${nul}${sampleRow('NA1_2', 'forward_stratified', 'IRON')}\n${nul}`)
  const { labels } = await readSampleLabels(dir)
  assert.deepEqual([...labels.keys()], ['NA1_1', 'NA1_2'])

  await writeFile(file, `${sampleRow('NA1_1', 'forward_stratified', 'GOLD')}\n{"kind":"arch\n`)
  await assert.rejects(readSampleLabels(dir), /^Error: a\.jsonl:2 is not JSON$/)
})
