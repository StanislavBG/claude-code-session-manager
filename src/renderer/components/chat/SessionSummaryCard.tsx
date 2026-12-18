import { useEffect, useState, type ReactNode } from 'react'
import { useToast } from '../../state/toast'
import { isWebRemote } from '../../state/epicTerminal'

export interface SummaryChip { label: string; onClick: () => void }

export interface SessionSummaryCardProps {
  meta: ReactNode
  headline: ReactNode
  body: ReactNode
  chips: SummaryChip[]
  needsYou?: ReactNode
  onReadConversation: () => void
  onJumpToNeedsYou?: () => void
}

/** The Summary level's one card (design: chat-redesign 07-level-summary). */
export function SessionSummaryCard({ meta, headline, body, chips, needsYou, onReadConversation, onJumpToNeedsYou }: SessionSummaryCardProps) {
  return (
    <div data-testid="chat-session-summary" className="bg-white border border-border rounded-[14px] p-6 flex flex-col gap-[14px]">
      <div data-testid="chat-summary-meta" className="text-xs text-fg-dim">Session summary · {meta}</div>
      <div data-testid="chat-summary-headline" className="font-serif text-[24px] leading-snug text-fg">{headline}</div>
      <p data-testid="chat-summary-body" className="text-sm text-fg-dim">{body}</p>
      {chips.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {chips.map((c, i) => (
            <button key={`${c.label}-${i}`} type="button" data-testid="chat-summary-chip" onClick={c.onClick}
              className="text-xs px-3 py-1 rounded-full border border-border text-fg hover:bg-bg-hi">{c.label}</button>
          ))}
        </div>
      )}
      <div data-testid="chat-summary-footer" className="border-t border-border pt-[14px] flex items-center gap-2 text-sm">
        {needsYou ? (
          <>
            <span className="w-2 h-2 rounded-full bg-accent shrink-0" aria-hidden />
            <span data-testid="chat-summary-needs-you" className="text-fg flex-1">{needsYou}</span>
            <button type="button" data-testid="chat-summary-show-me" onClick={onJumpToNeedsYou}
              className="px-3 py-1 rounded-md bg-accent text-white text-sm">Show me</button>
          </>
        ) : (
          <>
            <span className="text-fg-dim flex-1">Nothing needs you right now.</span>
            <button type="button" data-testid="chat-summary-read" onClick={onReadConversation}
              className="border border-line rounded-[8px] px-[14px] py-2 text-sm text-fg hover:bg-bg-hi">Read the conversation</button>
          </>
        )}
      </div>
    </div>
  )
}

/** Plain text from reply markdown: drops heading hashes, emphasis, inline-code
 *  backticks, link syntax (keeps the label), list markers and code fences
 *  (keeps inner text), then collapses whitespace. */
export function stripMarkdown(text: string): string {
  const lines = (text ?? '').replace(/^[ \t]*(```|~~~)[^\n]*$/gm, '').split('\n').filter((l) => l.trim())
  const HEADING = /^[ \t]{0,3}#{1,6}[ \t]+/
  // A leading heading is a title, not prose: drop it when later text exists.
  if (lines.length > 1 && HEADING.test(lines[0])) lines.shift()
  const parts = lines.map((line) => {
    let t = line.replace(HEADING, '')
    t = t.replace(/^[ \t]*>[ \t]?/, '')
    t = t.replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/, '')
    t = t.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    t = t.replace(/`+/g, '')
    t = t.replace(/\*+/g, '')
    t = t.replace(/(^|[^\p{L}\p{N}_])_+(?=\S)/gu, '$1')
    t = t.replace(/(\S)_+(?=$|[^\p{L}\p{N}_])/gu, '$1')
    return t.replace(/\s+/g, ' ').trim()
  }).filter(Boolean)
  // Blocks join as sentences: a space after . ! ? :, else '. ' (never doubled).
  let out = ''
  for (const part of parts) {
    if (!out) out = part
    else out += (/[.!?:]$/.test(out) ? ' ' : '. ') + part
  }
  return out
}

/** Split text into a first-sentence headline (≤140 chars) and the remaining body. */
export function splitHeadline(text: string): { headline: string; body: string } {
  const t = (text ?? '').trim()
  if (!t) return { headline: '', body: '' }
  let end = t.length
  for (let i = 0; i < t.length; i++) {
    const ch = t[i]
    if (ch !== '.' && ch !== '!' && ch !== '?') continue
    const next = t[i + 1]
    if (next === undefined) { end = i + 1; break }
    if (!/\s/.test(next)) continue
    if (ch === '.') {
      const after = t.slice(i + 1).trimStart()[0]
      if (after !== undefined && (/[a-z]/.test(after) || /\d/.test(after))) continue
    }
    end = i + 1
    break
  }
  let headline = t.slice(0, end).trim()
  let body = t.slice(end).trim()
  if (headline.length > 140) {
    let cut = headline.lastIndexOf(' ', 139)
    if (cut <= 0) cut = 139
    const rest = headline.slice(cut).trim()
    headline = headline.slice(0, cut).trimEnd() + '…'
    body = [rest, body].filter(Boolean).join(' ')
  }
  return { headline, body }
}

export interface ReplyExchange { ts: string; result: string; summary: string }
export interface ReplySummaries { byTs: Map<string, string>; latest: string | null; rows: ReplyExchange[] }

/** Reads the per-reply Haiku summaries already recorded in the exchanges log. */
export function useReplySummaries(cwd: string, sessionId: string): ReplySummaries {
  const show = useToast((s) => s.show)
  const [state, setState] = useState<ReplySummaries>(() => ({ byTs: new Map(), latest: null, rows: [] }))
  useEffect(() => {
    let alive = true
    setState({ byTs: new Map(), latest: null, rows: [] })
    const api = typeof window !== 'undefined' ? window.api?.exchanges : undefined
    if (!api?.list || isWebRemote() || !cwd || !sessionId) return
    api.list({ cwd, sessionId, limit: 500 }).then((rows) => {
      if (!alive) return
      const byTs = new Map<string, string>()
      let latest: string | null = null
      let latestT = -Infinity
      const kept: ReplyExchange[] = []
      for (const r of rows ?? []) {
        if (!r.summary || !r.summary.trim()) continue
        kept.push({ ts: r.ts, result: r.result ?? '', summary: r.summary })
        byTs.set(r.ts, r.summary)
        const t = Date.parse(r.ts)
        if (Number.isFinite(t) ? t > latestT : latest === null) { latestT = Number.isFinite(t) ? t : latestT; latest = r.summary }
      }
      setState({ byTs, latest, rows: kept })
    }, (err: unknown) => {
      if (!alive) return
      show('error', `Could not load reply summaries: ${err instanceof Error ? err.message : String(err)}`)
    })
    return () => { alive = false }
  }, [cwd, sessionId, show])
  return state
}
