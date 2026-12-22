import { useEffect, useMemo, useState } from 'react'
import { usePromptSessions } from '../../state/promptSessions'
import { useChatSignals } from '../../lib/useChatSignals'
import { epicProjectCwds } from '../../lib/epicProjectScope'
import { useScheduleState } from '../../state/scheduleState'
import { useEpicTerminal } from '../../state/epicTerminal'
import { useEpicUsage } from '../../state/epicUsage'
import { usePanelFocus } from '../../lib/panelFocus'
import type { NavKey } from '../../lib/navKey'
import { useDocumentVisible } from '../../lib/useDocumentVisible'
import { useKnownProjects } from '../../lib/useKnownProjects'
import { takePendingPromptSessionId } from '../../lib/promptSessionDeepLink'
import { approveStampedInbound } from '../../lib/inboundAutoApprove'
import { useScheduledPrds } from '../../lib/useScheduledPrds'
import { lastActivityMs } from '../../lib/epicQueueControls'
import { useSessions } from '../../state/sessions'
import type { EpicSnapshots } from '../../lib/epicDerive'
import type { ScheduleJob } from '../../../preload/api'
import { EpicQueueControls } from './EpicQueueControls'
import { EpicDetail } from './EpicDetail'
import { EpicComposer, canCompose } from './EpicComposer'
import { EpicApprovalBar } from './EpicApprovalBar'
import { NewEpicCard } from './NewEpicCard'
import { usePendingRestore } from '../../state/pendingRestore'
import { useLayout } from '../../state/layout'
import { isEditableDraft } from '../../lib/epicDraft'
import { EmptyState } from '../ui/EmptyState'
import { handleIpcSkew } from '../../lib/ipcSkew'

const EMPTY_JOBS: ScheduleJob[] = []

/**
 * Top-level Epics workspace — mounted by TerminalStage in place of the
 * retired ProjectsLanding whenever no SessionTab is active. Composes the
 * left Epic queue (EpicQueueControls -> EpicQueue) with the right detail
 * pane (EpicDetail + EpicComposer, or NewEpicCard while creating), per
 * session-manager-operations/design-mocks/epics/DESIGN_SPEC.md's two-pane
 * layout.
 *
 * Also mounted by Terminal.tsx in place of the retired TerminalChat for a
 * dormant SessionTab — `cwd`, when passed, scopes the visible Epics to that
 * tab's project and preselects its most recently active Epic.
 *
 * TerminalStage's always-on singleton mount passes no `cwd` — it renders
 * whenever the user explicitly opens the Epics workspace (Project-face-only
 * nav item, so an active SessionTab always exists then) or when no tab is
 * open at all. In the former case this component scopes itself to the
 * active tab's cwd directly (no picker: the Epics nav can't be reached
 * without a project tab already selected). In the latter (genuinely no tabs
 * open) it renders an empty-state message instead.
 */
const TERMINAL_PANEL_ID: NavKey = 'terminal'

export function EpicsWorkspace({ cwd }: { cwd?: string } = {}) {
  const sessions = usePromptSessions((s) => s.sessions)
  const events = usePromptSessions((s) => s.events)
  // Signal-level chats snapshot — a raw whole-map subscription would
  // re-render the entire workspace on every streaming token (PRD 833 I6).
  const chats = useChatSignals()
  const scheduleJobs = useScheduleState((s) => s.snapshot?.jobs) ?? EMPTY_JOBS
  const { projects } = useKnownProjects()

  const [selectedId, setSelectedId] = useState<string | null>(null)
  // Mirrors the open Epic into the store so mergeAppendedEvent (main-process
  // 'response' events landing via IPC) can tell whether the user is already
  // looking at the Epic a PRD just reported back to, and skip the toast if
  // so. Cleared on unmount so a torn-down workspace mount (this component
  // has more than one possible mount site — see the doc comment above)
  // never leaves a stale focus id blocking a toast for the other one.
  useEffect(() => {
    usePromptSessions.getState().setFocusedEpicId(selectedId)
    // Ambient Agent focus report (PRD 6086): every Epic selection.
    // A deselect sends nothing — ambientFocus requires a non-empty epicId.
    if (selectedId) void window.api?.ambient?.reportFocus?.({ epicId: selectedId })?.catch?.((e: unknown) => { handleIpcSkew(e) })
    return () => usePromptSessions.getState().setFocusedEpicId(null)
  }, [selectedId])
  const [showNewEpic, setShowNewEpic] = useState(false)
  // Reply-context quote (Turn's hover "Quote" button -> EpicComposer's
  // dismissible strip) — held here since EpicDetail (Turn) and EpicComposer
  // are rendered as siblings, not parent/child.
  const [quote, setQuote] = useState<string | undefined>(undefined)

  // One entry per real working directory. Previously this deduped over
  // `enriched[...]?.cwd ?? candidatePath(row.encoded)`, so every unresolvable
  // transcript folder contributed a FABRICATED path — thousands of phantom
  // "projects" to hydrate Epics for. See lib/knownProjectAggregate.ts.
  const knownCwds = useMemo(() => projects.map((p) => p.cwd), [projects])

  // TerminalStage's singleton mount (no `cwd` prop) always scopes to the
  // active tab — Terminal.tsx's dormant-tab mount passes `cwd` explicitly,
  // which always wins below.
  const tabs = useSessions((s) => s.tabs)
  const activeTabId = useSessions((s) => s.activeTabId)
  const activeTab = tabs.find((t) => t.id === activeTabId) ?? null
  const effectiveCwd = cwd ?? activeTab?.cwd ?? undefined
  const prds = useScheduledPrds(effectiveCwd)

  // Backfill any active/archived PromptSessions persisted from a prior app
  // run, one call per known cwd as they're discovered — mirrors the retired
  // ProjectsLanding's own hydrate loop. Keyed off a joined string (not the
  // `knownCwds` array itself, which useKnownProjects hands back as a fresh
  // reference every render) so this doesn't refire every render.
  // Union'd with the cwd on screen: a project opened for the first time has no
  // `~/.claude/projects/` transcript folder yet, so it is absent from
  // knownCwds and its Epics would never hydrate or be watched. See
  // lib/epicProjectScope.ts.
  const knownCwdsKey = epicProjectCwds(knownCwds, effectiveCwd ?? null).join('\n')
  useEffect(() => {
    for (const c of knownCwdsKey ? knownCwdsKey.split('\n') : []) {
      void usePromptSessions
        .getState()
        .hydrate(c)
        .then(() => approveStampedInbound(c))
      void usePromptSessions.getState().hydrateArchived(c)
    }
  }, [knownCwdsKey])

  // Live refresh. Two writers exist besides this renderer: epicMint.cjs in the
  // main process (an Epic auto-minted by a headless PRD dispatch) and anything
  // editing the file directly. config.watch is deny for the remote web UI, so
  // the refresh rides read-tier channels only: the promptSession:event-appended
  // push re-hydrates the touched project, and a slow poll catches index edits
  // that emit no event (a minted or deleted Epic). hydrate() no-ops when
  // nothing changed, so the poll is cheap.
  useEffect(() => {
    const cwds = knownCwdsKey ? knownCwdsKey.split('\n') : []
    if (!cwds.length) return
    const refresh = (cwd: string) =>
      void usePromptSessions.getState().hydrate(cwd).then(() => approveStampedInbound(cwd))
    const offEvent =
      typeof window.api?.promptSessions?.onEventAppended === 'function'
        ? window.api.promptSessions.onEventAppended(({ cwd }) => {
            if (cwds.includes(cwd)) refresh(cwd)
          })
        : null
    const timer = setInterval(() => {
      for (const c of cwds) refresh(c)
    }, 15_000)
    return () => {
      offEvent?.()
      clearInterval(timer)
    }
  }, [knownCwdsKey])

  // Deep links: a Scheduler job row or EpicDetail's dispatched-ticket chip
  // (see promptSessionDeepLink.ts) select an Epic here — for a completed
  // Epic this opens EpicDetail in its read-only (no composer) mode, never
  // a crash. A target not hydrated yet (first jump right after boot,
  // especially to an archived Epic) is HELD and retried once hydration
  // delivers it, instead of being destructively consumed (PRD 833 I4).
  const [pendingDeepLink, setPendingDeepLink] = useState<string | null>(null)
  useEffect(() => {
    const openFromDeepLink = (id: string) => {
      setShowNewEpic(false)
      if (usePromptSessions.getState().sessions[id]) {
        setSelectedId(id)
        setPendingDeepLink(null)
      } else {
        setPendingDeepLink(id)
      }
    }
    const pendingId = takePendingPromptSessionId()
    if (pendingId) openFromDeepLink(pendingId)
    const h = (e: Event) => openFromDeepLink((e as CustomEvent<string>).detail)
    window.addEventListener('sm:select-prompt-session', h)
    return () => window.removeEventListener('sm:select-prompt-session', h)
  }, [])
  useEffect(() => {
    if (pendingDeepLink && sessions[pendingDeepLink]) {
      setSelectedId(pendingDeepLink)
      setShowNewEpic(false)
      setPendingDeepLink(null)
    }
  }, [pendingDeepLink, sessions])

  // PRD 833 C1: PTYs survive a renderer reload but the in-memory attachment
  // record does not — a surviving interactive claude would invisibly hold its
  // Epic's claudeSessionId while chat.ts's isAttached guard reads false,
  // allowing a second attachment. Reconcile: re-adopt any live PTY whose key
  // matches an active Epic's session (mode back to 'terminal', attached
  // re-recorded; the pane's reattach path never re-types the launch command).
  useEffect(() => {
    const bySession: Record<string, string> = {}
    for (const s of Object.values(sessions)) {
      if (s.status === 'active') bySession[s.claudeSessionId] = s.id
    }
    const keys = Object.keys(bySession)
    if (!keys.length) return
    const probeAlive = window.api.pty?.alive
    if (typeof probeAlive !== 'function') return
    void probeAlive(keys)
      .then((live) => {
        const et = useEpicTerminal.getState()
        for (const sessionId of live) {
          const epicId = bySession[sessionId]
          if (!et.isAttached(epicId)) {
            et.setMode(epicId, 'terminal')
            et.setAttached(epicId, true)
          }
        }
      })
      .catch(() => { /* reconcile is best-effort; a failed probe changes nothing */ })
  }, [sessions])

  const epics = useMemo(
    () => (effectiveCwd ? Object.values(sessions).filter((s) => s.cwd === effectiveCwd) : Object.values(sessions)),
    [sessions, effectiveCwd],
  )
  const usage = useEpicUsage((s) => s.usage)
  const fetchUsage = useEpicUsage((s) => s.fetch)
  // Batched token-usage refresh — one call per distinct cwd among the
  // visible Epics, never per row. Re-runs when the visible Epic set changes
  // or the selected Epic changes (its transcript is the one most likely to
  // have grown), plus a ≥30s interval to pick up usage from a run in flight.
  // Gated on panel focus + document visibility: dockview keeps the panel
  // mounted while hidden and the main-side fetch parses transcripts. Regaining
  // focus re-runs the effect, which loads immediately.
  const epicUsageKey = epics.map((e) => e.id).join('\n')
  // EpicsWorkspace lives only in the 'terminal' panel, whose content has no
  // PanelFocusProvider — resolve against the panel id explicitly.
  const panelFocused = usePanelFocus(TERMINAL_PANEL_ID)
  const docVisible = useDocumentVisible()
  const usageActive = panelFocused && docVisible
  useEffect(() => {
    if (!usageActive || !epics.length) return
    const rows = epics.map((e) => ({ id: e.id, cwd: e.cwd, claudeSessionId: e.claudeSessionId }))
    void fetchUsage(rows)
    const t = setInterval(() => void fetchUsage(rows), 30_000)
    return () => clearInterval(t)
  }, [epicUsageKey, selectedId, usageActive])
  const snapshots: EpicSnapshots = { sessions, chats, jobs: scheduleJobs, prds, usage }
  const selectedEpic = selectedId ? (sessions[selectedId] ?? null) : null

  // Start Project dialog's "Continue a session" parks a pick for a project; when
  // this workspace scopes to that project, open its New Session card (the card
  // itself takes the pick and pre-selects the session for restore).
  const pendingRestoreCwd = usePendingRestore((s) => s.pick?.cwd ?? null)
  useEffect(() => {
    if (!pendingRestoreCwd || !effectiveCwd || pendingRestoreCwd !== effectiveCwd) return
    setSelectedId(null)
    setShowNewEpic(true)
  }, [pendingRestoreCwd, effectiveCwd])

  // Guild Hall's Start agent parks a one-shot New Session request for a
  // project; consume it once (clear) so a remount never reopens the card.
  const newSessionRequestCwd = useLayout((s) => s.newSessionRequest?.cwd ?? null)
  useEffect(() => {
    if (!newSessionRequestCwd || !effectiveCwd || newSessionRequestCwd !== effectiveCwd) return
    useLayout.getState().clearNewSessionRequest()
    setSelectedId(null)
    setShowNewEpic(true)
  }, [newSessionRequestCwd, effectiveCwd])

  // Preselect the scoped project's most recently active Epic (Terminal.tsx's
  // dormant-tab mount) so switching to that tab lands directly in its own
  // ongoing work instead of an empty "No Epic selected" pane. Re-runs while
  // `epics` is still empty (hydration hasn't landed this cwd's Epics yet)
  // and stops once any Epic is selected — a manual selection afterwards
  // (including the user's own pick) sticks.
  useEffect(() => {
    if (!cwd || selectedId || showNewEpic || !epics.length) return
    const mostRecent = [...epics].sort((a, b) => lastActivityMs(b, events) - lastActivityMs(a, events))[0]
    setSelectedId(mostRecent.id)
  }, [cwd, epics, events, selectedId, showNewEpic])
  // Terminal mode (PRD 831) replaces the tabs+thread+composer area inside
  // EpicDetail itself — the composer is this file's sibling, so it must be
  // hidden here too rather than EpicDetail reaching out to unmount it.
  const selectedMode = useEpicTerminal((s) => s.modes[selectedId ?? ''] ?? 'chat')

  // A quoted turn belongs to the Epic it was quoted from — drop it on switch.
  useEffect(() => {
    setQuote(undefined)
  }, [selectedId])

  const handleSelect = (id: string) => {
    setShowNewEpic(false)
    setSelectedId(id)
  }

  const handleNew = () => {
    setSelectedId(null)
    setShowNewEpic(true)
  }

  const handleCreated = (id: string) => {
    setShowNewEpic(false)
    setSelectedId(id)
  }

  if (cwd === undefined && !activeTab) {
    return (
      <div className="flex h-full min-h-0 w-full" data-testid="epics-workspace">
        <EmptyState title="No project open" hint="Open a project tab to see its sessions." />
      </div>
    )
  }

  return (
    <div className="flex h-full min-h-0 w-full" data-testid="epics-workspace">
      <div className="flex min-h-0 shrink-0 flex-col">
        <EpicQueueControls
          cwd={effectiveCwd as string}
          epics={epics}
          snapshots={snapshots}
          events={events}
          selectedId={selectedId}
          onSelect={handleSelect}
          onNew={handleNew}
        />
      </div>

      {showNewEpic ? (
        <NewEpicCard onCreated={handleCreated} onDraftSaved={handleCreated} onCancel={() => setShowNewEpic(false)} />
      ) : selectedEpic && isEditableDraft(selectedEpic) ? (
        <NewEpicCard
          key={selectedEpic.id}
          draftEpic={selectedEpic}
          onCreated={handleCreated}
          onDraftSaved={handleSelect}
          onCancel={() => setSelectedId(null)}
        />
      ) : selectedEpic ? (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <EpicDetail promptSession={selectedEpic} onQuote={setQuote} />
          {selectedEpic.status === 'proposed' ? (
            <EpicApprovalBar epic={selectedEpic} />
          ) : (
            selectedMode === 'chat' && canCompose(selectedEpic) && (
              <EpicComposer
                epic={selectedEpic}
                snapshots={snapshots}
                quote={quote}
                onClearQuote={() => setQuote(undefined)}
              />
            )
          )}
        </div>
      ) : (
        <div className="min-h-0 min-w-0 flex-1">
          <EmptyState
            title="No session selected"
            hint={
              <button type="button" onClick={handleNew} className="mt-2 text-accent font-semibold text-xs">
                + New Session
              </button>
            }
          />
        </div>
      )}
    </div>
  )
}
