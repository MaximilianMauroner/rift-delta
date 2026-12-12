import { useEffect, useState, type ReactNode } from 'react'
import { regionName } from '../../domains/champions/personal'
import { ROLE_LABELS } from '../../domains/champions/published'
import { Select } from '../../components/ui/select'
import { formatInt, formatPct } from './format'
import { adjustment, patchPath, popular, useSetup, type Asset, type Catalog, type Entry, type Selection, type Setup } from './setup'
import './setup.css'

type Option = { assets: Asset[]; row: Entry; item?: number }
type WithMatchups = { matchups: ReactNode }
const shareText = (games: number, total: number) => games > 0 && games / total < .001 ? '<0.1%' : formatPct(games / total)
const points = (v: number) => (v > 0 ? '+' : '') + v.toFixed(Math.abs(v) < .1 && v !== 0 ? 2 : 1).replace('-', '−')
const interval = (range: [number, number]) => range.map(points).join(' to ') + ' pp'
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
      <span>{assets[0].name}<small>{formatInt(row.games)} games · {shareText(row.games, data.eligibleGames)}</small></span>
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
  const text = name(option) + ' · ' + formatInt(row.games) + ' games · ' + shareText(row.games, data.eligibleGames) + (low ? ' · Low sample' : '')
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
  function heading(by: string, label: string) {
    const active = sort.by === by
    return <th aria-sort={active ? sort.direction > 0 ? 'ascending' : 'descending' : 'none'}>
      <button type="button" onClick={() => setSort({ by, direction: active ? -sort.direction : -1 })}>
        {label}{active && (sort.direction > 0 ? ' ↑' : ' ↓')}
      </button>
    </th>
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
    <table aria-label={title}>
      {unavailable && <caption className="setup-context">No adjusted value for this scope.</caption>}
      <thead><tr><th>{title}</th>{!unavailable && heading('pp', 'Adj. pp')}{heading('games', 'Games')}</tr></thead>
      <tbody>{sorted.map((option, i) => <tr key={name(option) + i}>
        <td><span><Icon asset={option.assets[0]} patch={data.patch} />{name(option)}</span></td>
        {!unavailable && <td><Delta row={option.row} expanded /></td>}
        <td>{formatInt(option.row.games)}{option.row.games < 20 && '*'}<small>{shareText(option.row.games, data.eligibleGames)}</small></td>
      </tr>)}</tbody>
    </table>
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

function SetupBoard({ data, catalog, matchups }: WithMatchups & { data: Setup; catalog: Catalog }) {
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
  const picks = data.decisions.flatMap(d => {
    const r = d.recommendation
    if (!r || r.option === d.mostPlayed) return []
    const describe = (key: string) => key.split('-').map(Number).map(id => {
      if (d.table === 'spells') return catalog.summonerSpells[id]?.name
      if (d.table === 'pages' || d.table === 'keystones') return (catalog.perks[id] ?? catalog.trees[id])?.name
      return catalog.items[id]?.name
    }).join(' + ')
    return [<p key={d.table + d.slot}><strong>Model pick · {describe(r.option)}</strong> {points(r.differencePp)} pp · 95% {interval(r.interval95Pp)} · {formatInt(r.games)} games vs {describe(r.referenceOption)} ({formatInt(r.referenceGames)})</p>]
  })
  const adjusted = detail && adjustment(detail.row)
  return <>
    <div className="setup-heading">
      <h2>Most popular</h2>
      <span>{ROLE_LABELS[data.role]} · Builds from {formatInt(eligibleGames)} games</span>
    </div>
    {data.publishedGames && data.publishedGames > eligibleGames && <p className="setup-context">
      {formatInt(data.publishedGames - eligibleGames)} of {formatInt(data.publishedGames)} games held out for testing.
    </p>}
    {eligibleGames < 20 && <p className="setup-context">Too few comparable games to distinguish these choices.</p>}
    <div className="setup-builds" data-expanded={expanded}>
      {builds.map((b, i) => <button key={i} type="button" aria-pressed={i === buildIndex}
        onClick={() => { setBuildIndex(i); setHover(undefined); setPinned(undefined) }}>
        <span className="sr-only">{[b.ids[0], b.boots, b.ids[1]].map(id => catalog.items[id].name).join(', ')}</span>
        <span className="setup-icons">{[b.ids[0], b.boots, b.ids[1]].map((id, j) => <Icon asset={catalog.items[id]} patch={patch} key={j} />)}</span>
        <span>{i === 0 ? 'Most played' : 'Build ' + (i + 1)}<small>{formatInt(b.games)} games · {formatPct(b.games / eligibleGames)}</small></span>
      </button>)}
      {!builds.length && <small>Too few games for a full build</small>}
    </div>
    {builds.length > 2 && <button className="setup-more" aria-expanded={expanded} type="button" onClick={() => setExpanded(!expanded)}>
      {expanded ? 'Fewer builds' : 'All builds (' + builds.length + ')'}
    </button>}
    <div className="setup-meta"><span>Descriptive counts and pick shares</span><span>A dash means no estimate. * Too few games.</span></div>
    <Keystones options={tables[0][1]} data={data} />
    {picks.length > 0 && <div className="setup-picks">{picks}</div>}
    <div className="setup-columns" onMouseLeave={() => setHover(undefined)}>
      <div>
        <h3>Runes {data.runeGames < eligibleGames && <small>{formatInt(data.runeGames)} of {formatInt(eligibleGames)} games</small>}</h3>
        {page && <div className="setup-page-summary">
          Most played page · {formatInt(page.games)} games · {shareText(page.games, eligibleGames)} <Delta row={page} />
        </div>}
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
          <summary>Rune pages, trees and shards</summary>
          {showRunes && <RuneTables data={data} catalog={catalog} />}
        </details>
      </div>
      <div>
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
        <details className="setup-other"><summary>More items</summary>
          {(['components', 'consumables', 'other'] as const).map(key =>
            <div key={key}><h4>{key}</h4>{choices(equipment(items[key]))}</div>)}
        </details>
        {detail && <section className="setup-inspect" aria-label="Option details">
          <h4>{name(detail)} {item && <small>{formatInt(item.gold)} gold</small>}
            {pinned && <button type="button" onClick={() => setPinned(undefined)}>Unpin</button>}</h4>
          {item && <div className="setup-recipe"><span>{item.stats}</span>
            {item.from.map((id, i) => <span key={i} title={catalog.items[id].name}><Icon asset={catalog.items[id]} patch={patch} />{formatInt(catalog.items[id].gold)}</span>)}
          </div>}
          <small>{formatInt(detail.row.games)} games · {shareText(detail.row.games, eligibleGames)} picked</small>
          <p>Won {formatPct(detail.row.wins / detail.row.games)} of games{adjusted && detail.row.preBuyWinChance != null &&
            <> · Expected {formatPct(detail.row.preBuyWinChance)} {detail.row.reference === 'coach' ? 'before buying' : 'before the game'}</>}</p>
          {adjusted && <p data-tone={adjusted.tone}>Adjusted {points(adjusted.value)} pp · 95% {interval(adjusted.range)}
            {adjusted.tone === 'uncertain' && (detail.row.confidence === 'unstable' ? ' · Unstable' : ' · No clear difference')}</p>}
        </section>}
      </div>
    </div>
    {matchups}
    <details className="setup-overview">
      <summary>Overview</summary>
      <p>Adjusted values compare wins with expectations before the choice, relative to the average for that slot. Muted estimates are uncertain.</p>
      <div>{tables.map(([title, options]) => <OverviewTable key={title} options={options} title={title} data={data} />)}</div>
    </details>
  </>
}

function SetupContent(props: Selection & WithMatchups) {
  const result = useSetup(props)
  if (result === undefined) return <div className="setup-loading loading-skeleton" role="status" aria-label="Loading setup" />
  if (!result) return <><p role="status">No setup for {regionName(props.platform)} · {props.patch} · {ROLE_LABELS[props.role]}</p>{props.matchups}</>
  return <SetupBoard {...result} matchups={props.matchups} />
}

function patchIndex(patch: string) {
  const [season, release] = patch.split('.').map(Number)
  return season * 100 + release
}

type Scope = { platform: string; patch: string; members: string[] }

export function SetupView(props: Selection & WithMatchups) {
  const [choices, setChoices] = useState<Scope[]>([])
  const [choice, setChoice] = useState<Scope>()
  useEffect(() => {
    const controller = new AbortController()
    fetch('/api/champion-setup/regions.json', { signal: controller.signal })
      .then(response => response.ok ? response.json() : [])
      .then(setChoices).catch(() => {})
    return () => controller.abort()
  }, [])
  const { platform, patch } = choice ?? props
  const unavailable = choices.length > 0 && !choices.some(c => c.platform === platform && c.patch === patch)
  const nearest = choices.filter(c => c.platform === platform)
    .toSorted((a, b) => Math.abs(patchIndex(a.patch) - patchIndex(patch)) - Math.abs(patchIndex(b.patch) - patchIndex(patch)))[0]
    ?? choices.find(c => c.patch === patch)
  const label = (scope: Scope) => (scope.platform === 'ALL' ? 'All regions' : regionName(scope.platform)) + ' · ' + scope.patch
  return <section className="setup" aria-label="Champion setup">
    {choices.length > 0 && <div className="setup-scope">
      <Select aria-label="Setup region and patch" value={platform + patch}
        onChange={event => setChoice(choices.find(c => c.platform + c.patch === event.target.value))}>
        {!choices.some(c => c.platform === props.platform && c.patch === props.patch) &&
          <option value={props.platform + props.patch}>{regionName(props.platform)} · {props.patch}</option>}
        {choices.map(c => <option key={label(c)} value={c.platform + c.patch}>{label(c)}</option>)}
      </Select>
      {choice?.platform === 'ALL' && <small>{choice.members.map(regionName).join(' · ')}</small>}
    </div>}
    {unavailable ? <><p className="setup-unavailable">No setup for {regionName(platform)} · {patch}
      {nearest && <button type="button" onClick={() => setChoice(nearest)}>View {label(nearest)}</button>}
    </p>{props.matchups}</> : <SetupContent key={platform + patch + props.championId + props.role} {...props} platform={platform} patch={patch} />}
  </section>
}
