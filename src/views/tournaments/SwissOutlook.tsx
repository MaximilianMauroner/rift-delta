import { useEffect, useState } from 'react'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { worldsSamplingInterval } from '../../domains/tournaments/simulation'
import { MatchImportance } from './CompetitionEvidence'
import { CONDITIONAL_TRIALS, type Outlook, type OutlookRequest } from './swissOutlookModel'

function percent(value: number) { return (100 * value).toFixed(1) + '%' }

export function SwissOutlook({ swiss, forecast }: OutlookRequest) {
  const [output, setOutput] = useState<Outlook | { error: string }>()
  const [active, setActive] = useState(true)
  const { basis, seriesSource } = forecast
  useEffect(() => {
    if (!active) return
    const worker = new Worker(new URL('./swissOutlookWorker.ts', import.meta.url), { type: 'module' })
    worker.onmessage = (event: MessageEvent<Outlook | { error: string }>) => { setOutput(event.data); worker.terminate() }
    worker.onerror = () => { setOutput({ error: 'Swiss simulation failed.' }); worker.terminate() }
    worker.postMessage({ swiss, forecast: { basis, seriesSource } })
    return () => { worker.onmessage = null; worker.onerror = null; worker.terminate() }
  }, [active, swiss, basis, seriesSource])
  const result = output && 'result' in output ? output.result : null
  const teams = result?.teams.toSorted((a, b) => b.advanceCount - a.advanceCount) ?? []
  return <section className="grid min-w-0 gap-2 text-sm" aria-label="Swiss advancement and leverage">
    {swiss.rounds.length < 5 && <p className="text-xs text-muted"><Badge variant="preview">uniform-legal-v1</Badge> Each legal draw has equal probability through round 5. Riot’s actual draw weights are unknown.</p>}
    {!output ? <div className="flex flex-wrap items-center gap-2">
      <span role="status">{active ? 'Simulating advancement…' : 'Swiss estimates cancelled.'}</span>
      <Button variant="outline" size="sm" onClick={() => setActive(!active)}>{active ? 'Cancel estimates' : 'Resume estimates'}</Button>
    </div> : 'error' in output ? <p role="status">{output.error}</p> : result && <>
      {result.modelledDraws > 0 && <>
        <h4 className="font-semibold">Chance to reach quarterfinals</h4>
        <p className="text-xs text-muted">{result.trials.toLocaleString()} trials · 95% sampling intervals · {result.provenance.modelVersion} through {result.provenance.ratingDataAsOf.slice(0, 10)} · {result.provenance.dataMode}</p>
        <ul className="divide-y divide-line">{teams.map(team => {
          const interval = worldsSamplingInterval(team.advanceCount, result.trials)
          return <li key={team.id} className="flex flex-wrap justify-between gap-1 py-1 tabular-nums">
            <b>{team.label}</b><span>{team.fixed ?? <>{percent(team.advanceCount / result.trials)} <small>({interval.map(percent).join('–')})</small></>}</span>
          </li>
        })}</ul>
      </>}
      {output.fixtures.length > 0 ? <>
        <h4 className="font-semibold">Match importance leverage</h4>
        <MatchImportance fixtures={output.fixtures} teams={teams.filter(team => !team.fixed).map(team => team.id)} name={id => teams.find(team => team.id === id)?.label ?? id} />
        <p className="text-xs text-muted">Each result is fixed in turn for {CONDITIONAL_TRIALS.toLocaleString()} trials through round 5. Small differences can reflect sampling noise.</p>
      </> : <p>Awaiting the next draw to compare match importance.</p>}
    </>}
  </section>
}
