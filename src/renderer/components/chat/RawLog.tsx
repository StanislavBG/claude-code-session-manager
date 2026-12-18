import { memo, useEffect, useMemo, useRef, useState } from 'react'
import type { TranscriptEventRef } from '../../../preload/api'
import type { ChatTurn } from '../../state/chat'

/** Raw level: every turn/event in order, unfiltered; ref'd turns load their full JSONL line. */
export type RawTone = 'passed' | 'failed' | 'neutral'
export type RawEvent = { at: number; text: string; tone: RawTone }
export type RawLogRow = { kind: 'turn'; turn: ChatTurn } | ({ kind: 'event' } & RawEvent)

const rowAt = (r: RawLogRow) => (r.kind === 'turn' ? r.turn.at : r.at)

/** Merge turns and events by time; stable (ties keep turns-then-events input order). */
export function rawRowsFrom(turns: ChatTurn[], events: RawEvent[]): RawLogRow[] {
  const rows: RawLogRow[] = [
    ...turns.map((turn): RawLogRow => ({ kind: 'turn', turn })),
    ...events.map((e): RawLogRow => ({ kind: 'event', ...e })),
  ]
  return rows.map((r, i) => [r, i] as const)
    .sort((a, b) => rowAt(a[0]) - rowAt(b[0]) || a[1] - b[1])
    .map(([r]) => r)
}

const pad = (n: number) => String(n).padStart(2, '0')
const hms = (at: number) => { const d = new Date(at); return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` }

function glyphFor(row: RawLogRow): { g: string; label: string; accent?: boolean } {
  if (row.kind === 'event') {
    if (row.tone === 'passed') return { g: '✓', label: 'passed' }
    if (row.tone === 'failed') return { g: '!', label: 'failed' }
    return { g: '◦', label: 'event' }
  }
  const t = row.turn
  if (t.role === 'error') return { g: '!', label: 'error' }
  if (t.role === 'user') return { g: '›', label: 'user' }
  if (t.role === 'event' && t.kind === 'content_thinking') return { g: '∴', label: 'thinking' }
  if (t.role === 'event' && (t.kind === 'tool_use' || t.kind === 'tool_result')) return { g: '●', label: t.kind === 'tool_use' ? 'tool use' : 'tool result', accent: true }
  if (t.role === 'assistant') return { g: '•', label: 'assistant' }
  return { g: '◦', label: t.kind ?? t.role }
}

type LoadState = { text?: string; error?: string }
const refKey = (r: TranscriptEventRef) => `${r.filePath}:${r.byteOffset}:${r.byteLength}`
const MAX_IN_FLIGHT = 4

class RefLoader {
  cache = new Map<string, LoadState>()
  private requested = new Set<string>()
  private queue: { key: string; ref: TranscriptEventRef }[] = []
  private inFlight = 0
  private listeners = new Map<string, Set<() => void>>()
  subscribe(key: string, fn: () => void) {
    let s = this.listeners.get(key)
    if (!s) this.listeners.set(key, (s = new Set()))
    s.add(fn)
    return () => { s!.delete(fn) }
  }
  request(ref: TranscriptEventRef) {
    const key = refKey(ref)
    if (this.requested.has(key)) return
    this.requested.add(key)
    this.queue.push({ key, ref })
    this.pump()
  }
  private pump() {
    while (this.inFlight < MAX_IN_FLIGHT && this.queue.length) {
      const { key, ref } = this.queue.shift()!
      this.inFlight++
      Promise.resolve()
        .then(() => window.api.transcripts.readRef(ref))
        .then((res) => res.ok && res.text !== undefined ? { text: res.text } : { error: res.error ?? 'read failed' },
          (e: unknown) => ({ error: e instanceof Error ? e.message : String(e) }))
        .then((st: LoadState) => {
          this.cache.set(key, st)
          this.inFlight--
          this.listeners.get(key)?.forEach((fn) => fn())
          this.pump()
        })
    }
  }
}

type Ctx = { loader: RefLoader; observe: (el: Element, ref: TranscriptEventRef) => () => void }

const RawRow = memo(function RawRow({ row, ctx }: { row: RawLogRow; ctx: Ctx }) {
  const el = useRef<HTMLDivElement>(null)
  const ref = row.kind === 'turn' ? row.turn.ref ?? null : null
  const key = ref ? refKey(ref) : null
  const [loaded, setLoaded] = useState<LoadState | undefined>(() => (key ? ctx.loader.cache.get(key) : undefined))
  useEffect(() => {
    if (!ref || !key) return
    const unsub = ctx.loader.subscribe(key, () => setLoaded(ctx.loader.cache.get(key)))
    const cached = ctx.loader.cache.get(key)
    if (cached) { setLoaded(cached); return unsub }
    const unobs = el.current ? ctx.observe(el.current, ref) : () => {}
    return () => { unsub(); unobs() }
  }, [key]) // eslint-disable-line react-hooks/exhaustive-deps

  const { g, label, accent } = glyphFor(row)
  const text = row.kind === 'turn' ? row.turn.text : row.text
  return (
    <div
      ref={el}
      data-testid="chat-raw-row"
      className="flex items-start gap-2 py-0.5"
      style={{ contentVisibility: 'auto', containIntrinsicSize: 'auto 24px' }}
    >
      <span className="w-[80px] shrink-0 font-mono text-[11px] text-fg-faint">{hms(row.kind === 'turn' ? row.turn.at : row.at)}</span>
      <span data-testid="chat-raw-glyph" aria-label={label} className={`w-[14px] shrink-0 text-center ${accent ? 'text-accent' : 'text-fg-faint'}`}>{g}</span>
      <div className="min-w-0 flex-1">
        {loaded?.text !== undefined ? (
          <pre data-testid="chat-raw-output" className="whitespace-pre-wrap break-all rounded-[6px] bg-elev px-3 py-2 font-mono text-[12px]">{loaded.text}</pre>
        ) : (
          <>
            <span data-testid="chat-raw-text" className="whitespace-pre-wrap break-words">{text}</span>
            {loaded?.error !== undefined && (
              <span data-testid="chat-raw-error" className="ml-1 text-fg-faint">{`(full line unavailable: ${loaded.error})`}</span>
            )}
          </>
        )}
      </div>
    </div>
  )
})

export function RawLog({ rows }: { rows: RawLogRow[] }) {
  const ctx = useMemo<Ctx>(() => {
    const loader = new RefLoader()
    if (typeof IntersectionObserver === 'undefined') {
      return { loader, observe: (_el, ref) => { loader.request(ref); return () => {} } }
    }
    const pending = new Map<Element, TranscriptEventRef>()
    let io: IntersectionObserver | null = null
    const getIo = () => io ?? (io = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue
        const r = pending.get(e.target)
        if (r) { pending.delete(e.target); io!.unobserve(e.target); loader.request(r) }
      }
    }))
    return {
      loader,
      observe: (el, ref) => {
        pending.set(el, ref)
        getIo().observe(el)
        return () => { pending.delete(el); io?.unobserve(el) }
      },
    }
  }, [])

  if (rows.length === 0) {
    return <div data-testid="chat-raw-empty" className="p-4 text-fg-faint">Nothing recorded yet.</div>
  }
  return (
    <div data-testid="chat-raw-log" className="flex flex-col text-[13px]">
      {rows.map((row, i) => (
        <RawRow key={row.kind === 'turn' ? `t:${row.turn.id}` : `e:${i}`} row={row} ctx={ctx} />
      ))}
    </div>
  )
}
