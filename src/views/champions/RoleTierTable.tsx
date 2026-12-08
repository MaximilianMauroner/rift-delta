import { ArrowDown, ArrowUp, ArrowUpDown, Search } from 'lucide-react'
import { useMemo, useState } from 'react'
import { HazeAxis, KeyNote, MatchdayHeader, RailStat, StatePlate, VerdictPlate } from '../../components/matchday'
import { Button } from '../../components/ui/button'
import { Input } from '../../components/ui/input'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/table'
import { Tooltip, TooltipContent, TooltipTrigger } from '../../components/ui/tooltip'
import {
  ROLE_LABELS,
  championCatalogEntry,
  type PublishedChampionsIndex,
  type PublishedTierRow,
} from '../../domains/champions/published'
import type { Role } from '../../domains/champions/types'
import { ChampionAvatar, DamageSplitBar, WhiskerTrack } from './ChampionVisuals'
import { RATE_AXIS, formatInt, formatInterval, formatPct, formatPp } from './format'
import { RATE_WORDS, rateVerdict } from './verdict'

type SortKey = 'winRate' | 'lowerCi' | 'games' | 'pickShare' | 'blindRisk' | 'name'

function blindSortValue(row: PublishedTierRow): number {
  if (row.blindPick.laneExcessSd !== null) return row.blindPick.laneExcessSd
  if (row.blindPick.allEnemyDownsideRms !== null) return row.blindPick.allEnemyDownsideRms
  return Number.POSITIVE_INFINITY
}

export function RoleTierTable({
  index,
  role,
  onSelectChampion,
}: {
  index: PublishedChampionsIndex
  role: Role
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

  const sortLabel = sortKey === 'games'
    ? 'Sorted by games played'
    : sortKey === 'lowerCi'
      ? 'Sorted by lower 95% CI'
      : sortKey === 'winRate'
        ? 'Sorted by observed win rate'
        : sortKey === 'pickShare'
          ? 'Sorted by role pick share'
          : sortKey === 'blindRisk'
            ? 'Sorted by blind-pick risk'
            : 'Sorted by champion name'

  return (
    <div className="ch-tier">
      <MatchdayHeader
        media={<span className="md-head-id">{ROLE_CODES[role]}</span>}
        title={`${ROLE_LABELS[role]} champions`}
        say={
          roleSummary?.concentration.poolSize
            ? `${formatInt(roleSummary.supportedChampions)} champions with ≥${minRoleGames} games (${formatInt(roleSummary.observedChampions)} observed). Top ${roleSummary.concentration.poolSize} champions make up ${formatPct(roleSummary.concentration.cumulativeShare, 0)} of ${formatInt(roleSummary.totalAppearances)} role picks.`
            : `${formatInt(roleSummary?.observedChampions ?? 0)} observed champions in ${ROLE_LABELS[role]}.`
        }
        rail={
          <>
            <RailStat lead value={formatInt(roleSummary?.supportedChampions ?? 0)} label={`champions with ≥${minRoleGames} games`} />
            <RailStat value={formatInt(roleSummary?.totalAppearances ?? 0)} label={`${ROLE_LABELS[role]} picks in the sample`} />
          </>
        }
      />

      <div className="ch-body">
        <div className="ch-toolbar">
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
          <span className="ch-sort-note ch-num" aria-live="polite">{sortLabel}</span>
        </div>

        <Table className="ch-tier-table" containerClassName="ch-table-scroll">
          <TableHeader>
            <TableRow>
              <TableHead className="w-10 text-right">#</TableHead>
              <TableHead className="ch-col-champ">
                <button type="button" className="ch-sort-btn" data-active={sortKey === 'name'} onClick={() => toggleSort('name')}>
                  Champion {renderSortIcon('name')}
                </button>
              </TableHead>
              <TableHead className="text-right">
                <Tooltip>
                  <TooltipTrigger render={
                    <button type="button" className="ch-sort-btn" data-active={sortKey === 'winRate'} onClick={() => toggleSort('winRate')}>
                      Win rate {renderSortIcon('winRate')}
                    </button>
                  } />
                  <TooltipContent>{index.meta.methods.winRate}</TooltipContent>
                </Tooltip>
              </TableHead>
              <TableHead className="ch-col-bar">
                <HazeAxis ticks={[0.4, 0.5, 0.6]} min={RATE_AXIS.min} max={RATE_AXIS.max} format={tick => `${Math.round(tick * 100)}%`} />
              </TableHead>
              <TableHead>95% Wilson CI</TableHead>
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
              <TableHead>Against 50%</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {filteredRows.length === 0 ? (
              <TableRow className="ch-row-empty">
                <TableCell colSpan={11}>
                  <StatePlate
                    title={search.trim() ? `No ${ROLE_LABELS[role]} champion matches “${search}”` : `No ${ROLE_LABELS[role]} champion has ${minRoleGames} games yet`}
                    actions={
                      <>
                        {search.trim() ? <Button type="button" onClick={() => setSearch('')}>Clear the search</Button> : null}
                        {!showLowSample && lowSampleCount > 0 ? <Button type="button" variant="outline" onClick={() => setShowLowSample(true)}>Include {lowSampleCount} low-sample picks</Button> : null}
                      </>
                    }
                  >
                    {formatInt(roleRows.length)} champions were observed in {ROLE_LABELS[role]} on patch {patch}.
                  </StatePlate>
                </TableCell>
              </TableRow>
            ) : filteredRows.map((row, idx) => {
              const champ = championCatalogEntry(index.champions, row.championId)
              const bp = row.blindPick
              const hasLaneExcess = bp.laneExcessSd !== null
              const hasDownside = bp.allEnemyDownsideRms !== null

              return (
                <TableRow key={`${row.role}:${row.championId}`} className={row.supported ? undefined : 'ch-row-low'}>
                  <TableCell className="ch-num-cell text-muted">{row.supported ? idx + 1 : '—'}</TableCell>
                  <TableCell className="ch-col-champ">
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
                  <TableCell className="ch-wr-big ch-num-cell">{formatPct(row.winRate)}</TableCell>
                  <TableCell className="ch-col-bar">
                    <WhiskerTrack winRate={row.winRate} wilson95={row.wilson95} insufficient={!row.supported} />
                  </TableCell>
                  <TableCell className="ch-num text-muted">{formatInterval(row.wilson95)}</TableCell>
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
                          {hasLaneExcess && bp.laneCoverage !== null ? `, ${formatPct(bp.laneCoverage, 0)} cov` : ''}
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
                  <TableCell>
                    <VerdictPlate verdict={rateVerdict(row.wilson95, row.supported)} words={RATE_WORDS} />
                  </TableCell>
                </TableRow>
              )
            })}
          </TableBody>
        </Table>

        <KeyNote>
          The bar starts at 50%. It is <b>solid blue or red only when the whole 95% Wilson interval clears 50%</b>, and it fades
          to the far end of the interval. A grey bar is an interval that includes 50%, and an outline is a champion under {minRoleGames} games.
          Blue never means map side. Select a champion to see its lane and cross-role matchups, synergies, blind-pick spread,
          similar profiles, damage split and results by game length.
        </KeyNote>
      </div>
    </div>
  )
}

const ROLE_CODES: Record<Role, string> = { TOP: 'TOP', JUNGLE: 'JNG', MIDDLE: 'MID', BOTTOM: 'BOT', UTILITY: 'SUP' }
