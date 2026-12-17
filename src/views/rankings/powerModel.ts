/**
 * The published Pro model that sets Power. The P1 state-space model
 * (tools/ml/rift_ml/pro/state_space.py) updates a team's league, team and
 * player ratings game by game from each result and its gold and XP lead at 15
 * minutes, with no event multiplier. Older replays weighted events by tier.
 * Copy that explains how Power moves reads this, so it describes the model
 * that produced the numbers on screen.
 */
export const STATE_SPACE_POWER_VERSION = 'p1-state-space-v1'

export function isStateSpacePower(version: string | undefined) {
  return version === STATE_SPACE_POWER_VERSION
}
