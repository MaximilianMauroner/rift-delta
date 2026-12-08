import { AlertTriangle, ArrowLeft, Search } from 'lucide-react'
import { useMemo, useState } from 'react'
import { Badge } from '../../components/ui/badge'
import { Input } from '../../components/ui/input'
import { Panel, PanelBody, PanelFooter, PanelHeader } from '../../components/ui/panel'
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
import { AssociationBar, ChampionAvatar, DamageSplitBar, WhiskerTrack, WinRateWhisker } from './ChampionVisuals'
import { associationTone, formatInt, formatInterval, formatPct, formatPp, formatSignedPp, winTone } from './format'

type MatchupScope = 'lane' | 'cross' | 'all'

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

type DisplayPairRow =
  | { kind: 'supported'; cell: PublishedSupportedCell; name: string }
  | { kind: 'insufficient'; cell: PublishedInsufficientCell; name: string }
  | { kind: 'unobserved'; otherRole: Role; otherChampionId: number; name: string }

function PairExtremes({
  titleBest,
  titleWorst,
  supported,
  index,
  patch,
  onNavigate,
}: {
  titleBest: string
  titleWorst: string
  supported: PublishedSupportedCell[]
  index: PublishedChampionsIndex
  patch: string
  onNavigate: (role: Role, championId: number) => void
}) {
  const best = useMemo(
    () => [...supported].sort((a, b) => b.association - a.association || b.distinctGames - a.distinctGames).slice(0, 5),
    [supported],
  )
  const worst = useMemo(
    () => [...supported].sort((a, b) => a.association - b.association || b.distinctGames - a.distinctGames).slice(0, 5),
    [supported],
  )

  const renderList = (items: PublishedSupportedCell[]) => {
    if (!items.length) {
      return <p className="text-xs text-muted">Not enough data (no cells meet the {index.meta.thresholds.minCellGames}-game minimum).</p>
    }
    return (
      <ul className="ch-extreme-list">
        {items.map(cell => {
          const champ = championCatalogEntry(index.champions, cell.otherChampionId)
          return (
            <li key={`${cell.otherRole}:${cell.otherChampionId}`} className="ch-extreme-item">
              <button
                type="button"
                className="ch-champ-btn ch-extreme-id"
                onClick={() => onNavigate(cell.otherRole, cell.otherChampionId)}
              >
                <ChampionAvatar champion={champ} patch={patch} size="sm" eager />
                <span className="ch-extreme-name">
                  <strong className="ch-champ-name">{champ.name}</strong>
                  <small className="ch-num">{ROLE_LABELS[cell.otherRole]} · {formatInt(cell.distinctGames)}g</small>
                </span>
              </button>
              <div className="ch-extreme-stats ch-num">
                <span className="ch-assoc-val" data-tone={associationTone(cell.association)}>
                  {formatSignedPp(cell.association)}
                </span>
                <span className="ch-wr-ci" title={`Odds baseline ${formatPct(cell.expectedProbability)}`}>
                  {formatPct(cell.winRate)} ({formatInterval(cell.wilson95)})
                </span>
              </div>
            </li>
          )
        })}
      </ul>
    )
  }

  return (
    <div className="ch-extremes">
      <div className="ch-extreme-col">
        <div className="ch-extreme-head">
          <span>{titleBest}</span>
          <span>Assoc · WR (95% CI)</span>
        </div>
        {renderList(best)}
      </div>
      <div className="ch-extreme-col">
        <div className="ch-extreme-head">
          <span>{titleWorst}</span>
          <span>Assoc · WR (95% CI)</span>
        </div>
        {renderList(worst)}
      </div>
    </div>
  )
}

function PairTableSection({
  title,
  description,
  methodNote,
  relation,
  focalRole,
  focalChampionId,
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

  const minCellGames = index.meta.thresholds.minCellGames

  const scopedSupported = useMemo(
    () => supported.filter(c => matchesPairScope(c.otherRole, relation, scope, roleFilter, focalRole)),
    [supported, scope, roleFilter, relation, focalRole],
  )
  const scopedInsufficient = useMemo(
    () => insufficient.filter(c => matchesPairScope(c.otherRole, relation, scope, roleFilter, focalRole)),
    [insufficient, scope, roleFilter, relation, focalRole],
  )

  const rows: DisplayPairRow[] = useMemo(() => {
    const q = search.trim().toLowerCase()
    const out: DisplayPairRow[] = []
    const seen = new Set<string>()

    for (const cell of scopedSupported) {
      const name = championCatalogEntry(index.champions, cell.otherChampionId).name
      if (q && !name.toLowerCase().includes(q)) continue
      out.push({ kind: 'supported', cell, name })
      seen.add(`${cell.otherRole}:${cell.otherChampionId}`)
    }

    if (showInsufficient || q) {
      const sortedInsuff = [...scopedInsufficient].sort((a, b) => b.distinctGames - a.distinctGames || a.otherChampionId - b.otherChampionId)
      for (const cell of sortedInsuff) {
        const name = championCatalogEntry(index.champions, cell.otherChampionId).name
        if (q && !name.toLowerCase().includes(q)) continue
        out.push({ kind: 'insufficient', cell, name })
        seen.add(`${cell.otherRole}:${cell.otherChampionId}`)
      }
    }

    // If user explicitly searched for an opponent/ally with 0 observed games in this scope, show "Not enough data (0 games)" rather than silence.
    if (q) {
      for (const tierRow of index.tierRows) {
        if (tierRow.championId === focalChampionId) continue
        if (relation === 'ally' && tierRow.role === focalRole) continue
        if (!matchesPairScope(tierRow.role, relation, scope, roleFilter, focalRole)) continue
        const k = `${tierRow.role}:${tierRow.championId}`
        if (seen.has(k)) continue
        const name = championCatalogEntry(index.champions, tierRow.championId).name
        if (!name.toLowerCase().includes(q)) continue
        out.push({ kind: 'unobserved', otherRole: tierRow.role, otherChampionId: tierRow.championId, name })
        seen.add(k)
      }
    }

    return out
  }, [scopedSupported, scopedInsufficient, search, showInsufficient, index.champions, index.tierRows, focalChampionId, focalRole, relation, scope, roleFilter])

  const selectableRoles = relation === 'enemy'
    ? scope === 'cross'
      ? CHAMPION_ROLES.filter(r => r !== focalRole)
      : CHAMPION_ROLES
    : CHAMPION_ROLES.filter(r => r !== focalRole)

  return (
    <Panel>
      <PanelHeader
        title={title}
        description={description}
        actions={
          <Badge variant="secondary" className="ch-num">
            {formatInt(scopedSupported.length)} supported · {formatInt(scopedInsufficient.length)} low-n
          </Badge>
        }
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
          <span className="ch-num">Show &lt;{minCellGames}g cells ({scopedInsufficient.length})</span>
        </label>
      </div>

      <PairExtremes
        titleBest={relation === 'enemy' ? 'Best matchups' : 'Strongest synergies'}
        titleWorst={relation === 'enemy' ? 'Toughest matchups' : 'Weakest pairings'}
        supported={scopedSupported}
        index={index}
        patch={patch}
        onNavigate={onNavigate}
      />

      <div className="ch-table-scroll">
        <Table>
          <TableHeader className="bg-raised">
            <TableRow>
              <TableHead>{relation === 'enemy' ? 'Opponent' : 'Ally'}</TableHead>
              <TableHead>Role</TableHead>
              <TableHead>Association vs baseline</TableHead>
              <TableHead>Observed WR (95% CI)</TableHead>
              <TableHead className="text-right">Baseline</TableHead>
              <TableHead className="text-right">Games</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.length === 0 ? (
              <TableRow>
                <TableCell colSpan={6} className="py-6 text-center text-muted">
                  Not enough data for this filter. Enable &ldquo;Show &lt;{minCellGames}g cells&rdquo; to inspect sparse pairings.
                </TableCell>
              </TableRow>
            ) : rows.map(row => {
              if (row.kind === 'supported') {
                const { cell } = row
                const champ = championCatalogEntry(index.champions, cell.otherChampionId)
                return (
                  <TableRow key={`sup:${cell.otherRole}:${cell.otherChampionId}`}>
                    <TableCell>
                      <button type="button" className="ch-champ-btn" onClick={() => onNavigate(cell.otherRole, cell.otherChampionId)}>
                        <ChampionAvatar champion={champ} patch={patch} size="sm" eager />
                        <span className="ch-champ-name">{champ.name}</span>
                      </button>
                    </TableCell>
                    <TableCell className="text-muted">{ROLE_LABELS[cell.otherRole]}</TableCell>
                    <TableCell><AssociationBar association={cell.association} /></TableCell>
                    <TableCell className="ch-num">
                      <span className="ch-wr-point" data-tone={winTone(cell.wilson95)}>{formatPct(cell.winRate)}</span>
                      <span className="ch-subline">95% CI {formatInterval(cell.wilson95)}</span>
                    </TableCell>
                    <TableCell className="ch-num-cell text-muted">{formatPct(cell.expectedProbability)}</TableCell>
                    <TableCell className="ch-num-cell font-semibold text-text">{formatInt(cell.distinctGames)}</TableCell>
                  </TableRow>
                )
              }

              if (row.kind === 'insufficient') {
                const { cell } = row
                const champ = championCatalogEntry(index.champions, cell.otherChampionId)
                return (
                  <TableRow key={`ins:${cell.otherRole}:${cell.otherChampionId}`} className="ch-row-low">
                    <TableCell>
                      <button type="button" className="ch-champ-btn" onClick={() => onNavigate(cell.otherRole, cell.otherChampionId)}>
                        <ChampionAvatar champion={champ} patch={patch} size="sm" eager />
                        <span className="ch-champ-name">{champ.name}</span>
                      </button>
                    </TableCell>
                    <TableCell className="text-muted">{ROLE_LABELS[cell.otherRole]}</TableCell>
                    <TableCell>
                      <span className="ch-not-enough">Not enough data (&lt;{minCellGames}g)</span>
                    </TableCell>
                    <TableCell className="ch-num text-muted">
                      {cell.winRate !== null ? `${formatPct(cell.winRate)} (${formatInterval(cell.wilson95)})` : '—'}
                    </TableCell>
                    <TableCell className="ch-num-cell text-muted">—</TableCell>
                    <TableCell className="ch-num-cell text-muted">{formatInt(cell.distinctGames)}</TableCell>
                  </TableRow>
                )
              }

              const champ = championCatalogEntry(index.champions, row.otherChampionId)
              return (
                <TableRow key={`unobs:${row.otherRole}:${row.otherChampionId}`} className="ch-row-low">
                  <TableCell>
                    <button type="button" className="ch-champ-btn" onClick={() => onNavigate(row.otherRole, row.otherChampionId)}>
                      <ChampionAvatar champion={champ} patch={patch} size="sm" eager />
                      <span className="ch-champ-name">{champ.name}</span>
                    </button>
                  </TableCell>
                  <TableCell className="text-muted">{ROLE_LABELS[row.otherRole]}</TableCell>
                  <TableCell>
                    <span className="ch-not-enough">Not enough data (0 games)</span>
                  </TableCell>
                  <TableCell className="text-muted">—</TableCell>
                  <TableCell className="ch-num-cell text-muted">—</TableCell>
                  <TableCell className="ch-num-cell text-muted">0</TableCell>
                </TableRow>
              )
            })}
          </TableBody>
        </Table>
      </div>

      <PanelFooter>
        <p className="ch-method-foot">{methodNote}</p>
      </PanelFooter>
    </Panel>
  )
}

export function ChampionDetailView({
  index,
  detail,
  role,
  onSelectRole,
  onSelectChampion,
  onBack,
}: {
  index: PublishedChampionsIndex
  detail: PublishedChampionDetail
  role: Role
  onSelectRole: (role: Role) => void
  onSelectChampion: (role: Role, championId: number) => void
  onBack: () => void
}) {
  const patch = index.meta.scope.patch
  const champ = championCatalogEntry(index.champions, detail.championId)
  const roleDetail: PublishedChampionRoleDetail | undefined =
    detail.roles.find(r => r.role === role) ?? detail.roles[0]

  if (!roleDetail) {
    return (
      <Panel>
        <PanelBody>
          <p className="text-sm text-muted">No observed role data for {champ.name} in this cohort.</p>
        </PanelBody>
      </Panel>
    )
  }

  const activeRole = roleDetail.role
  const summary = roleDetail.summary
  const bp = summary.blindPick
  const enemyVar = roleDetail.variability.enemy
  const minCellGames = index.meta.thresholds.minCellGames

  return (
    <div className="grid gap-4">
      <div className="ch-detail-bar">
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

        <div className="ch-role-pills" role="group" aria-label="Observed roles for champion">
          {detail.roles.map(entry => (
            <button
              key={entry.role}
              type="button"
              className="ch-role-pill ch-num"
              aria-current={entry.role === activeRole ? 'true' : undefined}
              onClick={() => onSelectRole(entry.role)}
            >
              <span>{ROLE_LABELS[entry.role]}</span>
              <span className="text-muted">{formatInt(entry.summary.distinctGames)}</span>
            </button>
          ))}
        </div>
      </div>

      {/* Champion Hero Panel */}
      <Panel>
        <div className="ch-hero-head">
          <ChampionAvatar champion={champ} patch={patch} size="lg" eager />
          <div className="ch-hero-title">
            <h2>
              <span>{champ.name}</span>
              <Badge variant="rank">{ROLE_LABELS[activeRole]}</Badge>
              {!summary.supported ? <Badge variant="warning">Low sample (&lt;{index.meta.thresholds.minRoleGames} games)</Badge> : null}
            </h2>
            <p className="ch-hero-subtitle ch-num">
              {formatInt(summary.wins)} wins – {formatInt(summary.distinctGames - summary.wins)} losses in {ROLE_LABELS[activeRole]} · Champion ID #{champ.id}
            </p>
          </div>
        </div>

        <dl className="ch-hero-ribbon ch-num">
          <div className="ch-hero-stat">
            <dt>Observed win rate</dt>
            <dd className="ch-hero-figure" data-tone={summary.supported ? winTone(summary.wilson95) : 'neutral'}>
              {formatPct(summary.winRate)}
            </dd>
            <dd className="ch-hero-note">
              Wilson 95% CI {formatInterval(summary.wilson95)}
            </dd>
            <dd className="pt-1">
              <WhiskerTrack winRate={summary.winRate} wilson95={summary.wilson95} insufficient={!summary.supported} />
            </dd>
          </div>

          <div className="ch-hero-stat">
            <dt>Games &amp; pick share</dt>
            <dd className="ch-hero-figure">{formatInt(summary.distinctGames)}</dd>
            <dd className="ch-hero-note">
              {formatPct(summary.pickShare)} of {ROLE_LABELS[activeRole]} picks · {formatPct(summary.presence)} match presence
            </dd>
          </div>

          <div className="ch-hero-stat">
            <dt>Blind-pick spread</dt>
            <dd className="ch-hero-figure">
              {bp.laneExcessSd !== null
                ? formatPp(bp.laneExcessSd)
                : bp.allEnemyDownsideRms !== null
                  ? formatPp(bp.allEnemyDownsideRms)
                  : 'Not enough data'}
            </dd>
            <dd className="ch-hero-note">
              {bp.laneExcessSd !== null
                ? `Lane excess SD (${bp.laneSupportedCells} lane cells, ${formatPct(bp.laneCoverage, 0)} cov)${bp.allEnemyDownsideRms !== null ? ` · Downside RMS ${formatPp(bp.allEnemyDownsideRms)}` : ''}`
                : bp.allEnemyDownsideRms !== null
                  ? `All-enemy downside RMS (${bp.allEnemySupportedCells} supported cells)`
                  : `Fewer than 2 opponent matchups with ≥${minCellGames} games`}
            </dd>
          </div>

          <div className="ch-hero-stat">
            <dt>Observed final damage</dt>
            <dd className="pt-1">
              <DamageSplitBar
                physicalShare={summary.damage.physicalShare}
                magicShare={summary.damage.magicShare}
                trueShare={summary.damage.trueShare}
                large
                showLegend
              />
            </dd>
            <dd className="ch-hero-note">
              {formatInt(summary.damage.observedDamageGames)} games with telemetry ({formatInt(summary.damage.missingDamageGames)} missing)
            </dd>
          </div>
        </dl>
      </Panel>

      <div className="ch-detail-grid">
        {/* LEFT COLUMN: Matchups & Synergies */}
        <div className="ch-detail-col">
          <PairTableSection
            key={`enemy:${activeRole}:${detail.championId}`}
            title="Enemy matchups"
            description={`Lane (vs ${ROLE_LABELS[activeRole]}) and cross-role matchups with observed win rate, Wilson 95% interval, and Jeffreys odds baseline association.`}
            methodNote={index.meta.methods.association}
            relation="enemy"
            focalRole={activeRole}
            focalChampionId={detail.championId}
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
            supported={roleDetail.allySupported}
            insufficient={roleDetail.allyInsufficient}
            index={index}
            patch={patch}
            onNavigate={onSelectChampion}
          />
        </div>

        {/* RIGHT COLUMN: Blind-pick variability, Similarity, Damage, Duration */}
        <div className="ch-detail-col">
          {/* Blind-pick variability */}
          <Panel>
            <PanelHeader
              title="Blind-pick variability"
              description="Separates matchup sensitivity from mean win rate using disjoint within-role excess spread and overall enemy downside RMS."
            />
            <PanelBody>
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
                <TableHeader className="bg-raised">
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
            </PanelBody>
            <PanelFooter>
              <p className="ch-method-foot">
                {index.meta.methods.blindPick}{' '}
                {enemyVar?.correctionUnavailableReason ?? ''}
              </p>
            </PanelFooter>
          </Panel>

          {/* Similar champions */}
          <Panel>
            <PanelHeader
              title={`Similar ${ROLE_LABELS[activeRole]} champions`}
              description="Ranked by lowest matchup-association distance (RMSE) across shared supported enemies, with the observed reason for each."
            />
            <PanelBody>
              {roleDetail.similarChampions.length === 0 ? (
                <p className="text-xs text-muted">
                  Not enough data: fewer than {index.meta.thresholds.minSimilarityDimensions} shared supported enemy matchups with other {ROLE_LABELS[activeRole]} champions.
                </p>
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
                            <ChampionAvatar champion={peer} patch={patch} size="sm" eager />
                            <span className="ch-champ-name">{peer.name}</span>
                          </button>
                          <div className="ch-similar-metrics ch-num">
                            <Badge variant="secondary">RMSE {formatPp(sim.associationRmse)}</Badge>
                            <Badge variant="secondary">
                              {sim.centeredCorrelation !== null ? `r = ${sim.centeredCorrelation.toFixed(2)}` : 'r = n/a'}
                            </Badge>
                            <Badge variant="event">{sim.commonOpponentDimensions} shared</Badge>
                          </div>
                        </div>
                        <p className="ch-similar-reason">{sim.reason}</p>
                      </li>
                    )
                  })}
                </ul>
              )}
            </PanelBody>
            <PanelFooter>
              <p className="ch-method-foot">{index.meta.methods.similarity}</p>
            </PanelFooter>
          </Panel>

          {/* Damage profile */}
          <Panel>
            <PanelHeader
              title="Observed final damage profile"
              description="Summed champion damage dealt at match end across games with telemetry."
            />
            <PanelBody>
              <DamageSplitBar
                physicalShare={roleDetail.damage?.physicalShare ?? null}
                magicShare={roleDetail.damage?.magicShare ?? null}
                trueShare={roleDetail.damage?.trueShare ?? null}
                large
                showLegend
              />
              <p className="mt-2.5 text-xs text-muted ch-num">
                Observed in {formatInt(roleDetail.damage?.observedDamageGames ?? 0)} of {formatInt(roleDetail.damage?.distinctGames ?? summary.distinctGames)} games
                {roleDetail.damage && roleDetail.damage.missingDamageGames > 0
                  ? ` (${formatInt(roleDetail.damage.missingDamageGames)} missing telemetry)`
                  : ''}.
              </p>
            </PanelBody>
            <PanelFooter>
              <p className="ch-method-foot">{index.meta.methods.damage}</p>
            </PanelFooter>
          </Panel>

          {/* Duration results — explicitly NOT scaling */}
          <Panel>
            <PanelHeader
              title="Results by completed game length"
              description="Observed win rate grouped by final match duration."
              actions={<Badge variant="warning">Not evidence of scaling</Badge>}
            />
            <PanelBody>
              <div className="ch-not-scaling-banner" role="note">
                <AlertTriangle size={15} aria-hidden="true" />
                <span>
                  <strong>Not evidence of scaling:</strong> Final duration is an outcome-dependent selection (early snowballs finish fast; comebacks run long). This chart does not measure champion power growth or late-game strength.
                </span>
              </div>
              <div className="ch-duration-rows">
                {roleDetail.durationResults.map(bucket => {
                  const low = bucket.distinctGames < minCellGames
                  return (
                    <div key={bucket.window} className="ch-duration-row">
                      <span className="ch-duration-label ch-num">{bucket.window}</span>
                      <WinRateWhisker
                        winRate={bucket.winRate}
                        wilson95={bucket.wilson95}
                        insufficient={low}
                      />
                      <span className="ch-duration-games ch-num">{formatInt(bucket.distinctGames)}g</span>
                    </div>
                  )
                })}
              </div>
            </PanelBody>
            <PanelFooter>
              <p className="ch-method-foot">{index.meta.methods.duration}</p>
            </PanelFooter>
          </Panel>
        </div>
      </div>
    </div>
  )
}
