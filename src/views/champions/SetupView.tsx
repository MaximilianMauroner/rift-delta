import { useState, type ReactNode } from 'react'
import { useResource } from '../../browser/useResource'
import { LoadFailure } from '../../components/ui/load-failure'
import { regionName } from '../../domains/champions/personal'
import { ROLE_LABELS } from '../../domains/champions/published'
import { Select } from '../../components/ui/select'
import { SectionHead } from '../../components/matchday'
import { SkillOrder } from './SkillOrder'
import { SectionSummary, TextButton, TextSummary, TextToggle } from '../../components/ui/text-toggle'
import { SortHeader, Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/table'
import { formatCount, formatInt, formatPct } from './format'
import { adjustment, loadSetupFile, patchPath, popular, useSetup, type Asset, type Catalog, type Entry, type Selection, type Setup } from './setup'
import type { PublishedChampionsIndex } from '../../domains/champions/published'
import { BuildPlanner } from './BuildPlanner'
import { focusIfLost, headingIn } from './useChampionFocus'
import './setup.css'

type Option = { assets: Asset[]; row: Entry; item?: number }
const shareText = (games: number, total: number) => games > 0 && games / total < .001 ? '<0.1%' : formatPct(games / total)
const points = (v: number) => (v > 0 ? '+' : '') + v.toFixed(Math.abs(v) < .1 && v !== 0 ? 2 : 1).replace('-', '−')
/** Breaks only before “to”, so a narrow column never leaves “pp” alone on a line. */
const interval = (range: [number, number]) => `${points(range[0])} to\u00a0${points(range[1])}\u00a0pp`
const name = (option: Option) => option.assets.map(a => a.name).join(' + ')

function Icon({ asset, patch }: { asset: Asset; patch: string }) {
  const [failed, setFailed] = useState('')
  return <span className="setup-icon" aria-hidden="true">
    {asset.icon && asset.icon !== failed
      ? <img src={patchPath(patch) + 'img/' + asset.icon} alt="" onError={() => setFailed(asset.icon ?? '')} />
      : asset.name.split(' ').map(word => word[0]).join('').slice(0, 2)}
  </span>
}

function Delta({ row, expanded, tile }: { row: Entry; expanded?: boolean; tile?: boolean }) {
  const adjusted = adjustment(row)
  if (tile && adjusted && row.games < 30 && adjusted.range[1] - adjusted.range[0] > 30) {
    return <span aria-label="Wide range. Open details for the estimate.">—</span>
  }
  return adjusted
    ? <span data-tone={adjusted.tone} title={'95% interval ' + interval(adjusted.range)}>
        {points(adjusted.value)}
        {expanded && <small>{row.confidence === 'unstable' ? 'Unstable' : adjusted.tone === 'uncertain' ? 'Unclear' : '95% range'}<br />{interval(adjusted.range)}</small>}
      </span>
    : <span aria-label="Adjusted estimate unavailable">—</span>
}

function Keystones({ options, data }: { options: Option[]; data: Setup }) {
  const estimates = options.flatMap(({ row, assets }) => {
    const estimate = adjustment(row)
    if (!estimate) return []
    const { tone, value, range } = estimate
    const status = row.confidence === 'unstable' ? 'Unstable' : tone === 'uncertain' ? 'Unclear' : 'Supported'
    return [{ tone, value, asset: assets[0], content: <li key={assets[0].name} data-tone={tone}>
      <Icon asset={assets[0]} patch={data.patch} />
      <span>{assets[0].name}<small>{formatCount(row.games, 'game')} · {shareText(row.games, data.eligibleGames)}</small></span>
      <span>{status}</span>
      <span>{points(value)}<small>{interval(range)}</small></span>
    </li> }]
  })
  if (!estimates.length) return null
  const ahead = estimates.find(e => e.tone === 'up')
  const behind = estimates.find(e => e.tone === 'down')
  const mirrored = estimates.length === 2 && ahead && behind && points(ahead.value) === points(-behind.value)
  return <section className="setup-keystones">
    <h3>Keystones</h3>
    <p>Adjusted win chance in percentage points · 95% range</p>
    <ul>{estimates.map(e => e.content)}</ul>
    {mirrored && <p>Both estimates use the same baseline. {ahead.asset.name} is ahead of {behind.asset.name} by about {Math.abs(ahead.value - behind.value).toFixed(1)} points{options[0].assets[0] === ahead.asset && ' and is the most played'}.</p>}
    {estimates.every(e => e.tone === 'uncertain') && <p>No clear difference between keystones.</p>}
  </section>
}

function Choice({ option, data, selected, inspect }: {
  option: Option; data: Setup; selected: boolean; inspect: (option: Option, pin: boolean) => void
}) {
  const { row, assets } = option
  const share = row.games / data.eligibleGames
  const low = row.games < 20 || row.confidence === 'insufficient-games'
  const text = name(option) + ' · ' + formatCount(row.games, 'game') + ' · ' + shareText(row.games, data.eligibleGames) + (low ? ' · Low sample' : '')
  return <button type="button" className="setup-choice" data-chosen={selected} title={text}
    onMouseEnter={() => inspect(option, false)} onFocus={() => inspect(option, false)} onClick={() => inspect(option, true)}>
    <span className="sr-only">{name(option)}{selected ? ' · Selected' : ''}</span>
    <span className="setup-icons">{assets.map((asset, i) => <Icon key={i} asset={asset} patch={data.patch} />)}</span>
    <Delta row={row} tile />
    <span>{formatInt(row.games)}{low && <sup aria-label="Low sample">*</sup>}</span>
    <i><i style={{ width: formatPct(share, 3) }} /></i>
    <small>{shareText(row.games, data.eligibleGames)}</small>
  </button>
}

function referenceFailed(options: Option[]) {
  return options.length > 0 && options.every(option => option.row.confidence === 'reference-failed')
}

function OverviewTable({ options, title, data }: { options: Option[]; title: string; data: Setup }) {
  const [sort, setSort] = useState({ by: 'games', direction: -1 })
  const unavailable = referenceFailed(options)
  const sorting = {
    sortKey: sort.by, descending: sort.direction < 0, align: 'right' as const,
    onSort: (by: string) => setSort({ by, direction: sort.by === by ? -sort.direction : -1 }),
  }
  const value = (row: Entry) => {
    if (sort.by === 'games') return row.games
    const estimate = adjustment(row)
    return estimate?.tone === 'uncertain' ? undefined : estimate?.value
  }
  const sorted = options.toSorted((a, b) => {
    const x = value(a.row), y = value(b.row)
    if (x === undefined || y === undefined) return Number(x === undefined) - Number(y === undefined)
    return sort.direction * (x - y)
  })
  return <div className="setup-table">
    <Table containerClassName="overflow-visible" aria-label={title}>
      {unavailable && <TableCaption className="setup-context">No adjusted value for this scope.</TableCaption>}
      <TableHeader><TableRow><TableHead scope="col">{title}</TableHead>{!unavailable && <SortHeader label="Adj. pp" columnKey="pp" {...sorting} />}<SortHeader label="Games" columnKey="games" {...sorting} /></TableRow></TableHeader>
      <TableBody>{sorted.map((option, i) => <TableRow key={name(option) + i}>
        <TableCell><span><Icon asset={option.assets[0]} patch={data.patch} />{name(option)}</span></TableCell>
        {!unavailable && <TableCell><Delta row={option.row} expanded /></TableCell>}
        <TableCell>{formatInt(option.row.games)}{option.row.games < 20 && '*'}<small>{shareText(option.row.games, data.eligibleGames)}</small></TableCell>
      </TableRow>)}</TableBody>
    </Table>
    {!options.length && <small>No games</small>}
  </div>
}

function RuneTables({ data, catalog }: { data: Setup; catalog: Catalog }) {
  const { runes } = data
  const [group, setGroup] = useState('Rune pages')
  const groups = ['Rune pages', 'Primary trees', 'Secondary trees', 'Primary runes', 'Secondary runes', 'Shard sets']
  const rows = (): Option[] => {
    switch (group) {
      case 'Rune pages':
        return runes.pages.map(row => ({ row, assets: row.perks.map(id => catalog.perks[id]) }))
      case 'Shard sets':
        return runes.shards.map(row => ({ row, assets: [row.offense, row.flex, row.defense].map(id => catalog.statShards[id]) }))
      case 'Primary trees':
      case 'Secondary trees':
        return (group === 'Primary trees' ? runes.primaryTrees : runes.secondaryTrees)
          .map(row => ({ row, assets: [catalog.trees[row.id]] }))
      default:
        return runes.perks.filter(r => r.slot !== 0 && r.position === (group === 'Primary runes' ? 'primary' : 'secondary'))
          .map(row => ({ row, assets: [catalog.perks[row.id]] }))
    }
  }
  return <div className="setup-rune-tables">
    <Select aria-label="Rune breakdown" value={group} onChange={event => setGroup(event.target.value)}>
      {groups.map(key => <option key={key}>{key}</option>)}
    </Select>
    <OverviewTable key={group} options={rows()} title={group} data={data} />
  </div>
}

function SetupBoard({ data, catalog }: { data: Setup; catalog: Catalog }) {
  const { items, runes, patch, eligibleGames } = data
  const builds = popular(data.builds.filter(b => b.ids.length === 2 && b.keystone == null))
  const [showRunes, setShowRunes] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [buildIndex, setBuildIndex] = useState(0)
  const build = builds[buildIndex]
  const [pinned, setPinned] = useState<Option>()
  const [hover, setHover] = useState<Option>()
  function inspect(option: Option, pin: boolean) {
    if (pin) setPinned(pinned?.row === option.row ? undefined : option)
    setHover(option)
  }
  const slot = (n: number) => items.completed.filter(item => item.slot === n)
  const equipment = (rows: typeof items.completed) => popular(rows).map(row => ({
    row, item: row.itemId, assets: [catalog.items[row.itemId]],
  }))
  const spellPairs = popular(data.spells).map(row => ({ row, assets: row.ids.map(id => catalog.summonerSpells[id]) }))
  const sets = popular(items.starterSets).map(row => ({ row, assets: row.ids.map(id => catalog.items[id]), item: row.ids.length === 1 ? row.ids[0] : undefined }))
  const first = equipment(slot(1)), second = equipment(slot(2)), boots = equipment(items.boots)
  const core = [first, boots, second].map((options, i) => {
    const id = build ? [build.ids[0], build.boots, build.ids[1]][i] : undefined
    return id ? options.find(o => o.item === id) : options[0]
  })
  const total = build ? [build.ids[0], build.boots, build.ids[1]].reduce((v, id) => v + catalog.items[id].gold, 0) : null
  const page = popular(runes.pages)[0], shards = popular(runes.shards)[0]
  const otherRunes = runes.perks.filter(r => r.slot === null || !catalog.trees[r.tree]?.slots[r.slot]?.includes(r.id))
  const tables: [string, Option[]][] = [
    ['Keystone', popular(runes.keystones).map(row => ({ row, assets: [catalog.perks[row.id]] }))],
    ['Spell', popular(data.singleSpells).map(row => ({ row, assets: [catalog.summonerSpells[row.id]] }))],
    ['Starter', equipment(items.starters)], ['Boots', boots], ['1st item', first], ['2nd item', second],
    ['3rd item', equipment(slot(3))], ['4th+ item', equipment(slot(4))],
  ]
  const unavailableItems = [...tables.slice(2), ['Components', equipment(items.components)] as const,
    ['Early components', equipment(items.earlyComponents)] as const]
    .filter(([, options]) => referenceFailed(options))
    .map(([title]) => title.toLowerCase())
  function choices(options: Option[], active?: Entry) {
    return <div className="setup-choices">
      {options.map((option, i) => <Choice key={i} option={option} data={data} selected={option.row === active} inspect={inspect} />)}
      {!options.length && <small>No games</small>}
    </div>
  }
  function tree(position: 'primary' | 'secondary') {
    const treeId = page?.[position] ?? popular(position === 'primary' ? runes.primaryTrees : runes.secondaryTrees)[0]?.id
    const tree = catalog.trees[treeId]
    const treeRow = (position === 'primary' ? runes.primaryTrees : runes.secondaryTrees).find(row => row.id === treeId)
    if (!tree) return null
    return <section className="setup-tree">
      <h4><Icon asset={tree} patch={patch} />{tree.name}{treeRow && <small><Delta row={treeRow} /></small>}</h4>
      {tree.slots.map((ids, i) => {
        if (position === 'secondary' && i === 0) return null
        return <div key={i} className="setup-choices">{ids.map(id => {
          const row = i === 0 ? runes.keystones.find(r => r.id === id)
            : runes.perks.find(r => r.id === id && r.position === position && r.tree === treeId && r.slot === i)
          const rune = catalog.perks[id]
          return row
            ? <Choice key={id} option={{ row, assets: [rune] }} data={data} selected={Boolean(page?.perks.includes(id))} inspect={inspect} />
            : <span className="setup-choice" data-empty key={id} title={rune.name + ' · No data'}><Icon asset={rune} patch={patch} /><span>—</span></span>
        })}</div>
      })}
    </section>
  }
  const detail = pinned ?? hover ?? core[0] ?? sets[0]
  const item = detail?.item ? catalog.items[detail.item] : undefined
  const adjusted = detail && adjustment(detail.row)
  return <>
    <SectionHead level={2} title="Most popular" note={`${ROLE_LABELS[data.role]} · Builds from ${formatCount(eligibleGames, 'game')}`} />
    <p className="setup-context">
      A separate sample from the win rates above. A dash means no estimate, * means too few games.
      {!builds.length && ' Too few games for a full build.'}
      {data.publishedGames !== null && data.publishedGames > eligibleGames &&
        <> {formatInt(data.publishedGames - eligibleGames)} of {formatCount(data.publishedGames, 'game')} held out for testing.</>}
    </p>
    {eligibleGames < 20 && <p className="setup-context">Too few comparable games to distinguish these choices.</p>}
    {builds.length > 0 && <div className="setup-builds" data-expanded={expanded}>
      {builds.map((b, i) => <button key={i} type="button" aria-pressed={i === buildIndex}
        onClick={() => { setBuildIndex(i); setHover(undefined); setPinned(undefined) }}>
        <span className="sr-only">{[b.ids[0], b.boots, b.ids[1]].map(id => catalog.items[id].name).join(', ')}</span>
        <span className="setup-icons">{[b.ids[0], b.boots, b.ids[1]].map((id, j) => <Icon asset={catalog.items[id]} patch={patch} key={j} />)}</span>
        <span>{i === 0 ? 'Most played' : 'Build ' + (i + 1)}<small>{formatCount(b.games, 'game')} · {formatPct(b.games / eligibleGames)}</small></span>
      </button>)}
    </div>}
    {builds.length > 2 && <TextToggle className="float-right ml-3" expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? 'Fewer builds' : 'All builds (' + builds.length + ')'}
    </TextToggle>}
    <div className="setup-columns" onMouseLeave={() => setHover(undefined)}>
      <div id="items">
        <h3>Items</h3>
        {unavailableItems.length > 0 && <p className="setup-context">
          No adjusted value for {new Intl.ListFormat('en').format(unavailableItems)} in this scope.
        </p>}
        <section className="setup-starter"><h4>Starter</h4>{choices(sets.slice(0, 4), sets[0]?.row)}</section>
        <section><h4>Core build {total !== null && <small>{formatInt(total)} gold</small>}</h4>
          <div className="setup-core">
            <div><small>Components</small>{choices(equipment(items.earlyComponents).slice(0, 3))}</div>
            {core.map((o, i) => <div key={i}><small>{['1st item', 'Boots', '2nd item'][i]}</small>
              {choices(o ? [o] : [], o?.row)}</div>)}
          </div>
        </section>
        <section className="setup-later">{tables.slice(-2).map(([label, options]) =>
          <div key={label}><h4>{label}</h4>{choices(options.slice(0, 4), options[0]?.row)}</div>)}</section>
        <details className="setup-other"><TextSummary>More items</TextSummary>
          {(['components', 'consumables', 'other'] as const).map(key =>
            <div key={key}><h4>{key}</h4>{choices(equipment(items[key]))}</div>)}
        </details>
        {detail && <section className="setup-inspect" aria-label="Option details">
          <h4>{name(detail)} {item && <small>{formatInt(item.gold)} gold</small>}
            {pinned && <TextButton onClick={event => {
              const details = event.currentTarget.closest<HTMLElement>('.setup-inspect')
              setPinned(undefined)
              focusIfLost(() => headingIn(details))
            }}>Unpin</TextButton>}</h4>
          {item && <div className="setup-recipe"><span>{item.stats}</span>
            {item.from.map((id, i) => <span key={i} title={catalog.items[id].name}><Icon asset={catalog.items[id]} patch={patch} />{formatInt(catalog.items[id].gold)}</span>)}
          </div>}
          <small>{formatCount(detail.row.games, 'game')} · {shareText(detail.row.games, eligibleGames)} picked</small>
          <p>Won {formatPct(detail.row.wins / detail.row.games)} of games{adjusted && detail.row.preBuyWinChance != null &&
            <> · Expected {formatPct(detail.row.preBuyWinChance)} {detail.row.reference === 'coach' ? 'before buying' : 'before the game'}</>}</p>
          {adjusted && <p data-tone={adjusted.tone}>Adjusted {points(adjusted.value)} pp · 95% {interval(adjusted.range)}
            {adjusted.tone === 'uncertain' && (detail.row.confidence === 'unstable' ? ' · Unstable' : ' · No clear difference')}</p>}
        </section>}
      </div>
      <div id="runes">
        <h3>Runes {data.runeGames < eligibleGames && <small>{formatInt(data.runeGames)} of {formatCount(eligibleGames, 'game')}</small>}</h3>
        {page && <div className="setup-page-summary">
          Most played page · {formatCount(page.games, 'game')} · {shareText(page.games, eligibleGames)} <Delta row={page} />
        </div>}
        <Keystones options={tables[0][1]} data={data} />
        <div className="setup-runes">
          {tree('primary')}
          {tree('secondary')}
        </div>
        {!!otherRunes.length && <section><h4>Other runes</h4>
          {choices(otherRunes.map(row => ({ row, assets: [catalog.perks[row.id]] })))}
        </section>}
        <div className="setup-extras">
          <section><h4>Summoner spells</h4>{choices(spellPairs.slice(0, 4), spellPairs[0]?.row)}</section>
          <section><h4>Shards{shards && <small>Set <Delta row={shards} /></small>}</h4>{(['offense', 'flex', 'defense'] as const).map(key => {
            const options = runes.shardRows.filter(r => r.row === key).map(row => ({ row, assets: [catalog.statShards[row.id]] }))
            return <div key={key}>{choices(options, options.find(o => o.row.id === shards?.[key])?.row)}</div>
          })}</section>
        </div>
        <details className="setup-other" onToggle={event => setShowRunes(event.currentTarget.open)}>
          <TextSummary>Rune pages, trees and shards</TextSummary>
          {showRunes && <RuneTables data={data} catalog={catalog} />}
        </details>
      </div>
    </div>
    <details className="setup-overview">
      <SectionSummary>Every choice, sortable</SectionSummary>
      <p>Adjusted values compare wins with expectations before the choice, relative to the average for that slot. Muted estimates are uncertain.</p>
      <div>{tables.map(([title, options]) => <OverviewTable key={title} options={options} title={title} data={data} />)}</div>
    </details>
  </>
}

type SetupProps = Selection & {
  index: PublishedChampionsIndex
  /** Fills the column beside the build cards. */
  side: ReactNode
}
type Scope = { platform: string; patch: string; members: string[] }

const loadScopes = (signal: AbortSignal) => loadSetupFile<Scope[]>('regions.json', signal, rows => Array.isArray(rows) ? rows : undefined)

/** Lays out the build and skill order beside `side`, then the full item and rune board. */
export function SetupView({ index, side, ...props }: SetupProps) {
  const [allRegions, setAllRegions] = useState(false)
  const [alternatives, setAlternatives] = useState(true)
  const [planned, setPlanned] = useState(false)
  const scopes = useResource(loadScopes, 'Setup regions unavailable')
  const choices = scopes.state.status === 'ready' ? scopes.state.data : []
  const { patch, championId, role } = props
  const available = choices.filter(scope => scope.patch === patch &&
    (scope.platform === props.platform || scope.platform === 'ALL'))
  const pooled = available.find(scope => scope.platform === 'ALL')
  const platform = allRegions && pooled ? pooled.platform : props.platform
  const unavailable = choices.length > 0 && !available.some(scope => scope.platform === platform)
  const selection = { patch, championId, role, platform }
  const result = useSetup(selection)
  const key = [platform, patch, championId, role].join('/')
  // Another region remounts the planner, and the region select with it.
  function chooseRegions(all: boolean) {
    setAllRegions(all)
    focusIfLost(() => document.querySelector<HTMLElement>('select.setup-scope'))
  }
  return <>
    <div className="ch-columns">
      <div className="ch-stack">
      <section className="ch-panel setup" id="build" aria-label="Champion setup">
        <BuildPlanner key={key} selection={selection} index={index} result={result} alternatives={alternatives} setAlternatives={setAlternatives} onAvailable={setPlanned} scope={pooled &&
          <Select aria-label="Setup region" className="setup-scope" value={platform} onChange={event => chooseRegions(event.target.value === 'ALL')}>
            <option value={props.platform}>{regionName(props.platform)}</option>
            <option value="ALL">All regions</option>
          </Select>} />
        {scopes.state.status === 'error' && <LoadFailure className="mt-3" failure={{ message: scopes.state.message, retry: scopes.retry }} note="Until then, builds cover one region only." />}
        {allRegions && pooled && <p className="setup-context">Builds from {pooled.members.map(regionName).join(' · ')}</p>}
        {unavailable && pooled && <p className="setup-unavailable">No setup for {regionName(platform)} · {patch}
          <TextButton onClick={() => chooseRegions(true)}>View all regions for {patch}</TextButton>
        </p>}
      </section>
      <SkillOrder className="ch-panel" level={2} championId={championId} role={role} shared={{ shown: alternatives, set: planned ? undefined : setAlternatives }} />
      </div>
      {side}
    </div>
    {result?.setup && <section className="ch-panel setup" id="popular" aria-label="Most popular choices">
      <SetupBoard key={key} {...result.setup} />
    </section>}
  </>
}
