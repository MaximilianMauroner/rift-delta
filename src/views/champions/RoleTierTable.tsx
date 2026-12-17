import { queryEnum, queryParam, useQuerySync } from '../../browser/navigation'
import { ChampionAvatar } from './ChampionAvatar'
import { ArrowDown, ArrowUp, ArrowUpDown, CircleHelp } from 'lucide-react'
import { useMemo, useState } from 'react'
import { HazeAxis, StatePlate, VerdictPlate } from '../../components/matchday'
import { Button } from '../../components/ui/button'
import { ExplainTerm, ExplainTerms } from '../../components/ui/explain'
import { RoleMark } from './ChampionFilters'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/table'
import { Tooltip, TooltipContent, TooltipTrigger } from '../../components/ui/tooltip'
import {
  ROLE_LABELS,
  championCatalogEntry,
  type PublishedChampionsIndex,
} from '../../domains/champions/published'
import { ROLES, type Role } from '../../domains/champions/types'
import { BlindPickCell, DamageSplitBar, TierMark, WhiskerTrack } from './ChampionVisuals'
import { RATE_AXIS, formatInt, formatInterval, formatPct } from './format'
import { gameTiers, sortTierRows, TIER_BANDS, type TierSortKey } from './ranking'
import { RATE_WORDS, tierVerdict } from './verdict'

export function RoleTierTable({
  search,
  clearSearch,
  index,
  role,
  onSelectChampion,
}: {
  search: string
  clearSearch: () => void
  index: PublishedChampionsIndex
  role: Role | '*'
  onSelectChampion: (role: Role, championId: number) => void
}) {
  const all = role === '*'
  const roleLabel = all ? 'all roles' : ROLE_LABELS[role]
  const tiers = useMemo(() => new Map(ROLES.map(lane => [lane, gameTiers(index.tierRows, lane)])), [index.tierRows])
  const [showLowSample, setShowLowSample] = useState(() => queryParam('low') === '1')
  const [expanded, setExpanded] = useState(() => queryParam('more') === '1')
  const [showGuide, setShowGuide] = useState(false)
  const adjusted = index.tierRows.some(row => (all || row.role === role) && row.supported && Number.isFinite(row.adjustedWinRate))
  const tierSort = adjusted ? 'adjusted' : 'lowerCi'
  const [sortKey, setSortKey] = useState<TierSortKey>(() => queryEnum('sort', ['games', 'winRate', 'lowerCi', 'pickShare', 'banRate', 'blindRisk', 'name'] as const, tierSort))
  const [sortDir, setSortDir] = useState(() => queryEnum('dir', ['asc', 'desc'] as const, 'desc'))
  useQuerySync('champions', {
    low: showLowSample ? '1' : '', more: expanded ? '1' : '',
    sort: sortKey === tierSort ? '' : sortKey, dir: sortDir === 'asc' ? 'asc' : '',
  })

  const separates = index.roles.find(r => r.role === role)?.laneSpread?.separatesChampions
  const bestBlind = sortKey === 'blindRisk' && sortDir === 'asc'
  const patch = index.meta.scope.patch
  const minRoleGames = index.meta.thresholds.minRoleGames

  const roleRows = useMemo(() => all ? index.tierRows : index.tierRows.filter(row => row.role === role), [all, index.tierRows, role])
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

  const sortLabel = sortKey === 'games'
    ? 'Sorted by games played'
    : sortKey === tierSort
      ? adjusted ? 'Ranked by win chance against the same opponents and experience mix' : 'Ranked by the low end of each likely win rate (95% range)'
        : sortKey === 'banRate' ? 'Sorted by ban rate'
      : sortKey === 'winRate'
        ? 'Sorted by observed win rate'
        : sortKey === 'pickShare'
          ? 'Sorted by role pick share'
          : sortKey === 'blindRisk'
            ? bestBlind ? 'Lowest matchup risk first' : 'Highest matchup risk first'
            : 'Sorted by champion name'

  return (
    <div className="ch-tier" data-expanded={expanded}>
      <div className="ch-body">
        <div className="ch-list-tools">
          <label className="ch-check">
            <input
              type="checkbox"
              checked={showLowSample}
              onChange={event => setShowLowSample(event.target.checked)}
            />
            <span className="ch-num">Include &lt;{minRoleGames} games</span>
          </label>
          <button type="button" className="ch-guide-toggle" aria-expanded={showGuide} aria-controls="ch-guide" onClick={() => setShowGuide(!showGuide)}>
            <CircleHelp size={14} aria-hidden="true" />
            How to read this
          </button>
          <span className="ch-sort-note ch-num" aria-live="polite">{sortLabel}</span>
          <Button variant="tab" aria-pressed={expanded} onClick={() => setExpanded(!expanded)}>More stats</Button>
        </div>

        {showGuide && (
          <div className="ch-guide" id="ch-guide">
            <ExplainTerms>
              {adjusted
                ? <ExplainTerm term="Adj. win">Win chance against the same opponents at the same experience levels, so a champion played mostly into easy matchups is not flattered.</ExplainTerm>
                : <ExplainTerm term="Low end">The bottom of the 95% range below. Order and tiers use it, so a champion needs both a high win rate and enough games to rank high.</ExplainTerm>}
              <ExplainTerm term="Win rate">Share of games won in this role.</ExplainTerm>
              <ExplainTerm term="95% range">The dot is the win rate; the bar is where the true win rate most likely sits. A wide bar means few games, so less certainty. The thin line marks 50%. The scale is zoomed to {Math.round(RATE_AXIS.min * 100)}–{Math.round(RATE_AXIS.max * 100)}%, so an arrow at a bar's end means its range runs past the edge.</ExplainTerm>
              <ExplainTerm term="Pick, Ban">How often it was picked in this role, and how often it was banned.</ExplainTerm>
            </ExplainTerms>
            <p className="mt-3">We assign tiers within {all ? 'each role' : roleLabel} for the selected region and period by {adjusted ? 'win chance against the same opponents at the same experience levels.' : 'the low end of their observed 95% win-rate range.'} Fewer than {minRoleGames} games means no tier.</p>
            {index.meta.scope.platform === 'ALL' && <p>{index.meta.methods.winRate} Choose a region for matchup and damage data.</p>}
            <div>
              {TIER_BANDS.map(({ tier, through }, i) => (
                <span key={tier}><TierMark tier={tier} />{i ? `${TIER_BANDS[i - 1].through}–${through}%` : `Top ${through}%`}</span>
              ))}
            </div>
          </div>
        )}
        {sortKey === 'blindRisk' && (
          <p className="mb-3 text-sm text-muted" role="status">
            Lower means steadier matchups. {!separates && 'Differences are uncertain.'}
          </p>
        )}
        <Table className="ch-tier-table" containerClassName="ch-table-scroll">
          <TableHeader>
            <TableRow>
              <TableHead className="w-10 text-right">#</TableHead>
              <TableHead className="ch-col-champ">
                <button type="button" className="ch-sort-btn" data-active={sortKey === 'name'} onClick={() => toggleSort('name')}>
                  Champion {renderSortIcon('name')}
                </button>
              </TableHead>
              {all && <TableHead className="ch-col-role">Role</TableHead>}
              {/* The lead column carries aria-sort for this key; tiers follow it, so one sorted column is announced. */}
              <TableHead className="ch-col-tier">
                <button type="button" className="ch-sort-btn" data-active={sortKey === tierSort} onClick={() => toggleSort(tierSort)}>
                  Tier {renderSortIcon(tierSort)}
                </button>
              </TableHead>
              {/* The ranked value leads the row, so the order reads from the numbers. */}
              <TableHead className="text-right ch-lead" aria-sort={sortKey === tierSort ? sortDir === 'asc' ? 'ascending' : 'descending' : undefined}>
                <Tooltip>
                  <TooltipTrigger render={
                    <button type="button" className="ch-sort-btn" data-active={sortKey === tierSort} onClick={() => toggleSort(tierSort)}>
                      {adjusted ? 'Adj. win' : 'Low end'} {renderSortIcon(tierSort)}
                    </button>
                  } />
                  <TooltipContent>{adjusted ? 'Win chance against the same opponents and experience mix. Tiers follow it.' : 'Low end of the 95% win-rate range. Tiers follow it.'}</TooltipContent>
                </Tooltip>
              </TableHead>
              <TableHead className="text-right ch-extra" aria-sort={sortKey === 'blindRisk' ? sortDir === 'asc' ? 'ascending' : 'descending' : undefined}>
                <Tooltip>
                  <TooltipTrigger render={
                    <button type="button" className="ch-sort-btn" data-active={sortKey === 'blindRisk'} onClick={() => toggleSort('blindRisk')}>
                      Blind-pick risk {renderSortIcon('blindRisk')}
                    </button>
                  } />
                  <TooltipContent>Lower means steadier matchups</TooltipContent>
                </Tooltip>
              </TableHead>
              <TableHead className="text-right ch-win">
                <Tooltip>
                  <TooltipTrigger render={
                    <button type="button" className="ch-sort-btn" data-active={sortKey === 'winRate'} onClick={() => toggleSort('winRate')}>
                      <span>Win<span className="ch-rate-label"> rate</span></span> {renderSortIcon('winRate')}
                    </button>
                  } />
                  <TooltipContent>Win rate in this role</TooltipContent>
                </Tooltip>
              </TableHead>
              <TableHead className="ch-col-bar">
                95% win-rate range
                <HazeAxis ticks={[0.4, 0.5, 0.6]} min={RATE_AXIS.min} max={RATE_AXIS.max} format={tick => `${Math.round(tick * 100)}%`} />
              </TableHead>
              <TableHead className="text-right ch-bounds">95% range</TableHead>
              <TableHead className="text-right ch-games">
                <Tooltip>
                  <TooltipTrigger render={
                    <button type="button" className="ch-sort-btn" data-active={sortKey === 'games'} onClick={() => toggleSort('games')}>
                      Games {renderSortIcon('games')}
                    </button>
                  } />
                  <TooltipContent>Games in this role</TooltipContent>
                </Tooltip>
              </TableHead>
              <TableHead className="text-right ch-picks">
                <Tooltip>
                  <TooltipTrigger render={
                    <button type="button" className="ch-sort-btn" data-active={sortKey === 'pickShare'} onClick={() => toggleSort('pickShare')}>
                      Pick {renderSortIcon('pickShare')}
                    </button>
                  } />
                  <TooltipContent>Share of role picks</TooltipContent>
                </Tooltip>
              </TableHead>
              <TableHead className="text-right ch-bans">
                <button type="button" className="ch-sort-btn" data-active={sortKey === 'banRate'} onClick={() => toggleSort('banRate')}>
                  Ban {renderSortIcon('banRate')}
                </button>
              </TableHead>
              <TableHead className="ch-mix">
                <Tooltip>
                  <TooltipTrigger render={<span>Damage mix</span>} />
                  <TooltipContent>Physical · Magic · True</TooltipContent>
                </Tooltip>
              </TableHead>
              <TableHead className="ch-extra">Against 50%</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {filteredRows.length === 0 ? (
              <TableRow className="ch-row-empty">
                <TableCell colSpan={all ? 14 : 13}>
                  <StatePlate
                    title={search.trim() ? `No ${all ? '' : roleLabel + ' '}champion matches “${search}”` : `No ${all ? '' : roleLabel + ' '}champion has ${minRoleGames} games yet`}
                    actions={
                      <>
                        {search.trim() ? <Button type="button" variant="outline" onClick={clearSearch}>Clear the search</Button> : null}
                        {!showLowSample && lowSampleCount > 0 ? <Button type="button" variant="outline" onClick={() => setShowLowSample(true)}>Include {lowSampleCount} low-sample picks</Button> : null}
                      </>
                    }
                  >
                    {formatInt(roleRows.length)} champion picks were observed in {roleLabel} on patch {patch}.
                  </StatePlate>
                </TableCell>
              </TableRow>
            ) : filteredRows.map((row, idx) => {
              const champ = championCatalogEntry(index.champions, row.championId)

              return (
                <TableRow key={`${row.role}:${row.championId}`} className={row.supported ? undefined : 'ch-row-low'}>
                  <TableCell className="ch-num-cell text-muted">{row.supported && (sortKey !== 'blindRisk' || row.blindPick.status === 'estimated') ? idx + 1 : '—'}</TableCell>
                  <TableCell className="ch-col-champ">
                    <button
                      type="button"
                      className="ch-champ-btn"
                      onClick={() => onSelectChampion(row.role, row.championId)}
                    >
                      <ChampionAvatar champion={champ} patch={patch} size="md" />
                      <span>
                        <span className="ch-champ-name">{champ.name}</span>
                        {all && <span className="ch-subline ch-mobile-role">{ROLE_LABELS[row.role]}</span>}
                        <span className="ch-subline ch-mobile-games">{formatInt(row.distinctGames)} games</span>
                        {!row.supported ? (
                          <span className="ch-subline">Low sample</span>
                        ) : null}
                      </span>
                    </button>
                  </TableCell>
                  {all && <TableCell className="ch-col-role">
                    <span><RoleMark role={row.role} />{ROLE_LABELS[row.role]}</span>
                  </TableCell>}
                  <TableCell className="ch-col-tier"><TierMark tier={tiers.get(row.role)?.get(row.championId)} /></TableCell>
                  <TableCell className="ch-num-cell ch-lead" data-label={adjusted ? 'Adj. win' : 'Low end'}>
                    <span className="ch-lead-value">{adjusted ? formatPct(row.adjustedWinRate ?? null) : row.wilson95 ? formatPct(row.wilson95[0]) : '—'}</span>
                    <span className="ch-subline ch-lead-win">{formatPct(row.winRate)} win</span>
                  </TableCell>
                  <TableCell className="ch-num-cell ch-extra ch-risk" data-label="Blind-pick risk">
                    <BlindPickCell row={row} laneSpread={index.roles.find(r => r.role === row.role)?.laneSpread ?? null} />
                  </TableCell>
                  <TableCell className="ch-wr ch-num-cell" data-label="Win rate">{formatPct(row.winRate)}</TableCell>
                  <TableCell className="ch-col-bar">
                    <WhiskerTrack winRate={row.winRate} wilson95={row.wilson95} insufficient={!row.supported} plain={!expanded || !row.versusHalf?.verdict} />
                  </TableCell>
                  <TableCell className="ch-num ch-num-cell text-muted ch-bounds" data-label="95% range">{formatInterval(row.wilson95)}</TableCell>
                  <TableCell className="ch-num-cell font-semibold text-text ch-games" data-label="Games">
                    {formatInt(row.distinctGames)}
                    {row.designEffect >= 1.05 ? (
                      <span className="ch-subline font-normal">
                        ≈{formatInt(Math.round(row.effectiveGames))} effective
                      </span>
                    ) : null}
                  </TableCell>
                  <TableCell className="ch-num-cell ch-picks" data-label="Pick share">
                    <span>{formatPct(row.pickShare)}</span>
                    <span className="ch-subline" title="Picked in any role or banned">{formatPct(row.presence)} presence</span>
                  </TableCell>
                  <TableCell className="ch-num-cell ch-bans" data-label="Ban rate">{formatPct(row.banRate)}</TableCell>
                  <TableCell className="w-24 ch-mix" data-label="Damage mix">
                    <DamageSplitBar
                      physicalShare={row.damage.physicalShare}
                      magicShare={row.damage.magicShare}
                      trueShare={row.damage.trueShare}
                    />
                  </TableCell>
                  <TableCell className="ch-extra" data-label="Against 50%">
                    <VerdictPlate verdict={tierVerdict(row)} words={RATE_WORDS} />
                  </TableCell>
                </TableRow>
              )
            })}
          </TableBody>
        </Table>
      </div>
    </div>
  )
}
