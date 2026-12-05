export function rotateSeeds<T>(seeds: readonly T[], seed: string): T[] {
  let state = 2166136261;
  for (const character of seed) state = Math.imul(state ^ character.charCodeAt(0), 16777619);
  const random = () => {
    state += 0x6d2b79f5;
    let value = Math.imul(state ^ (state >>> 15), state | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
  const result = [...seeds];
  for (let index = result.length - 1; index > 0; index -= 1) {
    const other = Math.floor(random() * (index + 1));
    [result[index], result[other]] = [result[other]!, result[index]!];
  }
  return result;
}

export interface SeedCandidates {
  seedRank: number;
  matchIds: readonly string[];
}

export interface MatchDiscovery {
  matchId: string;
  discoverySeedRank: number;
  discoveryInclusionCount: number;
}

export type SamplingRegime = "legacy_enriched" | "apex_full_ladder" | "legacy_mixed";

export function samplingRegimeForMatch(discoveredByEnriched: boolean, discoveredByApex: boolean): SamplingRegime {
  if (discoveredByEnriched && discoveredByApex) return "legacy_mixed";
  if (discoveredByEnriched) return "legacy_enriched";
  return "apex_full_ladder";
}

export function discoverMatches(seeds: readonly SeedCandidates[], perSeedCap: number): MatchDiscovery[] {
  if (!Number.isSafeInteger(perSeedCap) || perSeedCap < 0) throw new Error("Invalid per-seed candidate cap");
  const matches = new Map<string, MatchDiscovery>();
  for (const seed of seeds) {
    for (const matchId of [...new Set(seed.matchIds)].slice(0, perSeedCap)) {
      const existing = matches.get(matchId);
      if (existing) existing.discoveryInclusionCount += 1;
      else matches.set(matchId, { matchId, discoverySeedRank: seed.seedRank, discoveryInclusionCount: 1 });
    }
  }
  return [...matches.values()];
}
