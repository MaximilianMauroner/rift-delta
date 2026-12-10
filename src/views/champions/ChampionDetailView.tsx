import { AlertTriangle, ArrowLeft, Search } from 'lucide-react'
import { useMemo, useState } from 'react'
import { HazeBar, KeyNote, MatchdayHeader, RailStat, SectionHead, SplitBar, StatePlate, TagPlate, VerdictPlate } from '../../components/matchday'
import { Button } from '../../components/ui/button'
import { Input } from '../../components/ui/input'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/table'
import {
  ROLE_LABELS,
  championCatalogEntry,
  slopeHalfWidth,
  slopeShowsSignal,
  type PublishedChampionDetail,
  type PublishedChampionRoleDetail,
  type PublishedChampionsIndex,
  type PublishedInsufficientCell,
  type PublishedSlope,
  type PublishedSupportedCell,
} from '../../domains/champions/published'
import { ROLES, type Role } from '../../domains/champions/types'
import { championsHashFor } from '../../browser/champions/navigation'
import { ChampionAvatar, DamageSplitBar } from './ChampionVisuals'
import { RATE_AXIS, formatInt, formatInterval, formatPct, formatPp, formatPpRange, formatSignedPp, formatSignedPpInterval } from './format'
import { clearExtremes } from './ranking'
import { clearsHalf, pairVerdict, tierVerdict } from './verdict'
import type { Verdict } from '../../shared/verdict'

type MatchupScope = 'lane' | 'cross' | 'all'

/** Rows of the open group shown before the reader asks for all of them. */
const OPEN_PREVIEW = 8

function matchesPairScope(
  otherRole: Role,
  relation: 'enemy' | 'ally',
  scope: MatchupScope,
  roleFilter: Role | 'ALL',
  focalRole: Role,
): boolean {
  if (relation === 'enemy') {
    if (scope === 'lane') return otherRole === focalRole
    if (scope === 'cross') {
      if (otherRole === focalRole) return false
      return roleFilter === 'ALL' || otherRole === roleFilter
    }
    return roleFilter === 'ALL' || otherRole === roleFilter
  }
  return roleFilter === 'ALL' || otherRole === roleFilter
}

/**
 * Says so when a kind of pair carried no out-of-sample signal in the time-split check: the slope's
 * 95% interval reaches zero.
 */
function listRoles(roles: readonly Role[]): string {
  const labels = roles.map(role => ROLE_LABELS[role])
  return labels.length > 1 ? `${labels.slice(0, -1).join(', ')} and ${labels.at(-1)}` : labels[0] ?? ''
}

function noSignalNote(slope: PublishedSlope | undefined, kind: string): string | null {
  if (!slope || slope.slope === null || slope.se === null || slopeShowsSignal(slope)) return null
  return `${kind} estimates show no out-of-sample signal yet. Fitted on the first half of the games, they did not predict the second half (calibration slope ${slope.slope.toFixed(2)} ± ${slopeHalfWidth(slope.se).toFixed(2)}, where 1 is calibrated and 0 is no signal). Read them as a description of this sample, not as a forecast.`
}

type ThinRow =
  | { kind: 'insufficient'; cell: PublishedInsufficientCell }
  | { kind: 'unobserved'; otherRole: Role; otherChampionId: number }

/** One head-to-head row: the split with its interval, who it is against, and a plain verdict. */
function PairRow({
  focalName,
  otherRole,
  otherChampionId,
  supported,
  thin,
  minCellGames,
  index,
  patch,
  onNavigate,
}: {
  focalName: string
  otherRole: Role
  otherChampionId: number
  supported?: PublishedSupportedCell
  thin?: PublishedInsufficientCell
  minCellGames: number
  index: PublishedChampionsIndex
  patch: string
  onNavigate: (role: Role, championId: number) => void
}) {
  const champ = championCatalogEntry(index.champions, otherChampionId)
  const cell = supported ?? thin
  const games = cell?.distinctGames ?? 0
  // A supported row draws the shrunken estimate: the expected split plus the
  // shrunken association and its 95% interval, so the bar is clear of the
  // marker exactly when the verdict is. A thin row draws its observed rate.
  const winRate = supported ? supported.expectedProbability + supported.shrunkAssociation : thin?.winRate ?? null
  const interval: [number, number] | null = supported
    ? [supported.expectedProbability + supported.shrunk95[0], supported.expectedProbability + supported.shrunk95[1]]
    : thin?.wilson95 ?? null
  const verdict: Verdict = supported ? pairVerdict(supported) : 'thin'
  const own = winRate === null ? null : Math.round(winRate * 100)
  return (
    <li className="md-h2h-row ch-pair" data-verdict={verdict} data-thin={supported ? undefined : true}>
      <span className="md-h2h-own ch-num" aria-hidden="true">{own ?? '–'}</span>
      {winRate !== null && interval ? (
        <SplitBar
          low={interval[0]}
          high={interval[1]}
          expected={supported?.expectedProbability}
          thin={!supported}
          label={supported
            ? `${focalName} shrunken estimate ${formatPct(winRate)} against ${formatPct(supported.expectedProbability)} expected, 95% interval ${formatInterval(interval)}; observed ${formatPct(supported.winRate)} in ${formatInt(games)} games`
            : `${focalName} won ${formatPct(winRate)} of ${formatInt(games)} games, 95% interval ${formatInterval(interval)}`}
        />
      ) : <span className="md-split" data-thin aria-hidden="true" />}
      <span className="md-h2h-other ch-num" aria-hidden="true">{own === null ? '–' : 100 - own}</span>
      <button type="button" className="ch-champ-btn ch-pair-id" onClick={() => onNavigate(otherRole, otherChampionId)}>
        <ChampionAvatar champion={champ} patch={patch} size="md" eager />
        <span>
          <span className="ch-champ-name">{champ.name}</span>
          <span className="ch-subline ch-num">{ROLE_LABELS[otherRole]}, {formatInt(games)} {games === 1 ? 'game' : 'games'}</span>
        </span>
      </button>
      <span className="ch-pair-stats ch-num">
        {supported ? (
          <>
            <span title={`Shrunken association; raw ${formatSignedPp(supported.association)} (observed minus the odds baseline)`}>
              {formatSignedPp(supported.shrunkAssociation)} vs {formatPct(supported.expectedProbability)} expected
            </span>
            <span className="ch-subline">95% {formatSignedPpInterval(supported.shrunk95)}</span>
            <span className="ch-subline" title={`Observed win rate ${formatPct(supported.winRate)}, 95% CI ${formatInterval(supported.wilson95)}`}>
              observed {formatPct(supported.winRate)}
            </span>
          </>
        ) : (
          <>
            <span>Not enough data ({games === 0 ? '0 games' : `<${minCellGames}g`})</span>
            <span className="ch-subline">{winRate !== null ? `${formatPct(winRate)}, 95% CI ${formatInterval(interval)}` : 'No games in this cohort'}</span>
          </>
        )}
      </span>
      <VerdictPlate verdict={verdict} />
    </li>
  )
}

function PairTableSection({
  title,
  description,
  methodNote,
  signalNote,
  relation,
  focalRole,
  focalChampionId,
  focalName,
  supported,
  insufficient,
  index,
  patch,
  onNavigate,
}: {
  title: string
  description: string
  methodNote: string
  /** Shown for cross-role or ally scopes that carry no out-of-sample signal. */
  signalNote: string | null
  relation: 'enemy' | 'ally'
  focalRole: Role
  focalChampionId: number
  focalName: string
  supported: PublishedSupportedCell[]
  insufficient: PublishedInsufficientCell[]
  index: PublishedChampionsIndex
  patch: string
  onNavigate: (role: Role, championId: number) => void
}) {
  const [scope, setScope] = useState<MatchupScope>('lane')
  const [roleFilter, setRoleFilter] = useState<Role | 'ALL'>('ALL')
  const [search, setSearch] = useState('')
  const [showInsufficient, setShowInsufficient] = useState(false)
  const [showAllOpen, setShowAllOpen] = useState(false)

  const minCellGames = index.meta.thresholds.minCellGames
  const q = search.trim().toLowerCase()

  const scopedSupported = useMemo(
    () => supported.filter(c => matchesPairScope(c.otherRole, relation, scope, roleFilter, focalRole)),
    [supported, scope, roleFilter, relation, focalRole],
  )
  const scopedInsufficient = useMemo(
    () => insufficient.filter(c => matchesPairScope(c.otherRole, relation, scope, roleFilter, focalRole)),
    [insufficient, scope, roleFilter, relation, focalRole],
  )

  // Only pairs whose shrunken 95% interval excludes zero are listed as clear,
  // ranked by the shrunken estimate. Open rows go in alphabetical order:
  // inside one interval that spans zero, an order by estimate would suggest
  // a ranking the data do not support.
  const groups = useMemo(() => {
    const nameOf = (cell: PublishedSupportedCell) => championCatalogEntry(index.champions, cell.otherChampionId).name
    const visible = scopedSupported.filter(cell => !q || nameOf(cell).toLowerCase().includes(q))
    const { best, worst } = clearExtremes(visible, Number.POSITIVE_INFINITY)
    return {
      edge: best,
      loss: worst,
      open: visible.filter(cell => pairVerdict(cell) === 'close')
        .sort((a, b) => nameOf(a).localeCompare(nameOf(b)) || a.otherChampionId - b.otherChampionId),
    }
  }, [scopedSupported, q, index.champions])

  const thinRows: ThinRow[] = useMemo(() => {
    if (!showInsufficient && !q) return []
    const out: ThinRow[] = []
    const seen = new Set(scopedSupported.map(cell => `${cell.otherRole}:${cell.otherChampionId}`))
    const sorted = [...scopedInsufficient].sort((a, b) => b.distinctGames - a.distinctGames || a.otherChampionId - b.otherChampionId)
    for (const cell of sorted) {
      const name = championCatalogEntry(index.champions, cell.otherChampionId).name
      if (q && !name.toLowerCase().includes(q)) continue
      out.push({ kind: 'insufficient', cell })
      seen.add(`${cell.otherRole}:${cell.otherChampionId}`)
    }
    // A searched champion with no games in this scope gets a row that says so.
    if (q) {
      for (const tierRow of index.tierRows) {
        if (tierRow.championId === focalChampionId) continue
        if (relation === 'ally' && tierRow.role === focalRole) continue
        if (!matchesPairScope(tierRow.role, relation, scope, roleFilter, focalRole)) continue
        const k = `${tierRow.role}:${tierRow.championId}`
        if (seen.has(k)) continue
        const name = championCatalogEntry(index.champions, tierRow.championId).name
        if (!name.toLowerCase().includes(q)) continue
        out.push({ kind: 'unobserved', otherRole: tierRow.role, otherChampionId: tierRow.championId })
        seen.add(k)
      }
    }
    return out
  }, [scopedSupported, scopedInsufficient, q, showInsufficient, index.champions, index.tierRows, focalChampionId, focalRole, relation, scope, roleFilter])

  const selectableRoles = relation === 'enemy'
    ? scope === 'cross'
      ? ROLES.filter(r => r !== focalRole)
      : ROLES
    : ROLES.filter(r => r !== focalRole)

  const lane = relation === 'enemy' && scope === 'lane'
  const shownSignalNote = lane ? null : signalNote
  const edgeTitle = relation === 'ally' ? 'Better than expected with' : lane ? 'Better than expected in lane against' : 'Better than expected against'
  const lossTitle = relation === 'ally' ? 'Worse than expected with' : lane ? 'Worse than expected in lane against' : 'Worse than expected against'
  const others = relation === 'ally' ? 'partners' : 'opponents'
  const openRows = showAllOpen || q ? groups.open : groups.open.slice(0, OPEN_PREVIEW)
  const total = scopedSupported.length
  const nothingShown = groups.edge.length + groups.loss.length + groups.open.length + thinRows.length === 0

  const row = (cell: PublishedSupportedCell) => (
    <PairRow
      key={`sup:${cell.otherRole}:${cell.otherChampionId}`}
      focalName={focalName}
      otherRole={cell.otherRole}
      otherChampionId={cell.otherChampionId}
      supported={cell}
      minCellGames={minCellGames}
      index={index}
      patch={patch}
      onNavigate={onNavigate}
    />
  )

  return (
    <section className="ch-pairs" aria-label={title}>
      <SectionHead
        level={2}
        title={title}
        note={<span className="ch-num">{formatInt(total)} supported, {formatInt(scopedInsufficient.length)} low-n</span>}
      />
      <p className="ch-section-say">{description}</p>
      {shownSignalNote ? (
        <div className="md-caveat" role="note">
          <AlertTriangle size={15} aria-hidden="true" />
          <span>{shownSignalNote}</span>
        </div>
      ) : null}

      <div className="ch-panel-controls">
        {relation === 'enemy' ? (
          <div className="ch-subtabs" role="group" aria-label="Matchup scope">
            <button type="button" className="ch-subtab" aria-pressed={scope === 'lane'} onClick={() => { setScope('lane'); setRoleFilter('ALL') }}>
              Lane (vs {ROLE_LABELS[focalRole]})
            </button>
            <button type="button" className="ch-subtab" aria-pressed={scope === 'cross'} onClick={() => { setScope('cross'); setRoleFilter('ALL') }}>
              Cross-role
            </button>
            <button type="button" className="ch-subtab" aria-pressed={scope === 'all'} onClick={() => { setScope('all'); setRoleFilter('ALL') }}>
              All enemy roles
            </button>
          </div>
        ) : null}

        {(relation === 'ally' || scope !== 'lane') ? (
          <div className="ch-subtabs" role="group" aria-label={`${relation === 'enemy' ? 'Enemy' : 'Ally'} role filter`}>
            <button type="button" className="ch-subtab" aria-pressed={roleFilter === 'ALL'} onClick={() => setRoleFilter('ALL')}>
              All roles
            </button>
            {selectableRoles.map(r => (
              <button key={r} type="button" className="ch-subtab" aria-pressed={roleFilter === r} onClick={() => setRoleFilter(r)}>
                {ROLE_LABELS[r]}
              </button>
            ))}
          </div>
        ) : null}

        <label className="ch-search-box">
          <span className="sr-only">Search {relation}</span>
          <Search size={14} aria-hidden="true" />
          <Input
            type="search"
            value={search}
            placeholder={`Find ${relation === 'enemy' ? 'opponent' : 'ally'}...`}
            onChange={event => setSearch(event.target.value)}
          />
        </label>

        <label className="ch-check">
          <input
            type="checkbox"
            checked={showInsufficient}
            onChange={event => setShowInsufficient(event.target.checked)}
          />
          <span className="ch-num">Show &lt;{minCellGames}g cells ({scopedInsufficient.length})</span>
        </label>
      </div>

      {nothingShown ? (
        <StatePlate
          title={q ? `No ${relation === 'enemy' ? 'opponent' : 'ally'} matches “${search}” in this filter` : `No ${relation === 'enemy' ? 'opponent' : 'ally'} has ${minCellGames} games with ${focalName} in this filter yet`}
          actions={
            <>
              {q ? <Button type="button" onClick={() => setSearch('')}>Clear the search</Button> : null}
              {!showInsufficient && scopedInsufficient.length > 0 ? <Button type="button" variant={q ? 'outline' : 'default'} onClick={() => setShowInsufficient(true)}>Show {formatInt(scopedInsufficient.length)} cells under {minCellGames} games</Button> : null}
            </>
          }
        >
          {scopedInsufficient.length > 0
            ? `${formatInt(scopedInsufficient.length)} pairings have fewer than ${minCellGames} games.`
            : 'No games were recorded for this pairing filter in the cohort.'}
        </StatePlate>
      ) : (
        <>
          <div className="ch-pair-cols">
            <div>
              <SectionHead level={3} title={edgeTitle} note={`${groups.edge.length} clear of ${formatInt(total)} ${others}`} />
              {groups.edge.length > 0 ? <ul className="md-h2h">{groups.edge.map(row)}</ul> : <p className="ch-none">No clear edge. No shrunken interval here sits above its expected split.</p>}
            </div>
            <div>
              <SectionHead level={3} title={lossTitle} note={`${groups.loss.length} clear`} />
              {groups.loss.length > 0 ? <ul className="md-h2h">{groups.loss.map(row)}</ul> : <p className="ch-none">No clear loss. No shrunken interval here sits below its expected split.</p>}
            </div>
          </div>

          {groups.open.length > 0 ? (
            <>
              <SectionHead level={3} title="Not settled yet" note={`${formatInt(groups.open.length)} ${others}, in alphabetical order`} />
              <ul className="md-h2h ch-pair-grid">{openRows.map(row)}</ul>
              {groups.open.length > openRows.length ? (
                <button type="button" className="ch-more" onClick={() => setShowAllOpen(true)}>
                  {formatInt(groups.open.length - openRows.length)} more not settled. <u>Show all</u>
                </button>
              ) : null}
            </>
          ) : null}

          {thinRows.length > 0 ? (
            <>
              <SectionHead level={3} title="Not enough games" note={`${formatInt(thinRows.length)} under ${minCellGames} games, outline only`} />
              <ul className="md-h2h ch-pair-grid">
                {thinRows.map(entry => entry.kind === 'insufficient' ? (
                  <PairRow
                    key={`ins:${entry.cell.otherRole}:${entry.cell.otherChampionId}`}
                    focalName={focalName}
                    otherRole={entry.cell.otherRole}
                    otherChampionId={entry.cell.otherChampionId}
                    thin={entry.cell}
                    minCellGames={minCellGames}
                    index={index}
                    patch={patch}
                    onNavigate={onNavigate}
                  />
                ) : (
                  <PairRow
                    key={`unobs:${entry.otherRole}:${entry.otherChampionId}`}
                    focalName={focalName}
                    otherRole={entry.otherRole}
                    otherChampionId={entry.otherChampionId}
                    minCellGames={minCellGames}
                    index={index}
                    patch={patch}
                    onNavigate={onNavigate}
                  />
                ))}
              </ul>
            </>
          ) : null}
        </>
      )}

      <KeyNote>
        <b>Blue</b> is {focalName}&rsquo;s share, <b>red</b> is the other side&rsquo;s. The white marker is the split that both champions&rsquo;
        overall records and their map sides predict. Each bar is that split plus the association shrunk toward it, and the edge blurs across the shrunken
        95% interval: a sharp edge is a sure number, a long blur is not. A row is <b>clear</b> only when its whole shrunken interval sits on
        one side of the marker. The observed win rate is in the small print; hover it for its interval. Blue never means map side. Results in sampled games, not
        the effect of a pick. {methodNote}
      </KeyNote>
    </section>
  )
}

export function ChampionDetailView({
  index,
  detail,
  role,
  onSelectChampion,
  onBack,
}: {
  index: PublishedChampionsIndex
  detail: PublishedChampionDetail
  role: Role
  onSelectChampion: (role: Role, championId: number) => void
  onBack: () => void
}) {
  const patch = index.meta.scope.patch
  const champ = championCatalogEntry(index.champions, detail.championId)
  const roleDetail: PublishedChampionRoleDetail | undefined =
    detail.roles.find(r => r.role === role) ?? detail.roles[0]

  if (!roleDetail) {
    return (
      <div className="ch-body">
        <StatePlate title={`No observed role data for ${champ.name} in this cohort`} actions={<Button type="button" onClick={onBack}>Back to the tier table</Button>}>
          {champ.name} has no games with a known role on patch {patch}.
        </StatePlate>
      </div>
    )
  }

  const activeRole = roleDetail.role
  const summary = roleDetail.summary
  const bp = summary.blindPick
  const bpInterval = bp.status === 'estimated' && bp.spread !== null ? bp.spread95 : null
  const laneSpread = index.roles.find(r => r.role === activeRole)?.laneSpread ?? null
  const separable = laneSpread?.separatesChampions ?? false
  // The lane row always shows; a row against another enemy role shows only when its role pair passes the shuffled-run test.
  const spreadRoles = ROLES.filter(otherRole => otherRole === activeRole || roleDetail.matchupSpread.some(w => w.otherRole === otherRole))
  const hiddenCrossRoles = (index.meta.validation?.spreadSignal ?? [])
    .filter(s => s.role === activeRole && s.otherRole !== activeRole && !s.separates)
    .map(s => s.otherRole)
  const minCellGames = index.meta.thresholds.minCellGames
  const validation = index.meta.validation
  const perGame = roleDetail.damage?.meanGameShares ?? null
  const minRoleGames = index.meta.thresholds.minRoleGames
  const verdict = tierVerdict(summary)
  const testedRows = index.tierRows.filter(row => row.supported).length

  return (
    <div className="ch-detail">
      <MatchdayHeader
        selected
        media={<ChampionAvatar champion={champ} patch={patch} size="lg" eager />}
        title={champ.name}
        tags={
          <>
            <TagPlate>{ROLE_LABELS[activeRole]}</TagPlate>
            {!summary.supported ? <span className="md-verdict" data-verdict="thin">Low sample (&lt;{minRoleGames} games)</span> : null}
          </>
        }
        say={<><b>{HEADLINE[verdict]}</b>{verdictDetail(verdict, { minRoleGames, testedRows, clears: clearsHalf(summary.wilson95) })}</>}
        rail={
          <>
            <RailStat
              lead
              value={formatPct(summary.winRate)}
              label={
                <>observed win rate, 95% CI {formatInterval(summary.wilson95)}{summary.designEffect >= 1.05
                  ? `, ≈${formatInt(Math.round(summary.effectiveGames))} effective games (repeated players)`
                  : ''}</>
              }
            />
            <RailStat
              value={formatInt(summary.distinctGames)}
              label={<>games, {formatPct(summary.pickShare)} of {ROLE_LABELS[activeRole]} picks; {formatPct(summary.presence)} presence{summary.banRate !== null ? ` (picked in any role or banned; ${formatPct(summary.banRate)} banned)` : ' (picked in any role)'}</>}
            />
            {laneSpread && !separable ? (
              <RailStat
                value={formatPp(laneSpread.faced.typical)}
                label={<>typical lane spread in {ROLE_LABELS[activeRole]} (95% {formatPpRange(laneSpread.faced.typical95)}). {bpInterval
                  ? <>{champ.name}: {formatPp(bp.spread)}, 95% {formatPpRange(bpInterval)}, <i>not yet separable</i>: the data cannot yet tell champions in this role apart.</>
                  : <>{champ.name}: {bp.unresolvedReason ?? 'not enough lane evidence'}.</>}</>}
              />
            ) : (
              <RailStat
                value={bpInterval ? formatPp(bp.spread) : 'Unresolved'}
                label={
                  <>blind-pick risk, the lane matchup spread over the opponents it faced: {bpInterval
                    ? `95% interval ${formatPpRange(bpInterval)}, ${bp.opponents} lane opponents, ${formatPct(bp.coverage, 0)} of lane games`
                    : bp.unresolvedReason ?? 'not enough lane evidence'}</>
                }
              />
            )}
          </>
        }
      >
        <p className="md-head-meta ch-num">
          {formatInt(summary.wins)} wins, {formatInt(summary.distinctGames - summary.wins)} losses in {ROLE_LABELS[activeRole]}. Champion ID #{champ.id}.
        </p>
      </MatchdayHeader>

      <div className="ch-body">
        <a
          href={championsHashFor({ role: activeRole })}
          className="ch-back-link"
          onClick={event => {
            event.preventDefault()
            onBack()
          }}
        >
          <ArrowLeft size={14} aria-hidden="true" />
          <span>Back to {ROLE_LABELS[activeRole]} tier table</span>
        </a>

        <PairTableSection
          key={`enemy:${activeRole}:${detail.championId}`}
          title="Enemy matchups"
          description={`Lane (vs ${ROLE_LABELS[activeRole]}) and cross-role matchups, read as the association shrunk toward the odds baseline. Only pairs whose shrunken 95% interval excludes zero count as a clear edge or loss.`}
          methodNote={`${index.meta.methods.association} ${index.meta.methods.shrinkage}`}
          signalNote={noSignalNote(validation?.timeSplit.slopes.crossRole, 'Cross-role')}
          relation="enemy"
          focalRole={activeRole}
          focalChampionId={detail.championId}
          focalName={champ.name}
          supported={roleDetail.enemySupported}
          insufficient={roleDetail.enemyInsufficient}
          index={index}
          patch={patch}
          onNavigate={onSelectChampion}
        />

        <PairTableSection
          key={`ally:${activeRole}:${detail.championId}`}
          title="Ally synergies"
          description="Teammate pairings across the other four roles, read as the association shrunk toward the odds baseline. Only pairs whose shrunken 95% interval excludes zero count as clear."
          methodNote={`${index.meta.methods.association} ${index.meta.methods.shrinkage}`}
          signalNote={noSignalNote(validation?.timeSplit.slopes.ally, 'Ally')}
          relation="ally"
          focalRole={activeRole}
          focalChampionId={detail.championId}
          focalName={champ.name}
          supported={roleDetail.allySupported}
          insufficient={roleDetail.allyInsufficient}
          index={index}
          patch={patch}
          onNavigate={onSelectChampion}
        />

        <div className="ch-detail-grid">
          <section aria-label="Matchup spread by enemy role">
            <SectionHead level={2} title="Matchup spread by enemy role" />
            <p className="ch-section-say">How much this champion&rsquo;s results depend on the specific opponent, beyond each opponent&rsquo;s overall strength. The lane row is the blind-pick risk.</p>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Enemy role</TableHead>
                  <TableHead className="text-right">Opponents</TableHead>
                  <TableHead className="text-right">Spread (95%)</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {spreadRoles.map(otherRole => {
                  const row = roleDetail.matchupSpread.find(w => w.otherRole === otherRole)
                  const faced = row?.status === 'estimated' ? row.faced : null
                  // Cross-role rows exist only for pairs that pass; the lane row follows its role.
                  const rowSeparable = otherRole !== activeRole || separable
                  return (
                    <TableRow key={otherRole}>
                      <TableCell className="font-semibold text-text">
                        vs {ROLE_LABELS[otherRole]}
                        {otherRole === activeRole ? <span className="ch-subline">lane, blind-pick risk</span> : null}
                      </TableCell>
                      <TableCell className="ch-num-cell">
                        {row?.includedCells ?? 0}
                        <span className="ch-subline">{row ? formatPct(row.coverage, 0) : '0%'} of games</span>
                      </TableCell>
                      <TableCell className="ch-num-cell">
                        {faced ? (
                          <span className="ch-bp" data-separable={rowSeparable}>
                            <span className="ch-bp-value">{formatPp(faced.spread)}</span>
                            <span className="ch-subline">95% {formatPpRange(faced.spread95)}</span>
                            {row?.meta ? <span className="ch-subline" title="The same opponents weighted by how often they are picked in their role">by pick rate {formatPp(row.meta.spread)}</span> : null}
                            {!rowSeparable && laneSpread ? <span className="ch-subline">not yet separable; role typical {formatPp(laneSpread.faced.typical)}</span> : null}
                          </span>
                        ) : (
                          <span className="ch-not-enough">
                            Unresolved
                            <span className="ch-subline">{row?.unresolvedReason ?? `no opponent with ≥${minCellGames} games`}</span>
                          </span>
                        )}
                      </TableCell>
                    </TableRow>
                  )
                })}
              </TableBody>
            </Table>
            {laneSpread ? (
              <p className="ch-section-say ch-num">
                Typical lane spread for {ROLE_LABELS[activeRole]}: {formatPp(laneSpread.faced.typical)} (95% {formatPpRange(laneSpread.faced.typical95)}) over {laneSpread.champions} champions.
                {laneSpread.separatesChampions ? <>
                  {bp.dataWeight !== null ? ` This champion's own games carry ${formatPct(bp.dataWeight, 0)} of its estimate; the rest comes from that role average.` : ''}
                  {laneSpread.rankCorrelation !== null ? ` Weighting opponents by pick rate instead of by games faced gives a rank correlation of ${laneSpread.rankCorrelation.toFixed(2)} with the faced order; the page uses the faced order.` : ''}
                </> : ` The data cannot yet separate champions in ${ROLE_LABELS[activeRole]}: with match winners shuffled at random, the same method gives a typical spread about as large. So the lane row shows this champion's value, marked not yet separable, and the role's typical spread is the number to read.`}
              </p>
            ) : null}
            {hiddenCrossRoles.length > 0 ? (
              <p className="ch-section-say">
                No row against {listRoles(hiddenCrossRoles)}. For {ROLE_LABELS[activeRole]} against {hiddenCrossRoles.length === 1 ? 'that role' : 'those roles'}, the typical spread does not clearly beat runs with shuffled match winners (the test allows at most a 5% chance of any false pass over all cross-role pairs), so the data cannot yet separate champions there.
              </p>
            ) : null}
            <KeyNote>{index.meta.methods.blindPick}</KeyNote>
          </section>

          <section aria-label="Observed final damage mix">
            <SectionHead level={2} title="Observed final damage mix" />
            <p className="ch-section-say">The bar is damage-volume-weighted: summed damage by type over all games with telemetry.</p>
            <div className="ch-slab">
              <DamageSplitBar
                physicalShare={roleDetail.damage?.physicalShare ?? null}
                magicShare={roleDetail.damage?.magicShare ?? null}
                trueShare={roleDetail.damage?.trueShare ?? null}
                large
                showLegend
              />
              {perGame ? (
                <p className="ch-slab-note ch-num">
                  Per-game mean share (each game counts once): physical {formatPct(perGame.physical)}, magic {formatPct(perGame.magic)}, true {formatPct(perGame.true)}.
                </p>
              ) : null}
              <p className="ch-slab-note ch-num">
                Observed in {formatInt(roleDetail.damage?.observedDamageGames ?? 0)} of {formatInt(roleDetail.damage?.distinctGames ?? summary.distinctGames)} games
                {roleDetail.damage && roleDetail.damage.missingDamageGames > 0
                  ? ` (${formatInt(roleDetail.damage.missingDamageGames)} missing telemetry)`
                  : ''}. Role summary, damage-volume-weighted: {formatInt(summary.damage.observedDamageGames)} games with telemetry ({formatInt(summary.damage.missingDamageGames)} missing).
              </p>
            </div>
            <KeyNote>{index.meta.methods.damage}</KeyNote>
          </section>

          <section aria-label="Results by completed game length">
            <SectionHead level={2} title="Results by completed game length" note="Observed win rate grouped by final match duration" />
            <div className="md-caveat" role="note">
              <AlertTriangle size={15} aria-hidden="true" />
              <span>
                <strong>Not evidence of scaling:</strong> Final duration is an outcome-dependent selection (early snowballs finish fast; comebacks run long). This chart does not measure champion power growth or late-game strength.
              </span>
            </div>
            {validation ? (
              <p className="ch-section-say ch-num">
                Includes {formatInt(validation.shortGames.under15Minutes)} games under 15 minutes
                {validation.shortGames.surrenderedUnder15Minutes !== null ? ` (${formatInt(validation.shortGames.surrenderedUnder15Minutes)} surrenders)` : ''}.
                {' '}Dropping them moves {validation.shortGames.shortestBucket.label} bucket win rates by at most {formatPp(validation.shortGames.shortestBucket.maxShift)}.
              </p>
            ) : null}
            <div className="ch-duration-rows">
              {roleDetail.durationResults.map(bucket => {
                const low = bucket.distinctGames < minCellGames
                const reference = bucket.overallWinRate
                return (
                  <div key={bucket.window} className="ch-duration-row" data-thin={low || undefined}>
                    <span className="ch-duration-label ch-num">{bucket.window}</span>
                    <div className="ch-wr-cell ch-num">
                      <div className="ch-wr-numbers">
                        <span className="ch-wr-point" data-thin={low || undefined}>{formatPct(bucket.winRate)}</span>
                        <span className="ch-wr-ci" title={bucket.difference95 ? `Against its overall ${formatPct(bucket.overallWinRate)}: ${formatSignedPp(bucket.difference)}, 95% ${formatSignedPpInterval(bucket.difference95)}; q = ${bucket.qValue.toFixed(3)}` : undefined}>
                          95% CI {formatInterval(bucket.wilson95)}
                        </span>
                      </div>
                      {bucket.winRate !== null && bucket.wilson95 ? (
                        <HazeBar
                          className="ch-haze"
                          value={bucket.winRate}
                          low={bucket.wilson95[0]}
                          high={bucket.wilson95[1]}
                          min={RATE_AXIS.min}
                          max={RATE_AXIS.max}
                          reference={reference}
                          thin={low}
                          plain={bucket.verdict === null}
                          label={`Win rate ${formatPct(bucket.winRate)}, 95% interval ${formatInterval(bucket.wilson95)}. The line marks its overall win rate, ${formatPct(bucket.overallWinRate)}.`}
                        />
                      ) : null}
                    </div>
                    <span className="ch-duration-games ch-num">{formatInt(bucket.distinctGames)}g</span>
                    {bucket.verdict ? (
                      <VerdictPlate verdict={bucket.verdict === 'above' ? 'edge' : 'loss'} words={{ edge: 'Above its average', loss: 'Below its average' }} />
                    ) : <span aria-hidden="true" />}
                    {bucket.versusHalf.verdict ? (
                      <span className="ch-duration-half" data-verdict={bucket.versusHalf.verdict} title={`Win rate against 50%: q = ${bucket.versusHalf.qValue.toFixed(3)} after correcting for every bucket on this site`}>
                        {bucket.versusHalf.verdict === 'above' ? 'Above 50%' : 'Below 50%'}
                      </span>
                    ) : <span className="ch-duration-half" data-verdict="none">Not clear of 50%</span>}
                  </div>
                )
              })}
            </div>
            <p className="ch-section-say ch-num">
              The line in each bar is {champ.name}&rsquo;s own win rate over all its {ROLE_LABELS[activeRole]} games. A bucket gets a verdict only when it differs from that rate
              after correcting for the {formatInt(index.tierRows.length * index.meta.methods.durationWindows.length)} buckets on this site; the others show the rate and its interval without a verdict.
              The last column says whether the bucket&rsquo;s own win rate is above or below 50%, with the same correction and intervals widened for repeated players.
            </p>
            <KeyNote>{index.meta.methods.duration}</KeyNote>
          </section>
        </div>
      </div>
    </div>
  )
}

const HEADLINE: Record<Verdict, string> = {
  edge: 'Wins more than half its games',
  loss: 'Wins less than half its games',
  close: 'Too close to 50% to call',
  thin: 'Not enough games for a verdict',
}

function verdictDetail(verdict: Verdict, { minRoleGames, testedRows, clears }: { minRoleGames: number; testedRows: number; clears: boolean }): string {
  const correction = `the ${formatInt(testedRows)} champions with ${minRoleGames} or more games on this site`
  if (verdict === 'edge' || verdict === 'loss') return `, after correcting for ${correction}.`
  if (verdict === 'thin') return `: under ${minRoleGames} games in this role.`
  return clears
    ? `: its 95% interval clears 50% on its own, but not after correcting for ${correction}.`
    : ': the 95% interval, widened for repeated players, includes 50%.'
}
