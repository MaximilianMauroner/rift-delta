// From 2025 Riot names patches by year (25.S1.3, 25.8, 26.17) while the game
// version and Data Dragon keep counting (15.3, 15.8, 16.17), so the two majors
// differ by 10. Leaguepedia reports year names and Oracle's Elixir reports
// game versions, so the same patch arrives as 26.13 and 16.13.
const YEAR_NAMED_FROM_VERSION = 15
const YEAR_NAME_OFFSET = 10

function parsePatch(patch: string) {
  const parsed = /^(\d+)\.(S\d+\.)?(\d+)(.*)$/.exec(patch.trim())
  return parsed ? { major: Number(parsed[1]), season: parsed[2] ?? '', minor: parsed[3], rest: parsed[4] } : undefined
}

/** The patch as Riot names it, so both sources show one scheme: 16.13 and 26.13 both read 26.13. */
export function patchLabel(patch: string) {
  const parsed = parsePatch(patch)
  if (!parsed || parsed.major < YEAR_NAMED_FROM_VERSION || parsed.major >= YEAR_NAMED_FROM_VERSION + YEAR_NAME_OFFSET) return patch.trim()
  return `${parsed.major + YEAR_NAME_OFFSET}.${parsed.season}${parsed.minor}${parsed.rest}`
}

/** The game version of a patch, such as 16.17 for 26.17, or undefined when the text names no patch. */
export function gameVersion(patch: string) {
  const parsed = parsePatch(patch)
  if (!parsed || Number(parsed.minor) < 1) return undefined
  const major = parsed.major >= YEAR_NAMED_FROM_VERSION + YEAR_NAME_OFFSET ? parsed.major - YEAR_NAME_OFFSET : parsed.major
  return { major, minor: Number(parsed.minor) }
}
