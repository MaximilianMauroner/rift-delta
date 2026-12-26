import { SectionSummary, TextSummary, TextToggle } from '../../components/ui/text-toggle'
import { shortDate } from '../../components/periodFormat'
import { regionLabel } from '../../domains/champions/personal'
import { formatDate } from '../../shared/display'
import { plainError } from '../../shared/errors'
import { ChampionAvatar } from '../champions/ChampionAvatar'
import { AlertTriangle, Info } from 'lucide-react'
import { useLayoutEffect, useRef, useState } from 'react'
import { Button } from '../../components/ui/button'
import { Badge } from '../../components/ui/badge'
import { LoadingState } from '../../components/ui/loading'
import { Panel, PanelBody } from '../../components/ui/panel'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/table'
import type { PersonalHistory } from '../../domains/champions/personal'
import type {
  CandidateAddition,
  CommonOpponent,
  MatchupEstimate,
  PersonalChampionResult,
  PoolGap,
  PoolReport,
  PopulationChampionEvidence,
  RolePoolReport,
} from '../../domains/champions/pool'
import {
  championCatalogEntry,
  ROLE_LABELS,
  type PublishedChampionsIndex,
  type PublishedRoleSummary,
  type PublishedTierRow,
} from '../../domains/champions/published'
import type { Role } from '../../domains/champions/types'
import { BlindPickCell, WhiskerTrack, WinRateWhisker } from '../champions/ChampionVisuals'
import { formatInt, formatInterval, formatPct, formatShare, formatPp, formatSignedPp, formatSignedPpInterval } from '../champions/format'
import { counted } from './count'
import type { ChampionPool } from './storage'
import { usePoolReport } from './usePoolLookup'

/** `history` holds the games of the chosen period and queue; its counts of listed and excluded games, and `loaded`, are for the whole load. */
export function PoolReportView({ history, index, pool, loaded, now }: { history: PersonalHistory; index: PublishedChampionsIndex; pool: ChampionPool; loaded: number; now: number }) {
  const [statedGaps, setStatedGaps] = useState<Array<{ role: Role; championId: number }>>([])
  const { report, loadingEvidence, failure, retry } = usePoolReport(history, index, statedGaps)
  const evidence = useRef<HTMLDivElement>(null)
  const toggleStated = (role: Role, championId: number) => setStatedGaps((current) =>
    current.some((gap) => gap.role === role && gap.championId === championId)
      ? current.filter((gap) => !(gap.role === role && gap.championId === championId))
      : [...current, { role, championId }])
  if (!report) return null
  const champion = (id: number) => championCatalogEntry(index.champions, id)
  const patch = index.meta.scope.patch
  const flex = history.matches.filter(match => match.queueId === 440).length
  const queue = history.queue ?? 'Solo'
  const excluded = Object.values(history.excluded).reduce((sum, n) => sum + n, 0)

  return (
    <>
      <details className="pool-account" open={!report.personal.distinctGames}>
        <TextSummary>
          {queue !== 'Flex' && <>{history.matches.length - flex} Solo · </>}
          {queue !== 'Solo' && <>{flex} Flex · </>}
          {report.personal.distinctGames > 0 && <>{formatPct(report.personal.winRate)} win rate · </>}Details
        </TextSummary>
        <p className="pool-footnote">Whole load · Requested up to {history.requestedGames} ranked games · {formatInt(history.listedGames)} listed, {formatInt(excluded)} excluded{excluded > 0 && <> ({exclusionText(history.excluded)})</>} · Loaded {formatDateTime(report.fetchedAt)}</p>
        <PanelBody className="pool-summary">
          {report.personal.distinctGames === 0 ? (
            <p className="text-sm text-muted">No eligible ranked games on {regionLabel(report.account.platform)} for this account in the requested range.</p>
          ) : (
            <dl className="pool-stats ch-num">
              <Stat label="Games" value={formatInt(report.personal.distinctGames)} note={`of ${formatInt(loaded)} loaded`} />
              <Stat label="Win rate" value={formatPct(report.personal.winRate)} note={`95% CI ${formatInterval(report.personal.wilson95)}`} />
              <Stat label="Played" value={report.personal.firstPlayedAt ? formatDate(report.personal.firstPlayedAt) : '—'} note={report.personal.lastPlayedAt ? `to ${formatDate(report.personal.lastPlayedAt)}` : undefined} />
              <Stat label="Patches" value={report.personal.patches.join(', ') || '—'} note={report.personal.unknownRoleGames ? `${counted(report.personal.unknownRoleGames, 'game')} without a role` : undefined} />
            </dl>
          )}
          {report.roles.map(({ role, personal }) => (
            <p className="pool-footnote" key={role}>
              {ROLE_LABELS[role]} · {counted(personal.distinctGames, 'game')} · {formatPct(personal.winRate)} · 95% CI {formatInterval(personal.wilson95)}
            </p>
          ))}
        </PanelBody>
      </details>

      <nav className="pool-jumps" aria-label="Personal results">
        <a href="#played">Champions played</a>
        <a href="#recent">Recent matches</a>
      </nav>
      <div className="pool-history-columns">
        <section id="played" aria-label="Champions played">
          {report.roles.map(role => (
            <div className="pool-block" key={role.role}>
              <div className="pool-role-heading">
                <h2>{ROLE_LABELS[role.role]} champions</h2>
                <span>{role.personal.wins}W · {role.personal.distinctGames - role.personal.wins}L</span>
              </div>
              <Table className="pool-table pool-personal">
                <TableHeader>
                  <TableRow>
                    <TableHead>Champion</TableHead>
                    <TableHead>Your win rate</TableHead>
                    <TableHead className="text-right">Games</TableHead>
                    <TableHead className="text-right">Last played</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {role.personal.champions.map((result) => (
                    <PersonalRow key={result.championId} result={result} inPool={pool.some(pick => pick.championId === result.championId)} champion={champion} patch={patch} now={now} />
                  ))}
                </TableBody>
              </Table>
            </div>
          ))}
          {!report.roles.length && <p>No roles recorded for these matches.</p>}
        </section>
        <RecentMatches history={history} champion={champion} patch={patch} />
      </div>
      {queue !== 'Solo' && <p className="pool-footnote">Population reference · Solo only</p>}
      {/* It stays while its content changes, so Retry can hand focus to it. */}
      <div ref={evidence} tabIndex={-1} role="group" aria-label="Matchup evidence" className="empty:absolute">
        {failure ? <div className="pool-callout" data-tone="warning" role="alert"><AlertTriangle size={15} aria-hidden="true" />Matchup evidence did not load. {plainError(failure)}
          <Button variant="outline" size="sm" onClick={event => {
            if (document.activeElement === event.currentTarget) evidence.current?.focus({ preventScroll: true })
            retry()
          }}>Retry</Button></div> : null}
        {loadingEvidence && report.roles.every((role) => role.evidence === null) ? <LoadingState presentation="page" layout="board" label="Loading population evidence" /> : null}
      </div>

      {report.roles.map((role) => (
        <RoleSection key={role.role} role={role} report={report} laneSpread={index.roles.find((summary) => summary.role === role.role)?.laneSpread ?? null} champion={champion} patch={patch} loadingEvidence={loadingEvidence} failed={failure !== null} onToggleStated={(championId) => toggleStated(role.role, championId)} />
      ))}
      <section className="pool-population" aria-label="Population">
        <div className="pool-population-head">
          <Badge>Population estimates</Badge>
          <strong>{regionLabel(report.population.label)}</strong>
          <span>{counted(report.population.games, 'game')} · matchup cells need ≥{counted(report.population.minCellGames, 'game')}</span>
        </div>
        {report.population.notes.length > 0 && (
          <details className="pool-callout" data-tone="warning">
            <SectionSummary><AlertTriangle size={15} aria-hidden="true" /> Sample limits</SectionSummary>
            {report.population.notes.map(note => <p key={note}>{regionLabel(note)}</p>)}
          </details>
        )}
      </section>
    </>
  )
}

type ChampionLookup = (id: number) => ReturnType<typeof championCatalogEntry>

function RecentMatches({ history, champion, patch }: { history: PersonalHistory; champion: ChampionLookup; patch: string }) {
  const [limit, setLimit] = useState(8)
  const heading = useRef<HTMLHeadingElement>(null)
  // The last "Show more" leaves with the rows it added, so focus moves to the heading.
  useLayoutEffect(() => {
    if (limit > 8 && document.activeElement === document.body) heading.current?.focus({ preventScroll: true })
  }, [limit])
  return <section id="recent" aria-labelledby="recent-title">
    <div className="pool-role-heading">
      <h2 id="recent-title" ref={heading} tabIndex={-1}>Recent matches</h2>
      <span>{counted(history.matches.length, 'game')}</span>
    </div>
    <ul className="pool-matches">
      {history.matches.slice(0, limit).map(match => {
        const self = match.participants[match.selfIndex]
        const entry = champion(self.championId)
        return <li key={match.matchId}>
          <ChampionAvatar champion={entry} patch={patch} />
          <span><b>{entry.name}</b><small>{self.role ? ROLE_LABELS[self.role] + ' · ' : ''}{match.queueId === 440 ? 'Flex' : 'Solo'}</small></span>
          <strong data-win={self.won}>{self.won ? 'Win' : 'Loss'}</strong>
          <span><time dateTime={match.startedAt}>{shortDate(match.startedAt)}</time><small>Patch {match.patch}</small></span>
        </li>
      })}
    </ul>
    {history.matches.length > limit && <TextToggle onClick={() => setLimit(n => n + 10)}>Show more matches</TextToggle>}
  </section>
}

function RoleSection({ role, report, laneSpread, champion, patch, loadingEvidence, failed, onToggleStated }: {
  role: RolePoolReport
  report: PoolReport
  laneSpread: PublishedRoleSummary['laneSpread']
  champion: ChampionLookup
  patch: string
  loadingEvidence: boolean
  failed: boolean
  onToggleStated: (championId: number) => void
}) {
  const stated = new Set(role.gaps.filter((gap) => gap.stated).map((gap) => gap.opponentChampionId))
  const label = ROLE_LABELS[role.role]
  const poolIds = new Set(role.pool.map((entry) => entry.championId))
  return (
    <Panel>
      <PanelBody className="pool-role">
        <h2 className="pool-evidence-title">{label} · Solo queue comparison</h2>
        {role.evidence === null ? (
          loadingEvidence ? <p className="pool-footnote">Loading matchup evidence…</p> : null
        ) : (
          <>
            <div className="pool-block">
              <div className="pool-role-heading">
                <h3>How the picks match up</h3>
                <span>Population · vs baseline (pp)</span>
              </div>
              <div className="pool-opponents" data-wrap={poolIds.size > 3} style={{ '--picks': Math.min(3, poolIds.size) } as React.CSSProperties}>
                <div className="pool-columns pool-head">
                  <span>Against</span>
                  {role.pool.map(({ championId }) => (
                    <span key={championId}>
                      <ChampionAvatar champion={champion(championId)} patch={patch} size="sm" />
                      {champion(championId).name}
                    </span>
                  ))}
                </div>
                {role.commonOpponents.map(opponent => (
                  <OpponentRow key={opponent.championId} opponent={opponent} picks={role.pool} champion={champion} patch={patch}
                    minCellGames={report.population.minCellGames} stated={stated.has(opponent.championId)}
                    onToggleStated={() => onToggleStated(opponent.championId)} />
                ))}
              </div>
            </div>
            <div className="pool-block">
              <h3 className="pool-block-title"><Badge>Population</Badge>Candidates for the gaps</h3>
              {role.gaps.length === 0 ? (
                <p className="text-sm text-muted">{noGapText(role, label.toLowerCase())}</p>
              ) : (
                <>
                  <div className="pool-gaps">
                    {role.gaps.map((gap) => <GapCard key={gap.opponentChampionId} gap={gap} failed={failed} champion={champion} patch={patch} separable={laneSpread?.separatesChampions ?? false} />)}
                  </div>
                </>
              )}
            </div>
          </>
        )}
        <div className="pool-block">
          <h3 className="pool-block-title"><Badge>Population</Badge>Your pool in {regionLabel(report.population.label)}</h3>
          <Table className="pool-table">
            <TableHeader>
              <TableRow>
                <TableHead>Champion</TableHead>
                <TableHead>Population win rate</TableHead>
                <TableHead className="text-right">Games · pick</TableHead>
                <TableHead className="text-right">Blind-pick risk</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {role.pool.map((entry) => (
                <PopulationRow key={entry.championId} championId={entry.championId} population={entry.population} laneSpread={laneSpread} champion={champion} patch={patch} />
              ))}
            </TableBody>
          </Table>
        </div>
      </PanelBody>
    </Panel>
  )
}

function PersonalRow({ result, inPool, champion, patch, now }: {
  result: PersonalChampionResult
  inPool: boolean
  champion: ChampionLookup
  patch: string
  now: number
}) {
  const entry = champion(result.championId)
  return (
    <TableRow>
      <TableCell>
        <span className="pool-champ">
          <ChampionAvatar champion={entry} patch={patch} size="sm" />
          <span className="ch-champ-name">{entry.name}</span>
          {inPool ? <Badge>Pool</Badge> : null}
        </span>
      </TableCell>
      <TableCell>
        <div className="ch-wr-cell ch-num">
          <div className="ch-wr-numbers">
            <span className="ch-wr-point" data-tone="neutral">{formatPct(result.winRate)}</span>
            <span className="ch-wr-ci" title="Wilson 95% confidence interval">95% CI {formatInterval(result.wilson95)}</span>
          </div>
          <WhiskerTrack fullScale winRate={result.winRate} wilson95={result.wilson95} insufficient />
        </div>
      </TableCell>
      <TableCell className="ch-num-cell font-semibold text-text">
        {formatInt(result.distinctGames)}<span className="pool-mobile-label" aria-hidden="true"> {result.distinctGames === 1 ? 'game' : 'games'}</span>
      </TableCell>
      <TableCell className="ch-num-cell text-muted" title={formatDateTime(result.lastPlayedAt)}>{formatAgo(result.lastPlayedAt, now)}</TableCell>
    </TableRow>
  )
}

function PopulationRow({ championId, population, laneSpread, champion, patch }: {
  championId: number
  population: PopulationChampionEvidence
  laneSpread: PublishedRoleSummary['laneSpread']
  champion: ChampionLookup
  patch: string
}) {
  const entry = champion(championId)
  return (
    <TableRow>
      <TableCell>
        <span className="pool-champ"><ChampionAvatar champion={entry} patch={patch} size="sm" /><span className="ch-champ-name">{entry.name}</span></span>
      </TableCell>
      {population.status === 'unobserved' ? (
        <TableCell colSpan={3} className="text-muted">Unknown: no population games in this role</TableCell>
      ) : (
        <>
          <TableCell><WinRateWhisker fullScale winRate={population.row.winRate} wilson95={population.row.wilson95} insufficient={population.status === 'insufficient'} plain={!population.row.versusHalf?.verdict} /></TableCell>
          <TableCell className="ch-num-cell">
            <span className="font-semibold text-text">{formatInt(population.row.distinctGames)}<span className="pool-mobile-label" aria-hidden="true"> {population.row.distinctGames === 1 ? 'game' : 'games'}</span></span>
            <span className="ch-subline">{formatShare(population.row.pickShare)} pick</span>
          </TableCell>
          <TableCell className="ch-num-cell pool-risk">
            <span className="pool-mobile-label" aria-hidden="true">Blind-pick risk</span>
            <BlindPickCell row={population.row} laneSpread={laneSpread} />
          </TableCell>
        </>
      )}
    </TableRow>
  )
}

function matchupPoints(value: number) {
  return Math.abs(value) < .0005 ? '0.0 pp' : formatSignedPp(value)
}

function OpponentRow({ opponent, picks, champion, patch, minCellGames, stated, onToggleStated }: {
  opponent: CommonOpponent
  picks: RolePoolReport['pool']
  champion: ChampionLookup
  patch: string
  minCellGames: number
  stated: boolean
  onToggleStated: () => void
}) {
  const [selected, setSelected] = useState<number>()
  const entry = champion(opponent.championId)
  const cells = new Map(opponent.cells.map(cell => [cell.poolChampionId, cell]))
  const active = selected === undefined ? undefined : cells.get(selected)
  return (
    <div className="pool-opponent" data-status={opponent.status} data-opponent={entry.id}>
      <div className="pool-columns">
        <span className="pool-against">
          <ChampionAvatar champion={entry} patch={patch} size="sm" />
          <span>{entry.name}<small>{formatShare(opponent.pickShare)} pick</small></span>
        </span>
        {picks.map(({ championId }) => {
          const cell = cells.get(championId)
          const value = cell?.supported ? matchupPoints(cell.shrunkAssociation) : cell ? 'Thin' : 'Unknown'
          const name = champion(championId).name
          return (
            <button type="button" className="pool-cell" key={championId} data-pick={championId}
              aria-label={`${name} vs ${entry.name} · ${value}`} aria-expanded={selected === championId}
              onClick={() => setSelected(selected === championId ? undefined : championId)}>
              {picks.length > 3 && <small>{name}</small>}
              {cell?.supported ? <EstimateValue estimate={cell} /> : <small>{value}</small>}
            </button>
          )
        })}
        <div className="pool-opponent-actions">
          <span className="pool-status" data-status={opponent.status}>{STATUS_LABEL[opponent.status]}</span>
          <Button type="button" variant={stated ? 'default' : 'outline'} size="sm" aria-pressed={stated} onClick={onToggleStated}>
            {stated ? 'Listed below' : 'Find answers'}
          </Button>
        </div>
      </div>
      {selected !== undefined && (
        <div className="pool-evidence" role="status">
          <strong>{champion(selected).name} vs {entry.name}</strong>
          {active?.supported ? <>
            <span>{matchupPoints(active.shrunkAssociation)} · 95% {formatSignedPpInterval(active.shrunk95)}</span>
            <span>{counted(active.distinctGames, 'game')} · {formatPct(active.winRate)} wins</span>
          </> : <span>{active ? `${counted(active.distinctGames, 'game')} · ${minCellGames} needed` : 'No matchup data'}</span>}
        </div>
      )}
    </div>
  )
}

function GapCard({ gap, failed, champion, patch, separable }: { gap: PoolGap; failed: boolean; champion: ChampionLookup; patch: string; separable: boolean }) {
  const entry = champion(gap.opponentChampionId)
  return (
    <div className="pool-gap">
      <div className="pool-gap-head">
        <span className="pool-champ"><ChampionAvatar champion={entry} patch={patch} size="sm" /><span className="ch-champ-name">vs {entry.name}</span></span>
        <span className="pool-status" data-status={gap.stated ? 'stated' : gap.status}>{gap.stated ? 'Your choice' : STATUS_LABEL[gap.status]}</span>
      </div>
      {!gap.candidatesLoaded ? <p className="pool-footnote">{failed ? 'Not loaded. Use Retry above.' : 'Loading…'}</p>
        : gap.candidates.length === 0 ? <p className="pool-footnote"><Info size={13} aria-hidden="true" /> No champion outside your pool has a positive shrunken result against {entry.name} with enough population games.</p>
        : (
          <ol className="pool-candidates">
            {gap.candidates.map((candidate) => <CandidateRow key={candidate.championId} candidate={candidate} opponent={entry.name} champion={champion} patch={patch} separable={separable} />)}
          </ol>
        )}
    </div>
  )
}

function CandidateRow({ candidate, opponent, champion, patch, separable }: { candidate: CandidateAddition; opponent: string; champion: ChampionLookup; patch: string; separable: boolean }) {
  const entry = champion(candidate.championId)
  const row = candidate.population.status === 'unobserved' ? null : candidate.population.row
  return (
    <li className="pool-candidate">
      <span className="pool-champ"><ChampionAvatar champion={entry} patch={patch} size="sm" /><span className="ch-champ-name">{entry.name}</span></span>
      <span className="ch-num" title={estimateTitle(candidate)}>
        <span className="text-text">vs {opponent}: <EstimateValue estimate={candidate} /></span>
        <span className="ch-subline">95% {formatSignedPpInterval(candidate.shrunk95)} · {counted(candidate.distinctGames, 'game')} · {EVIDENCE_LABEL[candidate.evidence]}</span>
      </span>
      <span className="ch-num">
        <span className="text-text">Overall {row ? formatPct(row.winRate) : '—'}</span>
        <span className="ch-subline">{row ? `${counted(row.distinctGames, 'game')} · ${blindPickText(row, separable)}` : 'no population row'}</span>
      </span>
    </li>
  )
}

const STATUS_LABEL = { covered: 'Covered', unclear: 'Unclear', behind: 'Pool behind', thin: 'Thin evidence', unknown: 'Unknown' } as const

/** The empty gap list, worded from the opponent statuses so it never claims more than they show. */
function noGapText(role: RolePoolReport, label: string): string {
  if (!role.commonOpponents.length) return `No ${label} opponent outside your pool has enough games to compare.`
  const covered = role.commonOpponents.filter((opponent) => opponent.status === 'covered').length
  const unclear = role.commonOpponents.length - covered
  if (unclear === 0) return `All common ${label} opponents covered.`
  return `${covered} covered · ${unclear} uncertain`
}

const EVIDENCE_LABEL = { above: 'clearly ahead', below: 'clearly behind', unclear: 'interval spans zero' } as const

/** Shrunken association against the odds baseline, toned only when its interval excludes zero. */
function EstimateValue({ estimate }: { estimate: MatchupEstimate }) {
  const tone = estimate.evidence === 'above' ? 'up' : estimate.evidence === 'below' ? 'down' : 'neutral'
  return <span className="pool-estimate" data-tone={tone}>{matchupPoints(estimate.shrunkAssociation)}</span>
}

function estimateTitle(estimate: MatchupEstimate): string {
  return `Shrunken ${formatSignedPp(estimate.shrunkAssociation)} vs baseline (95% ${formatSignedPpInterval(estimate.shrunk95)}); win rate ${formatPct(estimate.winRate)} (95% CI ${formatInterval(estimate.wilson95)})`
}

function Stat({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="pool-stat">
      <dt>{label}</dt>
      <dd>{value}</dd>
      {note ? <dd className="ch-subline">{note}</dd> : null}
    </div>
  )
}

function blindPickText(row: PublishedTierRow, separable: boolean): string {
  const bp = row.blindPick
  if (bp.status !== 'estimated' || bp.spread === null) return 'blind-pick risk unresolved'
  return `blind-pick spread ${formatPp(bp.spread)}${separable ? '' : ', not yet separable'}`
}

function exclusionText(excluded: PersonalHistory['excluded']): string {
  const parts: Array<[number, string, string?]> = [
    [excluded.remakeOrShort, 'remake or game under 5 minutes', 'remakes or games under 5 minutes'],
    [excluded.earlySurrender, 'early surrender'],
    [excluded.otherPlatform, 'game on another platform', 'games on other platforms'],
    [excluded.otherQueue, 'game in another queue', 'games in other queues'],
    [excluded.malformed, 'unreadable game'],
  ]
  return parts.filter(([n]) => n > 0).map(part => counted(...part)).join(', ')
}

const DATE_TIME = new Intl.DateTimeFormat('en-US', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })

function formatDateTime(iso: string): string {
  return DATE_TIME.format(Date.parse(iso))
}

/** Calendar days in the reader's time zone, so a game late last evening was yesterday. */
function formatAgo(iso: string, now: number): string {
  const day = (time: number) => new Date(time).setHours(0, 0, 0, 0)
  const days = Math.round((day(now) - day(Date.parse(iso))) / 86_400_000)
  if (days <= 0) return 'today'
  if (days === 1) return 'yesterday'
  if (days < 60) return `${days} days ago`
  return formatDate(iso)
}
