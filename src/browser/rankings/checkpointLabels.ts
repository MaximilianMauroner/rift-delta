import type { SnapshotCheckpointOption } from '../../domains/rankings/types'

const tournaments = new Map([
  ['split-1', 'First Stand'],
  ['split-2', 'MSI'],
  ['split-3', 'Worlds'],
])

export function checkpointLabelFromId(id: string) {
  return tournaments.get(id) ?? id
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

export function checkpointName(checkpoint: SnapshotCheckpointOption) {
  const name = tournaments.get(checkpoint.id) ?? checkpoint.label
  return checkpoint.boundaryEvent === 'Latest rated match' ? `Road to ${name}` : name
}

export function nextCheckpoint(checkpoints: SnapshotCheckpointOption[]) {
  const ids = [...tournaments.keys()]
  const latest = checkpoints.at(-1)
  if (!latest || !tournaments.has(latest.id)) return
  const id = ids[ids.indexOf(latest.id) + 1]
  if (id && !checkpoints.some(entry => entry.id === id)) return { id, label: tournaments.get(id)! }
}
