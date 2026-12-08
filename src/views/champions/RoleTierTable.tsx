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
import { sortTierRows, type TierSortKey } from './ranking'

function BlindPickCell({ row }: { row: PublishedTierRow }) {
  const bp = row.blindPick
  if (bp.status !== 'estimated' || bp.spread === null || bp.spread95 === null) {
    return (
      <span className="ch-not-enough" title={bp.unresolvedReason ?? undefined}>
        Unresolved
        <span className="ch-subline">{bp.opponents} lane opp. · {formatPct(bp.coverage, 0)} cov</span>
      </span>
    )
  }
  return (
    <div title={`Lane matchup spread: estimate ${formatPp(bp.spread)}, 95% interval ${formatPp(bp.spread95[0])} to ${formatPp(bp.spread95[1])}`}>
      <span className="font-semibold text-text">≤ {formatPp(bp.spread95[1])}</span>
      <span className="ch-subline">est. {formatPp(bp.spread)} · {bp.opponents} opp. · {formatPct(bp.coverage, 0)} cov</span>
    </div>
  )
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
  const [sortKey, setSortKey] = useState<TierSortKey>('games')
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc')

  const roleSummary = index.roles.find(r => r.role === role)
  const patch = index.meta.scope.patch
  const minRoleGames = index.meta.thresholds.minRoleGames

  const roleRows = useMemo(() => index.tierRows.filter(row => row.role === role), [index.tierRows, role])
  const lowSampleCount = useMemo(() => roleRows.filter(row => !row.supported).length, [roleRows])

  const filteredRows = useMemo(() => {
    const q = search.trim().toLowerCase()
    const list = roleRows.filter(row => {
      const name = championCatalogEntry(index.champions, row.championId).name.toLowerCase()
      if (q) return name.includes(q)
      return showLowSample || row.supported
    })

    // Keep supported rows ahead of insufficient rows when browsing without a name filter
    return sortTierRows(list, sortKey, sortDir, id => championCatalogEntry(index.champions, id).name, !q)
  }, [roleRows, index.champions, search, showLowSample, sortKey, sortDir])

  function toggleSort(key: TierSortKey) {
    if (sortKey === key) {
      setSortDir(prev => (prev === 'desc' ? 'asc' : 'desc'))
    } else {
      setSortKey(key)
      setSortDir(key === 'name' || key === 'blindRisk' ? 'asc' : 'desc')
    }
  }

  function renderSortIcon(key: TierSortKey) {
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
                        ? 'Sorted by blind-pick risk (95% upper bound, unresolved last)'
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
                  <TooltipContent>Lower bound of the 95% interval after the repeated-player adjustment. Ranks well-sampled winners above noisy small-sample spikes.</TooltipContent>
                </Tooltip>
              </TableHead>
              <TableHead className="text-right">
                <Tooltip>
                  <TooltipTrigger render={
                    <button type="button" className="ch-sort-btn" data-active={sortKey === 'games'} onClick={() => toggleSort('games')}>
                      Games {renderSortIcon('games')}
                    </button>
                  } />
                  <TooltipContent>{index.meta.methods.clustering} The subline shows the effective number of independent games when repeated players matter.</TooltipContent>
                </Tooltip>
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
                  <TooltipTrigger render={<span>Damage mix</span>} />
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
                    {row.designEffect >= 1.05 ? (
                      <span className="ch-subline font-normal" title={`Design effect ${row.designEffect.toFixed(2)} from repeated players`}>
                        ≈{formatInt(Math.round(row.effectiveGames))} effective
                      </span>
                    ) : null}
                  </TableCell>
                  <TableCell className="ch-num-cell">
                    <span>{formatPct(row.pickShare)}</span>
                    <span className="ch-subline">{formatPct(row.presence)} presence</span>
                  </TableCell>
                  <TableCell className="ch-num-cell">
                    <BlindPickCell row={row} />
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
              Whisker dot is colored green/red only when the full 95% interval, widened for repeated players, clears 50%. Blind-pick risk is the 95% upper bound of the lane matchup spread; &ldquo;est.&rdquo; is the noise-corrected point estimate.
            </span>
          </div>
        </PanelFooter>
      </Panel>
    </div>
  )
}
