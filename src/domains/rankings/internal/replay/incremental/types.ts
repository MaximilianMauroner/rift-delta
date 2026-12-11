import { fnv1a64 } from '../fingerprint.ts'
import type { MatchRecord, TeamProfile } from '../../../types.ts'
import { compareCodeUnits } from '../../../../../shared/codeUnitOrder.mjs'

export const CANONICAL_MATCH_LEDGER_SCHEMA_VERSION = 2 as const

export type CanonicalScheduleCausalRow = {
  key: string
  utcDate?: string
  digest: string
}

export type RankingCompatibility = {
  modelVersion: string
  modelConfigHash: string
  importerVersion: string
  identityTaxonomyHash: string
}

export type CanonicalMatchLedgerContext = RankingCompatibility & {
  scheduleReceiptIdentity: string
  contextReceiptIdentity: string
  provenanceReceiptIdentity: string
  teams?: Readonly<Record<string, TeamProfile>>
  scheduleCausalRows?: readonly CanonicalScheduleCausalRow[]
  providerAvailableAtForMatch?: (match: MatchRecord, scoringDigest: string) => string | undefined
}

export type CanonicalMatchLedgerRow = {
  key: string
  utcDate: string
  scoringDigest: string
  artifactDigest: string
  scheduleReceiptIdentity: string
  contextReceiptIdentity: string
  provenanceReceiptIdentity: string
  providerAvailableAt?: string
  match: MatchRecord
}

export type CanonicalMatchLedger = {
  schemaVersion: typeof CANONICAL_MATCH_LEDGER_SCHEMA_VERSION
  compatibility: RankingCompatibility
  scheduleReceiptIdentity: string
  contextReceiptIdentity: string
  provenanceReceiptIdentity: string
  scheduleCausalRows: CanonicalScheduleCausalRow[]
  rows: CanonicalMatchLedgerRow[]
  digest: string
}

export type RankingChangeKind =
  | 'no-change'
  | 'metadata-only'
  | 'latest-append'
  | 'same-day-insertion'
  | 'historical-correction'
  | 'full-invalidation'

export type RankingChangeClassification = {
  kind: RankingChangeKind
  earliestChangedUtcDate?: string
  addedKeys: string[]
  removedKeys: string[]
  changedKeys: string[]
  reasons: string[]
  requiresWholeUtcDateReplay: boolean
  requiresFullReplay: boolean
}

export function stableDigest(value: unknown) {
  return fnv1a64(stableJson(value))
}

export function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) {
      throw new Error('Canonical ranking input cannot contain non-finite numbers')
    }
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (value instanceof Map) {
    return stableJson([...value.entries()].sort(([left], [right]) => compareCodeUnits(String(left), String(right))))
  }
  if (value instanceof Set) return stableJson([...value].sort())
  const record = value as Record<string, unknown>
  return `{${Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort(compareCodeUnits)
    .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
    .join(',')}}`
}

export function assertUtcDate(date: string) {
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(`${date}T00:00:00.000Z`) : undefined
  if (!parsed || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new Error(`Invalid UTC date ${date}`)
  }
}
