/**
 * AlmanacSidebar — primary navigation. Replaces both the old top Header
 * (action toolbar) and the old LeftNav. Project caption, persistent recording
 * status in the footer, and a New Session primary button.
 *
 * Two row layouts over the same `getNavItemsForFace(navFace)` list:
 * the HOME face renders the three collapsible nav groups (Workspace /
 * Claude Code / Session Manager); the PROJECT face — and rail mode on either face —
 * renders one flat list in NAV_ITEMS order, since a handful of rows doesn't
 * warrant three section headers. With a tab open, the expanded PROJECT face
 * swaps the Sessions row for the session list itself (SidebarSessions).
 *
 * Click handlers come in via props: every row navigates via `onNavigate(NavKey)`
 * (each renders as a full page in MainPane).
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { NavKey } from '../../lib/navKey'
import { useSessions } from '../../state/sessions'
import { useLayout } from '../../state/layout'
import { useVoice } from '../../state/voice'
import { useScheduleState } from '../../state/scheduleState'
import { useBilling } from '../../state/billing'
import { findPreset } from '../../lib/presets'
import { AlmanacIcon, type AlmanacIconName } from './AlmanacIcon'
import { SidebarSessions } from './SidebarSessions'
import { prettyModel } from '../../lib/prettyModel'
import { useBranch } from '../../lib/useBranch'
import { NAV_GROUP_DESCRIPTIONS, getNavItemsForFace, type NavGroupItem, type NavGroupLabel } from '../../lib/navGroups'
import type { NavFace } from '../../lib/navFace'
import {
  useUiChromePrefs,
  clampWidth,
  SIDEBAR_WIDTH_DEFAULT,
} from '../../state/uiChromePrefs'

void useBilling; void useMemo // (kept for future signal additions)

// Rail (collapsed) sidebar — fixed icon-only width, persisted across launches.
const RAIL_WIDTH = 52

// Collapsible nav groups. Each section header (Workspace / Claude Code / Session Manager)
// can be folded away independently; the set of collapsed group names is
// persisted as a JSON array through `uiChromePrefs`.
type GroupName = NavGroupLabel

function toGroupNameSet(groups: string[]): Set<GroupName> {
  return new Set(groups.filter((s): s is GroupName =>
    s === 'Workspace' || s === 'Claude Code' || s === 'Session Manager'))
}

function useLiveIndicators() {
  // Scheduler is a browser over TAB → EPIC → PRD (CLAUDE.md domain model), so
  // the nav dot reports the ACTIVE TAB's project only — a job running in some
  // other project must not light up this project's row. Falls back to
  // machine-wide when there's no active tab, matching the Scheduler tab's own
  // scope toggle ("No active tab — showing all projects").
  //
  // Both selectors return primitives (a cwd string and a boolean) so this
  // component re-renders only when the value actually flips, not on every
  // scheduler snapshot broadcast — and never returns a freshly-built array,
  // which would infinite-loop under zustand v5 (see CLAUDE.md "Avoid").
  const activeCwd = useSessions((s) => s.tabs.find((t) => t.id === s.activeTabId)?.cwd ?? null)
  const schedulerRunning = useScheduleState((s) =>
    (s.snapshot?.jobs ?? []).some(
      (j) => j.status === 'running' && (!activeCwd || j.cwd === activeCwd),
    ),
  )
  return {
    scheduler: schedulerRunning,
  }
}

interface AlmanacSidebarProps {
  active: NavKey
  onNavigate: (k: NavKey) => void
  onNewSession: () => void
}

export function AlmanacSidebar({ active, onNavigate, onNewSession }: AlmanacSidebarProps) {
  const hydrated = useUiChromePrefs((s) => s.hydrated)
  const hydrate = useUiChromePrefs((s) => s.hydrate)
  useEffect(() => {
    if (!hydrated) hydrate()
  }, [hydrated, hydrate])

  // First paint reads the store's synchronous DEFAULT values (below); once
  // hydrate() resolves the persisted values these selectors re-render with
  // the real prefs — a one-frame default-then-hydrated flash, same tradeoff
  // epicsPrefs.ts already accepts elsewhere.
  const collapsedGroups = useUiChromePrefs((s) => s.collapsedGroups)
  const setCollapsedGroups = useUiChromePrefs((s) => s.setCollapsedGroups)
  const collapsed = useMemo(() => toGroupNameSet(collapsedGroups), [collapsedGroups])
  const toggleGroup = useCallback((g: GroupName) => {
    const next = new Set(collapsed)
    if (next.has(g)) next.delete(g); else next.add(g)
    setCollapsedGroups(Array.from(next))
  }, [collapsed, setCollapsedGroups])

  // Rail collapse — whole-sidebar icon-only mode, orthogonal to per-group fold.
  const rail = useUiChromePrefs((s) => s.sidebarCollapsed)
  const setSidebarCollapsed = useUiChromePrefs((s) => s.setSidebarCollapsed)
  const toggleRail = useCallback(() => {
    setSidebarCollapsed(!rail)
  }, [rail, setSidebarCollapsed])

  const tabs = useSessions((s) => s.tabs)
  const activeTabId = useSessions((s) => s.activeTabId)
  const activeTab = tabs.find((t) => t.id === activeTabId) ?? null
  const indicators = useLiveIndicators()

  const navFace: NavFace = useLayout((s) => s.navFace)
  const items = getNavItemsForFace(navFace)
  const workspace = items.filter((item) => item.group === 'Workspace')
  const claudeCode = items.filter((item) => item.group === 'Claude Code')
  const sessionManager = items.filter((item) => item.group === 'Session Manager')
  // Section headers are a HOME-face affordance only. The Project face is a
  // short flat list; rail mode has never rendered headers either.
  const sectioned = navFace === 'home' && !rail

  // The session list stands in for the Sessions row. Its highlight and j/k keys
  // are live only while the workspace is what is on screen: a running tab shows
  // its raw terminal there instead (see TerminalStage).
  const epicsWorkspaceOpen = useLayout((s) => s.epicsWorkspaceOpen)
  const dense = navFace === 'project' && !rail
  const sessionsTab = dense ? activeTab : null
  const flatItems = sessionsTab ? items.filter((item) => item.key !== 'terminal') : items
  const openSessions = useCallback(() => onNavigate('terminal'), [onNavigate])
  const pressFlatRow = (key: NavKey) => {
    // The rail has no room for the list, so its Sessions icon unfolds it.
    if (rail && key === 'terminal') setSidebarCollapsed(false)
    onNavigate(key)
  }

  // Drag-to-resize. `width` is local component state so per-pixel drag
  // updates stay smooth and don't hit the persisted store on every
  // pointermove — only the final value (on pointerup / reset) is persisted
  // via `setSidebarWidth`. widthRef mirrors width so a new drag starts from
  // the current size; the move/up listeners live on window so the drag keeps
  // tracking even if the pointer leaves the thin handle.
  const storeWidth = useUiChromePrefs((s) => s.sidebarWidth)
  const setSidebarWidth = useUiChromePrefs((s) => s.setSidebarWidth)
  const [width, setWidth] = useState<number>(storeWidth)
  const widthRef = useRef(width)
  widthRef.current = width
  // Re-sync local width whenever the store's canonical value changes — on
  // hydrate() resolving, and (idempotently) after this component's own
  // setSidebarWidth calls below.
  useEffect(() => {
    setWidth(storeWidth)
  }, [storeWidth])
  const startResize = useCallback((e: React.PointerEvent) => {
    e.preventDefault()
    const startX = e.clientX
    const startW = widthRef.current
    let lastW = startW
    const onMove = (ev: PointerEvent) => {
      lastW = clampWidth(startW + (ev.clientX - startX))
      setWidth(lastW)
    }
    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
      setSidebarWidth(lastW)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
  }, [setSidebarWidth])
  const resetWidth = useCallback(() => {
    setWidth(SIDEBAR_WIDTH_DEFAULT)
    setSidebarWidth(SIDEBAR_WIDTH_DEFAULT)
  }, [setSidebarWidth])

  return (
    <aside
      className="shrink-0 bg-bg-elev border-r border-line flex flex-col relative transition-[width] duration-150"
      style={{ width: rail ? RAIL_WIDTH : width }}
      data-testid="tour-leftnav"
      aria-label="Primary navigation"
    >
      <ProjectCaption tab={activeTab} navFace={navFace} onNewSession={onNewSession} rail={rail} onToggleRail={toggleRail} />

      <div
        data-testid="sidebar-body"
        className={`flex-1 min-h-0 overflow-auto ${sessionsTab ? 'flex flex-col' : 'pb-3'}`}
        style={{ paddingInline: sessionsTab ? 0 : rail ? '4px' : '8px' }}
      >
        {!sectioned ? (
          // Flat list — the Project face (and rail mode) render every row in
          // NAV_ITEMS order with no section headers and no per-group collapse.
          // The Project face is down to a handful of rows, so three headers
          // cost more chrome than they buy; grouping still exists in
          // navGroups.ts and still drives the page eyebrow.
          <div className={`pt-2 ${sessionsTab ? 'shrink-0 px-2' : ''}`} data-testid="sidebar-menu">
            {flatItems.map((item) => (
              <NavRow
                key={item.key}
                item={item}
                active={active === item.key}
                live={item.liveKind ? indicators[item.liveKind] : false}
                onClick={() => pressFlatRow(item.key)}
                rail={rail}
                dense={dense}
              />
            ))}
          </div>
        ) : (
          // Sectioned list — HOME face, expanded. `sectioned` already excludes
          // rail mode, so every row here is the full label+hint variant.
          <>
            <NavGroupHeader
              label="Workspace"
              desc={NAV_GROUP_DESCRIPTIONS.Workspace}
              collapsed={collapsed.has('Workspace')}
              count={workspace.length}
              onToggle={() => toggleGroup('Workspace')}
            />
            {!collapsed.has('Workspace') && workspace.map((item) => (
              <NavRow
                key={item.key}
                item={item}
                active={active === item.key}
                live={item.liveKind ? indicators[item.liveKind] : false}
                onClick={() => onNavigate(item.key)}
                rail={false}
              />
            ))}

            <NavGroupHeader
              label="Claude Code"
              desc={NAV_GROUP_DESCRIPTIONS['Claude Code']}
              collapsed={collapsed.has('Claude Code')}
              count={claudeCode.length}
              onToggle={() => toggleGroup('Claude Code')}
            />
            {!collapsed.has('Claude Code') && claudeCode.map((item) => (
              <NavRow
                key={item.key}
                item={item}
                active={active === item.key}
                live={false}
                onClick={() => onNavigate(item.key)}
                rail={false}
              />
            ))}

            <NavGroupHeader
              label="Session Manager"
              desc={NAV_GROUP_DESCRIPTIONS['Session Manager']}
              collapsed={collapsed.has('Session Manager')}
              count={sessionManager.length}
              onToggle={() => toggleGroup('Session Manager')}
            />
            {!collapsed.has('Session Manager') && sessionManager.map((item) => (
              <NavRow
                key={item.key}
                item={item}
                active={active === item.key}
                live={false}
                onClick={() => onNavigate(item.key)}
                rail={false}
              />
            ))}
          </>
        )}
        {sessionsTab && (
          <>
            <div className="mx-3 mt-1.5 shrink-0 border-t border-line" data-testid="sidebar-sessions-divider" />
            {/* Keyed by project so a search or open filter never carries over. */}
            <div key={sessionsTab.cwd} className="flex min-h-[160px] flex-1 flex-col">
              <SidebarSessions
                cwd={sessionsTab.cwd}
                active={active === 'terminal' && (epicsWorkspaceOpen || sessionsTab.status === 'dormant')}
                onOpenSessions={openSessions}
              />
            </div>
          </>
        )}
      </div>

      <SidebarFooter rail={rail} navFace={navFace} />

      {/* Drag-to-resize handle — hidden in rail mode since width is fixed. */}
      {!rail && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize sidebar"
          title="Drag to resize · double-click to reset"
          onPointerDown={startResize}
          onDoubleClick={resetWidth}
          className="absolute top-0 right-0 h-full w-1.5 translate-x-1/2 z-10 cursor-col-resize hover:bg-accent/40 active:bg-accent/60 transition-colors"
        />
      )}
    </aside>
  )
}

function ProjectCaption({
  tab, navFace, onNewSession, rail, onToggleRail,
}: {
  tab: { cwd: string; label: string } | null
  navFace: NavFace
  onNewSession: () => void
  rail: boolean
  onToggleRail: () => void
}) {
  const name = tab?.label ?? 'no session'
  const branch = useBranch(tab?.cwd ?? null)

  if (rail) {
    return (
      <div className="flex flex-col items-center gap-1.5 pt-2 pb-2 border-b border-rule">
        <button
          onClick={onNewSession}
          data-testid="tour-new-session"
          title="Open / Start Project"
          className="w-9 h-9 rounded-md bg-bg-hi border border-line text-fg hover:bg-bg-hi/80 hover:border-accent/40 transition-colors flex items-center justify-center"
        >
          <AlmanacIcon name="plus" size={15} stroke={1.8} />
        </button>
        <button
          onClick={onToggleRail}
          title="Expand sidebar"
          data-testid="sidebar-rail-toggle"
          className="w-9 h-9 rounded-md text-fg-faint hover:text-fg hover:bg-bg-hi/50 transition-colors flex items-center justify-center"
        >
          <span style={{ display: 'inline-flex', transform: 'rotate(0deg)' }}>
            <AlmanacIcon name="chevron" size={15} stroke={1.8} />
          </span>
        </button>
      </div>
    )
  }

  if (navFace === 'home') {
    return (
      <div className="px-[18px] pt-[14px] pb-[10px] border-b border-rule">
        <div className="flex items-center justify-between">
          <div className="text-[11px] font-semibold tracking-[0.06em] text-fg-faint uppercase">
            Session Manager
          </div>
          <button
            onClick={onToggleRail}
            title="Collapse sidebar"
            data-testid="sidebar-rail-toggle"
            className="w-6 h-6 rounded-md text-fg-faint hover:text-fg hover:bg-bg-hi/50 transition-colors flex items-center justify-center"
          >
            <span style={{ display: 'inline-flex', transform: 'rotate(180deg)' }}>
              <AlmanacIcon name="chevron" size={13} stroke={1.8} />
            </span>
          </button>
        </div>
        <div className="-mx-2.5 mt-3 flex items-stretch gap-1.5">
          <button
            onClick={onNewSession}
            data-testid="tour-new-session"
            className="flex-1 whitespace-nowrap px-2 py-1.5 rounded-md bg-bg-hi border border-line text-fg text-[12.5px] font-medium hover:bg-bg-hi/80 hover:border-accent/40 transition-colors flex items-center justify-center gap-1.5"
          >
            <AlmanacIcon name="plus" size={13} stroke={1.8} />
            Open / Start Project
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className="px-[18px] pt-[14px] pb-[10px] border-b border-rule">
      <div className="flex items-center justify-between">
        <div className="text-[11px] font-semibold tracking-[0.06em] text-fg-faint uppercase">
          Project
        </div>
        <button
          onClick={onToggleRail}
          title="Collapse sidebar"
          data-testid="sidebar-rail-toggle"
          className="w-6 h-6 rounded-md text-fg-faint hover:text-fg hover:bg-bg-hi/50 transition-colors flex items-center justify-center"
        >
          <span style={{ display: 'inline-flex', transform: 'rotate(180deg)' }}>
            <AlmanacIcon name="chevron" size={13} stroke={1.8} />
          </span>
        </button>
      </div>
      <div className="flex items-baseline gap-2 mt-1">
        <span className="self-center w-2 h-2 rounded-full bg-sage" />
        <span className="font-serif text-[18px] font-medium text-fg truncate" title={tab?.cwd ?? ''}>
          {name}
        </span>
      </div>
      <div className="text-[12px] text-fg-faint font-mono mt-0.5 truncate">
        {branch ? `⌥${branch}` : tab ? tab.cwd : '—'}
      </div>
      <div className="-mx-2.5 mt-3 flex items-stretch gap-1.5">
        <button
          onClick={onNewSession}
          data-testid="tour-new-session"
          className="flex-1 whitespace-nowrap px-2 py-1.5 rounded-md bg-bg-hi border border-line text-fg text-[12.5px] font-medium hover:bg-bg-hi/80 hover:border-accent/40 transition-colors flex items-center justify-center gap-1.5"
        >
          <AlmanacIcon name="plus" size={13} stroke={1.8} />
          Open / Start Project
        </button>
      </div>
    </div>
  )
}

function NavGroupHeader({
  label, desc, collapsed, count, onToggle,
}: { label: string; desc: string; collapsed: boolean; count: number; onToggle: () => void }) {
  return (
    <div className="px-3 pt-3.5 pb-1.5">
      <button
        onClick={onToggle}
        aria-expanded={!collapsed}
        title={collapsed ? `Expand ${label}` : `Collapse ${label}`}
        className="group w-full flex items-center gap-1.5 font-serif italic text-[11px] font-bold tracking-[0.07em] uppercase text-fg-faint hover:text-fg-dim transition-colors text-left"
      >
        <span
          aria-hidden
          className="inline-block w-2 text-[9px] not-italic transition-transform"
          style={{ transform: collapsed ? 'rotate(-90deg)' : 'rotate(0deg)' }}
        >
          ▾
        </span>
        <span className="flex-1">{label}</span>
        {collapsed && (
          <span className="not-italic text-[10px] font-mono text-fg-faint/70 normal-case tracking-normal">
            {count}
          </span>
        )}
      </button>
      {!collapsed && (
        <p className="mt-0.5 pl-3.5 text-[11px] leading-[1.35] text-fg-faint/80 normal-case tracking-normal font-sans not-italic line-clamp-2">
          {desc}
        </p>
      )}
    </div>
  )
}

function NavRow({
  item, active, live, onClick, rail, dense = false,
}: {
  item: NavGroupItem
  active: boolean
  live: boolean
  onClick: () => void
  rail: boolean
  /** One short line; the hint is the tooltip only. */
  dense?: boolean
}) {
  return (
    <button
      onClick={onClick}
      title={item.hint}
      data-testid={
        // Tour targets (lib/tourSteps.ts). Both rows are PROJECT-face-only, so
        // on a first-run Home-face pass the tour degrades them to centered
        // tooltips — see TourOverlay's fallback.
        item.key === 'scheduler' ? 'tour-scheduler'
          : item.key === 'terminal' ? 'tour-sessions'
            : undefined
      }
      className={`relative w-full flex items-center rounded-[10px] text-left mb-0.5 transition-colors ${
        rail
          ? 'justify-center px-0 py-[9px]'
          : dense
            ? 'h-[30px] gap-2.5 px-3 text-[13px]'
            : 'gap-3 px-3.5 py-[9px] text-[14px]'
      } ${
        active
          ? 'bg-bg-hi text-fg font-semibold border border-line'
          : 'text-fg-dim hover:bg-bg-hi/50 hover:text-fg border border-transparent'
      }`}
    >
      {active && (
        <span
          aria-hidden
          className={`absolute ${dense ? 'top-1.5 bottom-1.5' : 'top-2 bottom-2'} w-[3px] rounded-sm bg-accent ${rail ? '-left-[4px]' : '-left-[10px]'}`}
        />
      )}
      <span className={`inline-flex ${active ? 'text-accent' : 'text-fg-faint'}`}>
        <AlmanacIcon name={item.icon} size={dense ? 15 : 17} stroke={1.6} />
      </span>
      {!rail && (
        <span className="flex-1 min-w-0">
          <span className="block truncate">{item.label}</span>
          {item.hint && !dense && (
            <span className="block text-[11px] leading-[1.3] text-fg-faint/80 font-normal truncate">
              {item.hint}
            </span>
          )}
        </span>
      )}
      {!rail && live && (
        <span className="inline-block w-1.5 h-1.5 rounded-full bg-accent animate-pulse" title="live activity" />
      )}
      {rail && live && (
        <span className="absolute top-1.5 right-1.5 w-1.5 h-1.5 rounded-full bg-accent animate-pulse" title="live activity" />
      )}
    </button>
  )
}

function SidebarFooter({ rail, navFace }: { rail: boolean; navFace: NavFace }) {
  const isRecording = useVoice((s) => s.isRecording)
  const tabs = useSessions((s) => s.tabs)
  const activeTabId = useSessions((s) => s.activeTabId)
  const activeTab = tabs.find((t) => t.id === activeTabId) ?? null
  const [model, setModel] = useState<string | null>(null)
  useEffect(() => {
    let cancelled = false
    if (!activeTab?.presetId) { setModel(null); return }
    findPreset(activeTab.presetId)
      .then((p) => { if (!cancelled) setModel(p?.model ?? null) })
      .catch(() => { if (!cancelled) setModel(null) })
    return () => { cancelled = true }
  }, [activeTab?.presetId])

  if (rail) {
    return (
      <div className="py-2.5 border-t border-rule flex justify-center">
        <span
          className={`w-1.5 h-1.5 rounded-full ${isRecording ? 'bg-red-500 animate-pulse' : 'bg-sage'}`}
          title={isRecording ? 'recording' : 'idle'}
        />
      </div>
    )
  }

  return (
    <div className="px-3.5 py-2.5 border-t border-rule flex items-center gap-2 text-[11.5px] text-fg-dim font-mono">
      <span
        className={`w-1.5 h-1.5 rounded-full ${isRecording ? 'bg-red-500 animate-pulse' : 'bg-sage'}`}
        title={isRecording ? 'recording' : 'idle'}
      />
      {(isRecording || navFace === 'project') && (
        <span className="truncate" title={model ?? ''}>
          {isRecording ? 'recording…' : (model ? `Claude · ${prettyModel(model)}` : 'Claude Code')}
        </span>
      )}
    </div>
  )
}

