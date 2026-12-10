import { AlertTriangle, Info } from 'lucide-react'
import { useState } from 'react'
import { Button } from '../../components/ui/button'
import { Badge } from '../../components/ui/badge'
import { LoadingState } from '../../components/ui/loading'
import { Panel, PanelBody, PanelHeader } from '../../components/ui/panel'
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
import { BlindPickCell, ChampionAvatar, WhiskerTrack, WinRateWhisker } from '../champions/ChampionVisuals'
import { formatInt, formatInterval, formatPct, formatPp, formatSignedPp, formatSignedPpInterval } from '../champions/format'
import { usePoolReport } from './usePoolLookup'

export function PoolReportView({ history, index }: { history: PersonalHistory; index: PublishedChampionsIndex }) {
  const [statedGaps, setStatedGaps] = useState<Array<{ role: Role; championId: number }>>([])
  const { report, loadingEvidence, failure } = usePoolReport(history, index, statedGaps)
  const toggleStated = (role: Role, championId: number) => setStatedGaps((current) =>
    current.some((gap) => gap.role === role && gap.championId === championId)
      ? current.filter((gap) => !(gap.role === role && gap.championId === championId))
      : [...current, { role, championId }])
  if (!report) return null
  const champion = (id: number) => championCatalogEntry(index.champions, id)
  const patch = index.meta.scope.patch
  const excluded = Object.values(history.excluded).reduce((sum, n) => sum + n, 0)

  return (
    <>
      <Panel className="pool-account">
        <PanelHeader
          title={`${report.account.gameName}#${report.account.tagLine}`}
          description={`${report.account.platform} · ranked solo queue · loaded ${formatDateTime(report.fetchedAt)}`}
          actions={<Badge variant="event">Personal results</Badge>}
        />
        <PanelBody className="pool-summary">
          {report.personal.distinctGames === 0 ? (
            <p className="text-sm text-muted">Riot lists no ranked solo-queue games on {report.account.platform} for this account in the requested range.</p>
          ) : (
            <dl className="pool-stats ch-num">
              <Stat label="Games" value={formatInt(report.personal.distinctGames)} note={`${formatInt(history.listedGames)} listed, ${formatInt(excluded)} excluded`} />
              <Stat label="Win rate" value={formatPct(report.personal.winRate)} note={`95% CI ${formatInterval(report.personal.wilson95)}`} />
              <Stat label="Played" value={report.personal.firstPlayedAt ? formatDate(report.personal.firstPlayedAt) : '—'} note={report.personal.lastPlayedAt ? `to ${formatDate(report.personal.lastPlayedAt)}` : undefined} />
              <Stat label="Patches" value={report.personal.patches.join(', ') || '—'} note={report.personal.unknownRoleGames ? `${report.personal.unknownRoleGames} games without a role` : undefined} />
            </dl>
          )}
          {excluded > 0 ? (
            <p className="pool-footnote">Excluded: {exclusionText(history.excluded)}.</p>
          ) : null}
        </PanelBody>
      </Panel>

      <section className="pool-population" aria-label="Population">
        <div className="pool-population-head">
          <Badge variant="event">Population estimates</Badge>
          <strong>{report.population.label}</strong>
          <span>{formatInt(report.population.games)} games · matchup cells need ≥{report.population.minCellGames} games</span>
        </div>
        {report.population.notes.map((note) => (
          <p key={note} className="pool-callout" data-tone="warning"><AlertTriangle size={15} aria-hidden="true" />{note}</p>
        ))}
      </section>

      {failure ? <p className="pool-callout" data-tone="warning" role="alert"><AlertTriangle size={15} aria-hidden="true" />{failure}</p> : null}
      {loadingEvidence && report.roles.every((role) => role.evidence === null) ? <LoadingState presentation="page" layout="board" label="Loading population evidence" /> : null}

      {report.roles.map((role) => (
        <RoleSection key={role.role} role={role} report={report} laneSpread={index.roles.find((summary) => summary.role === role.role)?.laneSpread ?? null} champion={champion} patch={patch} loadingEvidence={loadingEvidence} onToggleStated={(championId) => toggleStated(role.role, championId)} />
      ))}
    </>
  )
}

type ChampionLookup = (id: number) => ReturnType<typeof championCatalogEntry>

function RoleSection({ role, report, laneSpread, champion, patch, loadingEvidence, onToggleStated }: {
  role: RolePoolReport
  report: PoolReport
  laneSpread: PublishedRoleSummary['laneSpread']
  champion: ChampionLookup
  patch: string
  loadingEvidence: boolean
  onToggleStated: (championId: number) => void
}) {
  const stated = new Set(role.gaps.filter((gap) => gap.stated).map((gap) => gap.opponentChampionId))
  const label = ROLE_LABELS[role.role]
  const poolIds = new Set(role.pool.map((entry) => entry.championId))
  return (
    <Panel>
      <PanelHeader
        title={`${label}: ${formatInt(role.personal.distinctGames)} games`}
        description={`Pool: ${role.pool.length === 1 ? 'the champion' : `the ${role.pool.length} champions`} with 2 or more of your ${label.toLowerCase()} games, among those that make up 80% of them.`}
        actions={<span className="ch-num text-sm text-muted">Win rate {formatPct(role.personal.winRate)} · 95% CI {formatInterval(role.personal.wilson95)}</span>}
      />
      <PanelBody className="pool-role">
        <div className="pool-block">
          <h3 className="pool-block-title"><Badge variant="event">Personal</Badge>Your {label.toLowerCase()} champions</h3>
          <Table className="pool-table">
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
                <PersonalRow key={result.championId} result={result} inPool={poolIds.has(result.championId)} champion={champion} patch={patch} fetchedAt={report.fetchedAt} />
              ))}
            </TableBody>
          </Table>
          <p className="pool-footnote">Intervals over this few games are wide. A personal win rate says what happened in these games, not how strong a champion is for you.</p>
        </div>

        <div className="pool-block">
          <h3 className="pool-block-title"><Badge variant="event">Population</Badge>Your pool in {report.population.label}</h3>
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
          <p className="pool-footnote">Win-rate intervals allow for players who appear in many games. Blind-pick risk is how much a champion&rsquo;s lane results depend on the opponent: the spread of its true lane-matchup results over the opponents it faced, shrunk toward its role&rsquo;s typical spread, with the 95% interval. Unresolved means too few opponents have enough games.{laneSpread && !laneSpread.separatesChampions ? ` In ${label} the data cannot yet separate champions (typical spread ${formatPp(laneSpread.faced.typical)}), so each value is marked not yet separable.` : ''}</p>
        </div>

        {role.evidence === null ? (
          loadingEvidence ? <p className="pool-footnote">Loading matchup evidence…</p> : null
        ) : (
          <>
            <div className="pool-block">
              <h3 className="pool-block-title"><Badge variant="event">Population</Badge>Common {label.toLowerCase()} opponents</h3>
              <p className="pool-footnote">The {role.commonOpponents.length} most-picked {label.toLowerCase()} champions in the population. Each result is the win rate against the expected rate, shrunk toward zero for small samples, with its 95% interval. Covered means the data show that a pool champion is at most {formatPp(report.population.coverage.margin, 0)} behind against this opponent: its whole 95% interval sits above −{formatPp(report.population.coverage.margin, 0)}, and that pair&rsquo;s own games carry at least {formatPct(report.population.coverage.minDataWeight, 0)} of the estimate, so the verdict does not rest on the role average. This build sets that share so that a pair that is really {formatPp(report.population.coverage.counter, 0)} behind is called covered less than {formatPct(report.population.coverage.maxFalseCoverRate, 0)} of the time. Unclear means the pool has ≥{report.population.minCellGames} population games against it, but they are too few or too spread to show that. An unclear card leads with the best pool answer&rsquo;s estimate and interval; &ldquo;leans good&rdquo; or &ldquo;leans bad&rdquo; only says which side of zero that estimate is on, and is not a verdict. Behind means every such pool champion is clearly below the expected rate. Choose Find answers on an opponent you struggle against to list candidates for it.</p>
              <ul className="pool-opponents">
                {role.commonOpponents.map((opponent) => (
                  <OpponentCard key={opponent.championId} opponent={opponent} champion={champion} patch={patch} minCellGames={report.population.minCellGames} stated={stated.has(opponent.championId)} onToggleStated={() => onToggleStated(opponent.championId)} />
                ))}
              </ul>
            </div>
            <div className="pool-block">
              <h3 className="pool-block-title"><Badge variant="event">Population</Badge>Candidates for the gaps</h3>
              {role.gaps.length === 0 ? (
                <p className="text-sm text-muted">{noGapText(role, label.toLowerCase())}</p>
              ) : (
                <>
                  <p className="pool-footnote">For each opponent you chose, or that your pool is behind against or has too few games against, the {label.toLowerCase()} champions outside your pool whose shrunken result against it is above zero, with ≥{report.population.minCellGames} population games. They are sorted by that shrunken result, highest first. A positive estimate is not proof: most of these intervals still include zero. These are associations in sampled games, not effects of picking the champion.</p>
                  <div className="pool-gaps">
                    {role.gaps.map((gap) => <GapCard key={gap.opponentChampionId} gap={gap} champion={champion} patch={patch} separable={laneSpread?.separatesChampions ?? false} />)}
                  </div>
                </>
              )}
            </div>
          </>
        )}
      </PanelBody>
    </Panel>
  )
}

function PersonalRow({ result, inPool, champion, patch, fetchedAt }: {
  result: PersonalChampionResult
  inPool: boolean
  champion: ChampionLookup
  patch: string
  fetchedAt: string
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
          <WhiskerTrack winRate={result.winRate} wilson95={result.wilson95} insufficient />
        </div>
      </TableCell>
      <TableCell className="ch-num-cell font-semibold text-text">{formatInt(result.distinctGames)}</TableCell>
      <TableCell className="ch-num-cell text-muted" title={formatDateTime(result.lastPlayedAt)}>{formatAgo(result.lastPlayedAt, fetchedAt)}</TableCell>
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
          <TableCell><WinRateWhisker winRate={population.row.winRate} wilson95={population.row.wilson95} insufficient={population.status === 'insufficient'} plain={!population.row.versusHalf?.verdict} /></TableCell>
          <TableCell className="ch-num-cell">
            <span className="font-semibold text-text">{formatInt(population.row.distinctGames)}</span>
            <span className="ch-subline">{formatPct(population.row.pickShare)} pick</span>
          </TableCell>
          <TableCell className="ch-num-cell"><BlindPickCell row={population.row} laneSpread={laneSpread} /></TableCell>
        </>
      )}
    </TableRow>
  )
}

function OpponentCard({ opponent, champion, patch, minCellGames, stated, onToggleStated }: {
  opponent: CommonOpponent
  champion: ChampionLookup
  patch: string
  minCellGames: number
  stated: boolean
  onToggleStated: () => void
}) {
  const entry = champion(opponent.championId)
  // Cells arrive sorted: the best answer by the coverage rule first, then thin cells by games.
  const ranked = opponent.cells
  // An unclear card leads with its best answer's estimate and lean, so the list starts after it.
  const lead = opponent.status === 'unclear' && ranked[0]?.supported ? ranked[0] : null
  const best = ranked.slice(lead ? 1 : 0, 2)
  return (
    <li className="pool-opponent" data-status={opponent.status}>
      <span className="pool-champ">
        <ChampionAvatar champion={entry} patch={patch} size="sm" />
        <span>
          <span className="ch-champ-name">{entry.name}</span>
          <span className="ch-subline">{formatPct(opponent.pickShare)} pick</span>
        </span>
      </span>
      <span className="pool-opponent-actions">
        <span className="pool-status" data-status={opponent.status}>{STATUS_LABEL[opponent.status]}</span>
        <Button type="button" variant={stated ? 'default' : 'outline'} size="sm" aria-pressed={stated} onClick={onToggleStated}>
          {stated ? 'Listed below' : 'Find answers'}
        </Button>
      </span>
      {lead ? (
        <span className="pool-lead ch-num" title={estimateTitle(lead)}>
          <span className="pool-lead-line">
            <span className="pool-lead-value">{formatSignedPp(lead.shrunkAssociation)}</span>
            <span className="pool-lead-interval">95% {formatSignedPpInterval(lead.shrunk95)}</span>
            {opponent.lean ? <span className="pool-lean">leans {opponent.lean}</span> : null}
          </span>
          <span className="pool-lead-who">Best answer: {champion(lead.poolChampionId).name}, {formatInt(lead.distinctGames)} games. Too wide to call covered.</span>
        </span>
      ) : null}
      <span className="pool-opponent-evidence ch-num">
        {opponent.status === 'unknown' ? 'No pool games against it: matchup unknown'
          : best.map((cell) => {
            const pool = champion(cell.poolChampionId)
            return (
              <span key={cell.poolChampionId} title={cell.supported ? estimateTitle(cell) : undefined}>
                {pool.name}: {cell.supported
                  ? <><EstimateValue estimate={cell} /> ({formatSignedPpInterval(cell.shrunk95)}), {formatInt(cell.distinctGames)} games</>
                  : `${formatInt(cell.distinctGames)} games, below ${minCellGames}`}
              </span>
            )
          }).concat(ranked.length > 2 ? [<span key="more">and {ranked.length - 2} more pool {ranked.length - 2 === 1 ? 'champion' : 'champions'}</span>] : [])}
      </span>
    </li>
  )
}

function GapCard({ gap, champion, patch, separable }: { gap: PoolGap; champion: ChampionLookup; patch: string; separable: boolean }) {
  const entry = champion(gap.opponentChampionId)
  return (
    <div className="pool-gap">
      <div className="pool-gap-head">
        <span className="pool-champ"><ChampionAvatar champion={entry} patch={patch} size="sm" /><span className="ch-champ-name">vs {entry.name}</span></span>
        <span className="pool-status" data-status={gap.stated ? 'stated' : gap.status}>{gap.stated ? 'Your choice' : STATUS_LABEL[gap.status]}</span>
      </div>
      {!gap.candidatesLoaded ? <p className="pool-footnote">Loading…</p>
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
        <span className="ch-subline">95% {formatSignedPpInterval(candidate.shrunk95)} · {formatInt(candidate.distinctGames)} games · {EVIDENCE_LABEL[candidate.evidence]}</span>
      </span>
      <span className="ch-num">
        <span className="text-text">Overall {row ? formatPct(row.winRate) : '—'}</span>
        <span className="ch-subline">{row ? `${formatInt(row.distinctGames)} games · ${blindPickText(row, separable)}` : 'no population row'}</span>
      </span>
    </li>
  )
}

const STATUS_LABEL = { covered: 'Covered', unclear: 'Unclear', behind: 'Pool behind', thin: 'Thin evidence', unknown: 'Unknown' } as const

/** The empty gap list, worded from the opponent statuses so it never claims more than they show. */
function noGapText(role: RolePoolReport, label: string): string {
  const covered = role.commonOpponents.filter((opponent) => opponent.status === 'covered').length
  const unclear = role.commonOpponents.length - covered
  if (unclear === 0) return `The data show that your pool holds up against every common ${label} opponent listed above. Choose Find answers on an opponent to list candidates for it.`
  return `No opponent above is a clear gap: your pool is covered against ${covered} of ${role.commonOpponents.length}, and against the other ${unclear} the data cannot yet tell. Choose Find answers on an opponent to list candidates for it.`
}

const EVIDENCE_LABEL = { above: 'clearly ahead', below: 'clearly behind', unclear: 'interval spans zero' } as const

/** Shrunken association against the odds baseline, toned only when its interval excludes zero. */
function EstimateValue({ estimate }: { estimate: MatchupEstimate }) {
  const tone = estimate.evidence === 'above' ? 'up' : estimate.evidence === 'below' ? 'down' : 'neutral'
  return <span className="pool-estimate" data-tone={tone}>{formatSignedPp(estimate.shrunkAssociation)}</span>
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
  const parts: Array<[number, string]> = [
    [excluded.remakeOrShort, 'remakes or games under 5 minutes'],
    [excluded.earlySurrender, 'early surrenders'],
    [excluded.otherPlatform, 'games on other platforms'],
    [excluded.otherQueue, 'other queues'],
    [excluded.malformed, 'unreadable games'],
  ]
  return parts.filter(([n]) => n > 0).map(([n, text]) => `${n} ${text}`).join(', ')
}

const DATE = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })
const DATE_TIME = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

function formatDate(iso: string): string {
  return DATE.format(Date.parse(iso))
}

function formatDateTime(iso: string): string {
  return DATE_TIME.format(Date.parse(iso))
}

function formatAgo(iso: string, now: string): string {
  const days = Math.floor((Date.parse(now) - Date.parse(iso)) / 86_400_000)
  if (days <= 0) return 'today'
  if (days === 1) return 'yesterday'
  if (days < 60) return `${days} days ago`
  return formatDate(iso)
}
