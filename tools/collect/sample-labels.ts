/**
 * Reads the stratified collector's per-match sampling labels (`<archive>/samples/*.jsonl`,
 * schema `riot-match-sample-v1`) so offline pipelines can report and filter by regime and tier.
 * The labels live outside the match envelopes; see tools/collect/README.md.
 */
import { createReadStream, existsSync, statSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'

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
 * Streams the rows of an append-only collector file (`samples/*.jsonl`, `lobby-ranks/*.jsonl`). Read these files
 * only through this function. A hard stop of the machine can leave a run of NUL bytes where unsaved data was, and
 * the collector then appends its next row to the same line. JSON never contains a raw NUL, so the row after the
 * last one is complete. Any other damage throws.
 */
export async function* readCollectorRows(path: string): AsyncGenerator<{ value: unknown; lineNumber: number }> {
  const name = basename(path)
  let lineNumber = 0
  let damaged = 0
  for await (const line of createInterface({ input: createReadStream(path, 'utf8'), crlfDelay: Infinity })) {
    lineNumber++
    const lastNul = line.lastIndexOf('\0')
    if (lastNul >= 0) damaged++
    const text = line.slice(lastNul + 1)
    if (!text.trim()) continue
    let value: unknown
    try {
      value = JSON.parse(text)
    } catch {
      // The row holds player identifiers, so the message names only its place.
      throw new Error(`${name}:${lineNumber} is not JSON`)
    }
    yield { value, lineNumber }
  }
  if (damaged) console.warn(`${name}: skipped NUL bytes from a machine crash in ${damaged} line(s)`)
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
    for await (const { value, lineNumber } of readCollectorRows(join(samplesDir, name))) {
      const where = `${name}:${lineNumber}`
      const row = parseSampleRow(value, where)
      if (row.kind !== 'archive') continue
      const previous = labels.get(row.matchId)
      if (previous && previous.regime !== row.label.regime) {
        throw new Error(`${where} relabels ${row.matchId} from ${previous.regime} to ${row.label.regime}`)
      }
      labels.set(row.matchId, row.label)
    }
  }
  return { dir: samplesDir, labels }
}

function parseSampleRow(raw: unknown, where: string): { kind: string; matchId: string; label: SampleLabel } {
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
