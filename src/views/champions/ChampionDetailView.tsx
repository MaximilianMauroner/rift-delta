import { regionName } from '../../domains/champions/personal'
import { SetupView } from './SetupView'
import { MatchupSpread } from './MatchupSpread'
import { GameLengthChart } from './GameLengthChart'
import { ChampionAvatar } from './ChampionAvatar'
import { ArrowLeft, Search } from 'lucide-react'
import { useMemo, useState, type ReactNode } from 'react'
import { HazeBar, MatchdayHeader, RailStat, SectionHead, StatePlate, TagPlate } from '../../components/matchday'
import { Button } from '../../components/ui/button'
import { Input } from '../../components/ui/input'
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
import { formatInt, formatInterval, formatPct, formatSignedPp, formatSignedPpInterval } from './format'
import { clearExtremes, type ChampionTier } from './ranking'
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
          <span className="ch-subline ch-num">{ROLE_LABELS[otherRole]}, {formatInt(games)} {games === 1 ? 'game' : 'games'}</span>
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
        note={<span className="ch-num">{formatInt(total)} {relation === 'enemy' ? 'opponents' : 'partners'}</span>}
        action={shownSignalNote && <span className="ch-confidence" role="note">{shownSignalNote}</span>}
      />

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
          <span className="ch-num">Include &lt;{minCellGames} games ({scopedInsufficient.length})</span>
        </label>
      </div>

      {total > 0 && <p className="ch-scale-note">vs expected · 0 at center · 95% range</p>}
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
                <button type="button" className="ch-more" onClick={() => setShowAllOpen(true)}>
                  Show {formatInt(groups.open.length - openRows.length)} more
                </button>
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
}) {
  const [relation, setRelation] = useState<'enemy' | 'ally' | 'blind'>('enemy')
  const patch = index.meta.scope.patch
  const champ = championCatalogEntry(index.champions, detail.championId)
  const roleDetail: PublishedChampionRoleDetail | undefined =
    detail.roles.find(r => r.role === role)

  if (!roleDetail) {
    return (
      <div className="ch-body">
        {controls}
        {roleTabs}
        <StatePlate title={`No ${ROLE_LABELS[role]} games for ${champ.name}`} actions={<Button type="button" onClick={onBack}>Back</Button>}>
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
  const setup = import.meta.env.DEV && import.meta.env.VITE_SETUP_PREVIEW
  const matchups = <div className="setup-matchups">
    <p>{regionName(index.meta.scope.platform)} · {patch} · {ROLE_LABELS[role]} · {champ.name} win chance vs expected · 95% range</p>
    {[positive, negative].map((rows, i) => <section key={i} id={i ? 'countered-by' : 'counters'}>
      <h2>{i ? 'Countered by' : 'Counters'}</h2>
      {rows.slice(0, 3).map(cell => {
        const opponent = championCatalogEntry(index.champions, cell.otherChampionId)
        return <button type="button" className="setup-opponent" key={opponent.id}
          data-verdict={pairVerdict(cell)} onClick={() => onSelectChampion(role, opponent.id)}>
          <ChampionAvatar champion={opponent} patch={patch} />
          <span>{opponent.name}<small>{formatInt(cell.distinctGames)} games</small></span>
          <span>{formatSignedPp(cell.shrunkAssociation)}<small>{formatSignedPpInterval(cell.shrunk95)}</small></span>
        </button>
      })}
      {!rows.length && <p>{lane.length ? 'No estimates in this direction.' : 'Too few games for an estimate.'}</p>}
    </section>)}
    {lane.length > 0 && lane.every(cell => cell.evidence === 'unclear') && <p>No matchup shows a clear advantage.</p>}
    {lane.length < 3 && thin.length > 0 && <section className="setup-thin">
      <h3>Other opponents · low sample</h3>
      {thin.slice(0, 4).map(cell => {
        const opponent = championCatalogEntry(index.champions, cell.otherChampionId)
        return <button type="button" key={opponent.id} onClick={() => onSelectChampion(role, opponent.id)}>
          <ChampionAvatar champion={opponent} patch={patch} />{opponent.name} · {cell.distinctGames} {cell.distinctGames === 1 ? 'game' : 'games'}
        </button>
      })}
    </section>}
  </div>
  return (
    <div className="ch-detail">
      <div className="setup-top">
        <button type="button" className="ch-back-link" onClick={onBack}>
          <ArrowLeft size={16} aria-hidden="true" /><span>Back</span>
        </button>
        <ChampionAvatar champion={champ} patch={patch} eager />
        <h1>{champ.name}</h1>
        {tier ? <TierMark tier={tier} /> : <span className="text-sm text-muted">Unrated</span>}
        {controls}
        {roleTabs}
        <nav className="setup-jumps" aria-label="Champion sections">
          {setup && !rolling && <><a href="#items">Items</a><a href="#runes">Runes</a></>}
          <a href="#counters">Counters</a>
          <a href="#countered-by">Countered by</a>
        </nav>
      </div>
      {setup && !rolling ? (
        <SetupView platform={index.meta.scope.platform} patch={patch} role={role} championId={detail.championId} matchups={matchups} />
      ) : (
        <>
          {setup && <p className="setup-unavailable">Select a patch to see builds and runes.</p>}
          {matchups}
        </>
      )}
      <MatchdayHeader
        headingLevel={2}
        media={<ChampionAvatar champion={champ} patch={patch} size="lg" eager />}
        title={champ.name}
        tags={
          <>
            <TagPlate>{ROLE_LABELS[activeRole]}</TagPlate>
            {!summary.supported ? <span className="md-verdict" data-verdict="thin">Low sample (&lt;{minRoleGames} games)</span> : null}
          </>
        }
        rail={
          <>
            <RailStat lead value={formatPct(summary.winRate)} label={<span title={`95% CI ${formatInterval(summary.wilson95)}`}>Win rate</span>} />
            <RailStat value={formatInt(summary.distinctGames)} label="Games" />
            <RailStat value={formatPct(summary.pickShare)} label="Pick share" />
            {summary.banRate !== null && <RailStat value={formatPct(summary.banRate)} label="Ban rate" />}
          </>
        }
      >
        <p className="md-head-meta ch-num">{formatInt(summary.wins)}W · {formatInt(summary.distinctGames - summary.wins)}L</p>
      </MatchdayHeader>

      <div className="ch-body">
        <div className="ch-subtabs ch-relations" role="group" aria-label="Champion pairings">
          <button type="button" className="ch-subtab" aria-pressed={relation === 'enemy'} onClick={() => setRelation('enemy')}>Matchups</button>
          <button type="button" className="ch-subtab" aria-pressed={relation === 'ally'} onClick={() => setRelation('ally')}>Synergies</button>
          <button type="button" className="ch-subtab" aria-pressed={relation === 'blind'} onClick={() => setRelation('blind')}>Blind pick</button>
        </div>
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

        <div className="ch-detail-grid">
          <GameLengthChart key={detail.championId + activeRole} buckets={roleDetail.durationResults} minimum={minCellGames} />
          <section aria-label="Observed final damage mix">
            <SectionHead level={2} title="Damage mix" />
            <div className="ch-slab">
              <DamageSplitBar
                physicalShare={roleDetail.damage?.physicalShare ?? null}
                magicShare={roleDetail.damage?.magicShare ?? null}
                trueShare={roleDetail.damage?.trueShare ?? null}
                large
                showLegend
              />
            </div>
          </section>

        </div>
      </div>
    </div>
  )
}
