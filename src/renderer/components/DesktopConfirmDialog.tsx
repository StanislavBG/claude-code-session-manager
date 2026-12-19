import { useCallback, useEffect, useRef, useState } from 'react'
import { Z } from '../lib/zLayers'
import { useToast } from '../state/toast'

/**
 * Desktop-control risk confirmation (FreeFall supervised drive). Mounted once
 * at app root on `Z.desktopConfirm` — above toasts, below the recording banner
 * (privacy invariant). Requests queue FIFO; the head counts down and sends
 * Deny at 0 s. The summary is rendered as plain text, never HTML.
 */
interface ConfirmRequest { confirmId: string; summary: string; countdownS: number }

export function clampCountdown(n: unknown): number {
  const v = typeof n === 'number' && Number.isFinite(n) ? Math.round(n) : 60
  return Math.min(120, Math.max(1, v))
}

export function DesktopConfirmDialog() {
  const [queue, setQueue] = useState<ConfirmRequest[]>([])
  const [secondsLeft, setSecondsLeft] = useState(0)
  const answered = useRef<Set<string>>(new Set())
  const head = queue[0]

  useEffect(() => {
    const api = window.api?.desktop
    if (!api) return
    const offReq = api.onConfirmRequest((r) => {
      if (!r || typeof r.confirmId !== 'string') return
      if (answered.current.has(r.confirmId)) return
      setQueue((q) => (q.some((x) => x.confirmId === r.confirmId) ? q : [
        ...q,
        { confirmId: r.confirmId, summary: String(r.summary ?? ''), countdownS: clampCountdown(r.countdownS) },
      ]))
    })
    const offCancel = api.onConfirmCancel((r) => {
      if (!r) return
      setQueue((q) => q.filter((x) => x.confirmId !== r.confirmId))
    })
    return () => { offReq(); offCancel() }
  }, [])

  const answer = useCallback((confirmId: string, approved: boolean) => {
    if (answered.current.has(confirmId)) return
    answered.current.add(confirmId)
    setQueue((q) => q.filter((x) => x.confirmId !== confirmId))
    Promise.resolve()
      .then(() => window.api.desktop.answerConfirm({ confirmId, approved }))
      .catch((e: unknown) => {
        useToast.getState().show('error', `Could not send desktop confirmation: ${e instanceof Error ? e.message : String(e)}`)
      })
  }, [])

  // Reset the countdown whenever a new head shows.
  useEffect(() => {
    if (head) setSecondsLeft(head.countdownS)
  }, [head?.confirmId]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!head) return
    const id = head.confirmId
    let left = head.countdownS
    const t = setInterval(() => {
      left -= 1
      setSecondsLeft(left)
      if (left <= 0) { clearInterval(t); answer(id, false) }
    }, 1000)
    return () => clearInterval(t)
  }, [head?.confirmId, answer]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!head) return
    const id = head.confirmId
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); answer(id, false) }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [head?.confirmId, answer]) // eslint-disable-line react-hooks/exhaustive-deps

  if (!head) return null

  return (
    <div className={`fixed inset-0 ${Z.desktopConfirm} flex items-center justify-center bg-black/50`}>
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="desktop-confirm-title"
        data-testid="desktop-confirm-dialog"
        className="w-[28rem] max-w-[90vw] rounded-lg border border-border bg-bg p-4 shadow-xl text-fg"
      >
        <div id="desktop-confirm-title" className="text-sm font-semibold mb-2">Desktop control wants to take this step</div>
        <p data-testid="desktop-confirm-summary" className="text-sm whitespace-pre-wrap break-words mb-3">{head.summary}</p>
        <div className="flex items-center justify-between">
          <span data-testid="desktop-confirm-seconds" className="text-xs text-fg-muted">
            Denies in {Math.max(0, secondsLeft)} s{queue.length > 1 ? ` · ${queue.length - 1} more waiting` : ''}
          </span>
          <div className="flex gap-2">
            <button
              type="button"
              data-testid="desktop-confirm-deny"
              className="px-3 py-1 rounded border border-border text-sm hover:bg-bg-elevated"
              onClick={() => answer(head.confirmId, false)}
            >Deny</button>
            <button
              type="button"
              data-testid="desktop-confirm-approve"
              className="px-3 py-1 rounded bg-accent text-white text-sm hover:opacity-90"
              onClick={() => answer(head.confirmId, true)}
            >Approve</button>
          </div>
        </div>
      </div>
    </div>
  )
}
