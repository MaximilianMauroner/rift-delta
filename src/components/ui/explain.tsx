import type { ReactNode } from 'react'
import { CircleHelp } from 'lucide-react'
import { cn } from '../../shared/utils'
import './explain.css'

/**
 * The one "what am I looking at" disclosure. A short question in the summary
 * ("What is Power?", "How to read a row"), then a few plain lines or a term
 * list. Closed by default so the page leads with its data; one per screen is
 * usually enough. Put it next to the thing it explains.
 */
export function Explain({ summary, children, className, open }: { summary: ReactNode; children: ReactNode; className?: string; open?: boolean }) {
  return (
    <details className={cn('explain', className)} open={open}>
      <summary><CircleHelp size={14} aria-hidden="true" />{summary}</summary>
      <div className="explain-body">{children}</div>
    </details>
  )
}

/** A term and its plain meaning, inside an Explain. */
export function ExplainTerm({ term, children }: { term: ReactNode; children: ReactNode }) {
  return <div className="explain-term"><dt>{term}</dt><dd>{children}</dd></div>
}

/** Wraps ExplainTerm rows. */
export function ExplainTerms({ children }: { children: ReactNode }) {
  return <dl className="explain-terms">{children}</dl>
}
