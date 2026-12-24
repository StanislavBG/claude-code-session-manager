import { useEffect, useMemo } from 'react'
import { usePromptSessions } from '../state/promptSessions'
import { useScheduleState } from '../state/scheduleState'
import { useEpicUsage } from '../state/epicUsage'
import { useChatSignals } from './useChatSignals'
import { epicProjectCwds } from './epicProjectScope'
import { useKnownProjects } from './useKnownProjects'
import { approveStampedInbound } from './inboundAutoApprove'
import { useScheduledPrds } from './useScheduledPrds'
import type { EpicSnapshots } from './epicDerive'
import type { ScheduleJob } from '../../preload/api'

const EMPTY_JOBS: ScheduleJob[] = []

const POLL_MS = 15_000

interface SyncEntry {
  refs: number
  stop: () => void
}
// One listener + one timer per distinct cwd set, shared by every mount.
const syncEntries = new Map<string, SyncEntry>()

function startSync(cwds: string[]): () => void {
  // Live refresh. Two writers exist besides this renderer: epicMint.cjs in the
  // main process (an Epic auto-minted by a headless PRD dispatch) and anything
  // editing the file directly. config.watch is deny for the remote web UI, so
  // the refresh rides read-tier channels only: the promptSession:event-appended
  // push re-hydrates the touched project, and a slow poll catches index edits
  // that emit no event (a minted or deleted Epic). hydrate() no-ops when
  // nothing changed, so the poll is cheap.
  const refresh = (cwd: string) =>
    void usePromptSessions.getState().hydrate(cwd).then(() => approveStampedInbound(cwd))
  // Backfill any active/archived PromptSessions persisted from a prior app run.
  // Two mounts may each run this first hydrate; approveStampedInbound re-checks
  // status before starting, so that is safe.
  for (const c of cwds) {
    refresh(c)
    void usePromptSessions.getState().hydrateArchived(c)
  }
  const offEvent =
    typeof window.api?.promptSessions?.onEventAppended === 'function'
      ? window.api.promptSessions.onEventAppended(({ cwd }) => {
          if (cwds.includes(cwd)) refresh(cwd)
        })
      : null
  const timer = setInterval(() => {
    for (const c of cwds) refresh(c)
  }, POLL_MS)
  return () => {
    offEvent?.()
    clearInterval(timer)
  }
}

/**
 * Hydrate + live-refresh every project's Epics. Keyed off a joined string (not
 * the `knownCwds` array, which useKnownProjects hands back as a fresh
 * reference every render). Union'd with the cwd on screen: a project opened
 * for the first time has no `~/.claude/projects/` transcript folder yet, so
 * it is absent from knownCwds. See lib/epicProjectScope.ts.
 */
export function useEpicSync(effectiveCwd: string | null): void {
  const { projects } = useKnownProjects()
  const knownCwds = useMemo(() => projects.map((p) => p.cwd), [projects])
  const key = epicProjectCwds(knownCwds, effectiveCwd).join('\n')
  useEffect(() => {
    const cwds = key ? key.split('\n') : []
    if (!cwds.length) return
    let e = syncEntries.get(key)
    if (!e) {
      e = { refs: 0, stop: startSync(cwds) }
      syncEntries.set(key, e)
    }
    e.refs++
    return () => {
      const cur = syncEntries.get(key)
      if (!cur) return
      if (--cur.refs <= 0) {
        cur.stop()
        syncEntries.delete(key)
      }
    }
  }, [key])
}

export function useEpicListData(cwd: string | null) {
  const sessions = usePromptSessions((s) => s.sessions)
  const events = usePromptSessions((s) => s.events)
  // Signal-level chats snapshot — a raw whole-map subscription would
  // re-render on every streaming token (PRD 833 I6).
  const chats = useChatSignals()
  const jobs = useScheduleState((s) => s.snapshot?.jobs) ?? EMPTY_JOBS
  const prds = useScheduledPrds(cwd ?? undefined)
  const usage = useEpicUsage((s) => s.usage)
  const epics = useMemo(
    () => (cwd ? Object.values(sessions).filter((s) => s.cwd === cwd) : []),
    [sessions, cwd],
  )
  const snapshots: EpicSnapshots = { sessions, chats, jobs, prds, usage }
  return { epics, snapshots, events }
}
