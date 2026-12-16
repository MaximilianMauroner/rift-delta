import { cn } from '../../shared/utils'

export function FormDots({ form }: { form?: string[] }) {
  const recent = (form ?? []).slice(-5)
  if (recent.length === 0) return <span className="text-muted">—</span>
  return (
    <span className="inline-flex gap-1" aria-label={`Recent form, oldest to latest: ${recent.join(', ')}. Latest: ${recent.at(-1)}.`}>
      {recent.map((result, index) => {
        const normalized = result.toLowerCase()
        const tone = normalized === 'w' ? 'w' : normalized === 't' ? 't' : 'l'
        const label = tone.toUpperCase()
        return (
          <i
            key={`${result}-${index}`}
            className={cn(
              'grid size-[17px] place-items-center text-xs font-bold not-italic',
              tone === 'w' && 'bg-own text-[var(--own-ink)]',
              tone === 'l' && 'bg-other text-[var(--other-ink)]',
              tone === 't' && 'bg-line text-muted',
              index === recent.length - 1 && 'underline decoration-2 underline-offset-2',
            )}
            aria-hidden="true"
          >
            {label}
          </i>
        )
      })}
    </span>
  )
}
