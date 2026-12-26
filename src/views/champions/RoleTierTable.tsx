import { championFocusKey, focusIfLost } from './useChampionFocus'
import { queryEnum, queryParam, useQuerySync } from '../../browser/navigation'
import { ChampionAvatar } from './ChampionAvatar'
import { memo, useCallback, useMemo, useState } from 'react'
import { HazeAxis, StatePlate, VerdictPlate } from '../../components/matchday'
import { Button } from '../../components/ui/button'
import { ExplainTerm, ExplainTerms } from '../../components/ui/explain'
import { TextToggle } from '../../components/ui/text-toggle'
import { RoleMark } from './ChampionFilters'
import { Select } from '../../components/ui/select'
import { SortHeader, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/table'
import { Tooltip, TooltipContent, TooltipTrigger } from '../../components/ui/tooltip'
import {
  ROLE_LABELS,
  championCatalogEntry,
  type PublishedChampionsIndex,
} from '../../domains/champions/published'
import { PHONE_QUERY } from '../../shared/breakpoints'
import { ROLES, type Role } from '../../domains/champions/types'
import { BlindPickCell, DamageSplitBar, TierMark, WhiskerTrack } from './ChampionVisuals'
import { RATE_AXIS, formatCount, formatInt, formatInterval, formatPct, formatShare } from './format'
import { gameTiers, sortTierRows, TIER_BANDS, type TierSortKey } from './ranking'
import { RATE_WORDS, tierVerdict } from './verdict'

const BATCH_SIZE = 120
/** More stats turns each row into a tall card on phones. */
const PHONE_CARD_BATCH_SIZE = 40
export type TierBatch = { key: string; count: number }

type RoleEntry = PublishedChampionsIndex['roles'][number]
type TierRow = PublishedChampionsIndex['tierRows'][number]
type TierMap = Map<Role, ReturnType<typeof gameTiers>>

const RoleTierTableBody = memo(function RoleTierTableBody({
  rows,
  all,
  roleLabel,
  search,
  clearSearch,
  showLowSample,
  onShowLowSample,
  lowSampleCount,
  totalRoleRows,
  minRoleGames,
  patch,
  champions,
  tiers,
  roleByKey,
  sortKey,
  adjusted,
  expanded,
  onSelectChampion,
}: {
  rows: readonly TierRow[]
  all: boolean
  roleLabel: string
  search: string
  clearSearch: () => void
  showLowSample: boolean
  onShowLowSample: () => void
  lowSampleCount: number
  totalRoleRows: number
  minRoleGames: number
  patch: string
  champions: PublishedChampionsIndex['champions']
  tiers: TierMap
  roleByKey: ReadonlyMap<Role, RoleEntry>
  sortKey: TierSortKey
  adjusted: boolean
  expanded: boolean
  onSelectChampion: (role: Role, championId: number) => void
}) {
  return (
    <TableBody>
      {rows.length === 0 ? (
        <TableRow className="ch-row-empty">
          <TableCell colSpan={all ? 14 : 13}>
            <StatePlate
              title={search.trim() ? `No ${all ? '' : roleLabel + ' '}champion matches “${search}”` : `No ${all ? '' : roleLabel + ' '}champion has ${minRoleGames} games yet`}
              actions={
                <>
                  {search.trim() ? <Button type="button" variant="outline" onClick={clearSearch}>Clear the search</Button> : null}
                  {/* A search already covers low-sample picks. */}
                  {!search.trim() && !showLowSample && lowSampleCount > 0 ? <Button type="button" variant="outline" onClick={onShowLowSample}>Include {formatCount(lowSampleCount, 'low-sample pick')}</Button> : null}
                </>
              }
            >
              {formatCount(totalRoleRows, 'champion pick')} {totalRoleRows === 1 ? 'was' : 'were'} observed in {roleLabel} on patch {patch}.
            </StatePlate>
          </TableCell>
        </TableRow>
      ) : rows.map((row, idx) => {
        const champ = championCatalogEntry(champions, row.championId)

        return (
          <TableRow key={`${row.role}:${row.championId}`} className={row.supported ? undefined : 'ch-row-low'}>
            <TableCell className="ch-num-cell text-muted">{row.supported && (sortKey !== 'blindRisk' || row.blindPick.status === 'estimated') ? idx + 1 : '—'}</TableCell>
            <TableCell className="ch-col-champ">
              <button
                type="button"
                className="ch-champ-btn"
                data-champion={championFocusKey(row.role, row.championId)}
                onClick={() => onSelectChampion(row.role, row.championId)}
              >
                <ChampionAvatar champion={champ} patch={patch} size="md" />
                <span>
                  <span className="ch-champ-name">{champ.name}</span>
                  {all && <span className="ch-subline ch-mobile-role">{ROLE_LABELS[row.role]}</span>}
                  <span className="ch-subline ch-mobile-games">{formatCount(row.distinctGames, 'game')}</span>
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
              <BlindPickCell row={row} laneSpread={roleByKey.get(row.role)?.laneSpread ?? null} />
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
              <span>{formatShare(row.pickShare)}</span>
              <span className="ch-subline" title="Picked in any role or banned">{formatShare(row.presence)} presence</span>
            </TableCell>
            <TableCell className="ch-num-cell ch-bans" data-label="Ban rate">{formatShare(row.banRate)}</TableCell>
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
  )
})

export function RoleTierTable({
  search,
  clearSearch,
  index,
  role,
  batch,
  setBatch,
  onSelectChampion,
}: {
  search: string
  clearSearch: () => void
  index: PublishedChampionsIndex
  role: Role | '*'
  /** Lives in the route, so going back shows the opened row again. */
  batch: TierBatch
  setBatch: (batch: TierBatch) => void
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

  const roleByKey = useMemo(() => new Map(index.roles.map(r => [r.role, r])), [index.roles])
  const separates = all ? undefined : roleByKey.get(role)?.laneSpread?.separatesChampions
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

  const batchSize = expanded && window.matchMedia(PHONE_QUERY).matches ? PHONE_CARD_BATCH_SIZE : BATCH_SIZE
  const batchKey = `${role}:${search}:${showLowSample}:${sortKey}:${sortDir}`
  const count = batch.key === batchKey ? Math.max(batch.count, batchSize) : batchSize
  // A short tail comes along, so the list never ends in a button for a few rows.
  const visibleLimit = filteredRows.length - count <= batchSize / 2 ? filteredRows.length : count
  const visibleRows = useMemo(() => filteredRows.slice(0, visibleLimit), [filteredRows, visibleLimit])
  const handleShowLowSample = useCallback(() => {
    setShowLowSample(true)
    focusIfLost(() => document.querySelector<HTMLElement>('.ch-tier-table .ch-champ-btn'))
  }, [])

  function toggleSort(key: TierSortKey) {
    if (sortKey === key) {
      setSortDir(prev => (prev === 'desc' ? 'asc' : 'desc'))
    } else {
      setSortKey(key)
      setSortDir(key === 'name' || key === 'blindRisk' ? 'asc' : 'desc')
    }
  }

  // Phones drop some columns, so a select offers every sort the headers do.
  // Blind-pick risk is a More stats column, offered with it (or while it is the sort).
  const sortChoices: [TierSortKey, 'asc' | 'desc', string][] = [
    [tierSort, 'desc', 'Tier · best first'],
    [tierSort, 'asc', 'Tier · worst first'],
    ['winRate', 'desc', 'Win rate · highest first'],
    ['winRate', 'asc', 'Win rate · lowest first'],
    ['games', 'desc', 'Games · most first'],
    ['games', 'asc', 'Games · fewest first'],
    ['pickShare', 'desc', 'Pick share · highest first'],
    ['pickShare', 'asc', 'Pick share · lowest first'],
    ['banRate', 'desc', 'Ban rate · highest first'],
    ['banRate', 'asc', 'Ban rate · lowest first'],
    ...(expanded || sortKey === 'blindRisk' ? [
      ['blindRisk', 'asc', 'Blind-pick risk · lowest first'],
      ['blindRisk', 'desc', 'Blind-pick risk · highest first'],
    ] as [TierSortKey, 'asc' | 'desc', string][] : []),
    ['name', 'asc', 'Champion · A–Z'],
    ['name', 'desc', 'Champion · Z–A'],
  ]
  const sorting = { sortKey, descending: sortDir === 'desc', onSort: toggleSort }

  const isWeighted = index.meta.weighting?.weighted === true
  const sortLabel = sortKey === 'games'
    ? 'Sorted by games played'
    : sortKey === tierSort
      ? adjusted ? 'Ranked by win chance against the same opponents and experience mix' : 'Ranked by the low end of each likely win rate (95% range)'
        : sortKey === 'banRate' ? 'Sorted by ban rate'
      : sortKey === 'winRate'
        ? isWeighted ? 'Sorted by ladder-weighted win rate' : 'Sorted by observed win rate'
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
          <TextToggle help expanded={showGuide} aria-controls="ch-guide" onClick={() => setShowGuide(!showGuide)}>
            How to read this
          </TextToggle>
          <label className="ch-sort-pick">
            Sort by
            <Select aria-label="Sort by" value={`${sortKey}:${sortDir}`} onChange={event => {
              const [key, dir] = event.target.value.split(':') as [TierSortKey, 'asc' | 'desc']
              setSortKey(key)
              setSortDir(dir)
            }}>
              {sortChoices.map(([key, dir, text]) => <option key={`${key}:${dir}`} value={`${key}:${dir}`}>{text}</option>)}
            </Select>
          </label>
          <span className="ch-sort-note ch-num" aria-live="polite">{sortLabel}</span>
          <Button variant="tab" aria-pressed={expanded} onClick={() => setExpanded(!expanded)}>More stats</Button>
        </div>

        {showGuide && (
          <div className="ch-guide" id="ch-guide">
            <ExplainTerms>
              {adjusted
                ? <ExplainTerm term="Adj. win">Win chance against the same opponents at the same experience levels, so a champion played mostly into easy matchups is not flattered.</ExplainTerm>
                : <ExplainTerm term="Low end">The bottom of the 95% range below. Order and tiers use it, so a champion needs both a high win rate and enough games to rank high.</ExplainTerm>}
              <ExplainTerm term="Win rate">{isWeighted ? 'Share of games won in this role, weighted to match the ranked ladder game mix.' : 'Share of games won in this role.'}</ExplainTerm>
              <ExplainTerm term="95% range">The dot is the win rate; the bar is where the true win rate most likely sits. A wide bar means few effective games{isWeighted ? ' (after rank weighting and repeated players)' : ''}, so less certainty. The thin line marks 50%. The scale is zoomed to {Math.round(RATE_AXIS.min * 100)}–{Math.round(RATE_AXIS.max * 100)}%, so an arrow at a bar's end means its range runs past the edge.</ExplainTerm>
              <ExplainTerm term="Pick, Ban">{isWeighted ? 'Ladder-weighted role pick share and ban rate. Games stays the raw count of distinct sampled games.' : 'How often it was picked in this role, and how often it was banned.'}</ExplainTerm>
            </ExplainTerms>
            <p className="mt-3">We assign tiers within {all ? 'each role' : roleLabel} for the selected region and period by {adjusted ? 'win chance against the same opponents at the same experience levels.' : `the low end of their ${isWeighted ? 'ladder-weighted' : 'observed'} 95% win-rate range.`} Fewer than {minRoleGames} raw games means no tier.</p>
            {index.meta.weighting && <p>{index.meta.weighting.method}{index.meta.weighting.limits ? ` ${index.meta.weighting.limits}` : ''}</p>}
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
              <SortHeader label="Champion" columnKey="name" className="ch-col-champ" {...sorting} />
              {all && <TableHead className="ch-col-role">Role</TableHead>}
              {/* The lead column carries aria-sort for this key; tiers follow it, so one sorted column is announced. */}
              <SortHeader label="Tier" columnKey={tierSort} className="ch-col-tier" align="center" reportsSort={false} {...sorting} />
              {/* The ranked value leads the row, so the order reads from the numbers. */}
              <SortHeader
                label={adjusted ? 'Adj. win' : 'Low end'}
                columnKey={tierSort}
                className="ch-lead"
                align="right"
                tooltip={adjusted ? 'Win chance against the same opponents and experience mix. Tiers follow it.' : 'Low end of the 95% win-rate range. Tiers follow it.'}
                {...sorting}
              />
              <SortHeader label="Blind-pick risk" columnKey="blindRisk" className="ch-extra" align="right" tooltip="Lower means steadier matchups" {...sorting} />
              <SortHeader label={<>Win<span className="ch-rate-label"> rate</span></>} columnKey="winRate" className="ch-win" align="right" tooltip="Win rate in this role" {...sorting} />
              <TableHead className="ch-col-bar">
                95% win-rate range
                <HazeAxis ticks={[0.4, 0.5, 0.6]} min={RATE_AXIS.min} max={RATE_AXIS.max} format={tick => `${Math.round(tick * 100)}%`} />
              </TableHead>
              <TableHead className="text-right ch-bounds">95% range</TableHead>
              <SortHeader label="Games" columnKey="games" className="ch-games" align="right" tooltip="Games in this role" {...sorting} />
              <SortHeader label="Pick" columnKey="pickShare" className="ch-picks" align="right" tooltip="Share of role picks" {...sorting} />
              <SortHeader label="Ban" columnKey="banRate" className="ch-bans" align="right" {...sorting} />
              <TableHead className="ch-mix">
                <Tooltip>
                  <TooltipTrigger render={<span>Damage mix</span>} />
                  <TooltipContent>Physical · Magic · True</TooltipContent>
                </Tooltip>
              </TableHead>
              <TableHead className="ch-extra">Against 50%</TableHead>
            </TableRow>
          </TableHeader>
          <RoleTierTableBody
            rows={visibleRows}
            all={all}
            roleLabel={roleLabel}
            search={search}
            clearSearch={clearSearch}
            showLowSample={showLowSample}
            onShowLowSample={handleShowLowSample}
            lowSampleCount={lowSampleCount}
            totalRoleRows={roleRows.length}
            minRoleGames={minRoleGames}
            patch={patch}
            champions={index.champions}
            tiers={tiers}
            roleByKey={roleByKey}
            sortKey={sortKey}
            adjusted={adjusted}
            expanded={expanded}
            onSelectChampion={onSelectChampion}
          />
        </Table>
        {visibleLimit < filteredRows.length ? (
          <div className="p-3">
            <TextToggle onClick={() => {
              setBatch({ key: batchKey, count: visibleLimit + batchSize })
              focusIfLost(() => document.querySelectorAll<HTMLElement>('.ch-tier-table .ch-champ-btn')[visibleLimit])
            }}>
              Show more champions ({formatInt(visibleLimit)} of {formatInt(filteredRows.length)} shown)
            </TextToggle>
          </div>
        ) : null}
      </div>
    </div>
  )
}
