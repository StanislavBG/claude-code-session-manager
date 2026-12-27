/**
 * The Sessions workspace's right-hand panel: a context for opening
 * media/docs/Activity/Artifacts, the host that renders them inside the reusable
 * SidePanel, and the frame that lays the panel out beside the session. Panel
 * state lives in state/chatPanel.ts, keyed by scope; the context carries only
 * the scope and its controls, so consumers don't re-render when tabs change.
 *
 * Activity's data belongs to the session detail, not the host: the host offers
 * an empty slot element and the detail fills it with <ChatPanelActivity>.
 */
import { createContext, useContext, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { ArtifactExplorer } from '../artifacts/ArtifactExplorer'
import { artifactKey } from '../artifacts/ArtifactList'
import { AlmanacIcon } from '../layout/AlmanacIcon'
import { SidePanel, type SidePanelTab } from '../ui/SidePanel'
import { PanelMedia } from './PanelMedia'
import { ToolTable, toolRowsFromTraces } from './ToolTable'
import { ACTIVITY_TAB, ARTIFACTS_TAB, selectPanelScope, useChatPanelStore, type ChatPanelItem } from '../../state/chatPanel'
import { usePromptSessions } from '../../state/promptSessions'
import { smfileUrl } from '../../state/editor'
import { isWebRemote } from '../../state/epicTerminal'
import { useNarrowViewport } from '../../lib/useNarrowViewport'
import { useArtifacts } from '../../lib/useArtifacts'
import { readLinkifiedFileText } from '../../lib/handleChatLinkClick'
import { renderChatMarkdown } from '../../lib/renderChatMarkdown'
import { copyText } from '../../lib/clipboard'
import type { ChatTurn, ToolUseTrace } from '../../state/chat'

const NO_TRACES: ToolUseTrace[] = []

export interface ChatPanelApi {
  openItem: (item: ChatPanelItem) => void
  /** Shows Artifacts instead when no session is selected. */
  openActivity: () => void
  openArtifacts: () => void
  openArtifact: (ownerId: string, name: string) => void
  close: () => void
}

interface PanelScope {
  /** The session id, or `project:<cwd>` when none is selected. */
  scopeId: string
  sessionId: string | null
  cwd: string
}

interface Ctx extends PanelScope {
  api: ChatPanelApi
  setActivitySlot: (el: HTMLElement | null) => void
}

const ChatPanelContext = createContext<Ctx | null>(null)
/** Where Activity goes; null while that tab isn't showing. Apart from the main
 *  context, so only ChatPanelActivity re-renders when it changes. */
const ActivitySlotContext = createContext<HTMLElement | null>(null)

/** The tabs that are always there, in order; the first is a new scope's default. */
function fixedTabs(sessionId: string | null): SidePanelTab[] {
  const tabs: SidePanelTab[] = []
  if (!isWebRemote()) tabs.push({ id: ARTIFACTS_TAB, label: 'Artifacts' })
  if (sessionId) tabs.push({ id: ACTIVITY_TAB, label: 'Activity' })
  return tabs
}

export function ChatPanelProvider({ scopeId, sessionId, cwd, children }: PanelScope & { children?: ReactNode }) {
  const [activitySlot, setActivitySlot] = useState<HTMLElement | null>(null)
  const value = useMemo<Ctx>(() => {
    const store = useChatPanelStore.getState
    return {
      scopeId,
      sessionId,
      cwd,
      setActivitySlot,
      api: {
        openItem: (item) => store().openItem(scopeId, item),
        openActivity: () => store().openTab(scopeId, sessionId ? ACTIVITY_TAB : ARTIFACTS_TAB),
        openArtifacts: () => store().openTab(scopeId, ARTIFACTS_TAB),
        openArtifact: (ownerId, name) => {
          store().selectArtifact(scopeId, artifactKey({ ownerId, name }))
          store().openTab(scopeId, ARTIFACTS_TAB)
        },
        close: () => store().close(),
      },
    }
  }, [scopeId, sessionId, cwd])
  return (
    <ChatPanelContext.Provider value={value}>
      <ActivitySlotContext.Provider value={activitySlot}>{children}</ActivitySlotContext.Provider>
    </ChatPanelContext.Provider>
  )
}

/** Panel controls, or null outside a ChatPanelProvider. */
export function useChatPanel(): ChatPanelApi | null {
  return useContext(ChatPanelContext)?.api ?? null
}

/** True while the panel is showing: open, inside a provider, with at least one tab. */
export function useChatPanelOpen(): boolean {
  const ctx = useContext(ChatPanelContext)
  const open = useChatPanelStore((s) => s.open)
  const hasFiles = useChatPanelStore((s) => !!ctx && selectPanelScope(ctx.scopeId)(s).items.length > 0)
  return !!ctx && open && (hasFiles || fixedTabs(ctx.sessionId).length > 0)
}

function basename(p: string): string {
  return p.split(/[\\/]/).filter(Boolean).pop() ?? p
}

function OpenFailed({ path }: { path: string }) {
  return (
    <div data-testid="chat-panel-open-failed" className="flex items-center gap-3 rounded-[10px] bg-elev px-3 py-2 text-[13px]">
      <span className="min-w-0 flex-1 truncate">{`Couldn’t open ${basename(path)}`}</span>
      <button
        type="button"
        data-testid="chat-panel-copy-path"
        onClick={() => { void copyText(path) }}
        className="shrink-0 rounded-md px-2 py-1 text-fg-dim hover:bg-hi hover:text-fg"
      >
        Copy path
      </button>
    </div>
  )
}

function ImageBody({ path, label }: { path: string; label: string }) {
  const [fit, setFit] = useState(true)
  const [failed, setFailed] = useState(false)
  if (failed) return <OpenFailed path={path} />
  return (
    <div className="flex flex-col gap-3">
      <div className="flex gap-1">
        {(['Fit', 'Actual size'] as const).map((m) => {
          const on = (m === 'Fit') === fit
          return (
            <button
              key={m}
              type="button"
              aria-pressed={on}
              data-testid={m === 'Fit' ? 'chat-panel-fit' : 'chat-panel-actual'}
              onClick={() => setFit(m === 'Fit')}
              className={`rounded-lg px-3 py-1 text-[12px] ${on ? 'bg-fg text-bg' : 'text-fg-dim hover:text-fg'}`}
            >
              {m}
            </button>
          )
        })}
      </div>
      <div className={fit ? '' : 'overflow-auto'}>
        <img
          data-testid="chat-panel-image"
          src={smfileUrl(path)}
          alt={label}
          onError={() => setFailed(true)}
          className={fit ? 'max-w-full h-auto' : 'max-w-none'}
        />
      </div>
    </div>
  )
}

function VideoBody({ path }: { path: string }) {
  const [failed, setFailed] = useState(false)
  if (failed) return <OpenFailed path={path} />
  return <video data-testid="chat-panel-video" controls src={smfileUrl(path)} onError={() => setFailed(true)} className="w-full" />
}

function DocBody({ path, linkRoot, fallbacks }: { path: string; linkRoot: string; fallbacks: string[] }) {
  const [text, setText] = useState<string | null | undefined>(undefined)
  const fallbackKey = fallbacks.join('\n')
  useEffect(() => {
    let live = true
    setText(undefined)
    readLinkifiedFileText(path, linkRoot, fallbackKey ? fallbackKey.split('\n') : [])
      .then((t) => { if (live) setText(t) })
      .catch(() => { if (live) setText(null) })
    return () => { live = false }
  }, [path, linkRoot, fallbackKey])
  if (text === undefined) return <div className="text-[13px] text-fg-dim">Loading…</div>
  if (!text) return <OpenFailed path={path} />
  return (
    <div
      data-testid="chat-panel-doc"
      className="chat-markdown text-[14px] leading-relaxed"
      dangerouslySetInnerHTML={{ __html: renderChatMarkdown(text) }}
    />
  )
}

interface ActivityProps {
  turns: readonly ChatTurn[]
  liveToolUses?: ToolUseTrace[]
  running?: boolean
  about?: ReactNode
}

function ActivityBody({ turns, about, liveToolUses, running }: ActivityProps) {
  const traces = useMemo(() => {
    if (running) return liveToolUses ?? NO_TRACES
    for (let i = turns.length - 1; i >= 0; i--) {
      const t = turns[i]
      if (t.role === 'assistant' && t.toolUses && t.toolUses.length > 0) return t.toolUses
    }
    return NO_TRACES
  }, [turns, running, liveToolUses])
  const rows = useMemo(() => toolRowsFromTraces(traces), [traces])
  const [pickedId, setPickedId] = useState<string | null>(null)
  const [full, setFull] = useState<string | null>(null)
  const picked = traces.find((t) => t.id === pickedId) ?? null
  const pickedRef = picked?.ref
  useEffect(() => {
    setFull(null)
    if (!pickedRef) return
    let live = true
    window.api.transcripts.readRef(pickedRef)
      .then((res) => { if (live && res.ok && res.text !== undefined) setFull(res.text) })
      .catch(() => {})
    return () => { live = false }
  }, [pickedRef])
  const output = full ?? picked?.result
  return (
    <div data-testid="chat-activity" className="flex flex-col gap-4">
      <p className="m-0 text-[13px] text-fg-dim">Every step of this turn. Pick one to see what it did.</p>
      {rows.length === 0 ? (
        <div data-testid="chat-activity-empty" className="text-[13px] text-fg-dim">No steps recorded for this turn yet.</div>
      ) : (
        <ToolTable rows={rows} showOutputs={false} onPick={setPickedId} />
      )}
      {picked && (
        <div data-testid="chat-activity-detail" className="flex flex-col gap-2 rounded-[10px] bg-elev p-3 text-[13px]">
          <div className="flex items-baseline gap-2">
            <span className="shrink-0 font-medium">{picked.label}</span>
            <span data-testid="chat-activity-detail-result" className="min-w-0 truncate text-fg-dim">{rows.find((r) => r.id === picked.id)?.result ?? ''}</span>
          </div>
          {output ? (
            <pre data-testid="chat-activity-output" className="m-0 whitespace-pre-wrap rounded-[6px] bg-hi p-2 font-mono text-[11.5px]">
              {output}
            </pre>
          ) : (
            <div data-testid="chat-activity-no-output" className="text-fg-dim">No output recorded for this step.</div>
          )}
        </div>
      )}
      {about && (
        <div data-testid="chat-activity-about" className="flex flex-col gap-2 border-t border-line pt-4">
          <div className="text-[12px] font-semibold uppercase tracking-wide text-fg-faint">About this session</div>
          {about}
        </div>
      )}
    </div>
  )
}

/**
 * The Activity tab's content, rendered by the session detail that owns the
 * data into the slot the panel offers. Nothing while that tab isn't showing.
 */
export function ChatPanelActivity(props: ActivityProps) {
  const slot = useContext(ActivitySlotContext)
  const panel = useChatPanel()
  if (!slot) return null
  // React bubbles portal events to the detail, not to the SidePanel around the
  // slot, so its Escape-to-close is repeated here.
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'Escape') return
    e.stopPropagation()
    panel?.close()
  }
  return createPortal(<div onKeyDown={onKeyDown}><ActivityBody {...props} /></div>, slot)
}

interface HostProps {
  linkRoot: string
  fallbacks?: string[]
  /** False while the workspace is out of sight: stops the artifact poll and pauses media. */
  live?: boolean
}

/** Renders the panel when open; nothing otherwise (or outside a provider). */
export function ChatPanelHost(props: HostProps) {
  const ctx = useContext(ChatPanelContext)
  const open = useChatPanelOpen()
  return ctx && open ? <OpenPanel {...props} ctx={ctx} /> : null
}

function OpenPanel({ ctx, linkRoot, fallbacks = [], live = true }: HostProps & { ctx: Ctx }) {
  const { scopeId, sessionId, cwd, api, setActivitySlot } = ctx
  const { items, activeId: pickedId, selectedArtifact } = useChatPanelStore(selectPanelScope(scopeId))
  const expanded = useChatPanelStore((s) => s.expanded)
  const narrow = useNarrowViewport()
  const bodyRef = useRef<HTMLDivElement>(null)
  // For a click that hides or removes its own button: focus would drop to the
  // page, and the arrow keys would then move the session list.
  const focusPanel = () => bodyRef.current?.closest<HTMLElement>('[data-testid="side-panel"]')?.focus({ preventScroll: true })
  const { openTab, closeItem, selectArtifact, setExpanded } = useChatPanelStore.getState()

  const fixed = fixedTabs(sessionId)
  const tabs: SidePanelTab[] = [...fixed, ...items.map((i) => ({ id: i.id, label: i.label, closable: true }))]
  // Nothing picked yet, or a tab this surface doesn't have: the first one.
  const activeId = (tabs.find((t) => t.id === pickedId) ?? tabs[0]).id
  const item = items.find((i) => i.id === activeId)
  const onArtifacts = activeId === ARTIFACTS_TAB
  // Below 1100px there is no room for list and file; `expanded` is kept for when the window widens.
  const sideBySide = expanded && !narrow
  return (
    <SidePanel
      tabs={tabs}
      activeId={activeId}
      onSelect={(id) => openTab(scopeId, id)}
      onCloseTab={(id) => { focusPanel(); closeItem(scopeId, id, fixed[fixed.length - 1]?.id ?? null) }}
      onClose={api.close}
      expanded={expanded}
      onExpandedChange={setExpanded}
      flushBody={onArtifacts}
    >
      <div ref={bodyRef} hidden />
      {/* Stays mounted behind the other tabs, so search and the open file survive. */}
      {fixed.some((t) => t.id === ARTIFACTS_TAB) && (
        <PanelMedia key={scopeId} scopeId={scopeId} visible={live && onArtifacts} className={onArtifacts ? 'h-full min-h-0' : 'hidden'}>
          <ArtifactExplorer
            cwd={cwd}
            sessionId={sessionId}
            selectedKey={selectedArtifact}
            onSelect={(key) => {
              if (!key || (!selectedArtifact && !sideBySide)) focusPanel()
              selectArtifact(scopeId, key)
            }}
            expanded={sideBySide}
            live={live && onArtifacts}
          />
        </PanelMedia>
      )}
      {activeId === ACTIVITY_TAB ? (
        <div ref={setActivitySlot} />
      ) : !item ? null : item.kind === 'image' ? (
        <ImageBody key={item.id} path={item.path} label={item.label} />
      ) : item.kind === 'video' ? (
        <PanelMedia key={`${scopeId}\n${item.id}`} scopeId={scopeId} visible={live}>
          <VideoBody path={item.path} />
        </PanelMedia>
      ) : (
        <DocBody key={item.id} path={item.path} linkRoot={linkRoot} fallbacks={fallbacks} />
      )}
    </SidePanel>
  )
}

/** The closed panel: a slim strip on the right edge with the session's artifact count. */
function ArtifactStrip({ ctx, panelOpen }: { ctx: Ctx; panelOpen: boolean }) {
  const { cwd, sessionId, api } = ctx
  const webRemote = isWebRemote()
  // Subscribed while the panel is open too, so the list is already there on open.
  const { artifacts, loaded, refresh } = useArtifacts(webRemote ? null : cwd, { live: false })
  const lastEventId = usePromptSessions((s) => (sessionId ? s.events[sessionId]?.at(-1)?.id : undefined))
  const seenEventId = useRef(lastEventId)
  useEffect(() => {
    if (seenEventId.current === lastEventId) return
    seenEventId.current = lastEventId
    refresh()
  }, [lastEventId, refresh])
  const count = useMemo(
    () => (loaded && sessionId ? artifacts.filter((a) => a.ownerId === sessionId).length : 0),
    [artifacts, loaded, sessionId],
  )
  if (webRemote || panelOpen) return null
  return (
    <button
      type="button"
      data-testid="artifact-strip"
      aria-label={count > 0 ? `Open artifacts (${count} in this session)` : 'Open artifacts'}
      title="Open artifacts"
      onClick={api.openArtifacts}
      className="flex w-7 shrink-0 flex-col items-center gap-1.5 border-l border-line bg-hi pt-3 text-fg-dim hover:text-fg"
    >
      <AlmanacIcon name="file" size={16} />
      {count > 0 && <span data-testid="artifact-strip-count" className="font-mono text-[10px] leading-none">{count}</span>}
    </button>
  )
}

/**
 * The session, and the panel (or its strip) at its right edge, full height.
 * Expanded, or below 1100px, the open panel covers the session; the session is
 * only hidden, never unmounted, so its draft and terminal survive.
 */
export function ChatPanelFrame({ list, panel, children }: {
  /** A column left of the session; it goes away while the panel is expanded. */
  list?: ReactNode
  /** The ChatPanelHost. */
  panel: ReactNode
  children: ReactNode
}) {
  const ctx = useContext(ChatPanelContext)
  const open = useChatPanelOpen()
  const expanded = useChatPanelStore((s) => s.expanded)
  const narrow = useNarrowViewport()
  return (
    <>
      {list && <div className={open && expanded && !narrow ? 'hidden' : 'contents'}>{list}</div>}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {open && narrow && (
          <button
            type="button"
            onClick={ctx?.api.close}
            data-testid="chat-panel-back"
            className="shrink-0 border-b border-line px-4 py-2 text-left text-[13px] text-fg-dim hover:text-fg"
          >
            ← Back to session
          </button>
        )}
        {/* SidePanel caps its width from this row's, so it must be a direct child. */}
        <div className="flex min-h-0 min-w-0 flex-1">
          <div className={open && (expanded || narrow) ? 'hidden' : 'flex min-h-0 min-w-0 flex-1'}>{children}</div>
          {panel}
          {ctx && <ArtifactStrip ctx={ctx} panelOpen={open} />}
        </div>
      </div>
    </>
  )
}
