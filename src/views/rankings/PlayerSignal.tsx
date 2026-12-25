import { losingStandout, playerPerformanceMetrics, type PlayerSignal } from '../../domains/rankings/read'
import { formatSigned } from '../../shared/display'
import { formatMetric } from './playerMetricFormat'

export function PlayerMetric({ signal }: { signal: PlayerSignal }) {
  const best = signal.measures[0]
  return <span className="r8-player-metric">
    <strong>{formatMetric(best.key, best.value)}</strong> {playerPerformanceMetrics[best.key].label}
  </span>
}

export function PlayerContext({ signal, emphasizeGap }: { signal: PlayerSignal; emphasizeGap: boolean }) {
  if (!signal.team) return <>—</>
  const difference = signal.expected === undefined ? undefined : Math.round(signal.score - signal.expected)
  if (emphasizeGap && difference !== undefined) return <span className="r8-player-context">
    <strong>+{difference} pts</strong>
    <span>Team {signal.team.wins}–{signal.team.losses}</span>
  </span>
  return <span className="r8-player-context" data-standout={losingStandout(signal)}>
    {signal.team.wins}–{signal.team.losses}
    {difference !== undefined && <span>{formatSigned(difference)} vs expected</span>}
  </span>
}

export function PlayerSignalDetails({ signal }: { signal: PlayerSignal }) {
  return <div className="r8-player-signal-details">
    <h3>Role score <strong>{signal.score.toFixed(1)}</strong> <span>{signal.peers} players</span></h3>
    {signal.team && signal.expected !== undefined && <p>
      Expected {signal.expected.toFixed(1)} · {signal.team.team} {signal.team.wins}–{signal.team.losses}
    </p>}
    <dl>{signal.measures.map(({ key, value, games, points }) =>
      <div key={key}>
        <dt>{playerPerformanceMetrics[key].label}</dt>
        <dd>{formatMetric(key, value)} <span>· {games} {games === 1 ? 'game' : 'games'}</span></dd>
        <div className="r8-player-meter" role="img" aria-label={`Adjusted percentile ${Math.round(points)}`}><i style={{ width: `${points}%` }} /></div>
      </div>
    )}</dl>
  </div>
}
