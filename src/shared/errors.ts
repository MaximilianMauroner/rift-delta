/**
 * Browser network failures arrive as "Failed to fetch" and similar, which say
 * nothing a reader can act on. So do JSON parse errors, when a server answers
 * with an HTML page, and bare HTTP status codes. Other messages are already written for people.
 */
export function plainError(message: string) {
  if (/not valid json|json input|json\.parse|json parse error|in json at|did not match the expected pattern/i.test(message)) {
    return 'The data came back in a form this page cannot read. Retry in a moment.'
  }
  if (/failed with (?:http )?\d{3}/i.test(message)) return 'The server could not send this data. Retry in a moment.'
  return /failed to fetch|networkerror|load failed|network request failed/i.test(message)
    ? 'The data could not be reached. Check your connection, then retry.'
    : message
}
