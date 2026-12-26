import { useEffect, useMemo } from 'react'
import { DefaultZIndexes, ZIndexLayer, useChartWidth, usePlotArea, useXAxisScale, useYAxisScale } from 'recharts'
import { chartRem } from './chartRem'

type Point = { id: string; code: string; gold: number; winRate: number }
type Box = { left: number; right: number; top: number; bottom: number }
const DOT = 5
const LINE = 1.05
const hits = (a: Box, b: Box) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
/** Above the dot first, then below and beside it, then the corners. */
const ANGLES = [-90, 90, 0, 180, -45, -135, 45, 135, -68, -112, 68, 112, -22, -158, 22, 158].map((angle) => angle * Math.PI / 180)

/**
 * Team codes that never cover each other or another dot. A code with no room at
 * its dot moves out on a thin line. One with no room at all is left out, and
 * `onHidden` gets the count so the page can say so.
 */
export function ScatterLabels({ points, onHidden }: { points: Point[]; onHidden: (count: number) => void }) {
  const x = useXAxisScale()
  const y = useYAxisScale()
  const plot = usePlotArea()
  const width = useChartWidth()
  const labels = useMemo(() => {
    if (!x || !y || !plot || !width) return null
    const size = chartRem(0.75)
    const dots = points.map((point) => ({ ...point, cx: Number(x(point.gold)), cy: Number(y(point.winRate)) }))
    const dotBoxes = dots.map(({ cx, cy }) => ({ left: cx - DOT, right: cx + DOT, top: cy - DOT, bottom: cy + DOT }))
    const near = (dot: typeof dots[number]) => dots.filter((other) => Math.hypot(other.cx - dot.cx, other.cy - dot.cy) < size * 3).length
    const taken: Box[] = []
    const lines: Box[] = []
    return dots.toSorted((a, b) => near(a) - near(b)).map((dot) => {
      const w = dot.code.length * size * 0.7
      const h = size * LINE
      // A line may pass under another code only when there is no other place.
      for (const strict of [true, false]) for (const gap of [2, size, size * 2, size * 3, size * 4]) for (const angle of ANGLES) {
        const lx = dot.cx + Math.cos(angle) * (DOT + gap + w / 2)
        const ly = dot.cy + Math.sin(angle) * (DOT + gap + h / 2)
        const box = { left: lx - w / 2, right: lx + w / 2, top: ly - h / 2, bottom: ly + h / 2 }
        if (box.left < plot.x || box.right > width || box.top < 0 || box.bottom > plot.y + plot.height) continue
        if (taken.some((other) => hits(box, other)) || (strict && lines.some((other) => hits(box, other))) || dotBoxes.some((other) => hits(box, other))) continue
        const edgeX = Math.max(box.left, Math.min(dot.cx, box.right))
        const edgeY = Math.max(box.top, Math.min(dot.cy, box.bottom))
        const line = gap > 2 ? Array.from({ length: 12 }, (_, step) => {
          const px = dot.cx + (edgeX - dot.cx) * step / 12
          const py = dot.cy + (edgeY - dot.cy) * step / 12
          return { left: px - 1, right: px + 1, top: py - 1, bottom: py + 1 }
        }) : []
        if (strict && line.some((part) => taken.some((other) => hits(part, other)))) continue
        taken.push(box)
        lines.push(...line)
        return { ...dot, x: lx, y: ly, line: gap > 2 ? { x: edgeX, y: edgeY } : null }
      }
      return null
    }).filter((label) => label !== null)
  }, [points, plot, width, x, y])
  const hidden = labels ? points.length - labels.length : 0
  useEffect(() => { onHidden(hidden) }, [hidden, onHidden])
  // Recharts draws reference lines above plain children, and would strike through the codes.
  return <ZIndexLayer zIndex={DefaultZIndexes.label}><g pointerEvents="none">
    {labels?.map((label) => label.line
      ? <line key={label.id} x1={label.cx} y1={label.cy} x2={label.line.x} y2={label.line.y} stroke="var(--muted)" /> : null)}
    {labels?.map((label) => <text key={label.id} data-team-label x={label.x} y={label.y} textAnchor="middle" dominantBaseline="central"
      fontSize="0.75rem" fill="var(--text)" stroke="var(--surface)" strokeWidth={3} strokeLinejoin="round" paintOrder="stroke">{label.code}</text>)}
  </g></ZIndexLayer>
}
