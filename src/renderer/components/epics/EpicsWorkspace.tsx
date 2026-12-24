import { useEffect, useRef, useState } from 'react'
import { usePromptSessions } from '../../state/promptSessions'
import { useEpicTerminal } from '../../state/epicTerminal'
import { useEpicUsage } from '../../state/epicUsage'
import { usePanelFocus } from '../../lib/panelFocus'
import type { NavKey } from '../../lib/navKey'
import { useDocumentVisible } from '../../lib/useDocumentVisible'
import { takePendingPromptSessionId } from '../../lib/promptSessionDeepLink'
import { useEpicListData, useEpicSync } from '../../lib/useEpicList'
import { lastActivityMs } from '../../lib/epicQueueControls'
import { useSessions } from '../../state/sessions'
import { useSessionSelection } from '../../state/sessionSelection'
import { EpicQueueControls } from './EpicQueueControls'
import { SessionActionsBar } from './SessionActionsBar'
import { EpicDetail } from './EpicDetail'
import { EpicComposer, canCompose } from './EpicComposer'
import { EpicApprovalBar } from './EpicApprovalBar'
import { NewEpicCard } from './NewEpicCard'
import { usePendingRestore } from '../../state/pendingRestore'
import { useLayout } from '../../state/layout'
import { isEditableDraft } from '../../lib/epicDraft'
import { EmptyState } from '../ui/EmptyState'
import { handleIpcSkew } from '../../lib/ipcSkew'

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

  // TerminalStage's singleton mount (no `cwd` prop) always scopes to the
  // active tab — Terminal.tsx's dormant-tab mount passes `cwd` explicitly,
  // which always wins below.
  const tabs = useSessions((s) => s.tabs)
  const activeTabId = useSessions((s) => s.activeTabId)
  const activeTab = tabs.find((t) => t.id === activeTabId) ?? null
  const effectiveCwd = cwd ?? activeTab?.cwd ?? undefined
  // For listeners registered once: the folder on screen now, not at mount.
  const cwdRef = useRef(effectiveCwd)
  cwdRef.current = effectiveCwd

  useEpicSync(effectiveCwd ?? null)
  const { epics, snapshots, events } = useEpicListData(effectiveCwd ?? null)

  // Selection lives in a per-project store so other surfaces can drive it; it
  // outlives this mount.
  const selectedId = useSessionSelection((s) => (effectiveCwd ? (s.selectedByCwd[effectiveCwd] ?? null) : null))
  const showNewEpic = useSessionSelection((s) => (effectiveCwd ? (s.newOpenByCwd[effectiveCwd] ?? false) : false))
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
  // Reply-context quote (Turn's hover "Quote" button -> EpicComposer's
  // dismissible strip) — held here since EpicDetail (Turn) and EpicComposer
  // are rendered as siblings, not parent/child.
  const [quote, setQuote] = useState<string | undefined>(undefined)

  // Deep links: a Scheduler job row or EpicDetail's dispatched-ticket chip
  // (see promptSessionDeepLink.ts) select an Epic here — for a completed
  // Epic this opens EpicDetail in its read-only (no composer) mode, never
  // a crash. A target not hydrated yet (first jump right after boot,
  // especially to an archived Epic) is HELD and retried once hydration
  // delivers it, instead of being destructively consumed (PRD 833 I4).
  const [pendingDeepLink, setPendingDeepLink] = useState<string | null>(null)
  useEffect(() => {
    const openFromDeepLink = (id: string) => {
      const c = cwdRef.current
      if (c && usePromptSessions.getState().sessions[id]) {
        // Consume the parked copy too: the next mount would replay it over the
        // selection that project already has in the store.
        takePendingPromptSessionId()
        useSessionSelection.getState().select(c, id)
        setPendingDeepLink(null)
      } else {
        if (c) useSessionSelection.getState().closeNew(c)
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
    if (effectiveCwd && pendingDeepLink && sessions[pendingDeepLink]) {
      takePendingPromptSessionId()
      useSessionSelection.getState().select(effectiveCwd, pendingDeepLink)
      setPendingDeepLink(null)
    }
  }, [pendingDeepLink, sessions, effectiveCwd])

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
  const selectedEpic = selectedId ? (sessions[selectedId] ?? null) : null

  // Start Project dialog's "Continue a session" parks a pick for a project; when
  // this workspace scopes to that project, open its New Session card (the card
  // itself takes the pick and pre-selects the session for restore).
  const pendingRestoreCwd = usePendingRestore((s) => s.pick?.cwd ?? null)
  useEffect(() => {
    if (!pendingRestoreCwd || !effectiveCwd || pendingRestoreCwd !== effectiveCwd) return
    useSessionSelection.getState().openNew(effectiveCwd)
  }, [pendingRestoreCwd, effectiveCwd])

  // Guild Hall's Start agent parks a one-shot New Session request for a
  // project; consume it once (clear) so a remount never reopens the card.
  const newSessionRequestCwd = useLayout((s) => s.newSessionRequest?.cwd ?? null)
  useEffect(() => {
    if (!newSessionRequestCwd || !effectiveCwd || newSessionRequestCwd !== effectiveCwd) return
    useLayout.getState().clearNewSessionRequest()
    useSessionSelection.getState().openNew(effectiveCwd)
  }, [newSessionRequestCwd, effectiveCwd])

  // Drop a stored selection whose session is gone. Judged against every
  // project's sessions, not just this folder's: a deep link may show another
  // project's session here. An empty list means hydration has not landed yet.
  // A session that vanishes while on screen leaves "No session selected"
  // rather than jumping to another one, so preselect skips this mount.
  const shownIdRef = useRef<string | null>(null)
  const skipPreselectCwdRef = useRef<string | null>(null)
  useEffect(() => {
    if (!effectiveCwd || !selectedId) return
    if (sessions[selectedId]) {
      shownIdRef.current = selectedId
      skipPreselectCwdRef.current = null
      return
    }
    if (pendingDeepLink || !epics.length) return
    if (shownIdRef.current === selectedId) skipPreselectCwdRef.current = effectiveCwd
    useSessionSelection.getState().select(effectiveCwd, null)
  }, [effectiveCwd, selectedId, sessions, epics, pendingDeepLink])

  // Preselect the scoped project's most recently active Epic (Terminal.tsx's
  // dormant-tab mount) so switching to that tab lands directly in its own
  // ongoing work instead of an empty "No Epic selected" pane. Re-runs while
  // `epics` is still empty (hydration hasn't landed this cwd's Epics yet)
  // and stops once any Epic is selected — a manual selection afterwards
  // (including the user's own pick) sticks.
  useEffect(() => {
    if (!cwd || !epics.length || skipPreselectCwdRef.current === cwd) return
    // Live state, not this render's: an effect above may have just opened the
    // card or selected a session, and select() would close or replace it.
    const sel = useSessionSelection.getState()
    if (sel.selectedByCwd[cwd] || sel.newOpenByCwd[cwd]) return
    const mostRecent = [...epics].sort((a, b) => lastActivityMs(b, events) - lastActivityMs(a, events))[0]
    sel.select(cwd, mostRecent.id)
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
    if (effectiveCwd) useSessionSelection.getState().select(effectiveCwd, id)
  }

  const handleNew = () => {
    if (effectiveCwd) useSessionSelection.getState().openNew(effectiveCwd)
  }

  const handleCloseNew = () => {
    if (effectiveCwd) useSessionSelection.getState().closeNew(effectiveCwd)
  }

  const handleDeselect = () => {
    if (effectiveCwd) useSessionSelection.getState().select(effectiveCwd, null)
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
      <div className="flex min-h-0 w-[280px] shrink-0 flex-col border-r border-line bg-bg-elev" data-testid="epics-session-column">
        <div className="shrink-0 border-b border-line px-2 py-2">
          <SessionActionsBar onNew={handleNew} onSelect={handleSelect} />
        </div>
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
        <NewEpicCard onCreated={handleSelect} onDraftSaved={handleSelect} onCancel={handleCloseNew} />
      ) : selectedEpic && isEditableDraft(selectedEpic) ? (
        <NewEpicCard
          key={selectedEpic.id}
          draftEpic={selectedEpic}
          onCreated={handleSelect}
          onDraftSaved={handleSelect}
          onCancel={handleDeselect}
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
