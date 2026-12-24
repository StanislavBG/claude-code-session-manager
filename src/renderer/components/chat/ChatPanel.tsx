/**
 * Chat side panel: a context for opening media/docs/Activity/Artifacts beside
 * the Epic Discussion, and the host that renders them inside the reusable
 * SidePanel. Panel state lives in state/chatPanel.ts, keyed by scope; the
 * context carries only the scope and its controls, so consumers don't
 * re-render when tabs change.
 */
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { ArtifactExplorer } from '../artifacts/ArtifactExplorer'
import { artifactKey } from '../artifacts/ArtifactList'
import { SidePanel, type SidePanelTab } from '../ui/SidePanel'
import { ToolTable, toolRowsFromTraces } from './ToolTable'
import { ACTIVITY_TAB, ARTIFACTS_TAB, selectPanelScope, useChatPanelStore, type ChatPanelItem } from '../../state/chatPanel'
import { smfileUrl } from '../../state/editor'
import { isWebRemote } from '../../state/epicTerminal'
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
}

const ChatPanelContext = createContext<Ctx | null>(null)

/** The tabs that are always there, in order; the first is a new scope's default. */
function fixedTabs(sessionId: string | null): SidePanelTab[] {
  const tabs: SidePanelTab[] = []
  if (!isWebRemote()) tabs.push({ id: ARTIFACTS_TAB, label: 'Artifacts' })
  if (sessionId) tabs.push({ id: ACTIVITY_TAB, label: 'Activity' })
  return tabs
}

export function ChatPanelProvider({ scopeId, sessionId, cwd, children }: PanelScope & { children?: ReactNode }) {
  const value = useMemo<Ctx>(() => {
    const store = useChatPanelStore.getState
    return {
      scopeId,
      sessionId,
      cwd,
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
  return <ChatPanelContext.Provider value={value}>{children}</ChatPanelContext.Provider>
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

function ActivityBody({ turns, about, liveToolUses, running }: { turns: readonly ChatTurn[]; about?: ReactNode; liveToolUses?: ToolUseTrace[]; running?: boolean }) {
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
            <span className="font-medium">{picked.label}</span>
            <span className="text-fg-dim">{rows.find((r) => r.id === picked.id)?.result ?? ''}</span>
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

interface HostProps {
  turns: readonly ChatTurn[]
  liveToolUses?: ToolUseTrace[]
  running?: boolean
  about?: ReactNode
  linkRoot: string
  fallbacks?: string[]
}

/** Renders the panel when open; nothing otherwise (or outside a provider). */
export function ChatPanelHost(props: HostProps) {
  const ctx = useContext(ChatPanelContext)
  const open = useChatPanelOpen()
  return ctx && open ? <OpenPanel {...props} ctx={ctx} /> : null
}

function OpenPanel({ ctx, turns, about, linkRoot, fallbacks = [], liveToolUses, running }: HostProps & { ctx: Ctx }) {
  const { scopeId, sessionId, cwd, api } = ctx
  const { items, activeId: pickedId, selectedArtifact } = useChatPanelStore(selectPanelScope(scopeId))
  const expanded = useChatPanelStore((s) => s.expanded)
  const { openTab, closeItem, selectArtifact, setExpanded } = useChatPanelStore.getState()

  const fixed = fixedTabs(sessionId)
  const tabs: SidePanelTab[] = [...fixed, ...items.map((i) => ({ id: i.id, label: i.label, closable: true }))]
  // Nothing picked yet, or a tab this surface doesn't have: the first one.
  const activeId = (tabs.find((t) => t.id === pickedId) ?? tabs[0]).id
  const item = items.find((i) => i.id === activeId)
  const onArtifacts = activeId === ARTIFACTS_TAB
  return (
    <SidePanel
      tabs={tabs}
      activeId={activeId}
      onSelect={(id) => openTab(scopeId, id)}
      onCloseTab={(id) => closeItem(scopeId, id, fixed[fixed.length - 1]?.id ?? null)}
      onClose={api.close}
      expanded={expanded}
      onExpandedChange={setExpanded}
      flushBody={onArtifacts}
    >
      {/* Stays mounted behind the other tabs, so search and the open file survive. */}
      {fixed.some((t) => t.id === ARTIFACTS_TAB) && (
        <div className={onArtifacts ? 'h-full min-h-0' : 'hidden'}>
          <ArtifactExplorer
            key={scopeId}
            cwd={cwd}
            sessionId={sessionId}
            selectedKey={selectedArtifact}
            onSelect={(key) => selectArtifact(scopeId, key)}
            expanded={expanded}
            live={onArtifacts}
          />
        </div>
      )}
      {activeId === ACTIVITY_TAB ? (
        <ActivityBody key={scopeId} turns={turns} about={about} liveToolUses={liveToolUses} running={running} />
      ) : !item ? null : item.kind === 'image' ? (
        <ImageBody key={item.id} path={item.path} label={item.label} />
      ) : item.kind === 'video' ? (
        <VideoBody key={item.id} path={item.path} />
      ) : (
        <DocBody key={item.id} path={item.path} linkRoot={linkRoot} fallbacks={fallbacks} />
      )}
    </SidePanel>
  )
}
