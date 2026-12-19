import { useState, type ReactNode } from 'react'
import { CHEVRON_CLOSED, CHEVRON_OPEN } from './FoldLine'

/** Shared shell for anything waiting on the human (questions, consent). Presentational only. */
export interface NeedsYouCardProps {
  kind: string
  headline: ReactNode
  body?: ReactNode
  meta?: ReactNode
  actions: ReactNode
  details?: ReactNode
  detailsLabel?: string
  /** Controlled open state for details; omit for internal state (closed by default). */
  detailsOpen?: boolean
  onDetailsToggle?: (open: boolean) => void
}

export function NeedsYouCard({ kind, headline, body, meta, actions, details, detailsLabel, detailsOpen, onDetailsToggle }: NeedsYouCardProps) {
  const [innerOpen, setInnerOpen] = useState(false)
  const open = detailsOpen ?? innerOpen
  const hasDetails = details != null && details !== false
  // Once shown, details stay mounted (hidden when collapsed) so stateful bodies don't remount.
  const [everOpen, setEverOpen] = useState(false)
  if (open && hasDetails && !everOpen) setEverOpen(true)
  const toggle = () => {
    const next = !open
    if (detailsOpen === undefined) setInnerOpen(next)
    onDetailsToggle?.(next)
  }
  return (
    <div
      data-testid="chat-needs-you-card"
      className="bg-bg-hi border-[1.5px] border-accent rounded-[12px] px-5 py-[18px]"
    >
      <div className="flex items-baseline gap-2 text-xs">
        <span data-testid="chat-needs-you-kind" className="text-accent font-semibold">● Needs you · {kind}</span>
        {meta != null && <span data-testid="chat-needs-you-meta" className="text-fg-dim">{meta}</span>}
      </div>
      <div data-testid="chat-needs-you-headline" className="font-serif text-[19px] leading-snug text-fg mt-1.5">
        {headline}
      </div>
      {body != null && <div className="text-sm text-fg-dim mt-1.5">{body}</div>}
      <div className="flex items-center gap-2 mt-3.5">
        <div className="flex flex-wrap items-center gap-2">{actions}</div>
        {hasDetails && (
          <button
            type="button"
            data-testid="chat-needs-you-details-toggle"
            aria-expanded={open}
            onClick={toggle}
            className="ml-auto text-xs text-fg-dim hover:text-fg"
          >
            {open ? CHEVRON_OPEN : CHEVRON_CLOSED} {detailsLabel ?? 'Details'}
          </button>
        )}
      </div>
      {hasDetails && (open || everOpen) && (
        <div data-testid="chat-needs-you-details" hidden={!open} className="mt-3 text-sm text-fg-dim">{details}</div>
      )}
    </div>
  )
}

export type NeedsYouActionVariant = 'primary' | 'secondary' | 'quiet'

const VARIANT: Record<NeedsYouActionVariant, string> = {
  primary: 'bg-accent text-white font-semibold border border-accent',
  secondary: 'bg-white text-fg border border-line',
  quiet: 'bg-transparent text-fg-dim border-0 hover:text-fg',
}

export function NeedsYouAction({
  variant, onClick, children, disabled, testId,
}: { variant: NeedsYouActionVariant; onClick: () => void; children?: ReactNode; disabled?: boolean; testId?: string }) {
  return (
    <button
      type="button"
      data-testid={testId}
      data-variant={variant}
      disabled={disabled}
      onClick={onClick}
      className={`rounded-md px-3 py-1.5 text-sm disabled:opacity-50 disabled:cursor-not-allowed ${VARIANT[variant]}`}
    >
      {children}
    </button>
  )
}

export function DecidedNotice({ tone, text, onUndo }: { tone: 'done' | 'neutral'; text: ReactNode; onUndo?: () => void }) {
  return (
    <div data-testid="chat-decided-notice" data-tone={tone} className="bg-bg-elev rounded-lg px-3 py-2 flex items-center gap-2 text-sm text-fg-dim">
      <span aria-hidden className={`inline-block w-2 h-2 rounded-full ${tone === 'done' ? 'bg-sage' : 'bg-fg-faint'}`} />
      <span className="flex-1">{text}</span>
      {onUndo && <NeedsYouAction variant="quiet" onClick={onUndo}>Undo</NeedsYouAction>}
    </div>
  )
}
