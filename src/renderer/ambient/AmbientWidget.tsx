import { useCallback, useEffect, useRef, useState } from 'react'
import type { AmbientPending, AmbientPhase, AmbientResult, AmbientState } from '../../preload/api'
import { stopSpeaking } from '../lib/speechSynthesis'
import { useAmbientVoice } from './useAmbientVoice'

export interface AmbientEntry { who: 'you' | 'agent'; text: string }

const PHASE_LABEL: Record<AmbientPhase, string> = {
  off: 'Off', listening: 'Listening', thinking: 'Thinking', acting: 'Acting', speaking: 'Speaking',
}
const MAX_ENTRIES = 30
const DEFAULT_CONFIRM_MS = 30_000

function toEntry(raw: Record<string, unknown> | undefined): AmbientEntry | null {
  if (!raw) return null
  const who = raw.who === 'you' || raw.who === 'agent' ? raw.who : null
  const text = typeof raw.text === 'string' ? raw.text : null
  return who && text !== null ? { who, text } : null
}

function deadlineOf(p: AmbientPending, now: number): number {
  if (typeof p.expiresAt === 'number') return p.expiresAt
  if (typeof p.expiresAt === 'string') { const t = Date.parse(p.expiresAt); if (!Number.isNaN(t)) return t }
  if (typeof p.timeoutMs === 'number') return now + p.timeoutMs
  return now + DEFAULT_CONFIRM_MS
}

function summaryOf(p: AmbientPending): string {
  if (typeof p.summary === 'string') return p.summary
  return p.prompt ?? ''
}

export function AmbientWidget() {
  const [phase, setPhase] = useState<AmbientPhase>('off')
  const [entries, setEntries] = useState<AmbientEntry[]>([])
  const [pending, setPending] = useState<AmbientPending | null>(null)
  const [deadline, setDeadline] = useState<number>(0)
  const [now, setNow] = useState<number>(() => Date.now())
  const [error, setError] = useState<string | null>(null)
  const [text, setText] = useState('')
  const [enabled, setEnabled] = useState(false)
  const pendingIdRef = useRef<string | null>(null)
  const voice = useAmbientVoice(enabled)

  const apply = useCallback((s: AmbientState) => {
    setPhase(s.enabled ? s.state : 'off')
    setEnabled(!!s.enabled)
    const e = toEntry(s.entry)
    if (e) setEntries((prev) => [...prev, e].slice(-MAX_ENTRIES))
    if (s.pending) {
      if (pendingIdRef.current !== s.pending.confirmId) {
        const t = Date.now()
        pendingIdRef.current = s.pending.confirmId
        setDeadline(deadlineOf(s.pending, t))
        setNow(t)
      }
      setPending(s.pending)
    } else {
      pendingIdRef.current = null
      setPending(null)
    }
  }, [])

  const report = useCallback((r: AmbientResult | undefined) => {
    if (r && r.ok === false) setError(r.error || 'Ambient Agent request failed')
    else setError(null)
  }, [])
  const reportErr = useCallback((err: unknown) => {
    setError(err instanceof Error ? err.message : String(err))
  }, [])

  useEffect(() => {
    const api = window.api.ambient
    let alive = true
    api.status().then((s) => {
      if (!alive) return
      const r = s as unknown as AmbientResult
      if (!s || r.ok === false) { setError(r?.error || 'Ambient Agent unavailable'); setPhase('off'); return }
      apply(s)
    }, (err) => { if (alive) { reportErr(err); setPhase('off') } })
    const off = api.onState((s) => { if (alive) apply(s) })
    return () => { alive = false; off() }
  }, [apply, reportErr])

  useEffect(() => {
    if (!pending) return
    const id = setInterval(() => setNow(Date.now()), 250)
    return () => clearInterval(id)
  }, [pending])

  const secondsLeft = pending ? Math.max(0, Math.ceil((deadline - now) / 1000)) : 0
  const expired = pending !== null && secondsLeft <= 0

  const answer = (approved: boolean) => {
    if (!pending || expired) return
    window.api.ambient.answer({ confirmId: pending.confirmId, approved }).then(report, reportErr)
  }
  const send = () => {
    const t = text.trim()
    if (!t) return
    setText('')
    window.api.ambient.turn({ source: 'typed', text: t }).then(report, reportErr)
  }
  const stop = () => {
    stopSpeaking()
    window.api.ambient.stop().then(report, reportErr)
  }

  return (
    <div data-testid="ambient-widget-root" className="flex h-screen w-screen flex-col gap-2 p-3 text-sm">
      <div className="flex items-center justify-between">
        <span data-testid="ambient-status" className="rounded-full bg-neutral-700 px-2 py-0.5 text-xs text-white">{PHASE_LABEL[phase]}</span>
        <button type="button" data-testid="ambient-stop" className="rounded bg-red-600 px-2 py-0.5 text-xs text-white" onClick={stop}>Stop</button>
      </div>
      {error && <div data-testid="ambient-error" className="truncate text-xs text-red-500">{error}</div>}
      {voice.error && <div data-testid="ambient-voice-error" className="truncate text-xs text-red-500">{voice.error}</div>}
      <div className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto">
        {entries.map((e, i) => (
          <div key={i} data-testid="ambient-entry" data-who={e.who} className={e.who === 'you' ? 'text-right text-sky-400' : 'text-left'}>
            <span className="mr-1 text-xs opacity-60">{e.who}</span>{e.text}
          </div>
        ))}
      </div>
      {pending && (
        <div data-testid="ambient-confirm" className="flex items-center gap-2 rounded border border-amber-500 p-2">
          <span className="flex-1">{summaryOf(pending)}</span>
          <span data-testid="ambient-countdown" className="text-xs tabular-nums">{secondsLeft}s</span>
          <button type="button" data-testid="ambient-confirm-yes" disabled={expired} className="rounded bg-green-600 px-2 text-white disabled:opacity-40" onClick={() => answer(true)}>Confirm</button>
          <button type="button" data-testid="ambient-confirm-no" disabled={expired} className="rounded bg-neutral-600 px-2 text-white disabled:opacity-40" onClick={() => answer(false)}>Deny</button>
        </div>
      )}
      <input
        data-testid="ambient-input"
        className="rounded border border-neutral-600 bg-transparent px-2 py-1"
        placeholder="Type to the Ambient Agent…"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); send() } }}
      />
    </div>
  )
}
