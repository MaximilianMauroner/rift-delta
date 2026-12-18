/**
 * Reads the stratified collector's per-match sampling labels (`<archive>/samples/*.jsonl`,
 * schema `riot-match-sample-v1`) so offline pipelines can report and filter by regime and tier.
 * The labels live outside the match envelopes; see tools/collect/README.md.
 */
import { existsSync, statSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

export const SAMPLE_SCHEMA_VERSION = 'riot-match-sample-v1'
export const UNKNOWN_LABEL = 'unknown'

/** Regimes the stratified collector writes. Older archives use the DPS ingestion regimes. */
export type CollectorSamplingRegime = 'forward_stratified' | 'retrospective_stratified' | 'history_backfill'

export interface SampleLabel {
  regime: string
  tier: string
  division: string | null
  stratum: string | null
}

export interface SamplingMix {
  regimes: Record<string, number>
  tiers: Record<string, number>
}

export interface SampleLabelIndex {
  /** Directory the labels came from, or null when the archive has none. */
  dir: string | null
  labels: ReadonlyMap<string, SampleLabel>
}

/** Finds `samples/` beside or inside the given archive path (the archive root or its `matches/`). */
export function findSamplesDir(archivePath: string): string | null {
  const root = resolve(archivePath)
  for (const candidate of [join(root, 'samples'), join(dirname(root), 'samples')]) {
    if (existsSync(candidate) && statSync(candidate).isDirectory()) return candidate
  }
  return null
}

/**
 * Indexes `kind: "archive"` rows by matchId. A rediscovery row never relabels a match:
 * the archive row names the attribution the collector used when it stored the match.
 */
export async function readSampleLabels(samplesDir: string | null): Promise<SampleLabelIndex> {
  const labels = new Map<string, SampleLabel>()
  if (!samplesDir) return { dir: null, labels }
  const files = (await readdir(samplesDir)).filter((name) => name.endsWith('.jsonl')).sort()
  for (const name of files) {
    const text = await readFile(join(samplesDir, name), 'utf8')
    for (const [index, line] of text.split('\n').entries()) {
      if (!line.trim()) continue
      const row = parseSampleRow(line, `${name}:${index + 1}`)
      if (row.kind !== 'archive') continue
      const previous = labels.get(row.matchId)
      if (previous && previous.regime !== row.label.regime) {
        throw new Error(`${name}:${index + 1} relabels ${row.matchId} from ${previous.regime} to ${row.label.regime}`)
      }
      labels.set(row.matchId, row.label)
    }
  }
  return { dir: samplesDir, labels }
}

function parseSampleRow(line: string, where: string): { kind: string; matchId: string; label: SampleLabel } {
  let raw: unknown
  try {
    raw = JSON.parse(line)
  } catch {
    throw new Error(`${where} is not JSON`)
  }
  const row = raw as Record<string, unknown>
  if (row.schemaVersion !== SAMPLE_SCHEMA_VERSION) throw new Error(`${where} has schema ${String(row.schemaVersion)}, expected ${SAMPLE_SCHEMA_VERSION}`)
  if (typeof row.matchId !== 'string' || typeof row.regime !== 'string' || typeof row.kind !== 'string') {
    throw new Error(`${where} lacks matchId, kind or regime`)
  }
  return {
    kind: row.kind,
    matchId: row.matchId,
    label: {
      regime: row.regime,
      tier: typeof row.tier === 'string' ? row.tier : UNKNOWN_LABEL,
      division: typeof row.division === 'string' ? row.division : null,
      stratum: typeof row.stratum === 'string' ? row.stratum : null,
    },
  }
}

export function emptySamplingMix(): SamplingMix {
  return { regimes: {}, tiers: {} }
}

export function countSample(mix: SamplingMix, label: Pick<SampleLabel, 'regime' | 'tier'> | undefined): void {
  const regime = label?.regime ?? UNKNOWN_LABEL
  const tier = label?.tier ?? UNKNOWN_LABEL
  mix.regimes[regime] = (mix.regimes[regime] ?? 0) + 1
  mix.tiers[tier] = (mix.tiers[tier] ?? 0) + 1
}

const TIER_ORDER = ['IRON', 'BRONZE', 'SILVER', 'GOLD', 'PLATINUM', 'EMERALD', 'DIAMOND', 'MASTER', 'GRANDMASTER', 'CHALLENGER', UNKNOWN_LABEL]

/** Stable key order: tiers by ladder, regimes alphabetically, so artifacts diff cleanly. */
export function sortedSamplingMix(mix: SamplingMix): SamplingMix {
  const tierRank = (tier: string) => {
    const index = TIER_ORDER.indexOf(tier)
    return index === -1 ? TIER_ORDER.length : index
  }
  return {
    regimes: Object.fromEntries(Object.entries(mix.regimes).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
    tiers: Object.fromEntries(Object.entries(mix.tiers).sort(([a], [b]) => tierRank(a) - tierRank(b) || (a < b ? -1 : 1))),
  }
}

/** `retrospective_stratified` → "retrospective_stratified 12 · unknown 3". */
export function formatSamplingMix(mix: SamplingMix): string {
  const sorted = sortedSamplingMix(mix)
  const part = (counts: Record<string, number>) => Object.entries(counts).map(([key, n]) => `${key} ${n}`).join(' · ') || 'none'
  return `regimes: ${part(sorted.regimes)}; tiers: ${part(sorted.tiers)}`
}

/** Parses `--exclude-regime a,b` (repeatable) into a set. */
export function parseExcludedRegimes(values: readonly string[] | string | undefined): Set<string> {
  const list = values === undefined ? [] : typeof values === 'string' ? [values] : values
  return new Set(list.flatMap((value) => value.split(',')).map((value) => value.trim()).filter(Boolean))
}
