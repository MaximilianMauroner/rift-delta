export function periodLabel(value: string) {
  return value === '7d' ? 'Last 7 days' : value === '30d' ? 'Last 30 days' : 'Patch ' + value
}

const date = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })
export function shortDate(value: string) {
  return date.format(new Date(value))
}

export function gameDates(first: string, last: string) {
  return date.formatRange(new Date(first), new Date(last))
}
