import { z } from 'zod'
import { useMemo } from 'react'
import { useRankingManifest } from '../../browser/rankings/usePublicArtifacts'
import { Panel, PanelBody, PanelHeader } from '../../components/ui/panel'
import type { TeamStyleRow } from '../../domains/style/profile'

const threatFile = z.object({
  sourceSha256: z.string(), modelVersion: z.string().min(1),
  rows: z.array(z.object({
    scope: z.string(), teamId: z.string(), style: z.string().min(1),
    games: z.number().int().positive(), wins: z.number().int().nonnegative(),
    expectedWins: z.number().nonnegative(),
    heldOut: z.object({ games: z.number().int().positive(), baselineLogLoss: z.number().nonnegative(), styleLogLoss: z.number().nonnegative() }).nullable(),
  }).refine(row => row.wins <= row.games && row.expectedWins <= row.games)),
})

export function StyleThreats({ team, scope, source }: { team: TeamStyleRow; scope: string; source: string }) {
  const state = useRankingManifest()
  const manifest = state.status === 'ready' ? state.data : null
  const evidence = useMemo(() => manifest && 'styleMatchups' in manifest
    ? threatFile.safeParse(manifest.styleMatchups).data : undefined, [manifest])
  const data = evidence?.sourceSha256 === source ? evidence : null
  const rows = data?.rows.filter(row => row.teamId === team.id && row.scope === scope && row.games <= team.games)
    .map(row => ({ ...row, gap: (row.wins - row.expectedWins) / row.games }))
    .sort((a, b) => a.gap - b.gap)
  return <Panel aria-label="Style matchup threats">
    <PanelHeader title="Style matchup threats" description={`${team.name} against opposing styles, compared with expectations for team strength, side and patch.`} />
    <PanelBody className="text-sm">
      {state.status === 'loading' ? <p role="status">Loading matchup evidence…</p>
        : state.status === 'error' ? <p>The publication with matchup evidence could not be read.</p>
        : !rows?.length ? <p className="text-muted">No adjusted matchups or predictive tests for this team and period.</p>
        : <>
          <ul className="divide-y divide-line">{rows.map(row => <li className="grid gap-1 py-2 tabular-nums" key={row.style}>
            <p><b>{row.style}</b> · {(100 * row.gap).toFixed(1)} pp vs expected · {row.wins} wins vs {row.expectedWins.toFixed(1)} expected · {row.games}/{team.games} games</p>
            <p className="text-xs text-muted">{row.heldOut
              ? `Predictive lift · log loss reduction ${(row.heldOut.baselineLogLoss - row.heldOut.styleLogLoss).toFixed(4)} over ${row.heldOut.games} later games. Positive values improve the forecast.`
              : 'No predictive test on later games.'}</p>
          </li>)}</ul>
          <p className="text-xs text-muted">{data?.modelVersion} · Small samples can exaggerate deficits. A deficit alone does not establish a repeatable weakness.</p>
        </>}
    </PanelBody>
  </Panel>
}
