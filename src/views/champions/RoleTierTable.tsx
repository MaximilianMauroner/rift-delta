import { ArrowDown, ArrowUp, ArrowUpDown, Search } from 'lucide-react'
import { useMemo, useState } from 'react'
import { Badge } from '../../components/ui/badge'
import { Input } from '../../components/ui/input'
import { Panel, PanelFooter, PanelHeader } from '../../components/ui/panel'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/table'
import { Tooltip, TooltipContent, TooltipTrigger } from '../../components/ui/tooltip'
import {
  CHAMPION_ROLES,
  ROLE_LABELS,
  championCatalogEntry,
  type PublishedChampionsIndex,
  type PublishedTierRow,
} from '../../domains/champions/published'
import type { Role } from '../../domains/champions/types'
import { ChampionAvatar, DamageSplitBar, WinRateWhisker } from './ChampionVisuals'
import { formatInt, formatPct, formatPp } from './format'

type SortKey = 'winRate' | 'lowerCi' | 'games' | 'pickShare' | 'blindRisk' | 'name'

function blindSortValue(row: PublishedTierRow): number {
  if (row.blindPick.laneExcessSd !== null) return row.blindPick.laneExcessSd
  if (row.blindPick.allEnemyDownsideRms !== null) return row.blindPick.allEnemyDownsideRms
  return Number.POSITIVE_INFINITY
}

export function RoleTierTable({
  index,
  role,
  onSelectRole,
  onSelectChampion,
}: {
  index: PublishedChampionsIndex
  role: Role
  onSelectRole: (role: Role) => void
  onSelectChampion: (role: Role, championId: number) => void
}) {
  const [search, setSearch] = useState('')
  const [showLowSample, setShowLowSample] = useState(false)
  const [sortKey, setSortKey] = useState<SortKey>('games')
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc')

  const roleSummary = index.roles.find(r => r.role === role)
  const patch = index.meta.scope.patch
  const minRoleGames = index.meta.thresholds.minRoleGames
  const minCellGames = index.meta.thresholds.minCellGames

  const roleRows = useMemo(() => index.tierRows.filter(row => row.role === role), [index.tierRows, role])
  const lowSampleCount = useMemo(() => roleRows.filter(row => !row.supported).length, [roleRows])

  const filteredRows = useMemo(() => {
    const q = search.trim().toLowerCase()
    const list = roleRows.filter(row => {
      const name = championCatalogEntry(index.champions, row.championId).name.toLowerCase()
      if (q) return name.includes(q)
      return showLowSample || row.supported
    })

    const dir = sortDir === 'asc' ? 1 : -1
    return [...list].sort((a, b) => {
      // Keep supported rows ahead of insufficient rows when browsing without a name filter
      if (!q && a.supported !== b.supported) return a.supported ? -1 : 1
      let cmp = 0
      if (sortKey === 'name') {
        const na = championCatalogEntry(index.champions, a.championId).name
        const nb = championCatalogEntry(index.champions, b.championId).name
        cmp = na.localeCompare(nb)
      } else if (sortKey === 'winRate') {
        cmp = (a.winRate ?? -1) - (b.winRate ?? -1)
      } else if (sortKey === 'lowerCi') {
        cmp = (a.wilson95?.[0] ?? -1) - (b.wilson95?.[0] ?? -1)
      } else if (sortKey === 'games') {
        cmp = a.distinctGames - b.distinctGames
      } else if (sortKey === 'pickShare') {
        cmp = a.pickShare - b.pickShare
      } else if (sortKey === 'blindRisk') {
        const va = blindSortValue(a)
        const vb = blindSortValue(b)
        const aMissing = !Number.isFinite(va)
        const bMissing = !Number.isFinite(vb)
        if (aMissing !== bMissing) return aMissing ? 1 : -1
        cmp = va - vb
      }
      if (cmp !== 0) return cmp * dir
      return b.distinctGames - a.distinctGames || a.championId - b.championId
    })
  }, [roleRows, index.champions, search, showLowSample, sortKey, sortDir])

  function toggleSort(key: SortKey) {
    if (sortKey === key) {
      setSortDir(prev => (prev === 'desc' ? 'asc' : 'desc'))
    } else {
      setSortKey(key)
      setSortDir(key === 'name' || key === 'blindRisk' ? 'asc' : 'desc')
    }
  }

  function renderSortIcon(key: SortKey) {
    if (sortKey !== key) return <ArrowUpDown size={12} aria-hidden="true" />
    return sortDir === 'desc' ? <ArrowDown size={12} aria-hidden="true" /> : <ArrowUp size={12} aria-hidden="true" />
  }

  return (
    <div className="grid gap-4">
      <div className="ch-toolbar">
        <div className="ch-role-tabs" role="group" aria-label="Role filter">
          {CHAMPION_ROLES.map(r => {
            const summary = index.roles.find(entry => entry.role === r)
            return (
              <button
                key={r}
                type="button"
                className="ch-role-tab"
                aria-pressed={role === r}
                onClick={() => onSelectRole(r)}
              >
                <span>{ROLE_LABELS[r]}</span>
                <span className="ch-role-count ch-num">{summary?.supportedChampions ?? 0}</span>
              </button>
            )
          })}
        </div>

        <div className="ch-filters">
          <label className="ch-search-box">
            <span className="sr-only">Filter champions</span>
            <Search size={14} aria-hidden="true" />
            <Input
              type="search"
              value={search}
              placeholder={`Search ${ROLE_LABELS[role]} champions`}
              onChange={event => setSearch(event.target.value)}
            />
          </label>
          <label className="ch-check">
            <input
              type="checkbox"
              checked={showLowSample}
              onChange={event => setShowLowSample(event.target.checked)}
            />
            <span className="ch-num">Include low-sample (&lt;{minRoleGames} games, {lowSampleCount})</span>
          </label>
        </div>
      </div>

      <Panel>
        <PanelHeader
          title={`${ROLE_LABELS[role]} role evidence`}
          description={
            roleSummary?.concentration.poolSize
              ? `${formatInt(roleSummary.supportedChampions)} champions with ≥${minRoleGames} games (${formatInt(roleSummary.observedChampions)} observed). Top ${roleSummary.concentration.poolSize} champions make up ${formatPct(roleSummary.concentration.cumulativeShare, 0)} of ${formatInt(roleSummary.totalAppearances)} role picks.`
              : `${formatInt(roleSummary?.observedChampions ?? 0)} observed champions in ${ROLE_LABELS[role]}.`
          }
          actions={
            <Badge variant="secondary" className="ch-num">
              {sortKey === 'games'
                ? 'Sorted by games played'
                : sortKey === 'lowerCi'
                  ? 'Sorted by lower 95% CI'
                  : sortKey === 'winRate'
                    ? 'Sorted by observed win rate'
                    : sortKey === 'pickShare'
                      ? 'Sorted by role pick share'
                      : sortKey === 'blindRisk'
                        ? 'Sorted by blind-pick risk'
                        : 'Sorted by champion name'}
            </Badge>
          }
        />

        <Table>
          <TableHeader className="bg-raised">
            <TableRow>
              <TableHead className="w-10">#</TableHead>
              <TableHead>
                <button type="button" className="ch-sort-btn" data-active={sortKey === 'name'} onClick={() => toggleSort('name')}>
                  Champion {renderSortIcon('name')}
                </button>
              </TableHead>
              <TableHead>
                <Tooltip>
                  <TooltipTrigger render={
                    <button type="button" className="ch-sort-btn" data-active={sortKey === 'winRate' || sortKey === 'lowerCi'} onClick={() => toggleSort('winRate')}>
                      Win rate &amp; 95% Wilson CI {renderSortIcon('winRate')}
                    </button>
                  } />
                  <TooltipContent>{index.meta.methods.winRate}</TooltipContent>
                </Tooltip>
              </TableHead>
              <TableHead className="text-right">
                <Tooltip>
                  <TooltipTrigger render={
                    <button type="button" className="ch-sort-btn" data-active={sortKey === 'lowerCi'} onClick={() => toggleSort('lowerCi')}>
                      Lower 95% {renderSortIcon('lowerCi')}
                    </button>
                  } />
                  <TooltipContent>Lower bound of the Wilson 95% confidence interval. Ranks well-sampled winners above noisy small-sample spikes.</TooltipContent>
                </Tooltip>
              </TableHead>
              <TableHead className="text-right">
                <button type="button" className="ch-sort-btn" data-active={sortKey === 'games'} onClick={() => toggleSort('games')}>
                  Games {renderSortIcon('games')}
                </button>
              </TableHead>
              <TableHead className="text-right">
                <Tooltip>
                  <TooltipTrigger render={
                    <button type="button" className="ch-sort-btn" data-active={sortKey === 'pickShare'} onClick={() => toggleSort('pickShare')}>
                      Pick share {renderSortIcon('pickShare')}
                    </button>
                  } />
                  <TooltipContent>{index.meta.methods.pickShare}</TooltipContent>
                </Tooltip>
              </TableHead>
              <TableHead className="text-right">
                <Tooltip>
                  <TooltipTrigger render={
                    <button type="button" className="ch-sort-btn" data-active={sortKey === 'blindRisk'} onClick={() => toggleSort('blindRisk')}>
                      Blind-pick risk {renderSortIcon('blindRisk')}
                    </button>
                  } />
                  <TooltipContent>{index.meta.methods.blindPick}</TooltipContent>
                </Tooltip>
              </TableHead>
              <TableHead>
                <Tooltip>
                  <TooltipTrigger render={<span>Damage</span>} />
                  <TooltipContent>{index.meta.methods.damage}</TooltipContent>
                </Tooltip>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {filteredRows.length === 0 ? (
              <TableRow>
                <TableCell colSpan={8} className="py-8 text-center text-muted">
                  No champions match &ldquo;{search}&rdquo; in {ROLE_LABELS[role]}. Clear the search or enable low-sample picks.
                </TableCell>
              </TableRow>
            ) : filteredRows.map((row, idx) => {
              const champ = championCatalogEntry(index.champions, row.championId)
              const bp = row.blindPick
              const hasLaneExcess = bp.laneExcessSd !== null
              const hasDownside = bp.allEnemyDownsideRms !== null

              return (
                <TableRow key={`${row.role}:${row.championId}`} className={row.supported ? undefined : 'ch-row-low'}>
                  <TableCell className="ch-num text-muted">{row.supported ? idx + 1 : '—'}</TableCell>
                  <TableCell>
                    <button
                      type="button"
                      className="ch-champ-btn"
                      onClick={() => onSelectChampion(row.role, row.championId)}
                    >
                      <ChampionAvatar champion={champ} patch={patch} size="md" />
                      <span>
                        <span className="ch-champ-name">{champ.name}</span>
                        {!row.supported ? (
                          <span className="ch-subline">Not enough data (&lt;{minRoleGames} games)</span>
                        ) : null}
                      </span>
                    </button>
                  </TableCell>
                  <TableCell>
                    <WinRateWhisker
                      winRate={row.winRate}
                      wilson95={row.wilson95}
                      insufficient={!row.supported}
                    />
                  </TableCell>
                  <TableCell className="ch-num-cell text-muted">
                    {row.wilson95 ? formatPct(row.wilson95[0]) : '—'}
                  </TableCell>
                  <TableCell className="ch-num-cell font-semibold text-text">
                    {formatInt(row.distinctGames)}
                  </TableCell>
                  <TableCell className="ch-num-cell">
                    <span>{formatPct(row.pickShare)}</span>
                    <span className="ch-subline">{formatPct(row.presence)} presence</span>
                  </TableCell>
                  <TableCell className="ch-num-cell">
                    {bp.status === 'insufficient' || (!hasLaneExcess && !hasDownside) ? (
                      <span className="ch-not-enough" title={`Requires at least 2 opponent matchups with ≥${minCellGames} games.`}>
                        Not enough data
                      </span>
                    ) : (
                      <div>
                        <span className="font-semibold text-text">
                          {hasLaneExcess
                            ? bp.laneExcessSd === 0
                              ? '0.0 pp exc'
                              : `${formatPp(bp.laneExcessSd)} exc`
                            : `${formatPp(bp.allEnemyDownsideRms)} down`}
                        </span>
                        <span className="ch-subline">
                          {hasDownside ? `Downside ${formatPp(bp.allEnemyDownsideRms)}` : `${bp.laneSupportedCells} lane cells`}
                          {hasLaneExcess && bp.laneCoverage !== null ? ` · ${formatPct(bp.laneCoverage, 0)} cov` : ''}
                        </span>
                      </div>
                    )}
                  </TableCell>
                  <TableCell className="w-24">
                    <DamageSplitBar
                      physicalShare={row.damage.physicalShare}
                      magicShare={row.damage.magicShare}
                      trueShare={row.damage.trueShare}
                    />
                  </TableCell>
                </TableRow>
              )
            })}
          </TableBody>
        </Table>

        <PanelFooter>
          <div className="ch-role-foot">
            <span>
              Click any champion to inspect lane &amp; cross-role matchups, synergies, blind-pick spread, similar profiles, damage split and duration strata.
            </span>
            <span>
              Whisker dot is colored green/red only when the full 95% Wilson interval clears 50%.
            </span>
          </div>
        </PanelFooter>
      </Panel>
    </div>
  )
}
