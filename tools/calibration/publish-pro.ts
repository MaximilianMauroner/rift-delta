/** Build a local public data directory from the Python projection and the same retained OE files. */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { importRankingSourceData } from '../../scripts/rankings/source-input.ts'
import { createStaticRankingData } from '../../src/domains/rankings/build.ts'
import { createPublicArtifactWritePlan } from '../../src/domains/rankings/artifact-write.ts'
import { canonicalTeamNameFor } from '../../src/domains/rankings/evidence.ts'

const [projection, destination, ...oracleCsvPaths] = process.argv.slice(2)
if (!projection || !destination || !oracleCsvPaths.length) {
  throw new Error('Usage: publish-pro.ts <pro.json> <new directory> <retained OE.csv> [...]')
}
const pro: NonNullable<Parameters<typeof createStaticRankingData>[0]['pro']> = JSON.parse(await readFile(projection, 'utf8'))
const source = await importRankingSourceData({ oracleCsvPaths })
for (const [name, posterior] of Object.entries(pro.teams)) {
  const canonical = canonicalTeamNameFor(name)
  if (name !== canonical && !Object.hasOwn(pro.teams, canonical)) pro.teams[canonical] = posterior
}
const data = createStaticRankingData({
  matches: source.matches, teams: source.teams, rosters: {}, source: source.source,
  dataMode: source.dataMode, externalSources: source.externalSources, compactPlayerDirectory: true, pro,
})
const plan = createPublicArtifactWritePlan(data)
for (const entry of plan.writes) entry.validate(entry.value)
await mkdir(destination)
for (const entry of plan.writes) {
  const path = join(destination, entry.relativePath)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, entry.contents, { flag: 'wx' })
}
