import { Fragment, memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { TranscriptEventRef } from '../../../preload/api'
import type { ChatPromptOrigin, ChatTurn, ToolUseTrace } from '../../state/chat'
import { formatTurnTimeFull } from '../../lib/formatTime'

/** Raw level: every turn/event in order, unfiltered; ref'd turns load their full JSONL line. */
export type RawTone = 'passed' | 'failed' | 'neutral'
export type RawEvent = { at: number; text: string; tone: RawTone }
export type RawLogRow =
  | { kind: 'turn'; turn: ChatTurn }
  | ({ kind: 'event' } & RawEvent)
  | { kind: 'tool'; trace: ToolUseTrace; at: number }

const rowAt = (r: RawLogRow) => (r.kind === 'turn' ? r.turn.at : r.at)

/** Merge turns and events by time; stable (ties keep turns-then-events input order).
 *  An assistant turn's toolUses follow it as tool rows. A tool_use event turn whose
 *  signal.toolUseId matches a trace is skipped (the trace row carries detail + result);
 *  a matching tool_result event turn is skipped only when that trace has its result. */
export function rawRowsFrom(turns: ChatTurn[], events: RawEvent[]): RawLogRow[] {
  const traces = new Map<string, ToolUseTrace>()
  for (const t of turns) if (t.role === 'assistant') for (const tr of t.toolUses ?? []) traces.set(tr.id, tr)
  const duplicate = (t: ChatTurn): boolean => {
    if (t.role !== 'event') return false
    const id = t.signal?.toolUseId
    const trace = id ? traces.get(id) : undefined
    if (!trace) return false
    if (t.kind === 'tool_use') return true
    if (t.kind === 'tool_result') return trace.result !== undefined
    return false
  }
  const rows: RawLogRow[] = [
    ...turns.filter((t) => !duplicate(t)).flatMap((turn): RawLogRow[] => [
      { kind: 'turn', turn },
      ...(turn.role === 'assistant' ? (turn.toolUses ?? []) : [])
        .map((trace): RawLogRow => ({ kind: 'tool', trace, at: turn.at })),
    ]),
    ...events.map((e): RawLogRow => ({ kind: 'event', ...e })),
  ]
  return rows.map((r, i) => [r, i] as const)
    .sort((a, b) => rowAt(a[0]) - rowAt(b[0]) || a[1] - b[1])
    .map(([r]) => r)
}

/** Sender prefix for a user row, by prompt origin. */
export function senderFor(origin: ChatPromptOrigin | undefined): string {
  if (origin === 'external') return 'Another project:'
  if (origin === 'inbound-proposal') return 'Proposal:'
  return 'You:'
}

const pad = (n: number) => String(n).padStart(2, '0')
const hms = (at: number) => { const d = new Date(at); return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` }

const SMALL_GLYPH_CLASS = 'w-[14px] shrink-0 text-center text-[8px] leading-[20px]'
export const ACCENT_GLYPH_CLASS = `${SMALL_GLYPH_CLASS} text-accent`
export const FG_GLYPH_CLASS = `${SMALL_GLYPH_CLASS} text-fg`
export const PLAIN_GLYPH_CLASS = 'w-[14px] shrink-0 text-center text-fg-faint'

function glyphFor(row: RawLogRow): { g: string; label: string; accent?: boolean; fg?: boolean } {
  if (row.kind === 'tool') return { g: '●', label: 'tool use', accent: true }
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
  if (t.role === 'assistant') return { g: '●', label: 'assistant', fg: true }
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
  const ref = row.kind === 'turn' ? row.turn.ref ?? null : row.kind === 'tool' ? row.trace.ref ?? null : null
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

  const { g, label, accent, fg } = glyphFor(row)
  const text = row.kind === 'turn' ? row.turn.text
    : row.kind === 'tool' ? `${row.trace.label}(${row.trace.detail ?? ''})` : row.text
  const isTool = row.kind === 'tool'
  const sig = row.kind === 'turn' && row.turn.role === 'event' && row.turn.kind === 'tool_use' ? row.turn.signal : undefined
  const isToolEvent = row.kind === 'turn' && row.turn.role === 'event' && row.turn.kind === 'tool_use'
  const isUser = row.kind === 'turn' && row.turn.role === 'user'
  const thinking = row.kind === 'turn' && row.turn.role === 'event' && row.turn.kind === 'content_thinking'
  const toolResult = row.kind === 'tool' ? row.trace.result : undefined
  return (
    <div
      ref={el}
      data-testid="chat-raw-row"
      className="flex items-start gap-2 py-0.5"
      style={{ contentVisibility: 'auto', containIntrinsicSize: 'auto 24px' }}
    >
      <span data-testid="chat-raw-time" title={formatTurnTimeFull(rowAt(row))} className="w-[80px] shrink-0 font-mono text-[11px] text-fg-faint">{hms(rowAt(row))}</span>
      <span data-testid="chat-raw-glyph" aria-label={label} className={accent ? ACCENT_GLYPH_CLASS : fg ? FG_GLYPH_CLASS : PLAIN_GLYPH_CLASS}>{g}</span>
      <div className="min-w-0 flex-1">
        {loaded?.text !== undefined ? (
          <>
          {row.kind === 'tool' && <span data-testid="chat-raw-text" className="whitespace-pre-wrap break-words font-mono text-[12.5px]"><b>{row.trace.label}</b>({row.trace.detail ?? ''})</span>}
          <pre data-testid="chat-raw-output" className="whitespace-pre-wrap break-all rounded-[6px] bg-elev px-3 py-2 font-mono text-[12px]">{loaded.text}</pre>
          </>
        ) : (
          <>
            {isUser && <span data-testid="chat-raw-sender" className="mr-1 font-normal text-fg-dim">{senderFor(row.turn.origin)}</span>}
            {isTool && row.kind === 'tool'
              ? <span data-testid="chat-raw-text" className="whitespace-pre-wrap break-words font-mono text-[12.5px]"><b>{row.trace.label}</b>({row.trace.detail ?? ''})</span>
              : isToolEvent
              ? (sig?.tool
                ? <span data-testid="chat-raw-text" className="whitespace-pre-wrap break-words font-mono text-[12.5px]"><b>{sig.tool.label}</b>({sig.filePath ?? sig.text ?? ''})</span>
                : <span data-testid="chat-raw-text" className="whitespace-pre-wrap break-words font-mono text-[12.5px]">{text}</span>)
              : <span data-testid="chat-raw-text" className={`whitespace-pre-wrap break-words${thinking ? ' italic text-fg-dim' : ''}`}>{text}</span>}
            {toolResult !== undefined && (
              <pre data-testid="chat-raw-tool-result" className="mt-1 whitespace-pre-wrap break-all rounded-[6px] bg-elev px-3 py-2 font-mono text-[12px]">{toolResult}</pre>
            )}
            {loaded?.error !== undefined && (
              <span data-testid="chat-raw-error" className="ml-1 text-fg-faint">{`(full line unavailable: ${loaded.error})`}</span>
            )}
          </>
        )}
      </div>
    </div>
  )
})

export function RawLog({ rows, renderAfter }: { rows: RawLogRow[]; renderAfter?: (row: RawLogRow) => ReactNode }) {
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
        <Fragment key={row.kind === 'turn' ? `t:${row.turn.id}` : row.kind === 'tool' ? `x:${row.trace.id}:${i}` : `e:${i}`}>
          <RawRow row={row} ctx={ctx} />
          {renderAfter?.(row) ?? null}
        </Fragment>
      ))}
    </div>
  )
}
