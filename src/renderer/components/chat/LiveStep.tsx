import { useEffect, useState } from 'react'

export function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

/** The live turn's single in-flight step row: pulsing dot, label, command, elapsed timer, optional Stop. */
export function LiveStep({
  label, command, startedAt, onStop,
}: { label: string; command?: string; startedAt?: number; onStop?: () => void }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (typeof startedAt !== 'number') return
    setNow(Date.now())
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [startedAt])
  return (
    <div data-testid="chat-live-step" className="flex items-center gap-2.5 rounded-lg bg-bg-elev px-3 py-2 text-sm">
      <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-fg" aria-hidden="true" />
      <span data-testid="chat-live-step-label" className="shrink-0 whitespace-nowrap font-normal text-fg">{label}</span>
      {command && (
        <span data-testid="chat-live-step-command" className="min-w-0 flex-1 truncate whitespace-nowrap font-mono text-[12px] text-fg-dim">{command}</span>
      )}
      <span data-testid="chat-live-step-trail" className="ml-auto flex shrink-0 items-center gap-2.5">
      {typeof startedAt === 'number' && (
        <span data-testid="chat-live-step-elapsed" className="shrink-0 whitespace-nowrap font-mono text-[12px] tabular-nums text-fg-dim">
          {formatElapsed(now - startedAt)}
        </span>
      )}
      {onStop && (
        <button
          type="button"
          data-testid="chat-live-step-stop"
          onClick={onStop}
          className="shrink-0 whitespace-nowrap rounded-md border border-line bg-white px-2.5 py-1 text-xs text-fg"
        >
          Stop
        </button>
      )}
      </span>
    </div>
  )
}
