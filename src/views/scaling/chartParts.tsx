import type { ReactNode } from 'react'
import { TextSummary } from '../../components/ui/text-toggle'

export function ChartTooltip({ title, rows }: { title: string; rows: { label: string; value: string; color?: string }[] }) {
  return (
    <div className="scaling-tooltip">
      <p className="scaling-tooltip-title">{title}</p>
      {rows.map((row) => (
        <p key={row.label} className="scaling-tooltip-row">
          {row.color ? <span className="scaling-line-key" style={{ background: row.color }} aria-hidden="true" /> : null}
          <strong className="tabular-nums">{row.value}</strong>
          <span>{row.label}</span>
        </p>
      ))}
    </div>
  )
}

export function LegendKey({ color, label, dashed = false }: { color: string; label: string; dashed?: boolean }) {
  const background = dashed ? `repeating-linear-gradient(90deg, ${color} 0 4px, transparent 4px 7px)` : color
  return (
    <span className="scaling-legend-key">
      <span className="scaling-line-key" style={{ background }} aria-hidden="true" />
      {label}
    </span>
  )
}

export function TableView({ summary, children }: { summary: string; children: ReactNode }) {
  return (
    <details className="scaling-table-view">
      <TextSummary>{summary}</TextSummary>
      {children}
    </details>
  )
}
