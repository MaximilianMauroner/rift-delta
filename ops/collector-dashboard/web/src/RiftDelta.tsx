import { useEffect, useState, useRef, type FormEvent } from 'react'
import { KeyRound } from 'lucide-react'
import { useAction, useSnapshot } from './api'
import { waitLimit } from './key'
import { bytes, duration, num, stamp, sum, type Collector, type Rift, regionColors } from './model'
import { Bars, Count, Dialog, Health, Page } from './ui'
import { Flow } from './Flow'

function Waiting({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  const seconds = Math.min(waitLimit / 1000, Math.max(0, Math.floor((now - since) / 1000)))
  return (
    <div className="waiting">
      <p role="status">
        Waiting for Riot to activate the key. This can take a few minutes. Keep this page open; the key
        saves by itself. If this is not your newest key, press Stop.
      </p>
      <progress max={waitLimit / 1000} value={seconds} aria-label="Time waited" />
      <small>
        {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')} of {waitLimit / 60000}:00
      </small>
    </div>
  )
}

function KeyDialog({ info, close }: { info?: Rift['key']; close: () => void }) {
  const input = useRef<HTMLInputElement>(null)
  const { submit, stop, pending: busy, waitingSince, stopping, error, message } = useAction()
  function save(event: FormEvent) {
    event.preventDefault()
    const field = input.current!
    const key = field.value.trim()
    field.value = ''
    if (!key) {
      field.reportValidity()
      return
    }
    void submit(key)
  }
  return (
    <Dialog title="Riot API key" close={close} busy={busy}>
      {message ? (
        <>
          <p role="status">{message}</p>
          <div className="actions">
            <button onClick={close}>Done</button>
          </div>
        </>
      ) : (
        <form onSubmit={save}>
          {info && (
            <p>
              {info.expiresAt
                ? 'Saved ' + stamp(info.savedAt) + '. ' +
                  (info.expired ? 'Expired ' : 'Expires ') + stamp(info.expiresAt) + '.'
                : 'No saved key.'}
            </p>
          )}
          <label>
            New API key
            <input
              ref={input}
              type="password"
              autoComplete="new-password"
              spellCheck={false}
              required
              disabled={busy}
            />
          </label>
          {waitingSince ? (
            <Waiting since={waitingSince} />
          ) : (
            <p>Rift Delta checks the key with Riot, saves it and restarts the collectors.</p>
          )}
          {error && (
            <p role="alert" className="bad">
              {error}
            </p>
          )}
          <div className="actions">
            <button type="button" disabled={stopping || (busy && !waitingSince)} onClick={busy ? stop : close}>
              {stopping ? 'Stopping…' : waitingSince ? 'Stop' : 'Cancel'}
            </button>
            <button className="primary" disabled={busy}>
              {waitingSince ? 'Waiting…' : busy ? 'Checking…' : 'Save key'}
            </button>
          </div>
        </form>
      )}
    </Dialog>
  )
}

function Totals({ totals: t }: Pick<Rift, 'totals'>) {
  return (
    <>
      <div className="totals">
        <div>
          <span>Unique games</span>
          <strong>
            <Count value={t.uniqueGames} />
          </strong>
        </div>
        <div>
          <span>Accounts</span>
          <strong>
            <Count value={t.accounts} />
          </strong>
        </div>
        <div>
          <span>Last hour</span>
          <strong>
            <Count value={t.lastHour} />
          </strong>
        </div>
        <div>
          <span>Last 24h</span>
          <strong>
            <Count value={t.last24h} />
          </strong>
        </div>
        <div>
          <span>24h average</span>
          <strong>
            <Count value={t.last24h / 24} />
            <span>/h</span>
          </strong>
        </div>
      </div>
      <small className="breakdown">
        {num(t.backfillGames)} backfill + {num(t.regionalGames)} regional − {num(t.duplicates)} duplicates
      </small>
    </>
  )
}

const pct = (value: number | null) => (value === null ? '—' : num(value * 100) + '%')
function Details({ p, at, peak, index }: { p: Collector; at: string; peak: number; index: number }) {
  const { rates } = p
  const elapsed = (date: string) => (Date.parse(at) - Date.parse(date)) / 1000
  const facts = {
    Games: num(p.games),
    'Last hour': num(p.hourly[23]),
    'Last 24h': num(sum(p.hourly)),
    'Last game': p.lastArchive ? duration(elapsed(p.lastArchive)) + ' ago' : '—',
    'Accounts in games': num(p.accounts),
    'Accounts seeded': num(p.seedsEnrolled),
    'Forward games': pct(p.forwardShare),
    'Lobby ranks recorded': pct(p.lobbyRankShare),
    ['Requests to ' + p.routingHost.split('.')[0]]: rates
      ? num(rates.requestsPerMinute, 1) + '/min (' + pct(rates.budgetShare) + ')'
      : '—',
    'Rate limits in window': rates ? num(rates.rateLimited) : '—',
    Window: rates ? num(rates.windowMinutes, 1) + ' min' : '—',
    'Active seeds': num(p.seeds) + ' / ' + num(p.seedCap),
    'Queued matches': num(p.pending),
    'Next seed check': p.nextCheck
      ? elapsed(p.nextCheck) > 0
        ? 'Due now'
        : 'In ' + duration(-elapsed(p.nextCheck))
      : '—',
    Offloaded: bytes(p.offloadedBytes),
    Local: bytes(p.localBytes),
    Service: p.unit || '—',
    Collector: p.status,
    'API key': p.keyCurrent ? 'Current' : 'Outdated',
  }
  return (
    <article className="collector">
      <div className="section-title">
        <h3>{p.platform}</h3>
        <Health level={p.level} />
      </div>
      <div className="reasons" title={p.stopReason}>
        {p.reasons.map((reason) => (
          <p key={reason} className={p.level}>
            {reason}
          </p>
        ))}
      </div>
      <div style={{ color: regionColors[index % 4] }}>
        <Bars values={p.hourly} peak={peak} />
      </div>
      <div className="axis">
        <span>24h ago</span>
        <span>Now</span>
      </div>
      <dl>
        {Object.entries(facts).map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </article>
  )
}

export function RiftDelta() {
  const query = useSnapshot()
  const [open, setOpen] = useState(new URLSearchParams(location.search).get('key') === '1')
  return (
    <Page
      title="Rift Delta"
      query={query}
      actions={
        <>
          <button onClick={() => setOpen(true)}>
            <KeyRound />
            Riot API key
          </button>
          {open && <KeyDialog info={query.data?.key} close={() => setOpen(false)} />}
        </>
      }
    >
      {(data) => {
        const { platforms, totals } = data
        const peak = Math.max(1, ...platforms.flatMap((p) => p.hourly))
        return (
          <>
            <Totals totals={totals} />
            {platforms.length ? (
              <>
                <Flow data={data} />
                <section className="details">
                  <div className="section-title">
                    <h2>Collector details</h2>
                    <small>
                      {data.healthy}/{platforms.length} healthy
                    </small>
                    <small>
                      {num(totals.seedsEnrolled)} accounts seeded · {bytes(totals.offloadedBytes)} offloaded
                    </small>
                  </div>
                  <div className="grid collectors">
                    {platforms.map((p, i) => (
                      <Details key={p.platform} p={p} at={data.generatedAt} index={i} peak={peak} />
                    ))}
                  </div>
                  <p className="caption">
                    Hourly bars share a scale. Each routing host has a budget of{' '}
                    {num(data.budgetPerMinute, 1)} requests per minute. Rates cover the last two
                    collector snapshots and appear about 15 minutes after a restart.
                  </p>
                </section>
              </>
            ) : (
              <p>No collectors are reporting.</p>
            )}
          </>
        )
      }}
    </Page>
  )
}
