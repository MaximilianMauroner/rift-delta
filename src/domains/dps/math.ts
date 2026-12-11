// Riot champion growth curve, used for stats stored as "per level".
export function growthAtLevel(perLevel: number, level: number): number {
  const levels = Math.max(0, Math.min(17, level - 1));
  return perLevel * levels * (0.7025 + 0.0175 * levels);
}