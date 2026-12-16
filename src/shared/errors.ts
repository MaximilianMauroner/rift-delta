/**
 * Browser network failures arrive as "Failed to fetch" and similar, which say
 * nothing a reader can act on. Other messages are already written for people.
 */
export function plainError(message: string) {
  return /failed to fetch|networkerror|load failed|network request failed/i.test(message)
    ? 'The data could not be reached. Check your connection, then retry.'
    : message
}
