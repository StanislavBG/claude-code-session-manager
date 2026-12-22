import { useCallback, useEffect, useRef, useState } from 'react'
import { TabBar } from './components/TabBar'
import { type NavKey } from './lib/navKey'
import { AlmanacSidebar } from './components/layout/AlmanacSidebar'
import { AlmanacFooter } from './components/layout/AlmanacFooter'
import { BroadcastBar } from './components/BroadcastBar'
import { WatchersPopover } from './components/WatchersPopover'
import { Workbench } from './components/workbench/Workbench'
import { RecordingStatus } from './components/RecordingStatus'
import { DesktopConfirmDialog } from './components/DesktopConfirmDialog'
import { TelemetryNoticeBanner } from './components/TelemetryNotice'
import { ConsultationNotice } from './components/ConsultationNotice'
import { MicWizard } from './components/MicWizard'
import { CommandPalette, type Command } from './components/CommandPalette'
import { SimpleShell } from './components/SimpleShell'
import { Toast } from './components/ui/Toast'
import { MacroCostDialog } from './components/epics/MacroCostDialog'
import { TourOverlay } from './components/TourOverlay'
import { useTour, hasCompletedTour } from './state/tour'
import { toast } from './state/toast'
import { PrereqChecklist } from './components/ui/PrereqChecklist'
import { installConfigChangeListener } from './state/config'
import { installMonacoSchemas } from './components/ui/JsonEditor'
import { useSessions, hydrateSessions } from './state/sessions'
import { useLayout, needsProjectsPanelReconciliation } from './state/layout'
import { useEditor } from './state/editor'
import { isLiveFeedbackTabIntent, useCustomerFeedback } from './state/customerFeedback'
import { useWatchers } from './state/watchers'
import { startBillingPolling } from './state/billing'
import { startSchedulePolling } from './state/scheduleState'
import { DEFAULT_PRESETS, renderCommand, resolvePresetCwd } from './lib/presets'
import { createPickedSession, openProjectQuietly } from './lib/createPickedSession'
import { openFreeHour } from './lib/freeHour'
import { StartProjectDialog } from './components/StartProjectDialog'
import { useVoiceTTS } from './lib/useVoiceTTS'
import { useVoice, type HotkeyMode } from './state/voice'
import { isRecognitionSupported } from './lib/speechRecognition'
import { useDensity } from './lib/useDensity'
import { useCrossProjectReplyToast } from './lib/useCrossProjectReplyToast'
import { useAgentEpicRequests } from './lib/useAgentEpicRequests'
import { log } from './lib/logger'

// Module-scope once-flag for the unsupported warning. Survives StrictMode
// double-effect; resets only on full reload.
let unsupportedLogged = false

/** Parent directory of `p` (strips trailing separators); '' when there is none. */
function parentDirOf(p: string): string {
  const t = p.replace(/[\\/]+$/, '')
  const i = Math.max(t.lastIndexOf('/'), t.lastIndexOf('\\'))
  if (i < 0) return ''
  return i === 0 ? t.slice(0, 1) : t.slice(0, i)
}

/** The App-level tab-switch effect: a pure switch between open tabs routes to the terminal,
 *  unless a live Feedback-tab intent names the newly-active tab's project. Exported for tests. */
export function useTabSwitchTerminalRouting(): void {
  const activeTabId = useSessions((s) => s.activeTabId)
  const tabs = useSessions((s) => s.tabs)
  // The intent as of THIS render: a mounted Project Home consumes it in a layout effect, which
  // (as a child) runs before the effect below, so reading the store there would miss it.
  const renderedIntent = useCustomerFeedback((s) => s.feedbackTabIntent)
  // QoL: switching the active session tab lands you on THAT project's terminal —
  // each tab is primarily a terminal, so a tab switch is a project switch. Fires
  // ONLY on a pure switch between already-open tabs: the active tab changed, the
  // tab SET did not (no open/close), the newly-active tab already existed, and
  // the previously-active tab still exists. Opening/closing a tab also reassigns
  // activeTabId, but their initiators set the nav themselves, so those must
  // not be hijacked to terminal.
  // Tracking the id SET — refreshed on every tab change, not a count sampled
  // only when activeTabId moves — keeps the discriminator correct even when a
  // background tab open/close doesn't move the active tab.
  const prevActiveTabRef = useRef<string | null>(activeTabId)
  const prevTabIdsRef = useRef<Set<string>>(new Set(tabs.map((t) => t.id)))
  useEffect(() => {
    const prevActive = prevActiveTabRef.current
    const prevIds = prevTabIdsRef.current
    const curIds = new Set(tabs.map((t) => t.id))
    prevActiveTabRef.current = activeTabId
    prevTabIdsRef.current = curIds
    const isPureSwitch =
      prevActive !== null && activeTabId !== null && activeTabId !== prevActive &&
      curIds.size === prevIds.size && prevIds.has(activeTabId) && curIds.has(prevActive)
    // A pending Project Home > Feedback intent for the newly-active tab's project means its
    // initiator (CustomerFeedbackPanel) already set the nav — don't hijack it to the terminal.
    // Only a still-fresh intent counts; a switch into any other project cancels it, so a
    // stale one (its Project Home never mounted) can't hijack a later ordinary switch.
    const activeCwd = tabs.find((t) => t.id === activeTabId)?.cwd ?? null
    const cf = useCustomerFeedback.getState()
    // Any active-tab move into a different project cancels it — including a tab with no cwd,
    // which would otherwise leave the intent pending for its whole TTL.
    if (activeCwd || activeTabId !== prevActive) cf.cancelFeedbackTabIntentUnless(activeCwd ?? '')
    if (isPureSwitch && !isLiveFeedbackTabIntent(renderedIntent, activeCwd)) {
      useLayout.getState().openProjectPanel('terminal')
    }
    // renderedIntent is read, not a trigger: only a tab change re-runs the routing.
  }, [activeTabId, tabs]) // eslint-disable-line react-hooks/exhaustive-deps
}

export function App() {
  // Subscribe to density at the app root so the body-class side effect wires
  // up and the `uiChromePrefs` store hydrates from disk on every boot.
  // Without a caller the hook is dead code and the class is never applied
  // (the LeftNav-footer toggle that used to call it was dropped).
  useDensity()
  // One app-wide toast when a cross-project reply lands in any Epic.
  useCrossProjectReplyToast()
  useAgentEpicRequests()
  // The layout store's registry covers every NavKey screen (screenKeys.ts);
  // openPanel/focusPanel are the single routing path every nav entry point
  // (sidebar, CommandPalette, keyboard shortcuts, forced-terminal toggles)
  // goes through — see src/renderer/state/layout.ts.
  const focusedPanelId = (useLayout((s) => s.focusedPanelId) ?? 'overview') as NavKey
  const navFace = useLayout((s) => s.navFace)
  // `--simple` launch flag: null until resolved, then true → SimpleShell.
  const [simpleMode, setSimpleMode] = useState<boolean | null>(null)
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [broadcastOpen, setBroadcastOpen] = useState(false)
  const [watchersOpen, setWatchersOpen] = useState(false)
  const [terminalToast, setTerminalToast] = useState<string | null>(null)

  // Every NavKey routes through the layout store. Used by CommandPalette
  // nav:* entries and AlmanacSidebar.
  const navigate = useCallback((k: NavKey) => {
    // The Epics destination ('terminal') shows the EpicsWorkspace over the
    // terminal layer. Ask for it EXPLICITLY rather than deselecting the
    // active tab: a top-tab selection is mandatory and nav must never drop
    // it (this line used to be `useSessions.setState({ activeTabId: null })`,
    // which is what made left-nav clicks lose top-tab focus). Navigating
    // anywhere else closes the workspace so the tab shows through again.
    useLayout.getState().setEpicsWorkspaceOpen(k === 'terminal')
    useLayout.getState().openPanel(k)
  }, [])

  // Stable identities for the two Workbench callback props that used to be
  // inline arrows — an inline arrow is a fresh function every App render,
  // which (via Workbench's context value) fanned out into every mounted
  // PanelHost. `navigate` above is already stable; these two just close over
  // it as their sole dependency.
  const handleOpenVoice = useCallback(() => {
    useLayout.getState().setEpicsWorkspaceOpen(false)
    useLayout.getState().openPanel('app-settings', 'voice')
  }, [])
  const handleOpenScheduler = useCallback(() => navigate('scheduler'), [navigate])

  // Open a file in the main-space Editor scene and route there. Used by the
  // Files sidebar; terminal file-links reach the same place via the
  // 'sm:open-editor' event below (Terminal has no `navigate` of its own).
  const openFileInApp = useCallback((path: string) => {
    useEditor.getState().openFile(path)
    navigate('editor')
  }, [navigate])

  // Boot-time only: corrects the initial focusedPanelId to 'overview' when
  // app-prefs.json has openToHomeOnLaunch:true. Runs once (empty deps) —
  // reading the pref is IPC-async so it can't be folded into the store's
  // synchronous initial state; this effect is the earliest point after
  // mount to apply it, before the user has a chance to navigate away.
  useEffect(() => {
    void useLayout.getState().hydrateOpenToHomePref()
  }, [])

  useEffect(() => {
    const h = () => navigate('editor')
    window.addEventListener('sm:open-editor', h)
    return () => window.removeEventListener('sm:open-editor', h)
  }, [navigate])

  useEffect(() => {
    const h = (e: Event) => navigate((e as CustomEvent<NavKey>).detail)
    window.addEventListener('sm:navigate', h)
    return () => window.removeEventListener('sm:navigate', h)
  }, [navigate])

  // A project created outside the app UI (e.g. a paired service's
  // project_create) opens as a dormant background TAB — same as in-app New
  // Project, but without stealing focus from the owner's current tab.
  useEffect(() => {
    const sub = window.api?.app?.onProjectCreated
    if (typeof sub !== 'function') return
    return sub((payload) => {
      if (payload?.cwd) openProjectQuietly(payload.cwd)
    })
  }, [])
  const activeTabId = useSessions((s) => s.activeTabId)
  const tabs = useSessions((s) => s.tabs)
  const activeTab = tabs.find((t) => t.id === activeTabId) ?? null

  useTabSwitchTerminalRouting()

  // 'projects' (File Explorer) on the Project face renders useSessions()
  // .activeTab and dead-ends on "No session selected." with no path back
  // when activeTabId is null — reachable whenever the last tab closes, or
  // the activeTabId:null resets above (navigate('terminal'),
  // handleNewSession) fire while 'projects' is still focused. Reconcile to
  // Home instead of leaving a dead panel up. On the Home face, File Explorer
  // roots at the OS home directory and never needs activeTab, so the guard
  // is scoped to navFace === 'project' (needsProjectsPanelReconciliation's
  // default) and must not fire while browsing it from Home.
  // Scoped ONLY to 'projects': 'terminal' (Epics workspace) intentionally
  // renders with activeTabId === null (see navigate() above), and 'editor'
  // owns independent tab-id state (no activeTab dependency in EditorView)
  // so it doesn't need this guard — see needsProjectsPanelReconciliation's
  // own comment.
  useEffect(() => {
    if (needsProjectsPanelReconciliation(focusedPanelId, activeTabId, navFace)) {
      useLayout.getState().openPanel('overview')
    }
  }, [focusedPanelId, activeTabId, navFace])

  // Terminal-screen toast: transient notice on watcher activity, or a
  // "sent to N tabs" confirmation after a broadcast. Ported from MainPane.
  useEffect(() => {
    if (!terminalToast) return
    const t = window.setTimeout(() => setTerminalToast(null), 2500)
    return () => window.clearTimeout(t)
  }, [terminalToast])

  useEffect(() => {
    if (!activeTab) return
    const off = window.api.watchers.onLine((ev) => {
      if (ev.tabId !== activeTab.id) return
      const line = ev.line.replace(/\x1b\[[0-9;]*m/g, '')
      if (!line.trim()) return
      setTerminalToast(line.length > 100 ? `${line.slice(0, 100)}…` : line)
    })
    return off
  }, [activeTab?.id])

  const isRecording = useVoice((s) => s.isRecording)
  const wizardOpen = useVoice((s) => s.wizardOpen)
  const closeWizard = useVoice((s) => s.closeWizard)
  useVoiceTTS(activeTabId)

  const restartActiveTab = useCallback(() => {
    const { activeTabId, restartTab } = useSessions.getState()
    if (activeTabId) restartTab(activeTabId)
  }, [])

  const rebootApp = useCallback(() => {
    window.api.app.rebootApp()
  }, [])

  // Toggling open switches to terminal nav so the popover/bar (rendered in
  // MainPane and gated on active === 'terminal') is actually visible.
  const toggleBroadcast = useCallback(() => {
    setBroadcastOpen((prev) => {
      if (!prev) useLayout.getState().openPanel('terminal')
      return !prev
    })
  }, [])

  const toggleWatchers = useCallback(() => {
    setWatchersOpen((prev) => {
      if (!prev) useLayout.getState().openPanel('terminal')
      return !prev
    })
  }, [])

  // F1: ref'd so the hotkey listener (mount-once) sees fresh values.
  const activeTabIdRef = useRef<string | null>(activeTabId)
  activeTabIdRef.current = activeTabId
  const hotkeyModeRef = useRef<HotkeyMode>('hold')

  // "Open / Start Project" (renamed from "+ New session", 2026-07-31): TAB =
  // project folder, one tab per project. The button opens StartProjectDialog:
  // open an existing folder (native picker) or START a new one by name (the
  // Linux picker has no New Folder button). On open we land on the Epics view
  // where the project's work is actually managed; Cancel/ESC just closes.
  const [startProjectOpen, setStartProjectOpen] = useState(false)
  const [homeDir, setHomeDir] = useState('')
  useEffect(() => {
    void window.api.app.homeDir().then(setHomeDir).catch(() => undefined)
  }, [])
  const handleNewSession = useCallback(() => setStartProjectOpen(true), [])
  const handleProjectOpened = useCallback(() => {
    setStartProjectOpen(false)
    // Opens the workspace explicitly instead of clearing activeTabId, so the
    // freshly opened project's tab stays SELECTED while the workspace is what's
    // displayed (PRD 833 I5).
    useLayout.getState().setEpicsWorkspaceOpen(true)
    useLayout.getState().openProjectPanel('terminal')
  }, [])
  const handleStartProjectClose = useCallback(() => setStartProjectOpen(false), [])
  const startProjectParent = activeTab ? parentDirOf(activeTab.cwd) || homeDir : homeDir

  // Permission subscription only. The speech model is NOT preloaded here: it
  // loads lazily on the first record press (voice.ts startRecording) and the
  // worker is released after 30 min idle. No always-listening / hands-free mode
  // exists today; if one is added it must call initModel() when enabled. The
  // permission listener is idempotent under StrictMode / HMR remount;
  // unsupported is logged at most once per session.
  useEffect(() => {
    if (!isRecognitionSupported()) {
      if (!unsupportedLogged) {
        log.warn('voice', 'mic.gate.unsupported')
        unsupportedLogged = true
      }
      return
    }

    let permStatus: PermissionStatus | null = null
    let cancelled = false
    const onChange = () => {
      if (!permStatus) return
      const p = permStatus.state as 'granted' | 'denied' | 'prompt'
      useVoice.getState().setPermissionState(p)
    }
    if (typeof navigator !== 'undefined' && navigator.permissions?.query) {
      navigator.permissions
        // The Permissions API name 'microphone' is not in lib.dom.d.ts everywhere.
        .query({ name: 'microphone' as PermissionName })
        .then((status) => {
          if (cancelled) return
          permStatus = status
          useVoice.getState().setPermissionState(status.state as 'granted' | 'denied' | 'prompt')
          // Only attach the listener if cleanup hasn't already run; without
          // this guard, a StrictMode/HMR remount can leak a listener that
          // resolves after the effect's cleanup.
          status.addEventListener('change', onChange)
        })
        .catch((err) => {
          log.warn('voice', 'permission query unsupported', { error: err?.message })
        })
    }
    return () => {
      cancelled = true
      if (permStatus) permStatus.removeEventListener('change', onChange)
    }
  }, [])

  useEffect(() => {
    const preset = DEFAULT_PRESETS[0] // sm-dangerous: claude --dangerously-skip-permissions

    // Spawn a live (non-dormant) tab — used only by simple mode.
    const spawnLiveTabInCwd = (cwd: string) => {
      if (!cwd || useSessions.getState().tabs.length > 0) return
      const id = crypto.randomUUID()
      const startupCommand = renderCommand(preset, { sessionId: id, cwd })
      useSessions.setState((s) => ({
        tabs: [
          ...s.tabs,
          {
            id,
            sessionId: id,
            label: cwd.split('/').filter(Boolean).pop() || cwd,
            cwd,
            pid: null,
            status: 'spawning' as const,
            exitCode: null,
            startupCommand,
            presetId: preset.id,
            generation: 0,
          },
        ],
        activeTabId: id,
      }))
    }

    // Spawn a dormant tab for the empty-cockpit fallback in normal mode.
    // No PTY or claude process until wakeTab is called.
    const spawnDormantTabInCwd = (cwd: string) => {
      if (!cwd || useSessions.getState().tabs.length > 0) return
      const id = crypto.randomUUID()
      useSessions.setState((s) => ({
        tabs: [
          ...s.tabs,
          {
            id,
            sessionId: id,
            label: cwd.split('/').filter(Boolean).pop() || cwd,
            cwd,
            pid: null,
            status: 'dormant' as const,
            exitCode: null,
            startupCommand: null,
            presetId: preset.id,
            generation: 0,
          },
        ],
        activeTabId: id,
      }))
    }

    // `--simple`: boot one fresh skip-perms session in the launch dir, skip
    // hydration (no restored multi-tabs in the chrome-free shell).
    window.api.app
      .launchMode()
      .then(({ simple, cwd }) => {
        if (simple) {
          setSimpleMode(true)
          spawnLiveTabInCwd(cwd)
          return
        }
        setSimpleMode(false)
        // Normal boot: hydrate persisted tabs in dormant state (no PTY spawned).
        // If nothing was persisted, fall through to the dormant auto-spawn path.
        hydrateSessions().then(() => {
          if (useSessions.getState().tabs.length > 0) return
          resolvePresetCwd(preset)
            .then((cwd) => spawnDormantTabInCwd(cwd || ''))
            .catch((e) => {
              console.warn('[App] failed to create initial tab:', e)
              toast.error('Failed to create initial tab. Is the claude CLI on PATH?')
            })
        })
      })
      .catch(() => {
        // launchMode IPC failed — degrade to normal boot.
        setSimpleMode(false)
        hydrateSessions().then(() => {
          if (useSessions.getState().tabs.length > 0) return
          resolvePresetCwd(preset).then((cwd) => spawnDormantTabInCwd(cwd || '')).catch(() => {})
        })
      })

    // Menu → New Session (Ctrl+N): pick a directory and open claude there.
    const offNewSession = window.api.app.onNewSession(() => {
      createPickedSession().catch((e) => {
        console.error('[App] new-session from menu failed:', e)
        toast.error('Could not start new session. The directory picker failed.')
      })
    })

    // Menu → Help → Book a Free Consultation: same helper as the Feedback panel link.
    const offFreeHour = window.api.app.onOpenFreeHour(() => openFreeHour())

    // Menu → Restart Terminal in Active Tab: kill active tab's PTY, respawn with fresh session.
    const offReboot = window.api.app.onRebootSession(() => {
      const { activeTabId } = useSessions.getState()
      if (activeTabId) {
        useSessions.getState().restartTab(activeTabId)
      } else {
        toast.error('No active tab to restart. Open a project tab first.')
      }
    })

    useWatchers.getState().init()

    // Singleton pollers — replace per-component timers in Overview,
    // SchedulePanel, etc.
    startBillingPolling()
    startSchedulePolling()

    // Boot diagnostics (v0.10.1) — surface bad startup state as a toast.
    // Otherwise the data only lives in the boot-fail log file no one reads.
    window.api.app.homeSelfCheck().then((r) => {
      if (!r.ok) {
        toast.error(
          `Home-directory self-check failed: ${r.error ?? 'unknown'}. Session spawns will reject every cwd. Likely a symlinked /Users on macOS.`,
        )
      }
    }).catch(() => { /* ignore */ })

    const off = installConfigChangeListener()
    installMonacoSchemas([
      {
        uri: 'https://json.schemastore.org/claude-code-settings.json',
        fileMatch: ['**/settings.json', '**/settings.local.json'],
      },
    ]).catch((e) => console.warn('[monaco] schema install failed:', e))

    // F1 push-to-talk: fetch initial config + subscribe to hotkey events.
    // Mode is read off a ref so the listener (registered once) sees fresh
    // mode after a config change.
    void useVoice.getState().loadSubmitSettings()
    window.api.voice.getHotkeyConfig()
      .then((cfg) => { hotkeyModeRef.current = cfg.mode })
      .catch((e) => log.warn('voice-hotkey', 'getHotkeyConfig failed', { error: String(e) }))

    const offCfg = window.api.voice.onHotkeyConfigChanged((cfg) => {
      hotkeyModeRef.current = cfg.mode
    })

    const offHotkey = window.api.voice.onHotkey(({ phase, source }) => {
      useVoice.getState().armHotkey({
        phase,
        source,
        mode: hotkeyModeRef.current,
        tabId: activeTabIdRef.current,
      })
    })

    // F1: window-destroyed terminal transition.
    const onBeforeUnload = () => useVoice.getState().destroyHotkey()
    window.addEventListener('beforeunload', onBeforeUnload)

    // F5: single navigator.mediaDevices.devicechange listener for the whole
    // app. Picker re-enumerates via a custom 'mic-device-change' event
    // (so it doesn't double-bind). If the active device vanishes mid-
    // recording, we stop and surface an error — never auto-restart.
    const onDeviceChange = async () => {
      // Best-effort: notify the picker first so its visible list refreshes.
      window.dispatchEvent(new Event('mic-device-change'))
      try {
        if (!navigator.mediaDevices?.enumerateDevices) return
        const list = await navigator.mediaDevices.enumerateDevices()
        const inputs = list.filter((d) => d.kind === 'audioinput')
        const v = useVoice.getState()
        if (!v.isRecording) return

        // Read the current persisted device pref. If it had a non-null id
        // and that id is no longer present, stop recording and surface.
        // The label-rebind path is intentionally not run here — that
        // belongs to the next start, not a hot mid-recording swap.
        let pref: { selectedDeviceId: string | null; selectedLabel: string | null } | null = null
        try { pref = await window.api.voice.getDevicePref() } catch { /* */ }
        if (!pref || !pref.selectedDeviceId) return
        const stillThere = inputs.some((d) => d.deviceId === pref!.selectedDeviceId)
        if (stillThere) return

        log.warn('voice', 'device-vanished mid-recording; stopping', {
          deviceIdPrefix: pref.selectedDeviceId.slice(0, 8),
        })
        v.stopRecording()
        useVoice.setState({
          error: 'Microphone disconnected',
          errorKind: 'recording',
        })
      } catch (e: unknown) {
        log.warn('voice', 'devicechange handler failed', { error: e instanceof Error ? e.message : String(e) })
      }
    }
    if (typeof navigator !== 'undefined' && navigator.mediaDevices?.addEventListener) {
      navigator.mediaDevices.addEventListener('devicechange', onDeviceChange)
    }

    return () => {
      off(); offNewSession(); offReboot(); offFreeHour(); offCfg(); offHotkey()
      window.removeEventListener('beforeunload', onBeforeUnload)
      if (typeof navigator !== 'undefined' && navigator.mediaDevices?.removeEventListener) {
        navigator.mediaDevices.removeEventListener('devicechange', onDeviceChange)
      }
    }
  }, [])

  // F1 privacy invariant: window-title prefix while recording.
  useEffect(() => {
    try { window.api.voice.setRecording(isRecording) } catch { /* preload not ready */ }
  }, [isRecording])

  // Item 13 — Cmd-K / Ctrl-K opens the global command palette. Toggle so a
  // second press closes the palette (Escape inside the palette also closes).
  // Listener is attached at the App level (not via Mousetrap) because Monaco
  // editor instances install their own key handlers — we rely on bubble-phase
  // ordering: Monaco's command palette consumes Cmd-K when an editor is
  // focused, leaving the global one alone. Confirmed acceptable in research-04
  // §1.
  useEffect(() => {
    const skipForRealInput = (e: KeyboardEvent): boolean => {
      // Don't hijack when Monaco / non-xterm text inputs are focused —
      // Monaco wires its own shortcuts and typing in an input feels weird
      // if the binding steals it. xterm's hidden helper-textarea is NOT a
      // "real" input — terminals claim focus at boot, so excluding it
      // would leave these shortcuts unreachable in the most common state.
      const target = e.target as HTMLElement | null
      const tag = target?.tagName?.toLowerCase() ?? ''
      const isXtermHelper = target?.classList?.contains('xterm-helper-textarea') ?? false
      if ((tag === 'input' || tag === 'textarea') && !isXtermHelper) return true
      if (target?.closest('.monaco-editor')) return true
      return false
    }

    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && (e.key === 'k' || e.key === 'K')) {
        if (skipForRealInput(e)) return
        e.preventDefault()
        e.stopPropagation()
        setPaletteOpen((v) => !v)
      } else if (e.key === 'Escape' && paletteOpen) {
        setPaletteOpen(false)
      } else if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        // Alt+1..Alt+5 — activate tab at index 0..4. e.code is layout-stable
        // (e.key is the alt-modified char on some non-US layouts). Capture
        // phase + preventDefault is required because xterm would otherwise
        // forward "\x1bN" to the PTY as an ESC-prefixed key.
        const m = /^Digit([1-5])$/.exec(e.code)
        if (!m) return
        if (skipForRealInput(e)) return
        const idx = parseInt(m[1], 10) - 1
        const { tabs, setActive } = useSessions.getState()
        const target = tabs[idx]
        if (!target) return
        e.preventDefault()
        e.stopPropagation()
        setActive(target.id)
        // Cmd-N means "show me that tab" — lift the Epics workspace overlay
        // so the selection is actually visible (see layout.ts).
        useLayout.getState().setEpicsWorkspaceOpen(false)
      }
    }
    // Capture phase: xterm.js consumes shortcuts on the terminal textarea
    // before bubble-phase listeners on window can see them. By registering
    // on capture we intercept BEFORE xterm — the early-return for input/
    // textarea keeps other shortcuts (typing) from being affected.
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [paletteOpen])

  // F8 — read persisted turn-detector settings on mount, seed the store, and
  // (when opted-in and not in dictation mode) spawn the turn-detector worker
  // so its status messages drive `turnDetectorState`. The worker is a stub in
  // MVP that posts `load_failed` immediately — that's intentional. The host
  // exercises the entire fallback path (load_failed → pure-VAD) end-to-end so
  // the follow-up that drops in real ORT inference doesn't have to re-wire
  // lifecycle plumbing.
  useEffect(() => {
    let cancelled = false
    let tdWorker: Worker | null = null
    ;(async () => {
      try {
        const td = await window.api.voice.getTurnDetector?.()
        if (cancelled || !td) return
        useVoice.setState({
          turnDetectorMode: td.mode,
          turnDetectorState: 'disabled',
        })
        if (td.mode === 'off') return
        log.info('voice-turn', 'mount.opted-in', { mode: td.mode })
        // Re-check cancelled between the await and the spawn: a fast
        // unmount can resolve the IPC race after our earlier `cancelled`
        // gate but before the Worker is created, leaving a leaked worker
        // that never gets terminated.
        if (cancelled) return
        // Spawn the turn-detector worker. Vite handles the bundling via
        // `new URL(...) + type:'module'` per its Worker convention.
        tdWorker = new Worker(
          new URL('./lib/turnDetectorWorker.ts', import.meta.url),
          { type: 'module' },
        )
        tdWorker.addEventListener('message', (e: MessageEvent) => {
          const msg = e.data
          if (!msg || typeof msg !== 'object') return
          if (msg.type === 'status') {
            const status = msg.status as 'loading' | 'ready' | 'load_failed' | 'runtime_error'
            // Map the worker's status enum onto the store's TurnDetectorState.
            // 'loading' is an in-flight signal we don't track; 'ready' becomes
            // 'ok'; 'load_failed' / 'runtime_error' route as-is. The store's
            // setter logs each transition.
            if (status === 'ready') {
              useVoice.getState().setTurnDetectorRuntimeState('ok')
            } else if (status === 'load_failed' || status === 'runtime_error') {
              useVoice.getState().setTurnDetectorRuntimeState(status)
            }
          }
        })
        tdWorker.addEventListener('error', (e: ErrorEvent) => {
          log.error('voice-turn', 'turn-detector worker error', {
            message: e.message,
          })
          useVoice.getState().setTurnDetectorRuntimeState('runtime_error')
        })
        // Trigger init. Stub responds load_failed; once the follow-up lands
        // real ORT, this same message kicks off model download + warmup.
        tdWorker.postMessage({ type: 'load' })
      } catch (e: unknown) {
        log.warn('voice-turn', 'mount.read-settings failed', { error: e instanceof Error ? e.message : String(e) })
      }
    })()
    return () => {
      cancelled = true
      if (tdWorker) {
        try { tdWorker.terminate() } catch { /* */ }
        tdWorker = null
      }
    }
  }, [])

  // First-run tour: auto-open if not completed, after mic wizard's chance to
  // claim attention. Skipped in E2E.
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const isE2E = await window.api.app.isE2E?.()
        if (cancelled || isE2E) return
        if (await hasCompletedTour()) return
        if (useVoice.getState().wizardOpen) return
        useTour.getState().start()
      } catch { /* */ }
    })()
    return () => { cancelled = true }
  }, [])

  // F7: arm the wizard on mount when the user has not completed it under the
  // current schema, unless we're under SM_E2E. The wizard never auto-opens —
  // it opens on the first mic click while armed (see VoiceButton).
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const isE2E = await window.api.app.isE2E?.()
        if (cancelled) return
        if (isE2E) {
          log.info('voice-wizard', 'auto-arm.skipped-e2e')
          return
        }
        const state = await window.api.voice.getWizardState()
        if (cancelled) return
        if (state.completedSchema !== state.currentSchema) {
          useVoice.getState().setWizardArmed(true)
          log.info('voice-wizard', 'auto-arm', {
            completedSchema: state.completedSchema,
            currentSchema: state.currentSchema,
          })
        }
      } catch (e: unknown) {
        log.warn('voice-wizard', 'auto-arm failed', { error: e instanceof Error ? e.message : String(e) })
      }
    })()
    return () => { cancelled = true }
  }, [])

  // Simple mode: chrome-free single terminal. Early-return is after all hooks
  // above (React rules), so background services still init the same way.
  if (simpleMode === true) return <SimpleShell />

  return (
    <div className={`h-full w-full flex flex-col bg-bg text-fg text-sm ${isRecording ? 'pt-7' : ''}`}>
      {/* Privacy invariant (CLAUDE.md): RecordingStatus must remain mounted
          whenever isRecording === true. It is fixed-positioned at the TOP
          rung of lib/zLayers.ts (`Z.recording`), which is the highest value
          in that table, so nothing — dialog, context menu, tour, or the
          Editor's own dialogs — can paint over it. The pt-7 spacer on the
          outer container shifts the rest of the app down by the banner's
          28px height so TabBar stays visible. */}
      <RecordingStatus />
      <DesktopConfirmDialog />
      <TelemetryNoticeBanner />
      <PrereqChecklist />
      <TabBar />
      <div className="flex-1 flex min-h-0">
        <AlmanacSidebar
          active={focusedPanelId}
          onNavigate={navigate}
          onNewSession={handleNewSession}
        />
        {/*
         * BroadcastBar / WatchersPopover / the watcher-line toast are
         * terminal-screen chrome, gated on the terminal panel being focused
         * (was MainPane.tsx:190,199 — MainPane no longer exists; the switch
         * that used to live there is now the per-screen panel registry in
         * layout.ts, consumed via Workbench).
         */}
        <div className="relative flex-1 min-w-0 bg-bg flex flex-col">
          {focusedPanelId === 'terminal' && broadcastOpen && (
            <BroadcastBar
              onClose={() => setBroadcastOpen(false)}
              onSent={(n) => {
                setBroadcastOpen(false)
                setTerminalToast(`Sent to ${n} tab${n === 1 ? '' : 's'}`)
              }}
            />
          )}
          {focusedPanelId === 'terminal' && activeTab && watchersOpen && (
            <div className="absolute top-12 right-4 z-30">
              <WatchersPopover
                tabId={activeTab.id}
                cwd={activeTab.cwd}
                onClose={() => setWatchersOpen(false)}
              />
            </div>
          )}
          <div className="flex-1 min-h-0 relative">
            <Workbench
              onNavigate={navigate}
              onNewSession={handleNewSession}
              onOpenVoice={handleOpenVoice}
              onOpenScheduler={handleOpenScheduler}
            />
          </div>
          {terminalToast && (
            <div
              role="status"
              className="pointer-events-none fixed bottom-10 right-4 z-40 bg-bg-elev border border-line text-fg text-xs px-3 py-1.5 rounded shadow-lg"
              data-testid="broadcast-toast"
            >
              {terminalToast}
            </div>
          )}
        </div>
      </div>
      <ConsultationNotice />
      <AlmanacFooter onNavigate={navigate} />
      <StartProjectDialog
        open={startProjectOpen}
        onClose={handleStartProjectClose}
        onOpened={handleProjectOpened}
        defaultParentDir={startProjectParent}
      />

      {/* v0.13.1 — all former-modal tools render as full pages via the
       *  per-screen panel registry (layout.ts). No App-level modal mounts
       *  remain. */}

      {/* F7 first-run mic check. Renders unconditionally (Modal returns null
          when closed). Open/close lifecycle is owned by the voice store. */}
      <MicWizard open={wizardOpen} onClose={closeWizard} />
      <TourOverlay />
      {/* Toast host — `Z.toast` sits above every other overlay so an error
          raised from one is visible, and below `Z.recording` so the privacy
          banner is never obscured. See lib/zLayers.ts. */}
      <Toast />
      <MacroCostDialog />
      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        onCommand={(cmd: Command) => {
          setPaletteOpen(false)
          if (cmd.id.startsWith('nav:')) {
            navigate(cmd.id.slice(4) as NavKey)
            return
          }
          const activeTab = useSessions.getState().tabs.find((t) => t.id === useSessions.getState().activeTabId) ?? null
          switch (cmd.id) {
            case 'new-tab-pick':
              createPickedSession().catch((e) => {
                console.error('[App] new tab (pick) failed:', e)
                toast.error('Could not start new session. The directory picker failed.')
              })
              return
            case 'new-tab-here': {
              if (!activeTab) return
              useSessions.getState().addTab({ cwd: activeTab.cwd, startupCommand: null, dormant: true })
              useLayout.getState().openProjectPanel('terminal')
              return
            }
            case 'close-tab':
              if (activeTab) useSessions.getState().closeTab(activeTab.id)
              return
            case 'restart-session':
              restartActiveTab()
              return
            case 'broadcast':
              toggleBroadcast()
              return
            case 'watchers':
              toggleWatchers()
              return
            case 'copy-cwd':
              if (activeTab) {
                window.api.clipboard.writeText(activeTab.cwd).catch(() => toast.error('Copy failed'))
              }
              return
            case 'copy-transcript':
              if (activeTab) {
                window.api.transcripts.pathFor(activeTab.cwd, activeTab.sessionId)
                  .then((p) => window.api.clipboard.writeText(p))
                  .catch(() => toast.error('Copy failed'))
              }
              return
            case 'open-transcript':
              if (activeTab) {
                window.api.transcripts.pathFor(activeTab.cwd, activeTab.sessionId)
                  .then((p) => window.api.shell.open({ as: 'openPath', path: p }))
                  .catch(() => toast.error('Open failed'))
              }
              return
            case 'reload-window':
              window.location.reload()
              return
            default:
              // scheduler-lint / add-allow-rule / test-fire-hook / devtools —
              // require dialog-open state owned by other tabs (Scheduler /
              // Permissions / Hooks) or a new main-process IPC (devtools).
              // See frame-chrome-findings.md.
              return
          }
        }}
      />
    </div>
  )
}

