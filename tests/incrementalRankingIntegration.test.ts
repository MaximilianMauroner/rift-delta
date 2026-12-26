import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { access, cp, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { MatchRecord, MatchRosterSnapshot, Role, Side, TeamProfile } from '../src/domains/rankings/types.ts'
import { buildRankingIncrementally, RANKING_INCREMENTAL_IMPORTER_VERSION, RANKING_REPLAY_IMPORT_VERSION, obsoletePublicArtifactPaths, mergePartialPlayerDirectoryArtifact, type IncrementalRankingBuildResult, type RestoredIncrementalAuthority } from '../scripts/incremental-ranking-orchestrator.ts'
import { createGenerationManifest, prepareSemanticArtifact } from '../scripts/public-artifact-storage.mjs'
import { prepareStateCheckpoint, prepareStateObject, stateObjectReferenceFor } from '../scripts/incremental-state-storage.mjs'
import type { RankingSourceImport } from '../scripts/rankings/source-input.ts'
import { importLeaguepediaSnapshot } from '../scripts/rankings/providers/leaguepedia.ts'
import { mergeCommunityMatchSources } from '../src/domains/rankings/internal/evidence/communitySources.ts'
import { normalizeRankingRefreshOutcome } from '../scripts/ranking-refresh-outcome-contract.mjs'
import { buildStaticSnapshot } from '../scripts/build-static-snapshot.ts'
import { createStaticRankingData } from '../src/domains/rankings/internal/projections/snapshot.ts'
import { buildPlayerModel } from '../src/domains/rankings/internal/replay/model.ts'
import { runRefreshOnce } from '../scripts/refresh-once.mjs'
import { parseCanonicalMatchLedger } from '../src/lib/incremental/changeClassifier.ts'
import { materializePublicArtifactPatch } from '../scripts/public-artifact-materialization.mjs'
import { artifactReferences, assertReferenceClosure } from '../src/domains/rankings/internal/published/logicalReferences.mjs'
import { crossMidnightReviewCases } from './fixtures/crossMidnightReviewCases.ts'
import { scoutingGame } from './scoutingFixtures.ts'
import { reportGame, reportSource, reportTeams } from './tournamentReportFixtures.ts'
import { parseTournamentReport } from '../src/domains/rankings/tournament-reports.ts'

test('unrated-only Worlds corrections bypass no-change, preserve all 17 source-observed teams and match full report builds', async () => {
  const root = await mkdtemp(join(tmpdir(), 'worlds-unrated-correction-'))
  try {
    const rated = [{ ...reportGame('warmup', '2024-12-30'), event: 'LCK 2024', tier: 'regional-regular' as const }, reportGame('rated-one'), reportGame('rated-two', '2025-10-16', -200)]
    const extraTeams = Object.fromEntries(Array.from({ length: 15 }, (_, index) => {
      const name = `Unrated ${index}`
      return [name, { name, code: `U${index}`, league: 'CBLOL', region: 'CBLOL' as const }]
    }))
    const unrated = Object.keys(extraTeams).map((name, index) => {
      const game = reportGame(`unrated-${index}`, '2025-10-17', 100)
      game.teamB = name
      game.teamBHomeLeague = 'CBLOL'
      game.winner = name
      for (const player of game.teamBRoster!.players) player.id = `${name}-${player.role}`
      return game
    })
    const source = reportSource([...rated, ...unrated], rated, { ...reportTeams, ...extraTeams })
    const baseline = await run(root, 'worlds-base', structuredClone(source), { mode: 'gated', cause: 'manual-force', enabled: false })
    const restored = restoreFrom(baseline)
    const reportPath = '/data/tournament-reports/events/worlds-2025.json'
    assert.equal(parseTournamentReport(restored.artifacts![reportPath]).coverage.observedTeams, 17)
    const unchanged = await run(root, 'worlds-unchanged', structuredClone(source), { mode: 'gated', cause: 'pending-match', enabled: true, restored })
    assert.equal(unchanged.action, 'no-change')
    const corrected = structuredClone(source)
    corrected.importedMatches.find(game => game.id === 'unrated-0')!.teamBRoster!.players[2]!.stats!.goldDiffAt15 = 777
    assert.deepEqual(corrected.matches, source.matches, 'The rated games are unchanged')
    const candidate = await run(root, 'worlds-corrected', structuredClone(corrected), { mode: 'gated', cause: 'pending-match', enabled: true, restored })
    assert.equal(candidate.action, 'publish-incremental', candidate.metrics.fallbackReason)
    if (candidate.action !== 'publish-incremental') throw new Error('Expected an incremental report rebuild')
    assert.equal(candidate.metrics.classification, 'historical-correction')
    const updated = candidate.patch.changedArtifacts.find(artifact => artifact.logicalPath === reportPath)
    assert.ok(updated, 'A source-only correction must rewrite the report')
    const report = parseTournamentReport(updated.value)
    assert.equal(report.coverage.observedTeams, 17)
    assert.equal(report.coverage.ratedTeams, 2)
    assert.equal(report.coverage.observedGames, 17)
    assert.equal(report.coverage.ratedGames, 2)
    assert.equal(report.teams.find(team => team.name === 'Unrated 0')!.participants.find(player => player.role === 'Mid')!.games[0]!.metrics.goldDiffAt15, 777)
    const full = await run(root, 'worlds-full', structuredClone(corrected), { mode: 'gated', cause: 'manual-force', enabled: false })
    const expected = restoreFrom(full)
    assert.equal(prepareSemanticArtifact(updated.value).digest, prepareSemanticArtifact(expected.artifacts![reportPath]).digest)
    for (const [path, value] of Object.entries(expected.artifacts!)) {
      if (path.startsWith('/data/scopes/')) assert.equal(prepareSemanticArtifact(value).digest, prepareSemanticArtifact(restored.artifacts![path]).digest, 'The ranking semantic output is unchanged')
    }
    const legacy = structuredClone(restored)
    delete legacy.rootArtifact!.tournamentReportIndexUrl
    for (const path of Object.keys(legacy.artifacts!)) {
      if (!path.startsWith('/data/tournament-reports/')) continue
      delete legacy.artifacts![path]
      delete (legacy.publicManifest.artifacts as Record<string, unknown>)[path]
    }
    const legacyNoChange = await run(root, 'worlds-legacy-no-change', structuredClone(source), { mode: 'gated', cause: 'pending-match', enabled: true, restored: legacy })
    assert.equal(legacyNoChange.action, 'no-change', 'The optional capability does not force legacy generations to bootstrap')
    const legacyRebuild = await run(root, 'worlds-legacy-rebuild', structuredClone(corrected), { mode: 'gated', cause: 'pending-match', enabled: true, restored: legacy })
    assert.equal(legacyRebuild.action, 'publish-incremental', legacyRebuild.metrics.fallbackReason)
    if (legacyRebuild.action === 'publish-incremental') assert.ok(legacyRebuild.patch.changedArtifacts.some(artifact => artifact.logicalPath === reportPath))
    const noWorlds = structuredClone(source)
    for (const game of [...noWorlds.importedMatches, ...noWorlds.matches]) {
      if (game.event.startsWith('Worlds')) game.event = 'LCK 2025'
    }
    const removed = await run(root, 'worlds-removed', noWorlds, { mode: 'gated', cause: 'pending-match', enabled: true, restored })
    const survivingPaths = removed.action === 'publish-full'
      ? removed.build.publicPlan.writes.map(write => `/data/${write.relativePath}`)
      : removed.action === 'publish-incremental' ? removed.patch.expectedLogicalPaths : []
    assert.ok(!survivingPaths.includes(reportPath), 'Removing the edition removes its report from publication authority')
    const indexWrite = baseline.action === 'publish-full' ? baseline.build.publicPlan.writes.find(write => write.relativePath === 'tournament-reports/index.json')! : undefined
    assert.ok(indexWrite)
    assert.ok(obsoletePublicArtifactPaths({
      previousPaths: Object.keys(restored.artifacts!), previousRoot: restored.rootArtifact!,
      candidateWrites: [{ ...indexWrite, value: { ...(indexWrite.value as Record<string, unknown>), tournaments: [] } }],
      validScopeKeys: new Set(Object.keys(restored.rootArtifact!.snapshotIndex as object)),
      validTournamentIds: new Set(['worlds:2025']),
    }).includes(reportPath), 'A partial report-family rebuild prunes orphan event shards')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('source receipt updates preserve a one-game append with retained Worlds reports', async () => {
  const root = await mkdtemp(join(tmpdir(), 'worlds-receipt-append-'))
  try {
    const observed = [reportGame('one'), reportGame('two', '2025-10-16', -200), scoutingGame({ id: 'regular', date: '2025-12-30' })]
    const source = reportSource(observed)
    const baseline = await run(root, 'receipt-base', structuredClone(source), { mode: 'gated', cause: 'manual-force', enabled: false })
    const restored = restoreFrom(baseline)
    const appended = scoutingGame({ id: 'append', date: '2025-12-31' })
    const next = reportSource([...observed, appended])
    next.source = 'Oracle primary with an additional Leaguepedia receipt'
    next.externalSources = [{ name: 'New provider receipt', kind: 'game-stats', status: 'active', description: 'Synthetic receipt metadata', retrievedAt: '2026-01-02T00:00:00.000Z' }]
    const receiptOnly = { ...structuredClone(source), source: next.source, externalSources: next.externalSources }
    const metadata = await run(root, 'receipt-only', structuredClone(receiptOnly), { mode: 'gated', cause: 'pending-match', enabled: true, restored })
    assert.equal(metadata.action, 'publish-incremental')
    assert.equal(metadata.metrics.classification, 'metadata-only')
    assert.equal(metadata.metrics.replayedMatchCount, 0)
    assert.deepEqual(metadata.metrics.changedPaths, ['/data/ranking-summary.json'])
    const metadataFull = await run(root, 'receipt-only-full', structuredClone(receiptOnly), { mode: 'gated', cause: 'manual-force', enabled: false })
    const metadataMap = semanticMap(metadata)
    const metadataFullMap = semanticMap(metadataFull)
    assert.deepEqual((metadata.rootManifest?.sources as unknown[] | undefined)?.slice(0, next.externalSources.length), next.externalSources)
    assert.equal(metadataMap['/data/ranking-summary.json'], metadataFullMap['/data/ranking-summary.json'], 'metadata-only root matches a full rebuild, including the reference sources')
    assert.equal(metadata.rootManifest?.source, next.source)
    for (const path of ['/data/tournament-reports/index.json', '/data/tournament-reports/events/worlds-2025.json']) {
      assert.ok(metadataMap[path])
      assert.equal(metadataMap[path], metadataFullMap[path], `Receipt-only report parity for ${path}`)
    }
    const candidate = await run(root, 'receipt-append', structuredClone(next), { mode: 'gated', cause: 'pending-match', enabled: true, restored })
    assert.equal(candidate.action, 'publish-incremental', candidate.metrics.fallbackReason)
    assert.equal(candidate.metrics.classification, 'latest-append')
    assert.equal(candidate.metrics.replayedMatchCount, 1)
    if (candidate.action !== 'publish-incremental') throw new Error('Expected an incremental append')
    const full = await run(root, 'receipt-full', structuredClone(next), { mode: 'gated', cause: 'manual-force', enabled: false })
    assert.deepEqual(semanticMap(candidate), semanticMap(full))
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('partial player directory preserves valid unaffected season players and diagnostics', () => {
  const merged = mergePartialPlayerDirectoryArtifact({
    artifactKind: 'player-directory',
    players: [{ id: 'current' }],
    scopedPlayers: { '2026__All__All': [{ id: 'new-2026' }] },
    diagnostics: {
      sameTeamTopFiveClustering: { scope: 'All__All__All' },
      scopedSameTeamTopFiveClustering: { '2026__All__All': { scope: 'new-2026' } },
    },
  }, {
    scopedPlayers: {
      '2025__All__All': [{ id: 'old-2025' }],
      '2026__All__All': [{ id: 'old-2026' }],
      '2024__All__All': [{ id: 'obsolete' }],
    },
    diagnostics: { scopedSameTeamTopFiveClustering: {
      '2025__All__All': { scope: 'old-2025' },
      '2026__All__All': { scope: 'old-2026' },
      '2024__All__All': { scope: 'obsolete' },
    } },
  }, new Set(['2026__All__All']), new Set(['2025__All__All', '2026__All__All']))

  assert.deepEqual(merged.scopedPlayers, {
    '2025__All__All': [{ id: 'old-2025' }],
    '2026__All__All': [{ id: 'new-2026' }],
  })
  assert.deepEqual((merged.diagnostics as Record<string, unknown>).scopedSameTeamTopFiveClustering, {
    '2025__All__All': { scope: 'old-2025' },
    '2026__All__All': { scope: 'new-2026' },
  })
})

test('releasing import audit rows before snapshot preserves roster/player public semantics', async () => {
  const root = await mkdtemp(join(tmpdir(), 'incremental-lean-source-'))
  try {
    const normalSource = structuredClone(fixtureSource(sourcedPlayerMatchesWithSubstitutionAndCorrection()))
    normalSource.importedMatches = structuredClone(normalSource.matches)
    const leanSource = structuredClone(normalSource)
    const normal = await buildStaticSnapshot({
      sourceData: normalSource,
      generatedAt: '2026-07-22T00:00:00.000Z',
      publicDataDir: join(root, 'normal-public'),
      output: join(root, 'normal-full.json'),
      writeFullSnapshot: false,
      compactPlayerDirectory: false,
      silent: true,
    })
    const sourceReferences = new Set<unknown>(normalSource.matches.flatMap((entry) => [entry, entry.teamARoster, entry.teamBRoster]))
    assert.equal(normal.publicPlan.writes.some((write) => containsReference(write.value, sourceReferences)), false)
    const lean = await buildStaticSnapshot({
      sourceData: leanSource,
      generatedAt: '2026-07-22T00:00:00.000Z',
      publicDataDir: join(root, 'lean-public'),
      output: join(root, 'lean-full.json'),
      writeFullSnapshot: false,
      releaseImportAuditBeforeSnapshot: true,
      compactPlayerDirectory: true,
      silent: true,
    })
    const identities = (writes: typeof normal.publicPlan.writes) => Object.fromEntries(
      writes.map((write) => [write.relativePath, prepareSemanticArtifact(write.value).digest]),
    )
    const normalIdentities = identities(normal.publicPlan.writes)
    assert.deepEqual(identities(lean.publicPlan.writes), normalIdentities)
    const legacyPlayers = buildPlayerModel(normalSource.matches, {}, { teams: normalSource.teams }).map((player) => {
      const legacy = { ...player }
      delete legacy.statsPower
      return legacy
    })
    assert.equal(
      prepareSemanticArtifact({
        artifactKind: 'player-model-regression',
        players: legacyPlayers,
      }).digest,
      'a8b693c140c2b216d752f6af28e82b935dbe40fa5048883952ce011a241182c3',
    )
    const compactSnapshot = createStaticRankingData({
      matches: structuredClone(normalSource.matches),
      teams: structuredClone(normalSource.teams),
      rosters: {},
      generatedAt: '2026-07-22T00:00:00.000Z',
      compactPlayerDirectory: true,
    })
    assert.equal(Object.values(compactSnapshot.snapshots).every((snapshot) => snapshot.players.length === 0), true)
    assert.ok(compactSnapshot.precomputedPlayerDirectory)
    assert.ok(compactSnapshot.precomputedPlayerDirectory.players.length > 0)
    assert.equal(leanSource.importedMatches.length, 0)
    assert.deepEqual(leanSource.mergedTeams, {})
    assert.ok(normalSource.importedMatches.length > 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('feature/mode matrix preserves disabled and daily/manual force full while canonical no-change exits before build', async () => {
  const root = await mkdtemp(join(tmpdir(), 'incremental-matrix-'))
  try {
    const source = fixtureSource(baseMatches())
    const disabled = await run(root, 'disabled', source, { mode: 'gated', cause: 'pending-match', enabled: false })
    assert.equal(disabled.action, 'publish-full')
    assert.equal(disabled.metrics.fullSnapshotWritten, true)
    if (disabled.action !== 'publish-full') return
    if (!('snapshot' in disabled.build) || !disabled.build.fullSnapshotDescriptor) throw new Error('Full build did not return its snapshot descriptor')
    const fullBuild = disabled.build
    const fullSnapshotDescriptor = fullBuild.fullSnapshotDescriptor
    if (!fullSnapshotDescriptor) throw new Error('Full build snapshot descriptor was released unexpectedly')
    const fullBytes = await readFile(join(root, 'disabled-full.json'))
    assert.equal(fullSnapshotDescriptor.bytes, fullBytes.byteLength)
    assert.equal(fullSnapshotDescriptor.sha256, createHash('sha256').update(fullBytes).digest('hex'))
    assert.equal(fullSnapshotDescriptor.generatedAt, fullBuild.snapshot.generatedAt)
    assert.deepEqual(fullSnapshotDescriptor.model, {
      version: fullBuild.snapshot.model.version,
      configHash: fullBuild.snapshot.model.configHash,
    })
    const missingState = await run(root, 'missing-state', source, { mode: 'gated', cause: 'pending-match', enabled: true })
    assert.equal(missingState.action, 'publish-full')
    const daily = await run(root, 'daily', source, { mode: 'gated', cause: 'daily-audit', enabled: true, restored: restoreFrom(disabled) })
    assert.equal(daily.action, 'publish-full')
    assert.equal(daily.metrics.parity, true)
    assert.equal(daily.metrics.stateParity, true)
    assert.equal(daily.metrics.stateParityReport?.checkpointEqual, true)
    const dailyOutcome = normalizedOutcomeForBuild(daily)
    assert.equal(dailyOutcome.outcome, 'unchanged')
    assert.equal(dailyOutcome.mode, 'clean-full-comparison')
    assert.equal(dailyOutcome.contract.auditEligibility, 'clean-zero-mutation-full-replay-only')
    assert.equal(dailyOutcome.contract.authorityAdvancement, 'after-successful-clean-full-publication')
    const manual = await run(root, 'manual', source, { mode: 'shadow', cause: 'manual-force', enabled: true })
    assert.equal(manual.action, 'publish-full')

    const restored = restoreFrom(disabled)
    const noChange = await run(root, 'unchanged', source, { mode: 'gated', cause: 'pending-match', enabled: true, restored })
    assert.equal(noChange.action, 'no-change', noChange.metrics.fallbackReason)
    assert.equal(outcomeForBuild(noChange), 'unchanged')
    const ordinaryOutcome = normalizedOutcomeForBuild(noChange)
    assert.equal(ordinaryOutcome.mode, 'ordinary')
    assert.equal(ordinaryOutcome.contract.authorityAdvancement, 'never')
    assert.equal(ordinaryOutcome.contract.auditEligibility, 'ineligible')
    assert.equal(ordinaryOutcome.contract.allowedWrites.includes('semantic-artifacts'), false)
    assert.equal(noChange.metrics.fullSnapshotWritten, false)
    await assert.rejects(access(join(root, 'unchanged-full.json')))
    await assert.rejects(access(join(root, 'unchanged-public')))

    const metadataSource = { ...source, externalSources: [{
      name: 'Oracle fixture', kind: 'game-stats' as const, description: 'receipt-only change', status: 'active' as const,
      retrievedAt: '2026-07-22T00:01:00.000Z',
    }] }
    const metadata = await run(root, 'metadata', metadataSource, { mode: 'gated', cause: 'pending-match', enabled: true, restored })
    assert.equal(metadata.action, 'publish-incremental')
    assert.equal(metadata.metrics.classification, 'metadata-only')
    assert.deepEqual(metadata.rootManifest?.model, fullBuild.snapshot.model, 'metadata-only refresh preserves the published model scale and probability calibration')
    assert.equal(outcomeForBuild(metadata), 'metadata-only')
    assert.equal(metadata.metrics.replayedMatchCount, 0)
    assert.deepEqual(metadata.metrics.changedPaths, ['/data/ranking-summary.json'])
    assert.equal(metadata.action === 'publish-incremental' ? metadata.build : undefined, undefined)
    if (metadata.action === 'publish-incremental') {
      const path = '/data/evaluation/replay-predictions.json'
      assert.ok(metadata.metrics.reusedPaths.includes(path))
      assert.deepEqual((metadata.patch.previousManifest.artifacts as Record<string, unknown>)[path], (restored.publicManifest.artifacts as Record<string, unknown>)[path])
    }
    await assert.rejects(access(join(root, 'metadata-full.json')))

    // Each scheduled run downloads fresh provider files, so a daily audit is usually
    // metadata-only. It must still compare a full rebuild instead of taking the shortcut.
    const metadataAudit = await run(root, 'metadata-audit', metadataSource, { mode: 'gated', cause: 'daily-audit', enabled: true, restored })
    assert.equal(metadataAudit.action, 'publish-full')
    assert.equal(metadataAudit.metrics.classification, 'metadata-only')
    assert.equal(metadataAudit.metrics.fullSnapshotWritten, true)
    assert.equal(metadataAudit.metrics.parity, true, JSON.stringify(metadataAudit.metrics.semanticParityReport?.mismatches))
    assert.equal(metadataAudit.metrics.stateParity, true, JSON.stringify(metadataAudit.metrics.stateParityReport?.mismatchPaths))
    assert.equal(metadataAudit.metrics.stateParityReport?.checkpointEqual, true)
    assert.equal(normalizedOutcomeForBuild(metadataAudit).outcome, 'metadata-only')

    const truncated = structuredClone(restored)
    truncated.rootArtifact!.model = { version: fullBuild.snapshot.model.version, configHash: fullBuild.snapshot.model.configHash }
    const repaired = await run(root, 'metadata-repair', metadataSource, { mode: 'gated', cause: 'pending-match', enabled: true, restored: truncated })
    assert.equal(repaired.action, 'publish-incremental')
    if (repaired.action !== 'publish-incremental') return
    assert.deepEqual(repaired.rootManifest?.model, fullBuild.snapshot.model, 'metadata-only refresh restores model metadata lost by an earlier refresh')
  } finally {
    if (process.env.KEEP_INCREMENTAL_TEST_TMP !== 'true') await rm(root, { recursive: true, force: true })
  }
})

test('retained generations without replay evidence or scouting bootstrap before no-change and metadata-only shortcuts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'incremental-capability-bootstrap-'))
  try {
    const source = fixtureSource(baseMatches())
    const base = await run(root, 'baseline', source, { mode: 'gated', cause: 'pending-match', enabled: false })
    for (const [urlKey, path, reason] of [
      ['replayPredictionsUrl', '/data/evaluation/replay-predictions.json', 'replay-evidence-capability-missing'],
      ['scoutingIndexUrl', '/data/scouting/index.json', 'scouting-capability-missing'],
    ] as const) {
      const restored = structuredClone(restoreFrom(base))
      delete restored.rootArtifact![urlKey]
      delete (restored.publicManifest.artifacts as Record<string, unknown>)[path]
      for (const metadata of [false, true]) {
        const input = metadata ? { ...source, externalSources: [providerReceipt('2026-07-23T00:00:00Z', '2026-01-04')] } : source
        const result = await run(root, `bootstrap-${urlKey}-${metadata}`, input, { mode: 'gated', cause: 'pending-match', enabled: true, restored })
        assert.equal(result.action, 'publish-full')
        assert.equal(result.metrics.fallbackReason, reason)
        assert.ok(semanticMap(result)[path])
      }
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('state saved before the series grouping change rebuilds fully although no match row changed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'incremental-series-grouping-'))
  try {
    const source = fixtureSource(baseMatches())
    const base = await run(root, 'baseline', source, { mode: 'gated', cause: 'pending-match', enabled: false })
    for (const [version, action] of [
      [RANKING_REPLAY_IMPORT_VERSION, 'no-change'], ['community-source-import-v1', 'publish-full'],
    ] as const) {
      const restored = structuredClone(restoreFrom(base))
      const { compatibility } = restored.canonicalLedger as { compatibility: { importerVersion: string } }
      compatibility.importerVersion = version
      const result = await run(root, version, source, { mode: 'gated', cause: 'pending-match', enabled: true, restored })
      assert.equal(result.action, action)
    }
  } finally { await rm(root, { recursive: true, force: true }) }
  assert.equal(RANKING_INCREMENTAL_IMPORTER_VERSION, 'community-source-import-v1', 'stored raw source receipts must stay readable')
})

test('retry no-change reconciliation acknowledges a match after publish-to-parent crash', async () => {
  const root = await mkdtemp(join(tmpdir(), 'incremental-reconciliation-'))
  try {
    const official = (entry: MatchRecord): MatchRecord => ({
      ...entry,
      officialMatchId: `official-${entry.id}`,
      officialGameId: `official-game-${entry.id}`,
    })
    const baselineMatches = baseMatches().map(official)
    const baseline = await run(root, 'reconciliation-base', fixtureSource(baselineMatches), {
      mode: 'gated', cause: 'daily-audit', enabled: true,
    })
    const pendingMatchId = 'official-pending'
    const pending = official(match('pending', '2026-01-05', 'Event C', {
      officialMatchId: pendingMatchId,
      officialGameId: 'official-game-pending',
    }))
    const source = fixtureSource([...baselineMatches, pending])
    source.importedMatches = structuredClone(source.matches)
    const reconciliationOutput = join(root, 'reconciliation.json')
    const restored = restoreFrom(baseline)
    const first = await buildRankingIncrementally({
      mode: 'gated', cause: 'pending-match', enabled: true,
      sourceData: source,
      restored,
      generatedAt: '2026-07-22T00:00:00.000Z',
      manifestPath: join(root, 'unused-manifest.json'),
      output: join(root, 'reconciliation-full.json'),
      publicDataDir: join(root, 'reconciliation-public'),
      reconciliationOutput,
      silent: true,
    })
    assert.equal(first.action, 'publish-incremental')
    if (first.action !== 'publish-incremental') throw new Error('incremental publication required')
    const published = restoreIncremental(restored, first)
    assert.equal(source.importedMatches.length, 0)
    await rm(reconciliationOutput, { force: true })

    const retrySource = fixtureSource([...baselineMatches, pending])
    retrySource.importedMatches = structuredClone(retrySource.matches)
    let retry: IncrementalRankingBuildResult | undefined
    let writes = 0
    const parent = await runRefreshOnce({
      env: {
        RANKING_REFRESH_MODE: 'gated',
        RANKING_RECONCILIATION_OUTPUT: reconciliationOutput,
        RANKING_REFRESH_METRICS_PATH: join(root, 'refresh-metrics.json'),
      },
      runId: 'reconciliation-parent',
      owner: 'worker',
      now: () => new Date('2026-07-22T00:00:00Z'),
      monotonicNow: (() => { let value = 0; return () => ++value })(),
      bucketConfig: { enabled: true },
      bucketClient: {},
      acquireLease: async () => ({
        acquired: true as const,
        lease: { owner: 'worker', fencingToken: 1, expiresAt: '2026-07-22T00:45:00Z' },
        etag: 'lease',
      }),
      assertLease: async () => ({ live: true as const }),
      renewLease: async (_key: string, authority: { lease: Record<string, unknown> }) => ({
        renewed: true as const,
        lease: { ...authority.lease, expiresAt: '2026-07-22T00:45:00Z' },
        etag: 'renewed',
        promotionEtag: 'renewed',
      }),
      releaseLease: async () => ({ released: true }),
      readBucketJson: async () => ({ found: false }),
      writeBucketJson: async () => ({ written: true, etag: `state-${++writes}` }),
      readLocalState: async () => undefined,
      writeLocalState: async () => undefined,
      fetchProbe: async () => ({
        checkedAt: '2026-07-22T00:00:00Z',
        coverageComplete: true,
        events: [{ matchId: pendingMatchId, state: 'completed', startTime: '2026-01-05T12:00:00Z', teams: [{ id: 'Alpha', gameWins: 1 }, { id: 'Beta', gameWins: 0 }] }],
      }),
      runChild: async () => {
        retry = await buildRankingIncrementally({
          mode: 'gated', cause: 'pending-match', enabled: true,
          sourceData: retrySource,
          restored: published,
          generatedAt: '2026-07-22T00:00:00.000Z',
          manifestPath: join(root, 'unused-manifest.json'),
          output: join(root, 'reconciliation-full.json'),
          publicDataDir: join(root, 'reconciliation-public'),
          reconciliationOutput,
          silent: true,
        })
      },
      setInterval: () => ({ unref() {} }),
      clearInterval: () => undefined,
      logger: { log() {}, warn() {}, error() {} },
    })
    assert.equal(retry?.action, 'no-change')
    const reconciliation = JSON.parse(await readFile(reconciliationOutput, 'utf8')) as {
      matches: Array<{ matchId: string; status: string }>
    }
    assert.ok(reconciliation.matches.length > 0)
    assert.deepEqual(reconciliation.matches.find((entry) => entry.matchId === pendingMatchId), {
      matchId: pendingMatchId,
      status: 'exact',
      canonicalSeriesId: 'official-match\u0000official-pending',
      scoredGameIds: ['official-game-pending'],
    })
    assert.ok(retrySource.importedMatches.length > 0)
    assert.equal((parent.state as { pending: Record<string, unknown> }).pending[pendingMatchId], undefined)

    const metadataOutput = join(root, 'metadata-reconciliation.json')
    const metadataSource = structuredClone(retrySource)
    metadataSource.externalSources = [{
      name: 'retry metadata', kind: 'static-metadata', description: 'metadata-only reconciliation fixture',
      status: 'active', retrievedAt: '2026-07-22T00:00:00.000Z', coverageStart: '2026-01-01', coverageEnd: '2026-01-05', rowCount: 1,
    }]
    const metadata = await buildRankingIncrementally({
      mode: 'gated', cause: 'pending-match', enabled: true,
      sourceData: metadataSource,
      restored: published,
      generatedAt: '2026-07-22T00:00:00.000Z',
      manifestPath: join(root, 'unused-metadata-manifest.json'),
      output: join(root, 'metadata-full.json'),
      publicDataDir: join(root, 'metadata-public'),
      reconciliationOutput: metadataOutput,
      silent: true,
    })
    assert.equal(metadata.metrics.classification, 'metadata-only')
    const metadataReconciliation = JSON.parse(await readFile(metadataOutput, 'utf8')) as { matches: Array<{ matchId: string }> }
    assert.equal(metadataReconciliation.matches.some((entry) => entry.matchId === pendingMatchId), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('daily audit compares corpus authority across refreshed receipt identities without hiding state drift', async () => {
  const root = await mkdtemp(join(tmpdir(), 'incremental-audit-receipt-identity-'))
  try {
    const source = fixtureSource(baseMatches())
    const baseline = await run(root, 'receipt-baseline', source, {
      mode: 'gated', cause: 'daily-audit', enabled: true, sourceReceiptDigest: 'a'.repeat(64),
    })
    const restored = restoreFrom(baseline)
    const clean = await run(root, 'receipt-refresh', source, {
      mode: 'gated', cause: 'daily-audit', enabled: true, restored, sourceReceiptDigest: 'b'.repeat(64),
    })
    assert.equal(clean.action, 'publish-full')
    assert.equal(clean.metrics.parity, true)
    assert.equal(clean.metrics.stateParity, true)
    assert.equal(clean.metrics.stateParityReport?.sourceReceiptEqual, false)
    assert.equal(clean.metrics.stateParityReport?.checkpointEqual, true)
    assert.equal(clean.state.sourceReceiptDigest, 'b'.repeat(64))
    assert.equal(clean.metrics.stateParityReport?.mismatchPaths.includes('$.sourceReceiptDigest'), false)

    const corrupt = structuredClone(restored)
    corrupt.checkpoints[0].bundle.ratingCheckpoint = {
      ...(corrupt.checkpoints[0].bundle.ratingCheckpoint as Record<string, unknown>),
      injectedStateMismatch: true,
    }
    const mismatch = await run(root, 'receipt-state-mismatch', source, {
      mode: 'gated', cause: 'daily-audit', enabled: true, restored: corrupt, sourceReceiptDigest: 'c'.repeat(64),
    })
    assert.equal(mismatch.action, 'publish-full')
    assert.equal(mismatch.metrics.parity, true)
    assert.equal(mismatch.metrics.stateParity, false)
    assert.equal(mismatch.metrics.stateParityReport?.checkpointEqual, false)
    assert.ok(mismatch.metrics.stateParityReport?.mismatchPaths.some((path) => path.endsWith('.object.sha256')))
    assert.throws(() => normalizedOutcomeForBuild(mismatch), /semantic, state, and checkpoint parity/)
  } finally {
    if (process.env.KEEP_INCREMENTAL_TEST_TMP !== 'true') await rm(root, { recursive: true, force: true })
  }
})

test('append, same-day insertion, and historical correction use whole-date replay and equal clean full semantics', async () => {
  const root = await mkdtemp(join(tmpdir(), 'incremental-parity-'))
  try {
    const base = await run(root, 'base', fixtureSource(baseMatches()), { mode: 'gated', cause: 'daily-audit', enabled: true })
    const restored = restoreFrom(base)
    const scenarios = {
      append: [...baseMatches(), match('m5', '2026-01-05', 'Event C')],
      appendExistingEvent: [...baseMatches(), match('m5-existing', '2026-01-05', 'Event B')],
      sameDay: [...baseMatches(), match('m4b', '2026-01-04', 'Event B', { datetimeUtc: '2026-01-04T18:00:00.000Z' })],
      correction: baseMatches().map((entry) => entry.id === 'm3' ? { ...entry, winner: 'Beta' } : entry),
      deletion: baseMatches().filter((entry) => entry.id !== 'm2'),
    }
    for (const [name, matches] of Object.entries(scenarios)) {
      const source = fixtureSource(matches)
      const incremental = await run(root, `${name}-incremental`, source, { mode: 'gated', cause: 'pending-match', enabled: true, restored })
      assert.equal(incremental.action, 'publish-incremental', `${name}: ${incremental.metrics.fallbackReason ?? 'no fallback reason'}`)
      assert.equal(outcomeForBuild(incremental), incremental.metrics.classification)
      assert.equal(incremental.metrics.fullSnapshotWritten, false, name)
      assert.ok(incremental.metrics.replayedMatchCount > 0, name)
      if (incremental.action !== 'publish-incremental') throw new Error('incremental publication required')
      assertArtifactByteMetrics(incremental, incremental.patch.changedArtifacts.map((artifact) => artifact.value))
      const full = await run(root, `${name}-full`, source, { mode: 'gated', cause: 'daily-audit', enabled: false })
      assert.deepEqual(semanticMap(incremental), semanticMap(full), name)
      const replayPath = '/data/evaluation/replay-predictions.json'
      assert.equal(semanticMap(incremental)[replayPath], semanticMap(full)[replayPath], `${name} complete prediction evidence`)
      const evidence = incremental.patch.changedArtifacts.find((artifact) => artifact.logicalPath === replayPath)?.value as { predictions: unknown[] } | undefined
      assert.equal(evidence?.predictions.length, matches.length, `${name} checkpoint prefix and suffix coverage`)
      await assert.rejects(access(join(root, `${name}-incremental-full.json`)), name)
    }
  } finally {
    if (process.env.KEEP_INCREMENTAL_TEST_TMP !== 'true') await rm(root, { recursive: true, force: true })
  }
})

test('scouting player files follow appends, corrections, role changes and deletions with clean full semantics', async () => {
  const root = await mkdtemp(join(tmpdir(), 'incremental-scouting-'))
  // Games with complete rosters, so every player has a scouting file. The ledger drops rosters, so only the files show these changes.
  const scouted = (id: string, date: string, options: Parameters<typeof scoutingGame>[0] extends infer O ? Partial<O> : never = {}) => {
    const game = scoutingGame({ id, date, ...options })
    return match(id, date, 'Scout Event', { winner: game.winner, teamARoster: game.teamARoster, teamBRoster: game.teamBRoster })
  }
  const baseGames = () => [scouted('s0', '2025-12-31'), scouted('s1', '2026-01-01'), scouted('s2', '2026-01-02'), scouted('s3', '2026-01-03', { champion: 'Other' }), scouted('s4', '2026-01-04')]
  try {
    const base = await run(root, 'base', fixtureSource(baseGames()), { mode: 'gated', cause: 'daily-audit', enabled: true })
    const scenarios = {
      append: [...baseGames(), scouted('s5', '2026-01-05')],
      correction: baseGames().map((entry) => entry.id === 's3' ? scouted('s3', '2026-01-03', { champion: 'Corrected', won: false }) : entry),
      roleChange: baseGames().map((entry) => entry.id === 's4' ? { ...entry, teamARoster: { ...entry.teamARoster!, players: entry.teamARoster!.players.map((player) => player.role === 'Mid' ? { ...player, role: 'Top' as const } : player.role === 'Top' ? { ...player, role: 'Mid' as const } : player) } } : entry),
      deletion: baseGames().filter((entry) => entry.id !== 's2'),
    }
    for (const [name, matches] of Object.entries(scenarios)) {
      // A gated run releases rosters in place, so each run gets its own copy.
      const incremental = await run(root, `${name}-incremental`, fixtureSource(structuredClone(matches)), { mode: 'gated', cause: 'pending-match', enabled: true, restored: restoreFrom(base) })
      assert.equal(incremental.action, 'publish-incremental', `${name}: ${incremental.metrics.fallbackReason ?? 'no fallback reason'}`)
      const full = await run(root, `${name}-full`, fixtureSource(structuredClone(matches)), { mode: 'gated', cause: 'daily-audit', enabled: false })
      const scouting = (map: Record<string, unknown>) => Object.fromEntries(Object.entries(map).filter(([path]) => path.startsWith('/data/scouting/')))
      assert.ok(Object.keys(scouting(semanticMap(full))).length > 1, `${name}: the fixture publishes player files`)
      assert.deepEqual(scouting(semanticMap(incremental)), scouting(semanticMap(full)), name)
    }
  } finally {
    if (process.env.KEEP_INCREMENTAL_TEST_TMP !== 'true') await rm(root, { recursive: true, force: true })
  }
})

for (const officialSchedule of [false, true]) {
  test(`a series game that arrives after midnight and after the last refresh still completes its series incrementally${officialSchedule ? ' with official schedule references' : ''}`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'incremental-cross-midnight-'))
    try {
      const seriesGame = (gameNumber: number, datetimeUtc: string) => match(`m5-${gameNumber}`, datetimeUtc.slice(0, 10), 'Event C', {
        sourceMatchId: 'series-m5', gameNumber, bestOf: 3, bestOfBasis: 'official', datetimeUtc,
        ...(officialSchedule ? {
          sourceProvider: 'leaguepedia-cargo', sourceMatchId: undefined, sourceGameId: `Event C_Week 1_1_${gameNumber}`,
          bestOf: 1, bestOfBasis: 'fallback',
        } as const : {}),
      })
      const mergedSource = (matches: MatchRecord[]) => fixtureSource(mergeCommunityMatchSources({
        oracleMatches: matches, leaguepediaMatches: [],
        lolEsportsReferences: officialSchedule ? [{
          sourceProvider: 'lol-esports-api', matchId: 'official-m5', date: '2026-01-05', startTime: '2026-01-05T23:00:00Z',
          strategy: { type: 'bestOf', count: 3 }, teams: [{ name: 'Alpha' }, { name: 'Beta' }], gameIds: [], games: [],
        }] : [],
      }))
      const firstGame = seriesGame(1, '2026-01-05T23:30:00.000Z')
      const base = await run(root, 'base', mergedSource([...baseMatches(), firstGame]), { mode: 'gated', cause: 'daily-audit', enabled: true })
      const source = mergedSource([...baseMatches(), firstGame, seriesGame(2, '2026-01-06T00:20:00.000Z')])

      const incremental = await run(root, 'incremental', source, { mode: 'gated', cause: 'pending-match', enabled: true, restored: restoreFrom(base) })
      const full = await run(root, 'full', source, { mode: 'gated', cause: 'daily-audit', enabled: false })

      assert.equal(incremental.action, 'publish-incremental', incremental.metrics.fallbackReason)
      assert.deepEqual(semanticMap(incremental), semanticMap(full))
      if (full.action !== 'publish-full' || !('snapshot' in full.build)) throw new Error('full snapshot required')
      const standings = full.build.snapshot.snapshots[full.build.snapshot.defaultSnapshotKey]!.standings
      const seriesHistory = standings.find((standing) => standing.team === 'Alpha')!.history.filter((point) => point.event === 'Event C')
      assert.deepEqual(seriesHistory.map((point) => point.ratingUpdate.updateUnit), ['series-member-no-team-update', 'series-atomic'])
      assert.ok(seriesHistory.at(-1)!.delta > 0)
      const sameDateSource = mergedSource([...baseMatches(), firstGame, seriesGame(2, '2026-01-05T23:55:00.000Z')])
      const sameDate = await run(root, 'same-date', sameDateSource, { mode: 'gated', cause: 'daily-audit', enabled: false })
      if (sameDate.action !== 'publish-full' || !('snapshot' in sameDate.build)) throw new Error('full snapshot required')
      const sameDateStandings = sameDate.build.snapshot.snapshots[sameDate.build.snapshot.defaultSnapshotKey]!.standings
      assert.deepEqual(
        standings.map(({ team, baseRating, rating }) => ({ team, baseRating, rating })),
        sameDateStandings.map(({ team, baseRating, rating }) => ({ team, baseRating, rating })),
      )
    } finally {
      if (process.env.KEEP_INCREMENTAL_TEST_TMP !== 'true') await rm(root, { recursive: true, force: true })
    }
  })
}

test('a late cross-midnight Leaguepedia gap fill replays the complete Oracle series after a checkpoint', async () => {
  const root = await mkdtemp(join(tmpdir(), 'incremental-gap-fill-'))
  try {
    const games = [1, 2, 3].map((gameNumber) => match(`gap-${gameNumber}`, gameNumber === 3 ? '2026-01-06' : '2026-01-05', 'Event C', {
      sourceMatchId: undefined, gameNumber, bestOf: 5, bestOfBasis: 'provider',
      datetimeUtc: gameNumber === 3 ? '2026-01-06T00:20:00Z' : `2026-01-05T23:${gameNumber * 10}:00Z`,
      teamAKills: 10 + gameNumber, teamAGold: 60_000 + gameNumber,
    }))
    const source = (complete: boolean) => fixtureSource(mergeCommunityMatchSources({
      oracleMatches: [...baseMatches(), ...games.slice(0, 2)],
      leaguepediaMatches: games.slice(0, complete ? 3 : 2).map((game, index) => ({
        ...game, id: `lp-gap-${index + 1}`, sourceProvider: 'leaguepedia-cargo', sourceGameId: `Event C_Round 1_1_${index + 1}`,
      })),
    }))
    const base = await run(root, 'base', source(false), { mode: 'gated', cause: 'daily-audit', enabled: true })
    const restored = restoreFrom(base)
    assert.ok(restored.checkpoints.some((entry) => entry.candidate.boundary.date === '2026-01-05'))
    const incremental = await run(root, 'incremental', source(true), { mode: 'gated', cause: 'pending-match', enabled: true, restored })
    const full = await run(root, 'full', source(true), { mode: 'gated', cause: 'daily-audit', enabled: false })
    assert.equal(incremental.action, 'publish-incremental', incremental.metrics.fallbackReason)
    assert.deepEqual(semanticMap(incremental), semanticMap(full))
    assert.ok(incremental.metrics.selectedBoundary! < '2026-01-05')
    if (full.action !== 'publish-full' || !('snapshot' in full.build)) throw new Error('full snapshot required')
    const history = full.build.snapshot.snapshots[full.build.snapshot.defaultSnapshotKey]!.standings
      .find(({ team }) => team === 'Alpha')!.history.filter((point) => point.event === 'Event C')
    assert.deepEqual(history.map((point) => point.ratingUpdate.updateUnit),
      ['series-member-no-team-update', 'series-member-no-team-update', 'series-atomic'])
    assert.ok(history.at(-1)!.delta > 0)
  } finally {
    if (process.env.KEEP_INCREMENTAL_TEST_TMP !== 'true') await rm(root, { recursive: true, force: true })
  }
})

test('a late New Year game restores complete season artifacts from a checkpoint', async () => {
  const root = await mkdtemp(join(tmpdir(), 'incremental-new-year-'))
  try {
    const earlier = [match('prior-year', '2024-12-31', 'Earlier Event'),
      ...[26, 27, 28, 29, 30].map((day) => match(`dec-${day}`, `2025-12-${day}`, 'Earlier Event'))]
    const imported = importLeaguepediaSnapshot({ source: 'synthetic calendar rollover fixture', matches: [
      '2025-12-31T23:30:00Z', '2026-01-01T00:30:00Z',
    ].map((datetimeUtc, index) => ({
      id: `LCK 2025 Winter_Bracket_1_${index + 1}`,
      date: datetimeUtc.slice(0, 10), datetimeUtc, event: 'LCK 2025 Winter',
      teamA: 'Alpha', teamB: 'Beta', winner: 'Alpha', matchBestOf: 3,
      teamAKills: 20 + index, teamBKills: 10, teamAGold: 60000 + index, teamBGold: 55000,
    })) })
    const source = (complete: boolean) => fixtureSource(mergeCommunityMatchSources({
      oracleMatches: earlier, leaguepediaMatches: imported.matches.slice(0, complete ? 2 : 1).map((game) => ({
        ...game, teamAHomeLeague: 'LCK', teamBHomeLeague: 'LCK', teamARegion: 'LCK', teamBRegion: 'LCK',
      })),
    }))
    const base = await run(root, 'base', source(false), { mode: 'gated', cause: 'daily-audit', enabled: true })
    const restored = restoreFrom(base)
    assert.ok(restored.checkpoints.some((entry) => entry.candidate.boundary.date === '2025-12-31'))
    const incremental = await run(root, 'incremental', source(true), { mode: 'gated', cause: 'pending-match', enabled: true, restored })
    const full = await run(root, 'full', source(true), { mode: 'gated', cause: 'daily-audit', enabled: false })
    assert.equal(incremental.action, 'publish-incremental', incremental.metrics.fallbackReason)
    assert.deepEqual(semanticMap(incremental), semanticMap(full))
    assert.ok(incremental.metrics.selectedBoundary! < '2025-12-31')
    if (full.action !== 'publish-full' || !('snapshot' in full.build)) throw new Error('full snapshot required')
    const snapshot = full.build.snapshot
    const scopes = Object.values(snapshot.snapshots).filter(({ filter }) => filter.season === '2025' && filter.event === 'All' && filter.region === 'All')
    assert.equal(scopes.length, 1)
    for (const scope of scopes) {
      assert.equal(scope.matchCount, 7)
      const history = scope.standings.find(({ team }) => team === 'Alpha')!.history.filter((point) => point.date === '2025-12-31')
      assert.deepEqual(history.map((point) => point.ratingUpdate.updateUnit), ['series-member-no-team-update', 'series-atomic'])
      assert.ok(history.at(-1)!.delta > 0)
    }
    assert.deepEqual(snapshot.filterOptions.seasons, ['All', '2025', '2024'])
  } finally {
    if (process.env.KEEP_INCREMENTAL_TEST_TMP !== 'true') await rm(root, { recursive: true, force: true })
  }
})

for (const { laterDays, demacia } of [
  { laterDays: [2], demacia: false }, { laterDays: [2, 3], demacia: false }, { laterDays: [2, 3], demacia: true },
]) {
  test(`a late New Year game refreshes published 2026 ratings and history with ${laterDays.length} later game${laterDays.length === 1 ? '' : 's'}${demacia ? ' and Demacia lead-in' : ''}`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'incremental-new-year-dependent-'))
    try {
      const scenario = crossMidnightReviewCases().find(({ name }) => name === 'new-year')!
      const earlier = ['2024-12-31', ...[26, 27, 28, 29, 30].map((day) => `2025-12-${day}`)]
        .map((date) => match(`earlier-${date}`, date, 'Earlier Event', { teamAKills: 20, teamBKills: 10 }))
      const later = laterDays.map((day) => match(`independent-jan${day}`, `2026-01-0${day}`, 'Independent January event', {
        teamAKills: 20, teamBKills: 10,
      }))
      const source = (sources: typeof scenario.complete) => fixtureSource(mergeCommunityMatchSources({
        ...structuredClone(sources), oracleMatches: [...earlier, ...sources.oracleMatches, ...later],
        leaguepediaMatches: sources.leaguepediaMatches.map((game) => ({
          ...game, ...(demacia ? { event: 'Demacia Cup 2025' } : {}),
        })),
      }))
      const baseline = await run(root, 'baseline', source(scenario.partial), { mode: 'gated', cause: 'daily-audit', enabled: true })
      const restored = restoreFrom(baseline)
      const incremental = await run(root, 'incremental', source(scenario.complete), {
        mode: 'gated', cause: 'pending-match', enabled: true, restored,
      })
      const full = await run(root, 'full', source(scenario.complete), { mode: 'gated', cause: 'daily-audit', enabled: false })
      assert.equal(incremental.action, 'publish-incremental', incremental.metrics.fallbackReason)
      assert.equal(incremental.metrics.classification, 'same-day-insertion')
      assert.equal(incremental.metrics.selectedBoundary, '2025-12-30')
      if (incremental.action !== 'publish-incremental' || full.action !== 'publish-full' || baseline.action !== 'publish-full') {
        throw new Error('baseline, incremental patch, and full publication required')
      }
      const published = join(root, 'published')
      await cp(baseline.build.publicDataDir, published, { recursive: true })
      await materializePublicArtifactPatch(published, incremental.patch)
      const scopePath = 'scopes/season-2026.json'
      const actual = JSON.parse(await readFile(join(published, scopePath), 'utf8'))
      const expected = JSON.parse(await readFile(join(full.build.publicDataDir, scopePath), 'utf8'))
      const alphaRating = (scope: { standings: { team: string; rating: number }[] }) => scope.standings.find(({ team }) => team === 'Alpha')!.rating
      assert.equal(alphaRating(actual), alphaRating(expected), 'published 2026 Alpha rating must include the completed December series')
      if (laterDays.length === 1) assert.equal(alphaRating(actual), 1921)
      await assertPublishedArtifactBytes(baseline, incremental, full, published)
      for (const path of ['/data/scopes/season-2026.json', '/data/matches/pages/season-2026-2026000001.json']) {
        assert.ok(incremental.metrics.changedPaths.includes(path), `regenerated ${path}`)
      }
      // Every team history the late game changes must be regenerated, for one later day as for several.
      // (With one later game, each 2026 series has a single point and stays omitted, so the all-time series changes.)
      const changedHistories = await changedTeamSeriesPaths(baseline, full)
      assert.ok(changedHistories.includes('/data/history/team-series/All__All__All.json'), changedHistories.join(', '))
      if (laterDays.length > 1) assert.ok(changedHistories.includes('/data/history/team-series/2026__All__All.json'), changedHistories.join(', '))
      for (const path of changedHistories) {
        assert.ok(incremental.metrics.changedPaths.includes(path), `regenerated ${path}`)
      }
      for (const path of ['/data/scopes/season-2024.json', '/data/history/team-series/2024__All__All.json',
        '/data/matches/pages/season-2024-2024000001.json']) {
        assert.ok(incremental.metrics.reusedPaths.includes(path), `retained ${path}`)
      }
    } finally {
      if (process.env.KEEP_INCREMENTAL_TEST_TMP !== 'true') await rm(root, { recursive: true, force: true })
    }
  })
}

test('a single-day checkpoint resume ranks rating-tied teams exactly like a full replay', async () => {
  const root = await mkdtemp(join(tmpdir(), 'incremental-tied-history-rank-'))
  try {
    // Zulu and Yankee play first, so a full replay meets them before Bravo and Alpha. A decoded checkpoint
    // stores teams by name instead. Mirrored results keep Zulu and Bravo exactly tied, so only the tie-break
    // decides which of them gets the better history rank.
    const tieTeams: Record<string, TeamProfile> = Object.fromEntries(['Zulu', 'Yankee', 'Bravo', 'Alpha'].map((name) => [
      name, { name, code: name.slice(0, 3).toUpperCase(), region: 'LCK', league: 'LCK' },
    ]))
    const pair = (id: string, date: string, hour: string, teamA: string, teamB: string) => match(id, date, 'Tie Cup', {
      teamA, teamB, winner: teamA, datetimeUtc: `${date}T${hour}:00:00.000Z`,
    })
    const day = (date: string) => [pair(`${date}-zulu`, date, '10', 'Zulu', 'Yankee'), pair(`${date}-bravo`, date, '12', 'Bravo', 'Alpha')]
    const source = (matches: MatchRecord[]) => ({ ...fixtureSource(structuredClone(matches)), teams: tieTeams, mergedTeams: tieTeams })
    const baselineMatches = [...day('2025-03-01'), ...day('2025-03-02')]
    const completeMatches = [...baselineMatches, ...day('2025-03-03')]

    const baseline = await run(root, 'baseline', source(baselineMatches), { mode: 'gated', cause: 'daily-audit', enabled: true })
    const incremental = await run(root, 'incremental', source(completeMatches), {
      mode: 'gated', cause: 'pending-match', enabled: true, restored: restoreFrom(baseline),
    })
    const full = await run(root, 'full', source(completeMatches), { mode: 'gated', cause: 'daily-audit', enabled: false })
    assert.equal(incremental.action, 'publish-incremental', incremental.metrics.fallbackReason)
    assert.equal(incremental.metrics.classification, 'latest-append')
    assert.equal(incremental.metrics.selectedBoundary, '2025-03-02')
    assert.equal(incremental.metrics.replayedMatchCount, 2, 'only the appended day is replayed from the checkpoint')
    if (incremental.action !== 'publish-incremental' || full.action !== 'publish-full' || baseline.action !== 'publish-full') {
      throw new Error('baseline, incremental patch, and full publication required')
    }

    // The fixture really produces a tie on the appended day.
    const history = JSON.parse(await readFile(join(full.build.publicDataDir, 'history/team-series/All__All__All.json'), 'utf8')) as {
      series: Record<string, { team: string; points: [string, number, number][] }>
    }
    const lastPoint = (team: string) => Object.values(history.series).find((entry) => entry.team === team)!.points.at(-1)!
    assert.equal(lastPoint('Zulu')[0], '2025-03-03')
    assert.equal(lastPoint('Zulu')[1], lastPoint('Bravo')[1], 'Zulu and Bravo share a rating')
    // Bravo is ranked after its own series, when it ties Zulu; the name tie-break, not first-seen order, decides.
    assert.equal(lastPoint('Bravo')[2], 1)

    const published = join(root, 'published')
    await cp(baseline.build.publicDataDir, published, { recursive: true })
    await materializePublicArtifactPatch(published, incremental.patch)
    await assertPublishedArtifactBytes(baseline, incremental, full, published)
  } finally {
    if (process.env.KEEP_INCREMENTAL_TEST_TMP !== 'true') await rm(root, { recursive: true, force: true })
  }
})

test('an April same-day insertion refreshes later scopes while retaining earlier checkpoints and movement', async () => {
  const root = await mkdtemp(join(tmpdir(), 'incremental-historical-insertion-'))
  try {
    const matches = [
      match('prior-year', '2024-12-31', 'Earlier Event'),
      ...[1, 2, 3].map((day) => match(`march-${day}`, `2025-03-0${day}`, 'March event')),
      ...[9, 10].map((day) => match(`fst-${day}`, `2025-03-${String(day).padStart(2, '0')}`, 'First Stand 2025', {
        league: 'FST', region: 'International', tier: 'minor-international',
      })),
      ...[4, 5].map((day) => match(`april-${day}`, `2025-04-0${day}`, day === 4 ? 'Pre-insertion event' : 'Spring')),
      ...[2, 3].map((day) => match(`january-${day}`, `2026-01-0${day}`, 'January event')),
      ...[1, 2].map((day) => match(`august-${day}`, `2025-08-0${day}`, 'Summer')),
    ]
    const baseline = await run(root, 'baseline', fixtureSource(structuredClone(matches)), { mode: 'gated', cause: 'daily-audit', enabled: true })
    for (const scenario of [
      { name: 'historical', addition: match('late-april', '2025-04-05', 'Spring', { datetimeUtc: '2025-04-05T18:00:00Z' }), kind: 'same-day-insertion' },
      { name: 'append', addition: match('latest-january', '2026-01-04', 'January event'), kind: 'latest-append' },
    ]) {
      const complete = [...matches, scenario.addition]
      const restored = restoreFrom(baseline)
      assert.ok(restored.checkpoints.some(({ candidate }) => candidate.boundary.date < '2025-04-05'), JSON.stringify(restored.stateManifest.checkpoints.map(({ boundary }) => boundary)))
      const incremental = await run(root, scenario.name, fixtureSource(structuredClone(complete)), {
        mode: 'gated', cause: 'pending-match', enabled: true, restored,
      })
      const full = await run(root, `${scenario.name}-full`, fixtureSource(structuredClone(complete)), {
        mode: 'gated', cause: 'daily-audit', enabled: false,
      })
      assert.equal(incremental.action, 'publish-incremental', incremental.metrics.fallbackReason)
      assert.equal(incremental.metrics.classification, scenario.kind)
      if (incremental.action !== 'publish-incremental' || full.action !== 'publish-full' || baseline.action !== 'publish-full') {
        throw new Error('baseline, incremental patch, and full publication required')
      }
      const published = join(root, `${scenario.name}-published`)
      await cp(baseline.build.publicDataDir, published, { recursive: true })
      await materializePublicArtifactPatch(published, incremental.patch)
      await assertPublishedArtifactBytes(baseline, incremental, full, published)
      const paths = incremental.patch.expectedLogicalPaths
      const earlier = paths.filter((path) => /season-2024|2024__All|split-1/.test(path))
      assert.ok(earlier.length > 0)
      for (const path of earlier) assert.ok(incremental.metrics.reusedPaths.includes(path), `retained ${path}`)
      const movementPath = paths.find((path) => path.includes('/tournament-moves/') && path.includes('first-stand'))!
      assert.ok(movementPath, 'synthetic First Stand movement is published')
      assert.ok(incremental.metrics.reusedPaths.includes(movementPath))
      const unchanged = await run(root, `${scenario.name}-unchanged`, fixtureSource(structuredClone(complete)), {
        mode: 'gated', cause: 'pending-match', enabled: true, restored: restoreIncremental(restored, incremental),
      })
      assert.equal(unchanged.action, 'no-change')
      assert.equal(unchanged.metrics.replayedMatchCount, 0)
      await assert.rejects(access(join(root, `${scenario.name}-unchanged-full.json`)))
    }
  } finally {
    if (process.env.KEEP_INCREMENTAL_TEST_TMP !== 'true') await rm(root, { recursive: true, force: true })
  }
})

test('incremental byte metrics include repeated archive children and an unchanged forced root', async () => {
  const root = await mkdtemp(join(tmpdir(), 'incremental-artifact-bytes-'))
  try {
    const baseline = await run(root, 'byte-baseline', fixtureSource(baseMatches()), { mode: 'gated', cause: 'daily-audit', enabled: true })
    const restored = restoreFrom(baseline)
    const records = Array.from({ length: 520 }, (_, index) => ({ id: index, text: 'x'.repeat(1_100) }))
    const withArchivedDiagnostics: typeof buildStaticSnapshot = async (options) => {
      const built = await buildStaticSnapshot({ ...options, silent: true })
      if (options?.writeFullSnapshot === false) {
        for (const write of built.publicPlan.writes) {
          if (write.relativePath === 'ranking-summary.json') write.value = restored.rootArtifact
          if (write.relativePath === 'entities/teams.json' || write.relativePath === 'entities/players.json') {
            assert.ok(write.value && typeof write.value === 'object' && !Array.isArray(write.value))
            write.value = { ...write.value, byteMetricRecords: records }
          }
        }
      }
      return built
    }
    const result = await run(root, 'byte-append', fixtureSource([...baseMatches(), match('m5', '2026-01-05', 'Event B')]), {
      mode: 'gated', cause: 'pending-match', enabled: true, restored, buildSnapshot: withArchivedDiagnostics,
    })
    assert.equal(result.action, 'publish-incremental', result.metrics.fallbackReason)
    if (result.action !== 'publish-incremental') throw new Error('incremental publication required')
    const rootArtifact = result.patch.changedArtifacts.find((artifact) => artifact.logicalPath === '/data/ranking-summary.json')
    assert.ok(rootArtifact)
    assert.equal(prepareSemanticArtifact(rootArtifact.value).digest, prepareSemanticArtifact(restored.rootArtifact).digest)
    const values = result.patch.changedArtifacts.map((artifact) => artifact.value)
    const childDigests = values.flatMap((value) => prepareSemanticArtifact(value).children?.map((child) => child.digest) ?? [])
    assert.ok(childDigests.length > new Set(childDigests).size, 'the metric fixture must contain repeated archive children')
    assertArtifactByteMetrics(result, values)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('year rollover, legacy page migration, and storage-year corrections publish a closed catalog with full parity', async () => {
  const root = await mkdtemp(join(tmpdir(), 'incremental-year-pages-'))
  try {
    const matches = Array.from({ length: 30 }, (_, index) => match(`dec-${index + 1}`, `2025-12-${String(index + 1).padStart(2, '0')}`, index < 20 ? 'Autumn' : 'Winter'))
    const baseline = await run(root, 'year-base', fixtureSource(matches), { mode: 'gated', cause: 'daily-audit', enabled: true })
    const restored = restoreFrom(baseline)
    const legacy = structuredClone(restored)
    // Reproduce the previous writer's sequential page identities in both
    // catalogs and the dependency index, while retaining valid stored digests.
    legacy.artifacts = Object.fromEntries(Object.entries(legacy.artifacts ?? {}).map(([path, value]) => [
      path.replace(/202500000(\d)/g, '$1'),
      JSON.parse(JSON.stringify(value).replace(/202500000(\d)/g, '$1')) as unknown,
    ]))
    legacy.rootArtifact = legacy.artifacts['/data/ranking-summary.json'] as Record<string, unknown>
    const meta = legacy.rootArtifact.artifactMeta as { runId: string }
    legacy.publicManifest = createGenerationManifest({ generationId: meta.runId, rootManifest: legacy.rootArtifact,
      entries: Object.entries(legacy.artifacts).map(([logicalPath, value]) => {
        const prepared = prepareSemanticArtifact(value)
        return { logicalPath, digest: prepared.digest, bytes: prepared.bytes }
      }),
    })
    const checkpointMatches = matches.map((entry) => entry.id === 'dec-30'
      ? { ...entry, event: 'First Stand 2025', league: 'FST', region: 'International' as const } : entry)
    const checkpointBaseline = await run(root, 'checkpoint-base', fixtureSource(checkpointMatches), { mode: 'gated', cause: 'daily-audit', enabled: true })
    const checkpointRestored = restoreFrom(checkpointBaseline)
    const semanticRestored = structuredClone(restored)
    semanticRestored.artifacts = Object.fromEntries(Object.entries(semanticRestored.artifacts ?? {}).map(([path, value]) => [
      path, prepareSemanticArtifact(value).semantic.content,
    ]))
    const scenarios = [
      { name: 'rollover', restored, matches: [...matches, match('jan-1', '2026-01-01', 'Winter')] },
      { name: 'semantic-restore', restored: semanticRestored, matches: [...matches, match('semantic-append', '2025-12-31', 'Winter')] },
      { name: 'new-checkpoint', restored: checkpointRestored, matches: [...checkpointMatches, match('post-fst', '2025-12-31', 'Winter')] },
      { name: 'migration', restored: legacy, matches: [...matches, match('dec-31', '2025-12-31', 'Winter')] },
      { name: 'moved-year', restored, matches: matches.map((entry) => entry.id === 'dec-30'
        ? { ...entry, date: '2026-01-01', datetimeUtc: '2026-01-01T12:00:00.000Z' } : entry) },
    ]
    for (const scenario of scenarios) {
      const source = fixtureSource(scenario.matches)
      const result = await run(root, `${scenario.name}-patch`, source, { mode: 'gated', cause: 'pending-match', enabled: true, restored: scenario.restored })
      assert.equal(result.action, 'publish-incremental', `${scenario.name}: ${result.metrics.fallbackReason}`)
      if (result.action === 'publish-incremental' && scenario.name === 'rollover') {
        assert.ok(!result.patch.changedArtifacts.some((entry) => entry.logicalPath === '/data/matches/pages/all-2025000001.json'))
      }
      const full = await run(root, `${scenario.name}-full`, source, { mode: 'gated', cause: 'daily-audit', enabled: false })
      assert.deepEqual(semanticMap(result), semanticMap(full), scenario.name)
      const promoted = restoreIncremental(scenario.restored, result)
      for (const value of Object.values(promoted.artifacts ?? {})) {
        const catalog = value as { artifactKind?: string; pages?: Array<{ url: string }> }
        if (catalog.artifactKind !== 'match-history-catalog') continue
        for (const page of catalog.pages ?? []) {
          const path = new URL(page.url, 'https://ranking.invalid').pathname
          assert.ok(promoted.artifacts?.[path], `${scenario.name}: unpublished ${path}`)
        }
      }
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('same-horizon replay compares retained checkpoint references with identical full inline content', async () => {
  const root = await mkdtemp(join(tmpdir(), 'incremental-checkpoint-representation-'))
  try {
    const baseline = await run(root, 'representation-base', fixtureSource(baseMatches()), { mode: 'gated', cause: 'daily-audit', enabled: true })
    const restored = restoreFrom(baseline)
    const sameHorizonMatches = [...baseMatches(), match('m4b', '2026-01-04', 'Event B', { datetimeUtc: '2026-01-04T18:00:00.000Z' })]
    // The last date and earlier prefixes stay fixed; only the terminal whole
    // date is replayed. This isolates storage shape from real recency drift.
    assert.equal(sameHorizonMatches.at(-1)?.date, baseMatches().at(-1)?.date)
    // Gated cleanup adds undefined roster keys to replay rows. Keep separate
    // inputs so those keys cannot change the shadow's checkpoint encoding.
    const candidate = await run(root, 'representation-candidate', fixtureSource(structuredClone(sameHorizonMatches)), {
      mode: 'gated', cause: 'pending-match', enabled: true, restored,
    })
    assert.equal(candidate.action, 'publish-incremental', candidate.metrics.fallbackReason)
    if (candidate.action !== 'publish-incremental') throw new Error('incremental representation candidate required')
    assert.deepEqual(candidate.state.checkpoints.map((checkpoint) => checkpoint.boundary.matchId), ['m0', 'm2'])
    assert.ok(candidate.state.checkpoints.every((checkpoint) => checkpoint.storedObjectReference && !checkpoint.ratingCheckpoint))
    assert.ok(sameHorizonMatches.every((entry) => !Object.hasOwn(entry, 'teamARoster') && !Object.hasOwn(entry, 'teamBRoster')), 'gated cleanup must not add roster keys to the shared fixture')

    const shadow = await run(root, 'representation-shadow', fixtureSource(structuredClone(sameHorizonMatches)), {
      mode: 'shadow', cause: 'pending-match', enabled: true, restored,
    })
    assert.equal(shadow.action, 'publish-full')
    if (shadow.action !== 'publish-full') throw new Error('full representation comparison required')
    const report = shadow.metrics.stateParityReport
    assert.equal(shadow.metrics.semanticParityReport?.equal, true)
    assert.equal(shadow.metrics.parity, true, JSON.stringify(report))
    assert.equal(shadow.metrics.stateParity, true, JSON.stringify(report))
    assert.equal(report?.checkpointEqual, true, JSON.stringify(report))
    assert.deepEqual(report?.expectedCheckpointDigests, report?.actualCheckpointDigests)
    assert.equal(shadow.diagnostic, undefined)
    assert.deepEqual(shadow.state.checkpoints.map((checkpoint) => checkpoint.boundary.matchId), ['m0', 'm2', 'm4b'])
    assert.ok(shadow.state.checkpoints.every((checkpoint) => checkpoint.ratingCheckpoint && !checkpoint.storedObjectReference))
    for (const retained of candidate.state.checkpoints) {
      const inline = shadow.state.checkpoints.find((checkpoint) => checkpoint.boundary.matchId === retained.boundary.matchId)
      assert.ok(inline)
      const { candidate: persistedInline } = prepareStateCheckpoint(inline, shadow.state.compatibility)
      assert.equal(persistedInline.object.sha256, retained.storedObjectReference?.sha256)
      assert.equal(persistedInline.object.bytes, retained.storedObjectReference?.bytes)
    }
  } finally {
    if (process.env.KEEP_INCREMENTAL_TEST_TMP !== 'true') await rm(root, { recursive: true, force: true })
  }
})

test('shadow publishes full authority and real checkpoint drift or invalid candidates diagnose and fall back fully', async () => {
  const root = await mkdtemp(join(tmpdir(), 'incremental-fallbacks-'))
  try {
    const baseline = await run(root, 'fallback-base', fixtureSource(baseMatches()), { mode: 'gated', cause: 'daily-audit', enabled: true })
    const restored = restoreFrom(baseline)
    const appended = fixtureSource([...baseMatches(), match('m5', '2026-01-05', 'Event C')])
    let candidateWrites: Awaited<ReturnType<typeof buildStaticSnapshot>>['publicPlan']['writes'] = []
    const captureCandidate: typeof buildStaticSnapshot = async (options) => {
      const built = await buildStaticSnapshot({ ...options, silent: true })
      if (options?.writeFullSnapshot === false) candidateWrites = built.publicPlan.writes
      return built
    }
    const shadow = await run(root, 'shadow', appended, { mode: 'shadow', cause: 'pending-match', enabled: true, restored, buildSnapshot: captureCandidate })
    assert.equal(shadow.action, 'publish-full')
    assert.equal(shadow.metrics.parity, false, JSON.stringify(shadow.metrics.stateParityReport))
    assert.equal(shadow.metrics.semanticParityReport?.equal, true)
    assert.equal(shadow.metrics.stateParity, false)
    assert.equal(shadow.metrics.stateParityReport?.checkpointEqual, false)
    assert.ok(shadow.metrics.stateParityReport?.mismatchPaths.includes('$.checkpoints.0.object.sha256'))
    assert.notEqual(shadow.metrics.stateParityReport?.expectedCheckpointDigests[0], shadow.metrics.stateParityReport?.actualCheckpointDigests[0])
    assert.equal(shadow.diagnostic?.kind, 'shadow-parity')
    assert.equal(shadow.diagnostic?.reason, 'checkpoint-state-parity-mismatch')
    if (shadow.action !== 'publish-full') throw new Error('full checkpoint drift fallback required')
    // January 5 moves the recency horizon. Retained December 31 bytes were
    // encoded against January 4, so full replay must produce a different hash.
    assert.deepEqual(shadow.state.checkpoints[0].boundary, restored.stateManifest.checkpoints[0].boundary)
    const { candidate: rebasedCheckpoint } = prepareStateCheckpoint(shadow.state.checkpoints[0], shadow.state.compatibility)
    assert.notEqual(rebasedCheckpoint.object.sha256, restored.stateManifest.checkpoints[0].object.sha256)
    assert.ok(candidateWrites.length > 0)
    assertArtifactByteMetrics(shadow, candidateWrites.map((write) => write.value))
    const shadowFull = await run(root, 'shadow-authority', appended, { mode: 'gated', cause: 'daily-audit', enabled: false })
    assert.deepEqual(shadow.state, shadowFull.action === 'no-change' ? undefined : shadowFull.state)

    const audit = await run(root, 'appended-daily-audit', appended, { mode: 'gated', cause: 'daily-audit', enabled: true, restored })
    assert.equal(audit.action, 'publish-full')
    assert.equal(audit.metrics.semanticParityReport?.equal, true)
    assert.equal(audit.metrics.parity, false, JSON.stringify(audit.metrics.stateParityReport))
    assert.equal(audit.metrics.stateParity, false)
    assert.equal(audit.metrics.stateParityReport?.checkpointEqual, false)
    assert.ok(audit.metrics.stateParityReport?.mismatchPaths.includes('$.checkpoints.0.object.sha256'))
    assert.equal(audit.diagnostic?.reason, 'checkpoint-state-parity-mismatch')
    const auditOutcome = normalizedOutcomeForBuild(audit)
    assert.equal(auditOutcome.outcome, 'parity-failure')
    assert.equal(auditOutcome.contract.auditEligibility, 'ineligible')

    const missing = await run(root, 'missing', appended, {
      mode: 'gated', cause: 'pending-match', enabled: true,
      restored: { ...restored, checkpoints: [] },
    })
    assert.equal(missing.action, 'publish-full')
    assert.match(missing.metrics.fallbackReason ?? '', /checkpoint-no-safe-checkpoint/)
    assert.equal(missing.diagnostic?.kind, 'incremental-fallback')

    const invalid = structuredClone(restored)
    invalid.checkpoints.at(-1)!.bundle.causalSummaries = { invalid: true }
    const contextInvalid = await run(root, 'context-invalid', appended, { mode: 'gated', cause: 'pending-match', enabled: true, restored: invalid })
    assert.equal(contextInvalid.action, 'publish-full')
    assert.match(contextInvalid.metrics.fallbackReason ?? '', /checkpoint-/)

    const corruptCandidate: typeof buildStaticSnapshot = async (options) => {
      const built = await buildStaticSnapshot({ ...options, silent: true })
      if (options?.writeFullSnapshot === false) {
        candidateWrites = built.publicPlan.writes
        const scope = built.publicPlan.writes.find((write) => write.relativePath.startsWith('scopes/'))
        if (scope && scope.value && typeof scope.value === 'object' && !Array.isArray(scope.value)) {
          scope.value = { ...scope.value, matchCount: -1 }
        }
      }
      return built
    }
    const mismatch = await run(root, 'parity-mismatch', appended, {
      mode: 'shadow', cause: 'pending-match', enabled: true, restored, buildSnapshot: corruptCandidate,
    })
    assert.equal(mismatch.action, 'publish-full')
    assert.equal(mismatch.metrics.parity, false)
    assert.equal(mismatch.diagnostic?.kind, 'shadow-parity')
    assert.equal(mismatch.diagnostic?.parity?.equal, false)
    assert.equal(outcomeForBuild(mismatch), 'parity-failure')
    assertArtifactByteMetrics(mismatch, candidateWrites.map((write) => write.value))
  } finally {
    if (process.env.KEEP_INCREMENTAL_TEST_TMP !== 'true') await rm(root, { recursive: true, force: true })
  }
})

test('overlapping schedule snapshots persist restorable state and recover from an old duplicate ledger', async () => {
  const root = await mkdtemp(join(tmpdir(), 'incremental-overlapping-schedule-'))
  try {
    const source = fixtureSource(baseMatches())
    const latest = {
      matchId: 'overlapping-match', leagueName: 'MSI', date: '2026-01-02',
      state: 'completed', retrievedAt: '2026-01-05T00:00:00.000Z',
      coverageStart: '2025-12-20', coverageEnd: '2026-01-04', coverageEndComplete: true,
    }
    source.tournamentScheduleReferences = [
      { ...latest, state: 'unstarted', retrievedAt: '2026-01-03T00:00:00.000Z' },
      { ...latest, matchId: 'other-match', date: '2026-01-03' },
      latest,
      { ...latest },
    ]
    const baseline = await run(root, 'overlap-base', source, { mode: 'gated', cause: 'daily-audit', enabled: false })
    const restored = restoreFrom(baseline)
    const ledger = parseCanonicalMatchLedger(restored.canonicalLedger)
    assert.equal(ledger.scheduleCausalRows.length, 2)

    const reordered = structuredClone(source)
    reordered.tournamentScheduleReferences.reverse()
    const unchanged = await run(root, 'overlap-reordered', reordered, { mode: 'gated', cause: 'pending-match', enabled: true, restored })
    assert.equal(unchanged.metrics.classification, 'no-change', unchanged.metrics.fallbackReason)
    assert.equal(unchanged.action, 'no-change')
    assert.equal(unchanged.metrics.fallbackReason, undefined)

    // Previously published duplicate ledgers must fail closed once, then heal.
    const corrupt = structuredClone(restored)
    corrupt.canonicalLedger.scheduleCausalRows = [...ledger.scheduleCausalRows, ...ledger.scheduleCausalRows]
    const recovered = await run(root, 'overlap-recovered', source, { mode: 'gated', cause: 'pending-match', enabled: true, restored: corrupt })
    assert.equal(recovered.action, 'publish-full')
    assert.match(recovered.metrics.fallbackReason ?? '', /Duplicate canonical schedule row/)
    assert.deepEqual(semanticMap(recovered), semanticMap(baseline))
    const recoveredState = restoreFrom(recovered)
    assert.equal(parseCanonicalMatchLedger(recoveredState.canonicalLedger).scheduleCausalRows.length, 2)
    const next = await run(root, 'overlap-after-recovery', source, { mode: 'gated', cause: 'pending-match', enabled: true, restored: recoveredState })
    assert.equal(next.action, 'no-change', next.metrics.fallbackReason)

    const corrected = structuredClone(source)
    corrected.tournamentScheduleReferences.push({ ...latest, state: 'unstarted', retrievedAt: '2026-01-06T00:00:00.000Z' })
    const changed = await run(root, 'overlap-corrected', corrected, { mode: 'gated', cause: 'pending-match', enabled: true, restored })
    assert.equal(changed.metrics.classification, 'historical-correction')
    const full = await run(root, 'overlap-corrected-full', corrected, { mode: 'gated', cause: 'daily-audit', enabled: false })
    assert.deepEqual(semanticMap(changed), semanticMap(full))
  } finally {
    if (process.env.KEEP_INCREMENTAL_TEST_TMP !== 'true') await rm(root, { recursive: true, force: true })
  }
})

test('causal tournament schedule transitions replay while future schedule appends keep predecessor checkpoints valid', async () => {
  const root = await mkdtemp(join(tmpdir(), 'incremental-tournament-transition-'))
  try {
    const tournamentMatches = baseMatches().map((entry) => ({
      ...entry,
      event: 'MSI 2026',
      tier: 'msi-bracket' as const,
      officialMatchId: `official-${entry.id}`,
    }))
    const baseSource = fixtureSource(tournamentMatches)
    baseSource.tournamentScheduleReferences = tournamentMatches.map((entry) => ({
      matchId: entry.officialMatchId!, leagueName: 'MSI', date: entry.date, startTime: `${entry.date}T12:00:00.000Z`,
      state: 'unstarted', retrievedAt: '2026-01-04T00:00:00.000Z', coverageStart: '2025-12-20', coverageEnd: '2026-01-04', coverageEndComplete: true,
    }))
    const baseline = await run(root, 'tournament-base', baseSource, { mode: 'gated', cause: 'daily-audit', enabled: true })
    const restored = restoreFrom(baseline)
    const transitioned = structuredClone(baseSource)
    transitioned.tournamentScheduleReferences = transitioned.tournamentScheduleReferences.map((entry) => ({ ...entry, state: 'completed', retrievedAt: '2026-01-05T00:00:00.000Z' }))
    const incremental = await run(root, 'tournament-transition', transitioned, { mode: 'gated', cause: 'pending-match', enabled: true, restored })
    assert.equal(incremental.action, 'publish-full')
    assert.equal(incremental.metrics.classification, 'historical-correction')
    assert.match(incremental.metrics.fallbackReason ?? '', /checkpoint-/)
    const full = await run(root, 'tournament-transition-full', transitioned, { mode: 'gated', cause: 'daily-audit', enabled: false })
    assert.deepEqual(semanticMap(incremental), semanticMap(full))

    const future = structuredClone(baseSource)
    future.tournamentScheduleReferences.push({
      matchId: 'future-match', leagueName: 'MSI', date: '2026-02-01', startTime: '2026-02-01T12:00:00.000Z',
      state: 'unstarted', retrievedAt: '2026-01-05T00:00:00.000Z', coverageStart: '2025-12-20', coverageEnd: '2026-02-01', coverageEndComplete: true,
    })
    const appended = await run(root, 'tournament-schedule-append', future, { mode: 'gated', cause: 'pending-match', enabled: true, restored })
    assert.equal(appended.action, 'publish-incremental', appended.metrics.fallbackReason)
    assert.equal(appended.metrics.classification, 'latest-append')
    assert.ok(appended.metrics.selectedBoundary)
  } finally {
    if (process.env.KEEP_INCREMENTAL_TEST_TMP !== 'true') await rm(root, { recursive: true, force: true })
  }
})

test('provider availability is attributed to the receipt covering the newly observed match', async () => {
  const root = await mkdtemp(join(tmpdir(), 'incremental-provider-availability-'))
  try {
    const baselineSource = fixtureSource(baseMatches())
    baselineSource.externalSources = [providerReceipt('2026-01-04T06:00:00.000Z', '2026-01-04')]
    const baseline = await run(root, 'provider-base', baselineSource, { mode: 'gated', cause: 'daily-audit', enabled: true })
    const appendedSource = fixtureSource([...baseMatches(), match('m5', '2026-01-05', 'Event C')])
    appendedSource.externalSources = [
      providerReceipt('2026-01-04T06:00:00.000Z', '2026-01-04'),
      providerReceipt('2026-01-05T08:30:00.000Z', '2026-01-05', 'Oracle fixture delta'),
    ]
    const incremental = await run(root, 'provider-append', appendedSource, {
      mode: 'gated', cause: 'pending-match', enabled: true, restored: restoreFrom(baseline),
    })
    assert.equal(incremental.action, 'publish-incremental', incremental.metrics.fallbackReason)
    assert.equal(incremental.metrics.providerAvailableAt, '2026-01-05T08:30:00.000Z')
    if (incremental.action !== 'publish-incremental') throw new Error('Expected incremental provider append')
    if (baseline.action === 'no-change') throw new Error('Expected provider baseline state')
    const priorRows = new Map(baseline.state.ledger.rows.map((row) => [row.key, row]))
    for (const row of incremental.state.ledger.rows) {
      const prior = priorRows.get(row.key)
      if (prior) assert.equal(row.providerAvailableAt, prior.providerAvailableAt)
      else assert.equal(row.providerAvailableAt, '2026-01-05T08:30:00.000Z')
    }
  } finally {
    if (process.env.KEEP_INCREMENTAL_TEST_TMP !== 'true') await rm(root, { recursive: true, force: true })
  }
})

test('a correction can be promoted and followed by an append without losing predecessor checkpoint authority', async () => {
  const root = await mkdtemp(join(tmpdir(), 'incremental-correction-append-'))
  try {
    const baseline = await run(root, 'sequence-base', fixtureSource(baseMatches()), { mode: 'gated', cause: 'daily-audit', enabled: true })
    const baselineAuthority = restoreFrom(baseline)
    const correctedMatches = baseMatches().map((entry) => entry.id === 'm3' ? { ...entry, winner: 'Beta' } : entry)
    const corrected = await run(root, 'sequence-correction', fixtureSource(correctedMatches), {
      mode: 'gated', cause: 'pending-match', enabled: true, restored: baselineAuthority,
    })
    assert.equal(corrected.action, 'publish-incremental', corrected.metrics.fallbackReason)
    const correctedAuthority = restoreIncremental(baselineAuthority, corrected)
    const appendedSource = fixtureSource([...correctedMatches, match('m5', '2026-01-05', 'Event C')])
    const appended = await run(root, 'sequence-append', appendedSource, {
      mode: 'gated', cause: 'pending-match', enabled: true, restored: correctedAuthority,
    })
    assert.equal(appended.action, 'publish-incremental', appended.metrics.fallbackReason)
    const full = await run(root, 'sequence-full', appendedSource, { mode: 'gated', cause: 'daily-audit', enabled: false })
    assert.deepEqual(semanticMap(appended), semanticMap(full))
  } finally {
    if (process.env.KEEP_INCREMENTAL_TEST_TMP !== 'true') await rm(root, { recursive: true, force: true })
  }
})

test('replay lazily loads the newest eligible checkpoint and rejects same-date prefix mismatches', async () => {
  const root = await mkdtemp(join(tmpdir(), 'incremental-lazy-checkpoint-'))
  try {
    const baseline = await run(root, 'lazy-base', fixtureSource(baseMatches()), { mode: 'gated', cause: 'daily-audit', enabled: true })
    const restored = restoreFrom(baseline)
    const stored = restored.checkpoints
    const latest = restored.stateManifest.checkpoints.at(-1)!
    const badCount = {
      ...latest,
      boundary: { ...latest.boundary, matchId: `${latest.boundary.matchId}-bad-count` },
      rawPrefix: { ...latest.rawPrefix, matchCount: latest.rawPrefix.matchCount + 1 },
    }
    const badDigest = {
      ...latest,
      boundary: { ...latest.boundary, matchId: `${latest.boundary.matchId}-bad-digest` },
      rawPrefix: { ...latest.rawPrefix, digest: '0'.repeat(64) },
    }
    // Both invalid-first and valid-first comparisons share the same cached date.
    restored.stateManifest.checkpoints = [...restored.stateManifest.checkpoints.slice(0, -1), badCount, latest, badDigest]
    const requested: string[][] = []
    restored.checkpoints = []
    restored.loadCheckpoints = async (candidates = restored.stateManifest.checkpoints) => {
      requested.push(candidates.map((candidate) => `${candidate.boundary.date}/${candidate.boundary.matchId}`))
      return stored.filter((checkpoint) => candidates.some((candidate) => candidate.boundary.date === checkpoint.candidate.boundary.date
        && candidate.boundary.matchId === checkpoint.candidate.boundary.matchId))
    }
    const appended = await run(root, 'lazy-append', fixtureSource([...baseMatches(), match('m5', '2026-01-05', 'Event C')]), {
      mode: 'gated', cause: 'pending-match', enabled: true, restored,
    })
    assert.equal(appended.action, 'publish-incremental', appended.metrics.fallbackReason)
    assert.equal(requested.length, 1)
    assert.deepEqual(requested[0], [`${latest.boundary.date}/${latest.boundary.matchId}`])
    assert.equal(appended.metrics.selectedBoundary, latest.boundary.date)
    if (appended.action !== 'publish-incremental') throw new Error('Expected an incremental append')
    assert.ok(appended.state.checkpoints.some(({ boundary }) => boundary.matchId === latest.boundary.matchId))
    assert.ok(appended.state.checkpoints.every(({ boundary }) => boundary.matchId !== badCount.boundary.matchId && boundary.matchId !== badDigest.boundary.matchId))
  } finally {
    if (process.env.KEEP_INCREMENTAL_TEST_TMP !== 'true') await rm(root, { recursive: true, force: true })
  }
})

test('cross-season corrections and whole-season deletion subtract extinct scope artifacts exactly', async () => {
  const root = await mkdtemp(join(tmpdir(), 'incremental-season-removal-'))
  try {
    const matches = [
      match('m-1', '2024-12-31', 'Event 2024'),
      match('m0', '2025-01-01', 'Event 2025'),
      match('m1', '2025-01-02', 'Event 2025'),
      match('m2', '2026-01-01', 'Event 2026'),
      match('m3', '2026-01-02', 'Event 2026'),
    ]
    const baseline = await run(root, 'season-base', fixtureSource(matches), { mode: 'gated', cause: 'daily-audit', enabled: true })
    const authority = restoreFrom(baseline)
    const correctedSource = fixtureSource(matches.map((entry) => entry.id === 'm1' ? { ...entry, winner: 'Beta' } : entry))
    const corrected = await run(root, 'season-correction', correctedSource, {
      mode: 'gated', cause: 'pending-match', enabled: true, restored: authority,
    })
    assert.equal(corrected.action, 'publish-incremental', corrected.metrics.fallbackReason)
    assert.ok(corrected.metrics.changedPaths.some((path) => path.startsWith('/data/scopes/') && path.includes('2026')))
    const correctionFull = await run(root, 'season-correction-full', correctedSource, { mode: 'gated', cause: 'daily-audit', enabled: false })
    assert.deepEqual(semanticMap(corrected), semanticMap(correctionFull))

    const removedSource = fixtureSource(matches.filter((entry) => entry.season !== 2025))
    const removed = await run(root, 'season-removed', removedSource, {
      mode: 'gated', cause: 'pending-match', enabled: true, restored: authority,
    })
    assert.equal(removed.action, 'publish-incremental', removed.metrics.fallbackReason)
    assert.ok(removed.metrics.removedPaths.some((path) => path.startsWith('/data/scopes/') && path.includes('2025')))
    assert.ok(removed.metrics.removedPaths.some((path) => path.startsWith('/data/matches/') && path.includes('2025')))
    const removalFull = await run(root, 'season-removed-full', removedSource, { mode: 'gated', cause: 'daily-audit', enabled: false })
    assert.deepEqual(semanticMap(removed), semanticMap(removalFull))
  } finally {
    if (process.env.KEEP_INCREMENTAL_TEST_TMP !== 'true') await rm(root, { recursive: true, force: true })
  }
})

test('match-page contraction removes obsolete trailing page objects', async () => {
  const root = await mkdtemp(join(tmpdir(), 'incremental-page-contraction-'))
  try {
    const series = Array.from({ length: 30 }, (_, index) => match(
      `series-${index + 1}`,
      `2026-01-${String(index + 1).padStart(2, '0')}`,
      'Long Event',
    ))
    const baselineMatches = [match('predecessor', '2025-12-31', 'Predecessor Event'), ...series]
    const baseline = await run(root, 'pages-base', fixtureSource(baselineMatches), { mode: 'gated', cause: 'daily-audit', enabled: true })
    const contractedSource = fixtureSource(baselineMatches.filter((entry) => entry.id === 'predecessor' || Number(entry.date.slice(-2)) <= 24))
    const contracted = await run(root, 'pages-contracted', contractedSource, {
      mode: 'gated', cause: 'pending-match', enabled: true, restored: restoreFrom(baseline),
    })
    assert.equal(contracted.action, 'publish-incremental', contracted.metrics.fallbackReason)
    assert.ok(contracted.metrics.removedPaths.filter((path) => path.includes('/matches/pages/')).some((path) => /-2026000002\.json$/.test(path)))
    const full = await run(root, 'pages-full', contractedSource, { mode: 'gated', cause: 'daily-audit', enabled: false })
    assert.deepEqual(semanticMap(contracted), semanticMap(full))
  } finally {
    if (process.env.KEEP_INCREMENTAL_TEST_TMP !== 'true') await rm(root, { recursive: true, force: true })
  }
})

async function changedTeamSeriesPaths(
  baseline: IncrementalRankingBuildResult,
  full: Extract<IncrementalRankingBuildResult, { action: 'publish-full' }>,
) {
  if (baseline.action !== 'publish-full') throw new Error('full baseline required')
  const changed: string[] = []
  for (const write of full.build.publicPlan.writes) {
    if (!/^history\/team-series\/.+__.+\.json$/.test(write.relativePath)) continue
    const before = await readFile(join(baseline.build.publicDataDir, write.relativePath), 'utf8').catch(() => undefined)
    const after = await readFile(join(full.build.publicDataDir, write.relativePath), 'utf8')
    if (before === undefined || !prepareSemanticArtifact(JSON.parse(before)).canonicalBytes.equals(prepareSemanticArtifact(JSON.parse(after)).canonicalBytes)) {
      changed.push(`/data/${write.relativePath}`)
    }
  }
  return changed.sort()
}

async function assertPublishedArtifactBytes(
  baseline: IncrementalRankingBuildResult,
  incremental: Extract<IncrementalRankingBuildResult, { action: 'publish-incremental' }>,
  full: Extract<IncrementalRankingBuildResult, { action: 'publish-full' }>,
  published: string,
) {
  if (baseline.action !== 'publish-full') throw new Error('full baseline required')
  for (const build of [baseline.build, full.build]) {
    const edges = new Map(build.publicPlan.writes.map((write) => [`/data/${write.relativePath}`, artifactReferences(write.value as Record<string, unknown>)]))
    assertReferenceClosure(edges, new Set(edges.keys()))
  }
  assert.deepEqual(incremental.patch.expectedLogicalPaths.toSorted(), full.build.publicPlan.writes.map((write) => `/data/${write.relativePath}`).sort())
  for (const write of full.build.publicPlan.writes) {
    const path = write.relativePath
    const actual = prepareSemanticArtifact(JSON.parse(await readFile(join(published, path), 'utf8')))
    const expected = prepareSemanticArtifact(JSON.parse(await readFile(join(full.build.publicDataDir, path), 'utf8')))
    assert.ok(actual.canonicalBytes.equals(expected.canonicalBytes), `canonical publication bytes for ${path}`)
    assert.ok(actual.compressed.equals(expected.compressed), `gzip publication bytes for ${path}`)
  }
}

function run(
  root: string,
  name: string,
  sourceData: RankingSourceImport,
  options: { mode: 'shadow' | 'gated'; cause: string; enabled: boolean; restored?: RestoredIncrementalAuthority; buildSnapshot?: typeof buildStaticSnapshot; sourceReceiptDigest?: string },
) {
  return buildRankingIncrementally({
    ...options,
    sourceData,
    generatedAt: '2026-07-22T00:00:00.000Z',
    manifestPath: join(root, 'unused-manifest.json'),
    output: join(root, `${name}-full.json`),
    publicDataDir: join(root, `${name}-public`),
    diagnosticPath: join(root, `${name}-diagnostic.json`),
  })
}

function restoreFrom(result: IncrementalRankingBuildResult): RestoredIncrementalAuthority {
  assert.notEqual(result.action, 'no-change')
  if (result.action === 'no-change') throw new Error('unreachable')
  if (!result.build) throw new Error('baseline materialization is missing')
  const root = result.build.publicPlan.manifest as Record<string, unknown>
  const artifactMeta = root.artifactMeta as { runId: string }
  const entries = result.build.publicPlan.writes.map((write) => {
    const prepared = prepareSemanticArtifact(write.value)
    return { logicalPath: `/data/${write.relativePath}`, digest: prepared.digest, bytes: prepared.bytes }
  })
  const publicManifest = createGenerationManifest({ generationId: artifactMeta.runId, rootManifest: root, entries })
  const checkpoints = result.state.checkpoints.map((checkpoint) => {
    const { candidate, prepared } = prepareStateCheckpoint(checkpoint, result.state.compatibility)
    assert.ok(prepared, 'baseline checkpoints must be inline')
    return { candidate, bundle: prepared.value }
  })
  return {
    stateManifest: {
      artifactKind: 'incremental-state-generation-manifest', schemaVersion: 1,
      storageMode: 'content-addressed-state-gzip-v1', generationId: artifactMeta.runId, runId: artifactMeta.runId,
      baseGenerationId: null, baseRunId: null,
      canonicalLedger: stateObjectReferenceFor(prepareStateObject(result.state.ledger)),
      sourceReceiptDigest: result.state.sourceReceiptDigest, compatibility: result.state.compatibility,
      checkpoints: checkpoints.map((checkpoint) => checkpoint.candidate),
    },
    canonicalLedger: result.state.ledger,
    checkpoints,
    publicManifest,
    rootArtifact: root,
    artifacts: Object.fromEntries(result.build.publicPlan.writes.map((write) => [`/data/${write.relativePath}`, write.value])),
  }
}

function restoreIncremental(previous: RestoredIncrementalAuthority, result: IncrementalRankingBuildResult): RestoredIncrementalAuthority {
  assert.equal(result.action, 'publish-incremental')
  if (result.action !== 'publish-incremental') throw new Error('incremental result required')
  const artifacts = { ...previous.artifacts }
  for (const path of result.patch.removedLogicalPaths) delete artifacts[path]
  for (const artifact of result.patch.changedArtifacts) artifacts[artifact.logicalPath] = artifact.value
  const rootArtifact = artifacts['/data/ranking-summary.json'] as Record<string, unknown>
  const artifactMeta = rootArtifact.artifactMeta as { runId: string }
  const entries = Object.entries(artifacts).map(([logicalPath, value]) => {
    const prepared = prepareSemanticArtifact(value)
    return { logicalPath, digest: prepared.digest, bytes: prepared.bytes }
  })
  const priorByBoundary = new Map(previous.checkpoints.map((checkpoint) => [
    `${checkpoint.candidate.boundary.date}\u0000${checkpoint.candidate.boundary.matchId}`,
    checkpoint,
  ]))
  const checkpoints = result.state.checkpoints.map((checkpoint) => {
    const key = `${checkpoint.boundary.date}\u0000${checkpoint.boundary.matchId}`
    const prior = priorByBoundary.get(key)
    if (checkpoint.storedObjectReference && prior) return { candidate: { boundary: checkpoint.boundary, rawPrefix: checkpoint.rawPrefix, object: checkpoint.storedObjectReference }, bundle: prior.bundle }
    const { candidate, prepared } = prepareStateCheckpoint(checkpoint, result.state.compatibility)
    assert.ok(prepared, 'a retained checkpoint must have a previous bundle')
    return { candidate, bundle: prepared.value }
  })
  return {
    stateManifest: {
      artifactKind: 'incremental-state-generation-manifest', schemaVersion: 1, storageMode: 'content-addressed-state-gzip-v1',
      generationId: artifactMeta.runId, runId: artifactMeta.runId, baseGenerationId: previous.stateManifest.generationId,
      baseRunId: previous.stateManifest.runId, canonicalLedger: stateObjectReferenceFor(prepareStateObject(result.state.ledger)),
      sourceReceiptDigest: result.state.sourceReceiptDigest, compatibility: result.state.compatibility,
      checkpoints: checkpoints.map((checkpoint) => checkpoint.candidate),
    },
    canonicalLedger: result.state.ledger, checkpoints,
    publicManifest: createGenerationManifest({ generationId: artifactMeta.runId, rootManifest: rootArtifact, entries }),
    rootArtifact, artifacts,
  }
}

function semanticMap(result: IncrementalRankingBuildResult) {
  if (result.action === 'no-change') throw new Error('no build')
  if (result.action === 'publish-incremental') {
    const mapped = Object.fromEntries(Object.entries(result.patch.previousManifest.artifacts as Record<string, { sha256: string }>).map(([path, identity]) => [path, identity.sha256]))
    for (const path of result.patch.removedLogicalPaths) delete mapped[path]
    for (const artifact of result.patch.changedArtifacts) mapped[artifact.logicalPath] = prepareSemanticArtifact(artifact.value).digest
    return mapped
  }
  if (!result.build) throw new Error('no materialized build')
  return Object.fromEntries(result.build.publicPlan.writes.map((write) => [`/data/${write.relativePath}`, prepareSemanticArtifact(write.value).digest]))
}

function assertArtifactByteMetrics(result: IncrementalRankingBuildResult, values: unknown[]) {
  let semanticBytes = 0, compressedBytes = 0
  for (const value of values) {
    const prepared = prepareSemanticArtifact(value)
    for (const node of [prepared, ...(prepared.children ?? [])]) {
      semanticBytes += node.bytes
      compressedBytes += node.compressedBytes
    }
  }
  assert.equal(result.metrics.semanticBytes, semanticBytes)
  assert.equal(result.metrics.compressedBytes, compressedBytes)
}

function outcomeForBuild(result: IncrementalRankingBuildResult) {
  return normalizedOutcomeForBuild(result).outcome
}

function normalizedOutcomeForBuild(result: IncrementalRankingBuildResult) {
  return normalizeRankingRefreshOutcome({
    sourceResult: result.action === 'no-change' ? 'unchanged' : 'completed',
    providerStatus: 'usable',
    force: false,
    rawRecoveryAuthorized: false,
    validatedExistingRawBaseline: false,
    dataMode: result.sourceData.dataMode,
    rankingChangeKind: result.metrics.classification,
    buildAction: result.action,
    parity: result.metrics.parity,
    stateParity: result.metrics.stateParity,
    checkpointParity: result.metrics.stateParityReport?.checkpointEqual ?? null,
    fallbackReason: result.metrics.fallbackReason
      ?? (result.action === 'no-change' ? null : result.diagnostic?.reason ?? null),
  })
}

const teams: Record<string, TeamProfile> = {
  Alpha: { name: 'Alpha', code: 'ALP', region: 'LCK', league: 'LCK' },
  Beta: { name: 'Beta', code: 'BET', region: 'LCK', league: 'LCK' },
}
function fixtureSource(matches: MatchRecord[]): RankingSourceImport {
  return {
    manifest: { schemaVersion: 1, generatedAt: '2026-07-22T00:00:00.000Z', files: {} },
    importedMatches: matches, matches, teams, mergedTeams: teams,
    source: 'deterministic integration fixture', dataMode: 'scheduled-public-data', externalSources: [], tournamentScheduleReferences: [],
  }
}
function providerReceipt(retrievedAt: string, coverageEnd: string, name = 'Oracle fixture') {
  return {
    name, kind: 'game-stats' as const, description: 'fixture provider receipt', status: 'active' as const,
    retrievedAt, coverageStart: '2025-12-01', coverageEnd, rowCount: 1,
  }
}
function baseMatches() {
  return [
    match('m0', '2025-12-31', 'Event Zero'),
    match('m1', '2026-01-01', 'Event A'),
    match('m2', '2026-01-02', 'Event A'),
    match('m3', '2026-01-03', 'Event B'),
    match('m4', '2026-01-04', 'Event B'),
  ]
}

function sourcedPlayerMatchesWithSubstitutionAndCorrection(): MatchRecord[] {
  return Array.from({ length: 25 }, (_, index) => {
    const day = String(index + 1).padStart(2, '0')
    const entry = match(`player-${day}`, `2026-01-${day}`, 'Player Event')
    const winner = index % 2 === 0 ? 'Alpha' : 'Beta'
    return {
      ...entry,
      winner,
      teamARoster: sourcedRoster('alpha', 'blue', winner === 'Alpha', entry.date, {
        ...(index === 10 ? { Mid: { kills: 18 } } : {}),
      }),
      teamBRoster: sourcedRoster('beta', 'red', winner === 'Beta', entry.date, {}, {
        ...(index === 24 ? { Bot: 'beta-sub-Bot' } : {}),
      }),
    }
  })
}

function containsReference(value: unknown, references: ReadonlySet<unknown>, visited = new Set<object>()): boolean {
  if (!value || typeof value !== 'object') return false
  if (references.has(value)) return true
  if (visited.has(value)) return false
  visited.add(value)
  return Object.values(value).some((entry) => containsReference(entry, references, visited))
}

function sourcedRoster(
  prefix: string,
  side: Side,
  won: boolean,
  observedAt: string,
  statOverrides: Partial<Record<Role, { kills?: number }>> = {},
  idOverrides: Partial<Record<Role, string>> = {},
): MatchRosterSnapshot {
  const roles: Role[] = ['Top', 'Jungle', 'Mid', 'Bot', 'Support']
  return {
    sourceProvider: 'oracles-elixir',
    teamId: prefix,
    observedAt,
    completeness: 'complete-five-role',
    players: roles.map((role) => ({
      id: idOverrides[role] ?? `${prefix}-${role}`,
      name: idOverrides[role] ?? `${prefix} ${role}`,
      role,
      stats: {
        side,
        won,
        kills: statOverrides[role]?.kills ?? (won ? 4 : 2),
        deaths: won ? 2 : 4,
        assists: won ? 9 : 5,
        damageShare: 0.2,
        earnedGoldShare: 0.2,
        vspm: role === 'Support' ? 2.2 : 1,
      },
    })),
  }
}
function match(id: string, date: string, event: string, overrides: Partial<MatchRecord> = {}): MatchRecord {
  return {
    id, sourceProvider: 'oracles-elixir', sourceGameId: id, sourceMatchId: `series-${id}`,
    date, datetimeUtc: `${date}T12:00:00.000Z`, season: Number(date.slice(0, 4)), event,
    phase: 'Regular season', region: 'LCK', league: 'LCK', patch: '26.1', bestOf: 1,
    tier: 'regional-regular', teamA: 'Alpha', teamB: 'Beta', winner: 'Alpha',
    teamAKills: 10, teamBKills: 5, teamAGold: 60_000, teamBGold: 55_000, ...overrides,
  }
}
