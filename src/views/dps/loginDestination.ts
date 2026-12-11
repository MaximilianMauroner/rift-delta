/** Where to go after login: a same-site path from `?next=`, else Champions. */
export function loginDestination(search: string): string {
  const next = new URLSearchParams(search).get('next') ?? ''
  return next.startsWith('/') && !next.startsWith('//') && !next.includes('\\') ? next : '/champions'
}
