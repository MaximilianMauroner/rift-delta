/**
 * A winner whose pre-match chance was below this share counts as an upset.
 * The match ledger and the team drawer both read it, so a result is called an
 * upset in one place exactly when it is called one in the other.
 */
export const UPSET_CHANCE = 0.35

/**
 * An upset winner's chance as a percent label that stays under the threshold:
 * 34.9% would round to 35%, which reads as not an upset, so near the line it
 * keeps one decimal, rounded down.
 */
export function upsetChanceLabel(chance: number) {
  const whole = Math.round(chance * 100)
  return whole < UPSET_CHANCE * 100 ? `${whole}%` : `${Math.floor(chance * 1000) / 10}%`
}
