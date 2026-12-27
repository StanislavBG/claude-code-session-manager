/**
 * Agent Epic requests — main's agentOps (src/main/lib/agentOps/ops/epic.cjs) asks the
 * renderer, over 'promptSessions:agentRequest', to complete, approve or discard an
 * Epic. The renderer owns those flows, so this hook runs the SAME store actions the
 * buttons run (markCompleted / approveAndStart) — same toasts, same rollback, no
 * second status writer.
 *
 * The action waits until that Epic's chat run is idle so the agent's last message is
 * not cut off. A pending request is dropped (with a toast) after 10 minutes or when
 * the Epic's status changes meanwhile. Pending requests live only in memory: an app
 * reload drops them. A request for an Epic this renderer has not loaded (its project
 * is not open) first hydrates that project; if the Epic is still unknown, one info
 * toast names it (repeats for the same id are silent) and nothing runs. A second
 * request for an Epic that already has one loading or pending is ignored.
 *
 * 'complete-waiting' (main closes a session that only waits on outside events) never
 * becomes pending: a busy chat drops it silently, because main asks again later.
 *
 * Stores are islands: chat + promptSessions are read via getState()/subscribe inside
 * the effect, never via a cross-store subscription.
 */
import { useEffect } from 'react'
import { usePromptSessions, type PromptSession } from '../state/promptSessions'
import { useChat } from '../state/chat'
import { toast } from '../state/toast'
import { approveAndStart } from './inboundAutoApprove'

export type AgentEpicRequest = {
  action: 'complete' | 'approve' | 'discard' | 'complete-waiting'
  cwd: string
  epicId: string
  claudeSessionId: string
  /** 'complete-waiting' only: saved as the text of the 'closed' event. */
  note?: string
}

export const AGENT_REQUEST_TTL_MS = 10 * 60 * 1000

function isIdle(epicId: string): boolean {
  const c = useChat.getState().chats[epicId]
  return !c || (!c.running && c.queuedPosition === 0)
}

function run(req: AgentEpicRequest): void {
  const ps = usePromptSessions.getState()
  const epic = ps.sessions[req.epicId]
  if (!epic) return
  if (req.action === 'complete') {
    void ps.markCompleted(req.epicId, 'agent').catch(() => {})
  } else if (req.action === 'discard') {
    void ps.markCompleted(req.epicId, 'agent discard').catch(() => {})
  } else if (req.action === 'complete-waiting') {
    if (epic.status !== 'active') return
    void ps.markCompleted(req.epicId, 'auto-close', { requireMerge: true, note: req.note }).catch(() => {})
  } else {
    approveAndStart(epic, 'agent', 'external')
  }
}

/** Returns a request handler + a dispose that clears every pending request. */
export function createAgentEpicRequestHandler(): { handle: (req: AgentEpicRequest) => void; dispose: () => void } {
  const pending = new Map<string, () => void>()
  const loading = new Set<string>()
  const unknownNotified = new Set<string>()
  let disposed = false

  const handle = (req: AgentEpicRequest): void => {
    if (!req || typeof req.epicId !== 'string') return
    if (loading.has(req.epicId)) return
    const epic = usePromptSessions.getState().sessions[req.epicId]
    if (epic) handleLoaded(req, epic)
    else void loadThenHandle(req)
  }

  const loadThenHandle = async (req: AgentEpicRequest): Promise<void> => {
    loading.add(req.epicId)
    await usePromptSessions.getState().hydrate(req.cwd) // never throws
    loading.delete(req.epicId)
    if (disposed) return
    const epic = usePromptSessions.getState().sessions[req.epicId]
    if (epic) {
      handleLoaded(req, epic)
      return
    }
    if (unknownNotified.has(req.epicId)) return
    unknownNotified.add(req.epicId)
    toast.info(`Agent ${req.action} request for "${req.epicId}" skipped: that session is not loaded in this window.`)
  }

  const handleLoaded = (req: AgentEpicRequest, epic: PromptSession): void => {
    // Loaded now: re-arm the unknown toast for this id only (it may be removed later).
    unknownNotified.delete(req.epicId)
    if (pending.has(req.epicId)) return
    if (isIdle(req.epicId)) {
      run(req)
      return
    }
    if (req.action === 'complete-waiting') return
    const status = epic.status
    let unsubChat = (): void => {}
    let unsubPs = (): void => {}
    let timer: ReturnType<typeof setTimeout> | undefined
    const clear = (): void => {
      unsubChat()
      unsubPs()
      if (timer) clearTimeout(timer)
      pending.delete(req.epicId)
    }
    const drop = (why: string): void => {
      clear()
      toast.error(`Agent ${req.action} request for "${req.epicId}" dropped: ${why}.`)
    }
    unsubChat = useChat.subscribe(() => {
      if (!pending.has(req.epicId) || !isIdle(req.epicId)) return
      clear()
      const fresh = usePromptSessions.getState().sessions[req.epicId]
      if (!fresh) return
      if (fresh.status !== status) {
        toast.error(`Agent ${req.action} request for "${req.epicId}" dropped: its status changed.`)
        return
      }
      run(req)
    })
    unsubPs = usePromptSessions.subscribe((s) => {
      if (!pending.has(req.epicId)) return
      const fresh = s.sessions[req.epicId]
      if (!fresh) drop('the session is gone')
      else if (fresh.status !== status) drop('its status changed')
    })
    timer = setTimeout(() => drop('the chat run did not finish within 10 minutes'), AGENT_REQUEST_TTL_MS)
    pending.set(req.epicId, clear)
  }

  const dispose = (): void => {
    disposed = true
    for (const clear of [...pending.values()]) clear()
    unknownNotified.clear()
  }
  return { handle, dispose }
}

/** Mount once (App.tsx). */
export function useAgentEpicRequests(): void {
  useEffect(() => {
    const sub = window.api?.promptSessions?.onAgentRequest
    if (typeof sub !== 'function') return
    const h = createAgentEpicRequestHandler()
    const off = sub(h.handle)
    return () => {
      off()
      h.dispose()
    }
  }, [])
}
