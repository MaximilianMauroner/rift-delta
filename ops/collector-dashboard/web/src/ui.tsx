import { refresh } from './api'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { X, RefreshCw } from 'lucide-react'
import type { UseQueryResult } from '@tanstack/react-query'
import { num, type Level } from './model'

export function Health({ level, children }: { level: Level; children?: ReactNode }) {
  return (
    <span className={'health ' + level}>
      <i />
      {children ?? { ok: 'Healthy', warn: 'Warning', bad: 'Critical', unknown: 'Unknown' }[level]}
    </span>
  )
}

export function Count({ value, digits = 0 }: { value: number; digits?: number }) {
  const current = useRef(value)
  const [shown, setShown] = useState(value)
  useEffect(() => {
    const start = current.current
    if (start === value) return
    const instant = matchMedia('(prefers-reduced-motion: reduce)').matches
    const at = performance.now()
    let frame: number
    function tick(now: number) {
      const progress = instant ? 1 : Math.min(1, (now - at) / 440)
      current.current = start + (value - start) * (1 - (1 - progress) ** 3)
      setShown(current.current)
      if (progress < 1) frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [value])
  return num(shown, digits)
}

export function Bars({ values, peak = Math.max(...values, 1) }: { values: number[]; peak?: number }) {
  return (
    <span className="bars" aria-hidden>
      {values.map((n, i) => (
        <i key={i} style={{ height: (100 * n) / peak + '%' }} title={num(n)} />
      ))}
    </span>
  )
}

export function Dialog({
  title,
  close,
  children,
  busy = false,
}: {
  title: string
  close: () => void
  children: ReactNode
  busy?: boolean
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    dialog.scrollIntoView({ block: 'center' })
    return () => dialog.close()
  }, [])
  return (
    <dialog
      ref={ref}
      aria-labelledby="dialog-title"
      onCancel={(e) => {
        e.preventDefault()
        if (!busy) close()
      }}
    >
      <div className="section-title">
        <h2 id="dialog-title">{title}</h2>
        <button className="icon" aria-label="Close" disabled={busy} onClick={close}>
          <X />
        </button>
      </div>
      {children}
    </dialog>
  )
}

function Terrain() {
  return (
    <svg className="terrain" viewBox="0 0 540 108" fill="none" aria-hidden>
      <defs>
        <linearGradient id="wire">
          <stop stopColor="var(--blue)" stopOpacity="0" />
          <stop offset=".35" stopColor="var(--blue)" />
          <stop offset=".65" stopColor="var(--mint)" />
          <stop offset="1" stopColor="var(--mint)" stopOpacity="0" />
        </linearGradient>
      </defs>
      <g stroke="url(#wire)" strokeWidth=".8" opacity=".42">
        {Array.from({ length: 24 }, (_, i) => (
          <path
            key={i}
            d={`M0 ${52 + i * 2} Q70 ${74 + i} ${115 + i * 3} ${48 + i * 1.6} T${195 + i * 4} ${39 + i * 2} C${265 + i * 3} ${70 + i * 2} ${282 + i * 2} ${-32 + i * 4} ${345 + i * 2} ${23 + i * 2.7} S455 ${44 + i * 3} 540 ${22 + i * 3}`}
          />
        ))}
      </g>
    </svg>
  )
}

export function Page<T extends { generatedAt: string }>({
  title,
  query,
  actions,
  children,
}: {
  title: string
  query: UseQueryResult<T>
  actions?: ReactNode
  children: (data: T) => ReactNode
}) {
  const { data, error, isFetching } = query
  useEffect(() => {
    document.title = title + ' · Fleet'
  }, [title])
  return (
    <main>
      <header className="page-title">
        <Terrain />
        <h1>{title}</h1>
        <div className="live">
          <Health level={error ? 'bad' : data ? 'ok' : 'unknown'}>
            {error ? 'Stale' : data ? 'Live' : 'Loading'}
          </Health>
          {data && (
            <time title={new Date(data.generatedAt).toLocaleString()}>
              <span>Updated </span>
              {new Date(data.generatedAt).toLocaleTimeString('en-GB')}
            </time>
          )}
          <button
            aria-label="Refresh"
            title="Refresh"
            className="icon"
            disabled={isFetching}
            onClick={() => void refresh()}
          >
            <RefreshCw className={isFetching ? 'spin' : ''} />
          </button>
          {actions}
        </div>
      </header>
      {error && (
        <p role="alert" className="bad">
          {error.message}
        </p>
      )}
      {data ? children(data) : !error && <p role="status">Loading {title.toLowerCase()}…</p>}
    </main>
  )
}
