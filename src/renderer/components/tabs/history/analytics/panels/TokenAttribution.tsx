import { useEffect, useState } from 'react'
import { CARD, SectionHead } from '../analytics-primitives'
import { useToast } from '../../../../../state/toast'

type Resp = Awaited<ReturnType<Window['api']['history']['tokenAttribution']>>
type Result = Extract<Resp, { ok: true }>['result']

const KIND_LABEL: Record<string, string> = {
  job: 'Scheduled jobs',
  epic: 'Epic chats',
  main: 'Main sessions',
  task: 'Tasks',
  subagent: 'Subagents',
}
const TYPE_LABEL: Record<string, string> = {
  input: 'Fresh input',
  cacheWrite: 'Cache writes',
  cacheRead: 'Cache reads',
  output: 'Output',
}
const COLORS = ['bg-sky-500', 'bg-amber-400', 'bg-emerald-500', 'bg-fuchsia-400', 'bg-rose-400']

const pct = (n: number) => `${(n * 100).toFixed(1)}%`

function ShareBar({ testid, shares, labels }: { testid: string; shares: Record<string, number>; labels: Record<string, string> }) {
  const keys = Object.keys(shares)
  return (
    <div data-testid={testid} className="mt-2">
      <div className="flex h-2 w-full overflow-hidden rounded bg-line">
        {keys.map((k, i) => (
          <div key={k} className={COLORS[i % COLORS.length]} style={{ width: `${Math.max(0, shares[k]) * 100}%` }} />
        ))}
      </div>
      <div className="mt-1 flex flex-wrap gap-x-3 text-[11px] font-mono text-fg-dim">
        {keys.map((k, i) => (
          <span key={k} data-testid={`${testid}-${k}`}>
            <span className={`inline-block h-2 w-2 rounded-sm mr-1 ${COLORS[i % COLORS.length]}`} />
            {labels[k] ?? k} {pct(shares[k])}
          </span>
        ))}
      </div>
    </div>
  )
}

export function TokenAttribution() {
  const [data, setData] = useState<Result | null>(null)
  const [error, setError] = useState<string | null>(null)
  const show = useToast((s) => s.show)

  useEffect(() => {
    let alive = true
    const fail = (msg: string) => {
      if (!alive) return
      setError(msg)
      show('error', `Token attribution failed to load: ${msg}`)
    }
    // Refetches on onUpdated are cheap: the main process memoizes the scan.
    const load = () => {
      window.api.history
        .tokenAttribution()
        .then((r) => {
          if (!alive) return
          if (r.ok) {
            setData(r.result)
            setError(null)
          } else fail(r.error)
        })
        .catch((e: unknown) => fail(e instanceof Error ? e.message : String(e)))
    }
    load()
    const off = window.api.history.onUpdated(load)
    return () => {
      alive = false
      off()
    }
  }, [show])

  let body
  if (error && !data) {
    body = <div data-testid="token-attribution-error" className="text-[11px] font-mono text-fg-faint">Could not read usage: {error}</div>
  } else if (!data) {
    body = <div data-testid="token-attribution-loading" className="text-[11px] font-mono text-fg-faint">Reading the last 7 days of usage… (first open can take a minute)</div>
  } else if (data.totals.calls === 0) {
    body = <div data-testid="token-attribution-empty" className="text-[11px] font-mono text-fg-faint">No usage in the last 7 days</div>
  } else {
    body = (
      <>
        <div className="text-[11px] font-mono text-fg-faint">By run kind</div>
        <ShareBar testid="token-attribution-kind" shares={data.costShareByKind} labels={KIND_LABEL} />
        <div className="mt-3 text-[11px] font-mono text-fg-faint">By token type</div>
        <ShareBar testid="token-attribution-type" shares={data.costShareByType} labels={TYPE_LABEL} />
        <div className="mt-3 text-[11px] font-mono text-fg-dim" data-testid="token-attribution-startup">
          Session startup (fresh cache writes): {pct(data.startupWriteShare)}
        </div>
        <div className="text-[11px] font-mono text-fg-dim" data-testid="token-attribution-cold">
          Coming back after a break (cache rebuilt): {pct(data.coldTurns.costShare)} ({data.coldTurns.count} turns)
        </div>
        {data.findings.length > 0 && (
          <ul className="mt-3 space-y-1">
            {data.findings.map((f) => (
              <li
                key={f.id}
                data-testid="token-attribution-finding"
                data-severity={f.severity}
                className={`text-[11px] font-mono ${f.severity === 'warn' ? 'text-amber-300 border-l-2 border-amber-400 pl-2' : 'text-fg-dim pl-2'}`}
              >
                {f.message}
              </li>
            ))}
          </ul>
        )}
        <div className="mt-3 text-[10px] font-mono text-fg-faint">Weighted at API list prices</div>
      </>
    )
  }

  return (
    <div className={`${CARD} p-4`} data-testid="token-attribution">
      <SectionHead kicker="08 · cost" title="Where your tokens go" />
      {body}
    </div>
  )
}
