import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { Modal } from '../ui/Modal'

const BTN =
  'inline-flex items-center rounded-md border border-line bg-bg px-2.5 py-1 text-[11.5px] font-semibold text-fg-dim hover:text-fg'
const BTN_ACCENT =
  'inline-flex items-center rounded-md border border-transparent bg-accent px-2.5 py-1 text-[11.5px] font-semibold text-white'
const CHECK_LIMIT_MS = 3000

export interface UseCompleteSessionArgs {
  cwd: string
  epicId: string
  complete: () => void
}

/** Checks for video scripts still waiting for approval before completing a session. */
export function useCompleteSession({ cwd, epicId, complete }: UseCompleteSessionArgs): {
  request: () => void
  busy: boolean
  dialog: ReactNode
} {
  const [busy, setBusy] = useState(false)
  const [waiting, setWaiting] = useState(0)
  const activeRef = useRef(false)
  const mountedRef = useRef(true)
  const completeRef = useRef(complete)
  completeRef.current = complete

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const request = useCallback(() => {
    if (activeRef.current) return
    activeRef.current = true
    setBusy(true)
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const finish = (count: number) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (!mountedRef.current) return
      setBusy(false)
      if (count > 0) {
        setWaiting(count)
        return
      }
      activeRef.current = false
      completeRef.current()
    }
    const warn = (msg: string) => {
      try {
        window.api?.logs?.write('epics', 'warn', msg, { epicId })
      } catch {
        /* logging is best effort */
      }
    }
    timer = setTimeout(() => {
      warn('complete-session: draft check timed out')
      finish(0)
    }, CHECK_LIMIT_MS)
    const list = window.api?.projectPages?.reviewList
    if (!list) {
      warn('complete-session: reviewList missing')
      finish(0)
      return
    }
    let p: ReturnType<typeof list>
    try {
      p = list({ cwd })
    } catch (e) {
      warn(`complete-session: reviewList threw: ${String(e)}`)
      finish(0)
      return
    }
    Promise.resolve(p).then(
      (rows) => {
        const n = (Array.isArray(rows) ? rows : []).filter(
          (r) => r?.status === 'waiting' && r.dispatch?.epicId === epicId && r.autoApproves !== true,
        ).length
        finish(n)
      },
      (e) => {
        warn(`complete-session: reviewList failed: ${String(e)}`)
        finish(0)
      },
    )
  }, [cwd, epicId])

  const close = useCallback(() => {
    activeRef.current = false
    setWaiting(0)
  }, [])
  const anyway = useCallback(() => {
    close()
    completeRef.current()
  }, [close])

  const dialog: ReactNode =
    waiting > 0 ? (
      <div onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
        <Modal open onClose={close} title="A video script is still waiting">
          <div data-testid="complete-session-draft-warning" className="flex flex-col gap-3 text-[12px] text-fg">
            <p>
              {waiting === 1
                ? '1 video script is still waiting for approval. It stays in Project Home, Video, where it can still be approved.'
                : `${waiting} video scripts are still waiting for approval. They stay in Project Home, Video, where they can still be approved.`}
            </p>
            <div className="flex items-center justify-end gap-1.5">
              <button type="button" data-testid="complete-session-keep" className={BTN} onClick={close}>
                Keep session open
              </button>
              <button type="button" data-testid="complete-session-anyway" className={BTN_ACCENT} onClick={anyway}>
                Complete anyway
              </button>
            </div>
          </div>
        </Modal>
      </div>
    ) : null

  return { request, busy, dialog }
}
