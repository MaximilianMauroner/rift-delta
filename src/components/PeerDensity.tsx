import { peerDensity } from './estimateDensity'
import './peerDensity.css'

export function PeerDensity({ positions, center, subject }: {
  positions: number[]
  center: number | null
  subject: number | null
}) {
  const curve = peerDensity(positions)
  return <span className="peer-density" aria-hidden="true">
    <svg viewBox="0 0 100 20" preserveAspectRatio="none">
      {curve ? <>
        <path d={curve.area} fill="currentColor" opacity=".24" />
        <path d={curve.line} fill="none" stroke="currentColor" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
      </> : <path d={positions.map(x => 'M' + x + ' 5v10').join('')}
        stroke="currentColor" opacity=".65" vectorEffect="non-scaling-stroke" />}
      {center !== null && <line x1={center} x2={center} y1="1" y2="19" stroke="var(--text)" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />}
    </svg>
    {subject !== null && <i style={{ left: subject + '%', top: (curve?.at(subject) ?? 10) * 5 + '%' }} />}
  </span>
}
