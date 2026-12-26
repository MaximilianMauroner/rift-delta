import { ArrowLeft, ChevronLeft, ChevronRight, X } from 'lucide-react'
import { useEffect, useRef } from 'react'
import { PlayerSignalDetails } from './PlayerSignal'
import { ProfileDetails } from './ProfileDetails'
import { FieldStrip, FieldStripKey } from '../../components/FieldStrip'
import { TeamMark } from '../../components/TeamMark'
import { TeamLink } from '../../components/TeamLink'
import { RegionBadge } from '../../components/ui/league'
import { Button } from '../../components/ui/button'
import { Panel, PanelBody } from '../../components/ui/panel'
import { Select } from '../../components/ui/select'
import { ROLE_LEADER_MIN_GAMES, playerRoleProfile } from '../../domains/rankings/field-statistics'
import { playerPerformanceMetrics, type PlayerSignal } from '../../domains/rankings/read'
import type { CompactPlayer } from '../../domains/rankings/types'
import { formatNumber } from '../../shared/display'
import { formatMetric } from './playerMetricFormat'
import { playerLeague } from './playerData'
import { BELOW_XL_QUERY } from '../../shared/breakpoints'

export function PlayerRoleProfile({
  players,
  choices,
  selectedId,
  selectedLeague,
  signal,
  onSelect,
  onClose,
}: {
  players: readonly CompactPlayer[]
  choices: readonly CompactPlayer[]
  selectedId: string
  selectedLeague: string
  signal?: PlayerSignal
  onSelect: (id: string) => void
  onClose: () => void
}) {
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    heading.current?.focus({ preventScroll: true })
    if (window.matchMedia(BELOW_XL_QUERY).matches) window.scrollTo({ top: 0, behavior: 'instant' })
  }, [])
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape' && !document.querySelector('[role="dialog"]') && !(event.target instanceof HTMLSelectElement)) {
        event.stopPropagation()
        onClose()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [onClose])
  const profile = playerRoleProfile(players, selectedId, selectedLeague === 'All' ? null : selectedLeague)
  if (!profile) return null
  const { player } = profile
  const league = playerLeague(player)
  const names = new Map(players.map((entry) => [entry.id, `${entry.name} (${entry.teamCode ?? entry.team})`]))
  const games = player.diagnostics?.sampleGames ?? 0
  const peers = `${player.role} · ${profile.league ?? 'All leagues'}`
  const single = choices.length === 1
  const index = choices.findIndex((entry) => entry.id === player.id)
  return (
    <Panel
      className="r8-player-profile"
      league={league}
      role="region"
      aria-label="Role profile"
    >
      <header className="r8-player-profile-heading">
        <TeamMark team={player.team} code={player.teamCode} className="size-10" />
        <div>
          <h2 ref={heading} tabIndex={-1} data-first-answer="players">{player.name}</h2>
          <span><RegionBadge region={league} size="sm" /> {player.role}, <TeamLink team={player.team}>{player.team}</TeamLink></span>
        </div>
        <Button className="r8-player-profile-close" aria-label="Close profile" variant="ghost" size="icon-sm" onClick={onClose}>
          <X size={16} />
        </Button>
      </header>
      <nav className="r8-player-profile-nav" data-single={single} aria-label="Player navigation">
        <Button className="r8-player-profile-back" variant="ghost" size="sm" onClick={onClose}>
          <ArrowLeft size={16} />Back
        </Button>
        {!single && <>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Previous player"
          disabled={index <= 0}
          onClick={() => onSelect(choices[index - 1].id)}
        >
          <ChevronLeft size={16} />
        </Button>
        {index >= 0 ? <span className="text-xs text-muted tabular-nums">{index + 1} of {choices.length}</span> : null}
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Next player"
          disabled={index < 0 || index >= choices.length - 1}
          onClick={() => onSelect(choices[index + 1].id)}
        >
          <ChevronRight size={16} />
        </Button>
        </>}
      </nav>
      <PanelBody className="grid gap-3">
        {!single && <label className="r8-player-profile-picker">
          Profile player
          <Select aria-label="Profile player" value={player.id} onChange={(event) => onSelect(event.target.value)}>
            {choices.some((entry) => entry.id === player.id) ? null : <option value={player.id}>{player.name}</option>}
            {choices.map((entry) => <option key={entry.id} value={entry.id}>{entry.name} · {entry.role} · {entry.teamCode ?? entry.team}</option>)}
          </Select>
        </label>}
        <dl className="r8-player-profile-facts">
          <div><dt>Games</dt><dd>{formatNumber(player.teamGames ?? player.games)}</dd></div>
          <div><dt>Stat games</dt><dd>{formatNumber(games)}</dd></div>
        </dl>
        <h3 className="text-sm font-semibold text-text">{peers} · {ROLE_LEADER_MIN_GAMES}+ games</h3>
        {games ? (
          <ol className="grid min-w-0 divide-y divide-line">
            {profile.positions.map((position) => (
              <FieldStrip
                midpoint="Median"
                key={position.metric}
                label={playerPerformanceMetrics[position.metric].label}
                note={`${position.n} ${position.n === 1 ? 'game' : 'games'}`}
                within={profile.league ? `in ${profile.league}` : 'in the field'}
                subject={player.name}
                subjectId={player.id}
                position={position}
                format={value => formatMetric(position.metric, value)}
                nameFor={(id) => names.get(id) ?? id}
                minSamples={ROLE_LEADER_MIN_GAMES}
              />
            ))}
          </ol>
        ) : <p className="text-sm text-muted">No stat games for {player.name} in this scope.</p>}
        <FieldStripKey midpoint="Median" subject={player.name} others={peers} ticks={profile.positions.every((position) => position.field.length < 10)}>
          <span>Raw stats</span>
        </FieldStripKey>
        {signal && <PlayerSignalDetails signal={signal} />}
        <ProfileDetails key={player.id} id={player.id} role={player.role} />
      </PanelBody>
    </Panel>
  )
}
