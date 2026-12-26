/** A count with its noun: "1 game", "1,204 games". */
export function counted(n: number, one: string, many = one + 's') {
  return n.toLocaleString('en') + ' ' + (n === 1 ? one : many)
}
