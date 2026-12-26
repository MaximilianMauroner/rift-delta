import { TextSummary } from '../../components/ui/text-toggle'
import { useState } from 'react'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { Select } from '../../components/ui/select'
import { draftRequest, previewDraft, readDraftGrade, recordedDraft, type DraftGame } from './draft'

function probability(value: number) { return (100 * value).toFixed(1) + '%' }
/** Both sides from blue's printed chance, so the two add up to 100. */
function sideProbability(blue: number, red: number) { return red ? (100 - parseFloat(probability(blue))).toFixed(1) + '%' : probability(blue) }
function shift(pp: number) {
  const size = Math.abs(pp).toFixed(1)
  return (Number(size) === 0 ? '' : pp > 0 ? '+' : '−') + size + ' pp'
}

export function ProDraftGradePanel({ game, series }: { game: DraftGame; series: DraftGame[] }) {
  const [blue, setBlue] = useState('')
  const [fearless, setFearless] = useState(false)
  const [live, setLive] = useState<ReturnType<typeof readDraftGrade> | 'loading' | 'offline' | 'signin'>()
  const recorded = recordedDraft(game)
  const board = recorded ?? previewDraft(game, blue, series.filter(row => row.gameNumber < game.gameNumber), fearless)
  const grade = live && typeof live === 'object' ? live : recorded && readDraftGrade(recorded, game.draftGrade)
  const [first, second] = game.teamA.id === board?.blueTeamId ? [game.teamA, game.teamB] : [game.teamB, game.teamA]
  async function requestGrade() {
    if (!board) return
    setLive('loading')
    try {
      const response = await fetch('/api/pro/draft/grade', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(10000),
        body: JSON.stringify(draftRequest(game, board)),
      })
      if (response.status === 401) {
        setLive('signin')
        return
      }
      const result = response.ok && readDraftGrade(board, await response.json())
      setLive(result || 'offline')
    } catch { setLive('offline') }
  }
  return <details className="col-span-full mt-1 min-w-0 text-left text-xs whitespace-normal">
    <TextSummary>Draft &amp; forecast comparison · Game {game.gameNumber}</TextSummary>
    <div className="grid gap-2 border-l-2 border-dashed border-[var(--forecast)] py-2 pl-3 tabular-nums">
      {!recorded && game.picks && <>
        <p>Hypothetical draft. Assign blue side to replay each team’s picks in role order. Actual turns and bans are missing.</p>
        <label>Blue team <Select value={blue} disabled={live === 'loading'} onChange={event => { setBlue(event.target.value); setLive(undefined) }}>
          <option value="">Choose blue team</option>
          {[game.teamA, game.teamB].map(team => <option key={team.id} value={team.id}>{team.name}</option>)}
        </Select></label>
        {game.gameNumber > 1 && <label className="flex items-center gap-2"><input type="checkbox" checked={fearless} disabled={live === 'loading'} onChange={event => { setFearless(event.target.checked); setLive(undefined) }} /><span>Fearless · Exclude earlier picks by either team</span></label>}
      </>}
      {board && game.patch ? <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="outline" onClick={requestGrade} disabled={live === 'loading'} focusableWhenDisabled>Grade draft</Button>
        <span role="status">{live === 'loading' ? 'Grading…' : live === 'offline' ? 'Live grade unavailable. Check draft coverage or retry.' : live === 'signin' ? <>Live grading needs a signed-in session. <a className="underline" href="/login">Sign in</a></> : null}</span>
      </div> : (blue || !game.picks || !game.patch) && <p className="text-muted">Grading needs the patch, complete picks and a legal draft under the chosen restrictions.</p>}
      {grade && board && <>
        <p><Badge variant="preview">{live === grade ? 'Live estimate' : 'Published estimate'}</Badge> {grade.modelVersion ?? grade.confidenceTier ?? 'Model version unavailable'} · Same lineup assumptions before and after draft.
          {board.blueRating === undefined && board.redRating === undefined && ' No team ratings supplied. Baseline assumes equal strength.'}</p>
        <p>Pre-draft → post-draft win probability</p>
        {[first, second].map((team, i) => {
          const before = i ? 1 - grade.preDraftWinProbability : grade.preDraftWinProbability
          const after = i ? 1 - grade.postDraftWinProbability : grade.postDraftWinProbability
          return <p key={team.id}>{team.name} · {sideProbability(grade.preDraftWinProbability, i)} → {sideProbability(grade.postDraftWinProbability, i)} ({shift(100 * (after - before))})</p>
        })}
        <p className="text-muted">The forecast shift cannot prove a draft decision caused the outcome.</p>
        <h4 className="font-semibold">Turn-by-turn draft grades</h4>
        <p>Fearless exclusions · {board.fearlessRestricted.join(', ') || 'None'}</p>
        <ol className="divide-y divide-line">{grade.draftGrades.map((turn, index) => <li className="py-1" key={index}>
          {index + 1}. {turn.side === 'blue' ? first.name : second.name} {turn.action} {turn.champion} · <b>{turn.grade}</b> · {shift(turn.side === 'blue' ? turn.deltaPp : -turn.deltaPp)}
          <span className="block text-muted">{turn.alternative ? 'Legal alternative · ' + turn.alternative : 'No other legal option graded.'}</span>
        </li>)}</ol>
        <p className="text-muted">Changes show the acting team’s win probability shift at each turn.</p>
      </>}
    </div>
  </details>
}
