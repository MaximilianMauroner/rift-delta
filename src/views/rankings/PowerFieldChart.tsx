import { SectionSummary } from '../../components/ui/text-toggle'
import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type RefObject } from 'react'
import { TeamMark } from '../../components/TeamMark'
import { Select } from '../../components/ui/select'
import type { RankingTierLabel } from '../../domains/rankings/read'
import type { RankingSummaryStanding } from '../../domains/rankings/types'
import { formatNumber, formatRating, teamKey } from '../../shared/display'
import { leagueColor } from '../../shared/teamColor'
import { cn } from '../../shared/utils'
import { fieldAxis, swarmOffsets, tierZones } from './powerField'
import { PHONE_QUERY } from '../../shared/breakpoints'

const WIDE = { height: 148, top: 20, inset: 20, radius: 17 }
const COMPACT = { height: 100, top: 0, inset: 18, radius: 15 }

type PlotMark = {
  team: RankingSummaryStanding
  key: string
  radius: number
  x: number
  y: number
}

const PowerFieldPlot = memo(function PowerFieldPlot({
  plotRef,
  height,
  ariaLabel,
  zones,
  compact,
  ticks,
  marks,
  selectedKey,
  activeKey,
  xFor,
  tierFor,
  onKeyDown,
  onFocusTeam,
  onBlurTeam,
  onEnterTeam,
  onLeaveTeam,
  onOpen,
}: {
  plotRef: RefObject<HTMLDivElement | null>
  height: number
  ariaLabel: string
  zones: readonly ReturnType<typeof tierZones>[number][]
  compact: boolean
  ticks: readonly number[]
  marks: readonly PlotMark[]
  selectedKey?: string
  activeKey?: string
  xFor: (rating: number) => number
  tierFor: (team: RankingSummaryStanding) => RankingTierLabel | undefined
  onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void
  onFocusTeam: (key: string) => void
  onBlurTeam: () => void
  onEnterTeam: (key: string) => void
  onLeaveTeam: () => void
  onOpen: (team: RankingSummaryStanding) => void
}) {
  return (
    <div
      ref={plotRef}
      className="power-field__plot"
      style={{ height }}
      role="group"
      aria-label={ariaLabel}
      onKeyDown={onKeyDown}
    >
      {zones.map((zone) => (
        <span
          key={zone.tier}
          className="power-field__zone"
          style={{ left: xFor(zone.from), width: xFor(zone.to) - xFor(zone.from), '--tier-color': `var(--tier-${zone.tier.toLowerCase()})` } as CSSProperties}
          aria-hidden="true"
        >
          <span>{zone.tier}<span className="power-field__zone-word"> tier</span></span>
        </span>
      ))}
      {compact ? null : ticks.map((tick) => (
        <span key={tick} className="power-field__tick" style={{ left: xFor(tick) }} aria-hidden="true" />
      ))}
      {marks.map(({ team, key, radius, x, y }) => {
        const tier = tierFor(team)
        return (
          <button
            key={key}
            type="button"
            data-field-key={key}
            className={cn('power-field__mark', key === selectedKey && 'is-selected')}
            style={{ left: x - radius, top: y - radius, width: radius * 2, height: radius * 2, '--league-color': leagueColor(team.league) } as CSSProperties}
            tabIndex={key === activeKey ? 0 : -1}
            aria-current={key === selectedKey ? 'true' : undefined}
            aria-label={`${team.eligibility?.eligible === false || team.rank == null ? 'Unranked' : `Rank ${team.rank}`}, ${team.team}, ${team.league}, Power ${formatRating(team.rating)}${tier ? `, ${tier} tier` : ''}`}
            onFocus={() => onFocusTeam(key)}
            onBlur={onBlurTeam}
            onPointerEnter={() => onEnterTeam(key)}
            onPointerLeave={onLeaveTeam}
            onClick={() => onOpen(team)}
          >
            <TeamMark team={team.team} code={team.code} className="size-full rounded-full border-0 bg-transparent" />
          </button>
        )
      })}
    </div>
  )
})

export function PowerField({
  teams,
  ranked,
  tierFor,
  selectedKey,
  gapExample,
  onOpen,
  onPrepare,
}: {
  teams: readonly RankingSummaryStanding[]
  /** The whole ranked board, which sets the tier zones. */
  ranked: readonly RankingSummaryStanding[]
  tierFor: (team: RankingSummaryStanding) => RankingTierLabel | undefined
  selectedKey?: string
  /** Game win chance for a 100-point gap, from the model. */
  /** Gap-only win chance for +100 Power; absent when the model's odds also use other inputs. */
  gapExample?: number
  onOpen: (team: RankingSummaryStanding) => void
  onPrepare: () => void
}) {
  const plotRef = useRef<HTMLDivElement | null>(null)
  const fieldRef = useRef<HTMLElement | null>(null)
  const [width, setWidth] = useState(0)
  const [phone, setPhone] = useState(false)
  useLayoutEffect(() => {
    const plot = fieldRef.current
    if (!plot) return
    const measure = () => {
      if (!plot.clientWidth) return
      setPhone(window.matchMedia(PHONE_QUERY).matches)
      const style = getComputedStyle(plot)
      setWidth(plot.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight))
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(plot)
    return () => observer.disconnect()
  }, [])

  const compact = width > 0 && width < 600
  const size = compact ? COMPACT : WIDE
  const byPower = useMemo(() => [...teams].sort((left, right) => right.rating - left.rating), [teams])
  const axis = useMemo(() => fieldAxis(byPower.map((team) => team.rating)), [byPower])
  const zones = useMemo(() => compact ? [] : tierZones(ranked, tierFor, axis), [axis, ranked, compact, tierFor])
  const xFor = useCallback((rating: number) => size.inset + ((rating - axis.min) / (axis.max - axis.min)) * Math.max(0, width - 2 * size.inset), [axis, size, width])
  const { marks, height } = useMemo(() => {
    if (width === 0) return { marks: [], height: size.height }
    const items = byPower.map(team => ({
      team,
      key: teamKey(team),
      radius: size.radius,
      x: xFor(team.rating),
    }))
    const offsets = swarmOffsets(items, 3)
    const halfBand = Math.max((size.height - size.top) / 2, ...offsets.map(offset => Math.abs(offset) + size.radius))
    return {
      marks: items.map((item, index) => ({ ...item, y: size.top + halfBand + offsets[index] })),
      height: size.top + 2 * halfBand,
    }
  }, [byPower, size, width, xFor])

  const [preview, setPreview] = useState<string>()
  const [active, setActive] = useState<string>()
  const keys = useMemo(() => byPower.map(teamKey), [byPower])
  const teamByKey = useMemo(() => new Map(byPower.map((team) => [teamKey(team), team])), [byPower])
  const leagues = useMemo(() => [...new Set(byPower.map((team) => team.league))].sort(), [byPower])
  const previewKey = preview ?? selectedKey
  const previewTeam = previewKey ? teamByKey.get(previewKey) : undefined
  const activeKey = active && teamByKey.has(active) ? active : selectedKey && teamByKey.has(selectedKey) ? selectedKey : keys[0]

  const move = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    const index = keys.indexOf(activeKey ?? '')
    const target = {
      ArrowRight: index - 1,
      ArrowUp: index - 1,
      ArrowLeft: index + 1,
      ArrowDown: index + 1,
      End: 0,
      Home: keys.length - 1,
    }[event.key]
    if (target === undefined) return
    event.preventDefault()
    const key = keys[Math.min(Math.max(0, target), keys.length - 1)]
    setActive(key)
    plotRef.current?.querySelector<HTMLButtonElement>(`[data-field-key="${CSS.escape(key)}"]`)?.focus()
  }, [activeKey, keys])

  const onFocusTeam = useCallback((key: string) => {
    setActive(key)
    setPreview(key)
    onPrepare()
  }, [onPrepare])
  const onEnterTeam = useCallback((key: string) => {
    setPreview(key)
    onPrepare()
  }, [onPrepare])
  const onClearPreview = useCallback(() => setPreview(undefined), [])

  const plotAriaLabel = `${formatNumber(teams.length)} teams on one Power axis, from ${formatRating(byPower.at(-1)?.rating ?? axis.min)} to ${formatRating(byPower[0]?.rating ?? axis.max)}. Arrow keys move between teams. Select a team to open it.`

  return (
    <section ref={fieldRef} className={cn('power-field', compact && 'is-compact')} aria-label="Power field">
      <details open={!phone}>
        <SectionSummary className="power-field__summary">Power field</SectionSummary>
        <div className="power-field__readout">
          <strong>{formatNumber(teams.length)} {teams.length === 1 ? 'team' : 'teams'}</strong>
          {previewTeam && <span>{previewTeam.team} · {previewTeam.league} · {formatRating(previewTeam.rating)} Power</span>}
        </div>
        <PowerFieldPlot
          plotRef={plotRef}
          height={height}
          ariaLabel={plotAriaLabel}
          zones={zones}
          compact={compact}
          ticks={axis.ticks}
          marks={marks}
          selectedKey={selectedKey}
          activeKey={activeKey}
          xFor={xFor}
          tierFor={tierFor}
          onKeyDown={move}
          onFocusTeam={onFocusTeam}
          onBlurTeam={onClearPreview}
          onEnterTeam={onEnterTeam}
          onLeaveTeam={onClearPreview}
          onOpen={onOpen}
        />
        <div className="power-field__axis" aria-hidden="true">
          {compact ? (
            <>
              <span>{formatRating(axis.min)}</span>
              <span>{formatRating(axis.max)} Power</span>
            </>
          ) : axis.ticks.map((tick) => (
            <span key={tick} style={{ left: xFor(tick) }}>{formatRating(tick)}</span>
          ))}
        </div>
        {phone ? (
          <label className="power-field__selector">
            Open a team
            <Select aria-label="Open a team from the Power field" value={selectedKey ?? ''} onChange={(event) => {
              const team = teamByKey.get(event.target.value)
              if (team) onOpen(team)
            }} onFocus={onPrepare}>
              <option value="">Choose team</option>
              {byPower.map((team) => <option key={teamKey(team)} value={teamKey(team)}>{team.team} · {team.league} · {formatRating(team.rating)}</option>)}
            </Select>
          </label>
        ) : null}
        {gapExample === undefined ? null : <p className="power-field__caption">+100 Power ≈ {gapExample}% win chance</p>}
        <div className="power-field__leagues" aria-label="League colours">
          {leagues.map((league) => (
            <span key={league}><i style={{ background: leagueColor(league) }} aria-hidden="true" />{league}</span>
          ))}
        </div>
      </details>
    </section>
  )
}
