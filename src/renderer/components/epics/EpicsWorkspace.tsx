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
import { SidebarSessions } from '../layout/SidebarSessions'
import { ChatPanelFrame, ChatPanelHost, ChatPanelProvider } from '../chat/ChatPanel'
import { EpicDetail, liveWorktreeDir } from './EpicDetail'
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
 * retired ProjectsLanding whenever no SessionTab is active. Renders one
 * full-width pane: EpicDetail + EpicComposer, NewEpicCard while creating, or
 * an empty state. The session list lives in the project sidebar
 * (layout/SidebarSessions) and drives this page through the shared
 * useSessionSelection store; `showList` puts it back here for Simple mode,
 * which has no sidebar.
 *
 * It also owns the right-hand panel (chat/ChatPanel), at the page's right edge
 * whatever the page shows: a session in chat or Terminal, or none.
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

// With `showList` the list sits on this page, so there is nowhere to navigate.
const alreadyHere = () => {}

export function EpicsWorkspace({ cwd, showList = false }: { cwd?: string; showList?: boolean } = {}) {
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
  // Batched token-usage refresh, split in two because the main process caches
  // only 200 transcripts: polling every completed session would re-read
  // hundreds of files in full each tick.
  //  - The poll: sessions that are not completed, plus the selected one. Loads
  //    at once, then every 30s. Its key carries the status, so a session that
  //    completes while selected is read one last time.
  //  - The completed rest: each read once per mount, tracked in a ref.
  // Both are gated on panel focus + document visibility: dockview keeps the
  // panel mounted while hidden and the main-side fetch parses transcripts.
  // Regaining focus re-runs the poll effect, which loads immediately.
  const polledEpics = epics.filter((e) => e.status !== 'completed' || e.id === selectedId)
  const polledKey = polledEpics.map((e) => `${e.id}:${e.status}`).join('\n')
  const completedEpics = epics.filter((e) => e.status === 'completed')
  const completedKey = completedEpics.map((e) => e.id).join('\n')
  const completedReadRef = useRef(new Set<string>())
  const [usageRetry, setUsageRetry] = useState(0)
  // A failed read must not count as the one read a completed session gets:
  // forget it and let the completed effect try again later.
  const loadUsage = async (rows: typeof epics) => {
    const failed = await fetchUsage(rows.map((e) => ({ id: e.id, cwd: e.cwd, claudeSessionId: e.claudeSessionId })))
    if (!failed.length) return
    for (const id of failed) completedReadRef.current.delete(id)
    setTimeout(() => setUsageRetry((n) => n + 1), 30_000)
  }
  // EpicsWorkspace lives only in the 'terminal' panel, whose content has no
  // PanelFocusProvider — resolve against the panel id explicitly.
  const panelFocused = usePanelFocus(TERMINAL_PANEL_ID)
  const docVisible = useDocumentVisible()
  const onScreen = panelFocused && docVisible
  useEffect(() => {
    if (!onScreen || !polledEpics.length) return
    // Runs before the effect below, so a selected completed session is not
    // read twice, now or when it is deselected.
    for (const e of polledEpics) if (e.status === 'completed') completedReadRef.current.add(e.id)
    void loadUsage(polledEpics)
    const t = setInterval(() => void loadUsage(polledEpics), 30_000)
    return () => clearInterval(t)
  }, [polledKey, selectedId, onScreen])
  useEffect(() => {
    const read = completedReadRef.current
    // A reopened session grows again: forget it, so its next completion is read.
    for (const e of epics) if (e.status !== 'completed') read.delete(e.id)
    if (!onScreen) return
    const unread = completedEpics.filter((e) => !read.has(e.id))
    if (!unread.length) return
    for (const e of unread) read.add(e.id)
    void loadUsage(unread)
  }, [completedKey, onScreen, usageRetry])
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

  // The session EpicDetail shows. The New Session card has none, so the panel
  // falls back to the project there, as it does with nothing selected.
  const detailEpic = !showNewEpic && selectedEpic && !isEditableDraft(selectedEpic) ? selectedEpic : null
  const panelCwd = detailEpic?.cwd ?? effectiveCwd ?? ''
  const worktreeDir = detailEpic ? liveWorktreeDir(detailEpic) : undefined

  if (cwd === undefined && !activeTab) {
    return (
      <div className="flex h-full min-h-0 w-full" data-testid="epics-workspace">
        <EmptyState title="No project open" hint="Open a project tab to see its sessions." />
      </div>
    )
  }

  return (
    <div className="flex h-full min-h-0 w-full" data-testid="epics-workspace">
      <ChatPanelProvider scopeId={detailEpic?.id ?? `project:${panelCwd}`} sessionId={detailEpic?.id ?? null} cwd={panelCwd}>
        <ChatPanelFrame
          list={showList && effectiveCwd && (
            <div className="flex min-h-0 w-[clamp(240px,22vw,360px)] shrink-0 flex-col border-r border-line bg-bg-elev" data-testid="epics-session-column">
              <SidebarSessions cwd={effectiveCwd} active onOpenSessions={alreadyHere} />
            </div>
          )}
          panel={
            <ChatPanelHost
              linkRoot={worktreeDir || panelCwd}
              fallbacks={worktreeDir && worktreeDir !== panelCwd ? [panelCwd] : []}
              live={onScreen}
            />
          }
        >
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
          ) : detailEpic ? (
            <div className="flex min-h-0 min-w-0 flex-1 flex-col">
              <EpicDetail promptSession={detailEpic} onQuote={setQuote} />
              {detailEpic.status === 'proposed' ? (
                <EpicApprovalBar epic={detailEpic} />
              ) : (
                selectedMode === 'chat' && canCompose(detailEpic) && (
                  <EpicComposer
                    epic={detailEpic}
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
        </ChatPanelFrame>
      </ChatPanelProvider>
    </div>
  )
}
