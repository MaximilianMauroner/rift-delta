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
} from '../../domains/champions/published'
import type { Role } from '../../domains/champions/types'
import { BlindPickCell, ChampionAvatar, DamageSplitBar, WhiskerTrack } from './ChampionVisuals'
import { RATE_AXIS, formatInt, formatInterval, formatPct, formatPp, formatPpRange } from './format'
import { sortTierRows, type TierSortKey } from './ranking'
import { RATE_WORDS, tierVerdict } from './verdict'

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
  const [sortKey, setSortKey] = useState<TierSortKey>('games')
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc')

  const roleSummary = index.roles.find(r => r.role === role)
  const laneSpread = roleSummary?.laneSpread ?? null
  // Every role shows per-champion blind-pick values; only roles whose lane spread separates champions sort by them.
  const separates = laneSpread?.separatesChampions ?? false
  const laneSignal = index.meta.validation?.spreadSignal.find(s => s.role === role && s.otherRole === role) ?? null
  const activeSort: TierSortKey = sortKey === 'blindRisk' && !separates ? 'games' : sortKey
  const activeDir = activeSort === sortKey ? sortDir : 'desc'
  const patch = index.meta.scope.patch
  const minRoleGames = index.meta.thresholds.minRoleGames

  const roleRows = useMemo(() => index.tierRows.filter(row => row.role === role), [index.tierRows, role])
  const testedRows = useMemo(() => index.tierRows.filter(row => row.supported).length, [index.tierRows])
  const lowSampleCount = useMemo(() => roleRows.filter(row => !row.supported).length, [roleRows])
  const blindPickWeight = useMemo(() => {
    const weights = roleRows.flatMap(row => (row.blindPick.status === 'estimated' && row.blindPick.dataWeight !== null ? [row.blindPick.dataWeight] : []))
    return weights.length ? weights.reduce((sum, w) => sum + w, 0) / weights.length : null
  }, [roleRows])

  const filteredRows = useMemo(() => {
    const q = search.trim().toLowerCase()
    const list = roleRows.filter(row => {
      const name = championCatalogEntry(index.champions, row.championId).name.toLowerCase()
      if (q) return name.includes(q)
      return showLowSample || row.supported
    })

    // Keep supported rows ahead of insufficient rows when browsing without a name filter
    return sortTierRows(list, activeSort, activeDir, id => championCatalogEntry(index.champions, id).name, !q)
  }, [roleRows, index.champions, search, showLowSample, activeSort, activeDir])

  function toggleSort(key: TierSortKey) {
    if (activeSort === key) {
      setSortDir(prev => (prev === 'desc' ? 'asc' : 'desc'))
    } else {
      setSortKey(key)
      setSortDir(key === 'name' || key === 'blindRisk' ? 'asc' : 'desc')
    }
  }

  function renderSortIcon(key: TierSortKey) {
    if (activeSort !== key) return <ArrowUpDown size={12} aria-hidden="true" />
    return activeDir === 'desc' ? <ArrowDown size={12} aria-hidden="true" /> : <ArrowUp size={12} aria-hidden="true" />
  }

  const sortLabel = activeSort === 'games'
    ? 'Sorted by games played'
    : activeSort === 'lowerCi'
      ? 'Sorted by lower 95% CI'
      : activeSort === 'winRate'
        ? 'Sorted by observed win rate'
        : activeSort === 'pickShare'
          ? 'Sorted by role pick share'
          : activeSort === 'blindRisk'
            ? 'Sorted by blind-pick risk (shrunken estimate, unresolved last)'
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
            {laneSpread && !separates ? (
              <RailStat value={formatPp(laneSpread.faced.typical)} label={`typical lane spread in ${ROLE_LABELS[role]}; champion values here are not yet separable`} />
            ) : null}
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
                <button type="button" className="ch-sort-btn" data-active={activeSort === 'name'} onClick={() => toggleSort('name')}>
                  Champion {renderSortIcon('name')}
                </button>
              </TableHead>
              <TableHead className="text-right">
                <Tooltip>
                  <TooltipTrigger render={
                    <button type="button" className="ch-sort-btn" data-active={activeSort === 'winRate'} onClick={() => toggleSort('winRate')}>
                      Win rate {renderSortIcon('winRate')}
                    </button>
                  } />
                  <TooltipContent>{index.meta.methods.winRate}</TooltipContent>
                </Tooltip>
              </TableHead>
              <TableHead className="ch-col-bar">
                <HazeAxis ticks={[0.4, 0.5, 0.6]} min={RATE_AXIS.min} max={RATE_AXIS.max} format={tick => `${Math.round(tick * 100)}%`} />
              </TableHead>
              <TableHead>95% CI</TableHead>
              <TableHead className="text-right">
                <Tooltip>
                  <TooltipTrigger render={
                    <button type="button" className="ch-sort-btn" data-active={activeSort === 'lowerCi'} onClick={() => toggleSort('lowerCi')}>
                      Lower 95% {renderSortIcon('lowerCi')}
                    </button>
                  } />
                  <TooltipContent>Lower bound of the 95% interval after the repeated-player adjustment. Ranks well-sampled winners above noisy small-sample spikes.</TooltipContent>
                </Tooltip>
              </TableHead>
              <TableHead className="text-right">
                <Tooltip>
                  <TooltipTrigger render={
                    <button type="button" className="ch-sort-btn" data-active={activeSort === 'games'} onClick={() => toggleSort('games')}>
                      Games {renderSortIcon('games')}
                    </button>
                  } />
                  <TooltipContent>{index.meta.methods.clustering} The subline shows the effective number of independent games when repeated players matter.</TooltipContent>
                </Tooltip>
              </TableHead>
              <TableHead className="text-right">
                <Tooltip>
                  <TooltipTrigger render={
                    <button type="button" className="ch-sort-btn" data-active={activeSort === 'pickShare'} onClick={() => toggleSort('pickShare')}>
                      Pick share {renderSortIcon('pickShare')}
                    </button>
                  } />
                  <TooltipContent>{index.meta.methods.pickShare}</TooltipContent>
                </Tooltip>
              </TableHead>
              <TableHead className="text-right">
                <Tooltip>
                  <TooltipTrigger render={separates ? (
                    <button type="button" className="ch-sort-btn" data-active={activeSort === 'blindRisk'} onClick={() => toggleSort('blindRisk')}>
                      Blind-pick risk {renderSortIcon('blindRisk')}
                    </button>
                  ) : <span>Blind-pick risk</span>} />
                  <TooltipContent>{index.meta.methods.blindPick}</TooltipContent>
                </Tooltip>
              </TableHead>
              <TableHead>
                <Tooltip>
                  <TooltipTrigger render={<span>Damage mix</span>} />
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
                    <WhiskerTrack winRate={row.winRate} wilson95={row.wilson95} insufficient={!row.supported} plain={!row.versusHalf?.verdict} />
                  </TableCell>
                  <TableCell className="ch-num text-muted">{formatInterval(row.wilson95)}</TableCell>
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
                    <span className="ch-subline" title="Picked in any role or banned">{formatPct(row.presence)} presence</span>
                    {row.banRate !== null ? <span className="ch-subline">{formatPct(row.banRate)} banned</span> : null}
                  </TableCell>
                  <TableCell className="ch-num-cell">
                    <BlindPickCell row={row} laneSpread={laneSpread} />
                  </TableCell>
                  <TableCell className="w-24">
                    <DamageSplitBar
                      physicalShare={row.damage.physicalShare}
                      magicShare={row.damage.magicShare}
                      trueShare={row.damage.trueShare}
                    />
                  </TableCell>
                  <TableCell>
                    <VerdictPlate verdict={tierVerdict(row)} words={RATE_WORDS} />
                  </TableCell>
                </TableRow>
              )
            })}
          </TableBody>
        </Table>

        <KeyNote>
          The bar starts at 50%. It is <b>solid blue or red only when the champion wins more or less than half after correcting for the {formatInt(testedRows)} champions
          with {minRoleGames} or more games on this site</b> (Benjamini-Hochberg at 5%), and it fades to the far end of its 95% interval, widened for repeated players.
          A grey bar has no verdict, even when its interval alone clears 50%, and an outline is a champion under {minRoleGames} games.
          Blue never means map side. Pick share counts this role only. Presence is the share of all games in which the champion was picked in any role or banned,
          and banned is the share in which either team banned it. Blind-pick risk is how much the champion&rsquo;s lane results depend on the opponent: the spread of
          its true lane-matchup results over the opponents it faced, shrunk toward its role&rsquo;s typical spread, with the 95% interval below it.
          {laneSpread && separates && blindPickWeight !== null
            ? <> In {ROLE_LABELS[role]} the typical lane spread is {formatPp(laneSpread.faced.typical)} (95% {formatPpRange(laneSpread.faced.typical95)}), and a champion&rsquo;s own games carry about {formatPct(blindPickWeight, 0)} of its estimate, so many differences between champions are still smaller than their intervals.</>
            : null}
          {laneSpread && !separates
            ? <> In {ROLE_LABELS[role]} the typical lane spread is {formatPp(laneSpread.faced.typical)} (95% {formatPpRange(laneSpread.faced.typical95)}), but <b>the data cannot yet separate champions in {ROLE_LABELS[role]}</b>{laneSignal?.nullTypicalMax != null ? <>: with match winners shuffled at random, the same method gives a typical spread at least this large in {laneSignal.runsAtOrAbove} of {laneSignal.runs} runs (up to {formatPp(laneSignal.nullTypicalMax)})</> : null}. So each champion&rsquo;s value is marked <i>not yet separable</i>, and the table does not sort or colour by it.</>
            : null}
          {' '}Select a champion to see its lane and cross-role matchups, synergies, matchup spread, damage mix and results by game length.
        </KeyNote>
      </div>
    </div>
  )
}

const ROLE_CODES: Record<Role, string> = { TOP: 'TOP', JUNGLE: 'JNG', MIDDLE: 'MID', BOTTOM: 'BOT', UTILITY: 'SUP' }
