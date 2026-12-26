import { SkillOrder } from './SkillOrder'
import { Segmented } from '../../components/ui/segmented'
import { SetupView } from './SetupView'
import { MatchupSpread } from './MatchupSpread'
import { GameLengthChart } from './GameLengthChart'
import { ChampionAvatar } from './ChampionAvatar'
import { ArrowLeft, Search } from 'lucide-react'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { HazeBar, MatchdayHeader, RailStat, SectionHead, StatePlate } from '../../components/matchday'
import { Button } from '../../components/ui/button'
import { Input } from '../../components/ui/input'
import { TextToggle } from '../../components/ui/text-toggle'
import {
  ROLE_LABELS,
  championCatalogEntry,
  slopeShowsSignal,
  type PublishedChampionDetail,
  type PublishedChampionRoleDetail,
  type PublishedChampionsIndex,
  type PublishedInsufficientCell,
  type PublishedSlope,
  type PublishedSupportedCell,
} from '../../domains/champions/published'
import { ROLES, type Role } from '../../domains/champions/types'
import { DamageSplitBar, TierMark } from './ChampionVisuals'
import { formatCount, formatInt, formatInterval, formatPct, formatShare, formatSignedPp, formatSignedPpInterval } from './format'
import { clearExtremes, type ChampionTier } from './ranking'
import { focusIfLost } from './useChampionFocus'
import { jumpToSection } from './sectionLanding'
import { pairVerdict } from './verdict'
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

function noSignalNote(slope: PublishedSlope | undefined, kind: string): string | null {
  if (!slope || slope.slope === null || slope.se === null || slopeShowsSignal(slope)) return null
  return `${kind} · low confidence`
}

type ThinRow =
  | { kind: 'insufficient'; cell: PublishedInsufficientCell }
  | { kind: 'unobserved'; otherRole: Role; otherChampionId: number }

function PairRow({
  limit,
  focalName,
  otherRole,
  otherChampionId,
  supported,
  thin,
  index,
  patch,
  onNavigate,
}: {
  focalName: string
  otherRole: Role
  otherChampionId: number
  limit?: number
  supported?: PublishedSupportedCell
  thin?: PublishedInsufficientCell
  index: PublishedChampionsIndex
  patch: string
  onNavigate: (role: Role, championId: number) => void
}) {
  const champ = championCatalogEntry(index.champions, otherChampionId)
  const cell = supported ?? thin
  const games = cell?.distinctGames ?? 0
  const verdict: Verdict = supported ? pairVerdict(supported) : 'thin'
  return (
    <li className="md-h2h-row ch-pair" data-verdict={verdict} data-thin={supported ? undefined : true}>
      <button type="button" className="ch-champ-btn ch-pair-id" onClick={() => onNavigate(otherRole, otherChampionId)}>
        <ChampionAvatar champion={champ} patch={patch} size="md" eager />
        <span>
          <span className="ch-champ-name">{champ.name}</span>
          <span className="ch-subline ch-num">{ROLE_LABELS[otherRole]}, {formatCount(games, 'game')}</span>
        </span>
      </button>
      {supported && limit ? <>
        <HazeBar value={supported.shrunkAssociation} low={supported.shrunk95[0]} high={supported.shrunk95[1]}
          min={-limit} max={limit} reference={0} plain
          label={`${focalName} vs expected ${formatSignedPp(supported.shrunkAssociation)}, 95% interval ${formatSignedPpInterval(supported.shrunk95)}`} />
        <details className="ch-pair-stats ch-num">
          <summary>{formatSignedPp(supported.shrunkAssociation)}</summary>
          <div>95% CI {formatSignedPpInterval(supported.shrunk95)} · Observed {formatPct(supported.winRate)} · Expected {formatPct(supported.expectedProbability)}</div>
        </details>
      </> : <span className="ch-subline">{thin ? formatPct(thin.winRate) + ' · Low sample' : 'No games'}</span>}
    </li>
  )
}

function PairTableSection({
  title,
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
  const openRows = showAllOpen || q ? groups.open : groups.open.slice(0, OPEN_PREVIEW)
  const total = scopedSupported.length
  const nothingShown = groups.edge.length + groups.loss.length + groups.open.length + thinRows.length === 0

  const limit = Math.max(.01, ...supported.flatMap(cell => cell.shrunk95.map(Math.abs)))
  const row = (cell: PublishedSupportedCell) => (
    <PairRow
      key={`sup:${cell.otherRole}:${cell.otherChampionId}`}
      focalName={focalName}
      otherRole={cell.otherRole}
      otherChampionId={cell.otherChampionId}
      supported={cell}
      limit={limit}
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
        note={<span className="ch-num">{formatCount(total, relation === 'enemy' ? 'opponent' : 'partner')}</span>}
        action={shownSignalNote && <span className="ch-confidence" role="note">{shownSignalNote}</span>}
      />

      <div className="ch-panel-controls">
        {relation === 'enemy' ? (
          <Segmented ariaLabel="Matchup scope" fill="phone" value={scope} onChange={value => { setScope(value); setRoleFilter('ALL') }} options={[
            { value: 'lane', label: `Lane (vs ${ROLE_LABELS[focalRole]})` },
            { value: 'cross', label: 'Cross-role' },
            { value: 'all', label: 'All enemy roles' },
          ]} />
        ) : null}

        {(relation === 'ally' || scope !== 'lane') ? (
          <Segmented ariaLabel={`${relation === 'enemy' ? 'Enemy' : 'Ally'} role filter`} fill="phone" value={roleFilter} onChange={value => setRoleFilter(value)}
            options={[{ value: 'ALL' as const, label: 'All roles' }, ...selectableRoles.map(r => ({ value: r, label: ROLE_LABELS[r] }))]} />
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
          <span className="ch-num">Include &lt;{minCellGames} games ({scopedInsufficient.length})</span>
        </label>
      </div>

      {total > 0 && <p className="ch-scale-note">vs expected · 0 at center · 95% range</p>}
      {nothingShown ? (
        <StatePlate
          title={q ? `No ${relation === 'enemy' ? 'opponent' : 'ally'} matches “${search}” in this filter` : `No ${relation === 'enemy' ? 'opponent' : 'ally'} has ${minCellGames} games with ${focalName} in this filter yet`}
          actions={
            <>
              {q ? <Button type="button" variant="outline" onClick={event => {
                event.currentTarget.closest('.ch-pairs')?.querySelector<HTMLElement>('input[type=search]')?.focus()
                setSearch('')
              }}>Clear the search</Button> : null}
              {/* A search already covers these pairings. */}
              {!q && !showInsufficient && scopedInsufficient.length > 0 ? <Button type="button" variant="outline" onClick={event => {
                const pairs = event.currentTarget.closest('.ch-pairs')
                setShowInsufficient(true)
                focusIfLost(() => pairs?.querySelector<HTMLElement>('.ch-pair button'))
              }}>Show {formatCount(scopedInsufficient.length, 'pairing')} under {minCellGames} games</Button> : null}
            </>
          }
        >
          {scopedInsufficient.length > 0
            ? `${formatCount(scopedInsufficient.length, 'pairing')} ${scopedInsufficient.length === 1 ? 'has' : 'have'} fewer than ${minCellGames} games.`
            : 'No games were recorded for this pairing filter in the cohort.'}
        </StatePlate>
      ) : (
        <>
          {groups.edge.length + groups.loss.length > 0 && (
            <div className="ch-pair-cols">
              {[groups.edge, groups.loss].map((cells, i) => cells.length > 0 && (
                <div key={i}>
                  <SectionHead level={3} title={i ? 'Below expected' : 'Above expected'} note={formatInt(cells.length)} />
                  <ul className="md-h2h">{cells.map(row)}</ul>
                </div>
              ))}
            </div>
          )}

          {groups.open.length > 0 ? (
            <>
              <SectionHead level={3} title="Inconclusive" note={formatInt(groups.open.length)} />
              <ul className="md-h2h ch-pair-grid">{openRows.map(row)}</ul>
              {groups.open.length > openRows.length ? (
                <TextToggle onClick={event => {
                  const list = event.currentTarget.previousElementSibling
                  const first = openRows.length
                  setShowAllOpen(true)
                  focusIfLost(() => list?.children[first]?.querySelector('button'))
                }}>
                  Show {formatInt(groups.open.length - openRows.length)} more
                </TextToggle>
              ) : null}
            </>
          ) : null}

          {thinRows.length > 0 ? (
            <>
              <SectionHead level={3} title="Not enough games" note={`${formatInt(thinRows.length)} under ${minCellGames} games`} />
              <ul className="md-h2h ch-pair-grid">
                {thinRows.map(entry => entry.kind === 'insufficient' ? (
                  <PairRow
                    key={`ins:${entry.cell.otherRole}:${entry.cell.otherChampionId}`}
                    focalName={focalName}
                    otherRole={entry.cell.otherRole}
                    otherChampionId={entry.cell.otherChampionId}
                    thin={entry.cell}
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


    </section>
  )
}

export function ChampionDetailView({
  index,
  detail,
  tier,
  rolling,
  controls,
  roleTabs,
  role,
  onSelectChampion,
  onBack,
  onViewPatch,
}: {
  index: PublishedChampionsIndex
  detail: PublishedChampionDetail
  tier: ChampionTier | undefined
  rolling?: boolean
  controls: ReactNode
  roleTabs: ReactNode
  role: Role
  onSelectChampion: (role: Role, championId: number) => void
  onBack: () => void
  onViewPatch: (patch: string) => void
}) {
  const [relation, setRelation] = useState<'enemy' | 'ally' | 'blind'>('enemy')
  const patch = index.meta.scope.patch
  const champ = championCatalogEntry(index.champions, detail.championId)
  // The champion names the browser tab and history entry; leaving restores the list's name.
  useEffect(() => {
    const list = document.title
    document.title = `${champ.name} · ${list}`
    return () => { document.title = list }
  }, [champ.name])
  const roleDetail: PublishedChampionRoleDetail | undefined =
    detail.roles.find(r => r.role === role)

  if (!roleDetail) {
    return (
      <div className="ch-body">
        {controls}
        {roleTabs}
        <StatePlate tabIndex={-1} data-champion-failed="" title={`No ${ROLE_LABELS[role]} games for ${champ.name}`} actions={<Button type="button" variant="outline" onClick={onBack}>Back</Button>}>
          {champ.name} has no {ROLE_LABELS[role]} games on patch {patch}.
        </StatePlate>
      </div>
    )
  }

  const activeRole = roleDetail.role
  const summary = roleDetail.summary
  const minCellGames = index.meta.thresholds.minCellGames
  const validation = index.meta.validation
  const minRoleGames = index.meta.thresholds.minRoleGames
  const lane = roleDetail.enemySupported.filter(cell => cell.otherRole === role)
  const positive = lane.filter(c => c.shrunkAssociation > 0).sort((a, b) => b.shrunkAssociation - a.shrunkAssociation)
  const negative = lane.filter(c => c.shrunkAssociation < 0).sort((a, b) => a.shrunkAssociation - b.shrunkAssociation)
  const thin = roleDetail.enemyInsufficient.filter(c => c.otherRole === role).sort((a, b) => b.distinctGames - a.distinctGames)
  const opponentRow = (cell: PublishedSupportedCell) => {
    const opponent = championCatalogEntry(index.champions, cell.otherChampionId)
    return <button type="button" className="setup-opponent" key={opponent.id}
      data-verdict={pairVerdict(cell)} onClick={() => onSelectChampion(role, opponent.id)}>
      <ChampionAvatar champion={opponent} patch={patch} />
      <span>{opponent.name}<small>{formatCount(cell.distinctGames, 'game')}</small></span>
      <span>{formatSignedPp(cell.shrunkAssociation)}<small>{formatSignedPpInterval(cell.shrunk95)}</small></span>
    </button>
  }
  const side = <div className="ch-side">
    {/* Without builds the full matchup list leads the page, so this summary would repeat it. */}
    {!rolling && <section className="ch-panel setup-matchups" aria-label="Lane matchups">
      <SectionHead level={2} title="Lane matchups" />
      {lane.length > 0 ? <>
        <p>Win chance vs expected · 95% range{lane.every(cell => cell.evidence === 'unclear') && ' · No matchup shows a clear advantage'}</p>
        {[positive, negative].map((rows, i) => <div key={i}>
          <h3>{i ? 'Countered by' : 'Counters'}</h3>
          {rows.slice(0, 3).map(opponentRow)}
          {!rows.length && <p>No estimates in this direction.</p>}
        </div>)}
      </> : <p>No {ROLE_LABELS[role]} opponent has {minCellGames} games yet, so there is no estimate.</p>}
      {lane.length < 3 && thin.length > 0 && <div className="setup-thin">
        <h3>Most faced · low sample</h3>
        {thin.slice(0, 4).map(cell => {
          const opponent = championCatalogEntry(index.champions, cell.otherChampionId)
          return <button type="button" className="setup-opponent" key={opponent.id} onClick={() => onSelectChampion(role, opponent.id)}>
            <ChampionAvatar champion={opponent} patch={patch} />
            <span>{opponent.name}</span>
            <span>{formatCount(cell.distinctGames, 'game')}</span>
          </button>
        })}
      </div>}
    </section>}
    <div className="ch-panel">
      <GameLengthChart key={detail.championId + activeRole} buckets={roleDetail.durationResults} minimum={minCellGames} />
    </div>
    <section className="ch-panel" aria-label="Observed final damage mix">
      <SectionHead level={2} title="Damage mix" />
      <DamageSplitBar
        physicalShare={roleDetail.damage?.physicalShare ?? null}
        magicShare={roleDetail.damage?.magicShare ?? null}
        trueShare={roleDetail.damage?.trueShare ?? null}
        large
        showLegend
      />
    </section>
  </div>
  const pairings = <div className="ch-panel" id="matchups">
    <Segmented ariaLabel="Champion pairings" fill="phone" className="ch-relations" value={relation} onChange={value => setRelation(value)} options={[
      { value: 'enemy', label: 'Matchups' },
      { value: 'ally', label: 'Synergies' },
      { value: 'blind', label: 'Blind pick' },
    ]} />
    {relation === 'blind' ? <MatchupSpread detail={roleDetail} index={index} /> : <PairTableSection
      key={`${relation}:${activeRole}:${detail.championId}`}
      title={relation === 'enemy' ? 'Enemy matchups' : 'Ally synergies'}
      signalNote={relation === 'enemy' ? noSignalNote(validation?.timeSplit.slopes.crossRole, 'Cross-role') : noSignalNote(validation?.timeSplit.slopes.ally, 'Ally')}
      relation={relation}
      focalRole={activeRole}
      focalChampionId={detail.championId}
      focalName={champ.name}
      supported={relation === 'enemy' ? roleDetail.enemySupported : roleDetail.allySupported}
      insufficient={relation === 'enemy' ? roleDetail.enemyInsufficient : roleDetail.allyInsufficient}
      index={index}
      patch={patch}
      onNavigate={onSelectChampion}
    />}
  </div>
  const latestPatch = patch.split(', ').at(-1)!

  return (
    <div className="ch-detail">
      <div className="ch-detail-bar">
        <button type="button" className="ch-back-link" onClick={onBack}>
          <ArrowLeft size={16} aria-hidden="true" /><span>Back</span>
        </button>
        {controls}
      </div>
      <MatchdayHeader
        className="ch-hero"
        headingLevel={1}
        media={<ChampionAvatar champion={champ} patch={patch} size="lg" eager />}
        title={champ.name}
        tags={<>
          {tier ? <TierMark tier={tier} /> : <span className="text-sm text-muted">Unrated</span>}
          {!summary.supported ? <span className="md-verdict" data-verdict="thin">Low sample (&lt;{minRoleGames} games)</span> : null}
        </>}
        rail={
          <>
            <RailStat lead value={formatPct(summary.winRate)} label={<>{index.meta.weighting?.weighted ? 'Weighted win rate' : 'Win rate'}{summary.wilson95 && <small>95% range {formatInterval(summary.wilson95)}</small>}</>} />
            <RailStat value={formatInt(summary.distinctGames)} label={<>{summary.distinctGames === 1 ? 'Game' : 'Games'}<small>{formatInt(summary.wins)}W · {formatInt(summary.distinctGames - summary.wins)}L{index.meta.weighting?.weighted ? ' raw' : ''}</small></>} />
            <RailStat value={formatShare(summary.pickShare)} label="Pick share" />
            {summary.banRate !== null && <RailStat value={formatShare(summary.banRate)} label="Ban rate" />}
          </>
        }
      >
        {roleTabs}
      </MatchdayHeader>
      <nav className="ch-jumps" aria-label="Champion sections" onClick={jumpToSection}>
        <a href="#build">Build</a><a href="#skills">Skills</a><a href="#popular">Items and runes</a><a href="#matchups">Matchups</a>
      </nav>
      <div className="ch-stack">
        {!rolling ? <>
          <SetupView index={index} platform={index.meta.scope.platform} patch={patch} role={role} championId={detail.championId} side={side} />
          {pairings}
        </> : <>
          <div className="ch-columns">
            <div className="ch-stack">
              {pairings}
              <div className="ch-panel ch-patch-note">
                <p>Items and runes are counted per patch.</p>
                <Button type="button" variant="outline" onClick={() => onViewPatch(latestPatch)}>View patch {latestPatch}</Button>
              </div>
              <SkillOrder className="ch-panel" level={2} championId={detail.championId} role={role} />
            </div>
            {side}
          </div>
        </>}
      </div>
    </div>
  )
}
