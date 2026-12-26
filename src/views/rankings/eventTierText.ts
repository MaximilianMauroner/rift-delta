import { eventTierConfig } from '../../domains/rankings/policy'
import type { EventTier } from '../../domains/rankings/types'

/**
 * The data records these tiers for any match without a named stage, finals
 * included, so their published stage names would be a guess.
 */
const STAGELESS_TIERS: Partial<Record<EventTier, string>> = {
  'worlds-main': 'Worlds',
  'msi-play-in': 'MSI / First Stand',
  'regional-regular': 'Regional league',
}

export function eventTierText(tier: EventTier): { label: string; description: string } {
  const label = STAGELESS_TIERS[tier]
  return label ? { label, description: 'The data does not name the stage of this match.' } : eventTierConfig[tier]
}
