/**
 * Browser network failures arrive as "Failed to fetch" and similar, which say
 * nothing a reader can act on. So do JSON parse errors, when a server answers
 * with an HTML page, failed artifact checks, HTTP status codes and file paths.
 * Other messages are already written for people.
 */
export function plainError(message: string) {
  // A failed schema check reports itself as a JSON list.
  if (/^\s*\[|not valid json|json input|json\.parse|json parse error|in json at|did not match the expected pattern|mismatch|invalid public artifact|invalid style profiles|does not match the active/i.test(message)) {
    return 'The data came back in a form this page cannot read. Retry in a moment.'
  }
  if (/\bhttp \d{3}|failed with \d{3}|\/(?:data|api)\//i.test(message)) return 'The server could not send this data. Retry in a moment.'
  return /failed to fetch|networkerror|load failed|network request failed/i.test(message)
    ? 'The data could not be reached. Check your connection, then retry.'
    : message
}
