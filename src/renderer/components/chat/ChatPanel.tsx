/**
 * Chat side panel: a context for opening media/docs/Activity beside the Epic
 * Discussion, and the host that renders them inside the reusable SidePanel.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { SidePanel, type SidePanelTab } from '../ui/SidePanel'
import { ToolTable, toolRowsFromTraces } from './ToolTable'
import { smfileUrl } from '../../state/editor'
import { readLinkifiedFileText } from '../../lib/handleChatLinkClick'
import { renderChatMarkdown } from '../../lib/renderChatMarkdown'
import { copyText } from '../../lib/clipboard'
import type { ChatTurn, ToolUseTrace } from '../../state/chat'

const NO_TRACES: ToolUseTrace[] = []

export interface ChatPanelItem {
  id: string
  label: string
  kind: 'image' | 'video' | 'doc'
  path: string
}

export interface ChatPanelApi {
  openItem: (item: ChatPanelItem) => void
  openActivity: () => void
  close: () => void
}

interface ChatPanelState {
  open: boolean
  items: ChatPanelItem[]
  activeId: string
}

const ACTIVITY_ID = 'activity'

interface Ctx {
  api: ChatPanelApi
  state: ChatPanelState
  setActive: (id: string) => void
}

const ChatPanelContext = createContext<Ctx | null>(null)

export function ChatPanelProvider({ children }: { children?: ReactNode }) {
  const [state, setState] = useState<ChatPanelState>({ open: false, items: [], activeId: ACTIVITY_ID })
  const openItem = useCallback((item: ChatPanelItem) => {
    setState((s) => ({
      open: true,
      items: s.items.some((i) => i.id === item.id) ? s.items : [...s.items, item],
      activeId: item.id,
    }))
  }, [])
  const openActivity = useCallback(() => setState((s) => ({ ...s, open: true, activeId: ACTIVITY_ID })), [])
  const close = useCallback(() => setState({ open: false, items: [], activeId: ACTIVITY_ID }), [])
  const setActive = useCallback((id: string) => setState((s) => ({ ...s, activeId: id })), [])
  const value = useMemo<Ctx>(
    () => ({ api: { openItem, openActivity, close }, state, setActive }),
    [openItem, openActivity, close, state, setActive],
  )
  return <ChatPanelContext.Provider value={value}>{children}</ChatPanelContext.Provider>
}

/** Panel controls, or null outside a ChatPanelProvider. */
export function useChatPanel(): ChatPanelApi | null {
  return useContext(ChatPanelContext)?.api ?? null
}

/** True while the panel is open (false outside a provider). */
export function useChatPanelOpen(): boolean {
  return useContext(ChatPanelContext)?.state.open ?? false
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

/** Renders the panel when open; nothing otherwise (or outside a provider). */
export function ChatPanelHost({
  turns,
  about,
  linkRoot,
  fallbacks = [],
  liveToolUses,
  running,
}: {
  turns: readonly ChatTurn[]
  liveToolUses?: ToolUseTrace[]
  running?: boolean
  about?: ReactNode
  linkRoot: string
  fallbacks?: string[]
}) {
  const ctx = useContext(ChatPanelContext)
  if (!ctx || !ctx.state.open) return null
  const { state, api, setActive } = ctx
  const tabs: SidePanelTab[] = [...state.items.map((i) => ({ id: i.id, label: i.label })), { id: ACTIVITY_ID, label: 'Activity' }]
  const item = state.items.find((i) => i.id === state.activeId)
  return (
    <SidePanel tabs={tabs} activeId={state.activeId} onSelect={setActive} onClose={api.close}>
      {!item ? (
        <ActivityBody turns={turns} about={about} liveToolUses={liveToolUses} running={running} />
      ) : item.kind === 'image' ? (
        <ImageBody key={item.id} path={item.path} label={item.label} />
      ) : item.kind === 'video' ? (
        <VideoBody key={item.id} path={item.path} />
      ) : (
        <DocBody key={item.id} path={item.path} linkRoot={linkRoot} fallbacks={fallbacks} />
      )}
    </SidePanel>
  )
}
