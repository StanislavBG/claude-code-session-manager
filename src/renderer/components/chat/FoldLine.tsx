import type { ReactNode } from 'react'

/** Thin fold chevrons shared by every chat disclosure. */
export const CHEVRON_CLOSED = '›'
export const CHEVRON_OPEN = '⌄'

export type FoldVariant = 'updates' | 'tools' | 'followups'
export type FoldTone = 'needs' | 'done' | 'neutral' | 'working'

export interface FoldLineProps {
  variant: FoldVariant
  count: number
  summary: string
  tone?: FoldTone
  names?: string[]
  open: boolean
  onToggle(): void
  children?: ReactNode
  trailing?: ReactNode
}

const DOT_CLASS: Record<FoldTone, string> = {
  needs: 'bg-accent',
  done: 'bg-sage',
  working: 'bg-fg',
  neutral: 'bg-fg-faint',
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`
}

/** The single collapsible line every folded thing in the chat uses. Controlled. */
export function FoldLine({
  variant, count, summary, tone = 'neutral', names, open, onToggle, children, trailing,
}: FoldLineProps) {
  const chevron = open ? CHEVRON_OPEN : CHEVRON_CLOSED
  const testid = `chat-fold-${variant}`
  let button: ReactNode
  if (variant === 'updates') {
    button = (
      <button
        type="button"
        data-testid={testid}
        aria-expanded={open}
        onClick={onToggle}
        className="flex w-full items-center gap-2 rounded-[10px] bg-bg-elev px-[14px] py-[10px] text-left text-[14px] text-fg"
      >
        <span data-testid="chat-fold-dot" className={`h-2 w-2 shrink-0 rounded-full ${DOT_CLASS[tone]}`} />
        <span className="font-bold">{plural(count, 'update', 'updates')}</span>
        {summary && <span className="min-w-0 flex-1 truncate text-fg-dim">{summary}</span>}
        {!summary && <span className="flex-1" />}
        {trailing}
        <span aria-hidden className="text-fg-faint">{chevron}</span>
      </button>
    )
  } else {
    const label = variant === 'tools'
      ? `Used ${plural(count, 'tool', 'tools')}`
      : `${plural(count, 'follow-up', 'follow-ups')} closed`
    const nameText = variant === 'tools' && names && names.length > 0 ? names.join(', ') : ''
    button = (
      <button
        type="button"
        data-testid={testid}
        aria-expanded={open}
        onClick={onToggle}
        title={summary || undefined}
        className="inline-flex items-center gap-1 border-0 bg-transparent p-0 text-[13px] font-medium text-fg"
      >
        <span aria-hidden className="text-fg-faint">{chevron}</span>
        <span>{label}</span>
        {nameText && <span className="text-fg-dim">· {nameText}</span>}
        {trailing}
      </button>
    )
  }
  return (
    <div>
      {button}
      {open && <div data-testid={`${testid}-body`}>{children}</div>}
    </div>
  )
}

export interface FoldTimelineRow { time: string; tone: 'needs' | 'done' | 'neutral'; text: string }

/** Opened `updates` list: 48px time column + dot + text. */
export function FoldTimeline({ rows }: { rows: FoldTimelineRow[] }) {
  return (
    <div className="grid grid-cols-[48px_8px_1fr] items-center gap-x-2 gap-y-1 px-[14px] py-2 text-[13px]">
      {rows.map((r, i) => (
        <div key={i} data-testid="chat-fold-timeline-row" className="contents">
          <span className="text-fg-faint tabular-nums">{r.time}</span>
          <span className={`h-2 w-2 rounded-full ${DOT_CLASS[r.tone]}`} />
          <span className="text-fg">{r.text}</span>
        </div>
      ))}
    </div>
  )
}
