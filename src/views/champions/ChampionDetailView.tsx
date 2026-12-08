import { AlertTriangle, ArrowLeft, Search } from 'lucide-react'
import { useMemo, useState } from 'react'
import { KeyNote, MatchdayHeader, RailStat, SectionHead, SplitBar, StatePlate, TagPlate, VerdictPlate } from '../../components/matchday'
import { Button } from '../../components/ui/button'
import { Input } from '../../components/ui/input'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/table'
import {
  CHAMPION_ROLES,
  ROLE_LABELS,
  championCatalogEntry,
  type PublishedChampionDetail,
  type PublishedChampionRoleDetail,
  type PublishedChampionsIndex,
  type PublishedInsufficientCell,
  type PublishedSupportedCell,
} from '../../domains/champions/published'
import type { Role } from '../../domains/champions/types'
import { championsHashFor } from '../../browser/champions/navigation'
import { ChampionAvatar, DamageSplitBar, WinRateWhisker } from './ChampionVisuals'
import { formatInt, formatInterval, formatPct, formatPp, formatSignedPp } from './format'
import { edgeMargin, lossMargin, pairVerdict, rateVerdict } from './verdict'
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
  const winRate = cell?.winRate ?? null
  const interval = cell?.wilson95 ?? null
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
          label={`${focalName} won ${formatPct(winRate)} of ${formatInt(games)} games, 95% interval ${formatInterval(interval)}${supported ? `, expected ${formatPct(supported.expectedProbability)}` : ''}`}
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
            <span title="Observed win rate minus the odds baseline">{formatSignedPp(supported.association)} vs {formatPct(supported.expectedProbability)} expected</span>
            <span className="ch-subline">95% CI {formatInterval(supported.wilson95)}</span>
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

  // Clear rows are ordered by the near end of their interval, so a small
  // sample with a large difference cannot lead a list.
  const groups = useMemo(() => {
    const visible = scopedSupported.filter(cell => !q || championCatalogEntry(index.champions, cell.otherChampionId).name.toLowerCase().includes(q))
    const byGames = (a: PublishedSupportedCell, b: PublishedSupportedCell) => b.distinctGames - a.distinctGames || a.otherChampionId - b.otherChampionId
    return {
      edge: visible.filter(cell => pairVerdict(cell) === 'edge').sort((a, b) => edgeMargin(b) - edgeMargin(a) || byGames(a, b)),
      loss: visible.filter(cell => pairVerdict(cell) === 'loss').sort((a, b) => lossMargin(a) - lossMargin(b) || byGames(a, b)),
      open: visible.filter(cell => pairVerdict(cell) === 'close').sort(byGames),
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
      ? CHAMPION_ROLES.filter(r => r !== focalRole)
      : CHAMPION_ROLES
    : CHAMPION_ROLES.filter(r => r !== focalRole)

  const lane = relation === 'enemy' && scope === 'lane'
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
              {groups.edge.length > 0 ? <ul className="md-h2h">{groups.edge.map(row)}</ul> : <p className="ch-none">No clear edge. No interval here sits above its expected split.</p>}
            </div>
            <div>
              <SectionHead level={3} title={lossTitle} note={`${groups.loss.length} clear`} />
              {groups.loss.length > 0 ? <ul className="md-h2h">{groups.loss.map(row)}</ul> : <p className="ch-none">No clear loss. No interval here sits below its expected split.</p>}
            </div>
          </div>

          {groups.open.length > 0 ? (
            <>
              <SectionHead level={3} title="Not settled yet" note={`${formatInt(groups.open.length)} ${others}, most games first`} />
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
        <b>Blue</b> is {focalName}&rsquo;s share of the games, <b>red</b> is the other side&rsquo;s. The edge between them blurs across the
        95% interval: a sharp edge is a sure number, a long blur is not. The white marker is the split both champions&rsquo; overall win
        rates predict. A row is <b>clear</b> only when its whole interval sits on one side of that marker. Blue never means map side.
        Results in sampled games, not the effect of a pick. {methodNote}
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
  const enemyVar = roleDetail.variability.enemy
  const minCellGames = index.meta.thresholds.minCellGames
  const minRoleGames = index.meta.thresholds.minRoleGames
  const verdict = rateVerdict(summary.wilson95, summary.supported)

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
        say={<><b>{HEADLINE[verdict]}</b>{DETAIL[verdict](minRoleGames)}</>}
        rail={
          <>
            <RailStat lead value={formatPct(summary.winRate)} label={<>observed win rate, Wilson 95% CI {formatInterval(summary.wilson95)}</>} />
            <RailStat value={formatInt(summary.distinctGames)} label={<>games, {formatPct(summary.pickShare)} of {ROLE_LABELS[activeRole]} picks, {formatPct(summary.presence)} match presence</>} />
            <RailStat
              value={bp.laneExcessSd !== null
                ? formatPp(bp.laneExcessSd)
                : bp.allEnemyDownsideRms !== null
                  ? formatPp(bp.allEnemyDownsideRms)
                  : '—'}
              label={
                <>blind-pick spread: {bp.laneExcessSd !== null
                  ? `lane excess SD (${bp.laneSupportedCells} lane cells, ${formatPct(bp.laneCoverage, 0)} cov)${bp.allEnemyDownsideRms !== null ? `, downside RMS ${formatPp(bp.allEnemyDownsideRms)}` : ''}`
                  : bp.allEnemyDownsideRms !== null
                    ? `all-enemy downside RMS (${bp.allEnemySupportedCells} supported cells)`
                    : `not enough data, fewer than 2 opponent matchups with ≥${minCellGames} games`}</>
              }
            />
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
          description={`Lane (vs ${ROLE_LABELS[activeRole]}) and cross-role matchups with observed win rate, Wilson 95% interval, and Jeffreys odds baseline association.`}
          methodNote={index.meta.methods.association}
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
          description="Teammate pairings across the other four roles with observed win rate, Wilson 95% interval, and baseline-adjusted association."
          methodNote={index.meta.methods.association}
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
          <section aria-label="Blind-pick variability">
            <SectionHead level={2} title="Blind-pick variability" />
            <p className="ch-section-say">Separates matchup sensitivity from mean win rate using disjoint within-role excess spread and overall enemy downside RMS.</p>
            <dl className="ch-var-summary ch-num">
              <div className="ch-var-box">
                <dt>Lane excess SD</dt>
                <dd>{bp.laneExcessSd !== null ? formatPp(bp.laneExcessSd) : 'Not enough data'}</dd>
                <small>
                  {bp.laneExcessSd === 0
                    ? 'Unresolved excess spread (not proven blind-safe)'
                    : bp.laneObservedSd !== null && bp.laneSamplingSd !== null
                      ? `Raw ${formatPp(bp.laneObservedSd)} − noise ${formatPp(bp.laneSamplingSd)}`
                      : `Needs ≥2 lane cells (≥${minCellGames}g)`}
                </small>
              </div>
              <div className="ch-var-box">
                <dt>All-enemy downside RMS</dt>
                <dd>{enemyVar?.downsideRms !== null && enemyVar?.downsideRms !== undefined ? formatPp(enemyVar.downsideRms) : 'Not enough data'}</dd>
                <small>Below-mean spread across {enemyVar?.supportedCells ?? 0} supported enemy cells</small>
              </div>
              <div className="ch-var-box">
                <dt>All-enemy raw SD</dt>
                <dd>{enemyVar?.weightedSd !== null && enemyVar?.weightedSd !== undefined ? formatPp(enemyVar.weightedSd) : 'Not enough data'}</dd>
                <small>Association SD: {enemyVar?.associationSd !== null && enemyVar?.associationSd !== undefined ? formatPp(enemyVar.associationSd) : '—'}</small>
              </div>
            </dl>

            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Enemy role</TableHead>
                  <TableHead className="text-right">Cells</TableHead>
                  <TableHead className="text-right">Coverage</TableHead>
                  <TableHead className="text-right">Raw SD</TableHead>
                  <TableHead className="text-right">Approx. excess SD</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {CHAMPION_ROLES.map(otherRole => {
                  const row = roleDetail.variability.withinRoleEnemy.find(w => w.otherRole === otherRole)
                  const rawSd = row?.observedVariance !== null && row?.observedVariance !== undefined ? Math.sqrt(row.observedVariance) : null
                  return (
                    <TableRow key={otherRole}>
                      <TableCell className="font-semibold text-text">
                        vs {ROLE_LABELS[otherRole]}{otherRole === activeRole ? ' (lane)' : ''}
                      </TableCell>
                      <TableCell className="ch-num-cell text-muted">{row?.supportedCells ?? 0}</TableCell>
                      <TableCell className="ch-num-cell text-muted">{row ? formatPct(row.coverage, 0) : '0%'}</TableCell>
                      <TableCell className="ch-num-cell text-muted">{rawSd !== null ? formatPp(rawSd) : '—'}</TableCell>
                      <TableCell className="ch-num-cell">
                        {row?.estimatedExcessSd !== null && row?.estimatedExcessSd !== undefined ? (
                          <span className="font-semibold text-text">
                            {row.estimatedExcessSd === 0 ? '0.0 pp (unresolved)' : formatPp(row.estimatedExcessSd)}
                          </span>
                        ) : (
                          <span className="ch-not-enough">Not enough data</span>
                        )}
                      </TableCell>
                    </TableRow>
                  )
                })}
              </TableBody>
            </Table>
            <KeyNote>
              {index.meta.methods.blindPick}{' '}
              {enemyVar?.correctionUnavailableReason ?? ''}
            </KeyNote>
          </section>

          <section aria-label={`Similar ${ROLE_LABELS[activeRole]} champions`}>
            <SectionHead level={2} title={`Similar ${ROLE_LABELS[activeRole]} champions`} />
            <p className="ch-section-say">Ranked by lowest matchup-association distance (RMSE) across shared supported enemies, with the observed reason for each.</p>
            {roleDetail.similarChampions.length === 0 ? (
              <StatePlate title={`No ${ROLE_LABELS[activeRole]} champion shares enough matchups with ${champ.name} yet`}>
                Not enough data: fewer than {index.meta.thresholds.minSimilarityDimensions} shared supported enemy matchups with other {ROLE_LABELS[activeRole]} champions.
              </StatePlate>
            ) : (
              <ul className="ch-similar-list">
                {roleDetail.similarChampions.map(sim => {
                  const peer = championCatalogEntry(index.champions, sim.championId)
                  return (
                    <li key={sim.championId} className="ch-similar-card">
                      <div className="ch-similar-top">
                        <button
                          type="button"
                          className="ch-champ-btn"
                          onClick={() => onSelectChampion(activeRole, sim.championId)}
                        >
                          <ChampionAvatar champion={peer} patch={patch} size="md" eager />
                          <span className="ch-champ-name">{peer.name}</span>
                        </button>
                        <div className="ch-similar-metrics ch-num">
                          <span>RMSE {formatPp(sim.associationRmse)}</span>
                          <span>{sim.centeredCorrelation !== null ? `r = ${sim.centeredCorrelation.toFixed(2)}` : 'r = n/a'}</span>
                          <span>{sim.commonOpponentDimensions} shared</span>
                        </div>
                      </div>
                      <p className="ch-similar-reason">{sim.reason}</p>
                    </li>
                  )
                })}
              </ul>
            )}
            <KeyNote>{index.meta.methods.similarity}</KeyNote>
          </section>

          <section aria-label="Observed final damage profile">
            <SectionHead level={2} title="Observed final damage profile" />
            <p className="ch-section-say">Summed champion damage dealt at match end across games with telemetry.</p>
            <div className="ch-slab">
              <DamageSplitBar
                physicalShare={roleDetail.damage?.physicalShare ?? null}
                magicShare={roleDetail.damage?.magicShare ?? null}
                trueShare={roleDetail.damage?.trueShare ?? null}
                large
                showLegend
              />
              <p className="ch-slab-note ch-num">
                Observed in {formatInt(roleDetail.damage?.observedDamageGames ?? 0)} of {formatInt(roleDetail.damage?.distinctGames ?? summary.distinctGames)} games
                {roleDetail.damage && roleDetail.damage.missingDamageGames > 0
                  ? ` (${formatInt(roleDetail.damage.missingDamageGames)} missing telemetry)`
                  : ''}. Role summary: {formatInt(summary.damage.observedDamageGames)} games with telemetry ({formatInt(summary.damage.missingDamageGames)} missing).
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
            <div className="ch-duration-rows">
              {roleDetail.durationResults.map(bucket => {
                const low = bucket.distinctGames < minCellGames
                return (
                  <div key={bucket.window} className="ch-duration-row" data-thin={low || undefined}>
                    <span className="ch-duration-label ch-num">{bucket.window}</span>
                    <WinRateWhisker
                      winRate={bucket.winRate}
                      wilson95={bucket.wilson95}
                      insufficient={low}
                    />
                    <span className="ch-duration-games ch-num">{formatInt(bucket.distinctGames)}g</span>
                    <VerdictPlate verdict={rateVerdict(bucket.wilson95, !low)} words={{ edge: 'Above 50%', loss: 'Below 50%' }} />
                  </div>
                )
              })}
            </div>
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

const DETAIL: Record<Verdict, (minRoleGames: number) => string> = {
  edge: () => ', and the whole 95% interval sits above 50%.',
  loss: () => ', and the whole 95% interval sits under 50%.',
  close: () => ': the 95% interval includes 50%.',
  thin: (minRoleGames) => `: under ${minRoleGames} games in this role.`,
}
