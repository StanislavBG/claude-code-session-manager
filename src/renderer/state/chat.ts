import { create } from 'zustand'
import type { TranscriptEvent, TranscriptEventRef } from '../../preload/api'
import { toast } from './toast'
import { transcriptExists } from '../lib/transcriptExists'
import { classifyPromptTicket } from '../lib/promptClassifier'
import { isDiscussionTag, type TicketTag } from '../lib/ticketDisplay'
import { useSessions } from './sessions'
import { usePromptSessions } from './promptSessions'
import { useEpicTerminal } from './epicTerminal'
import { summarizeSignal, type ChatSignal } from '../lib/chatSignals'
import { extractAttribution, type Attribution } from '../lib/chatAttribution'
import { splitInjectedPreamble } from '../lib/promptPreamble'
import { normalizeQuestions, parseStopSignalQuestions, splitStopSignal } from '../lib/stopSignal'
import { autoApproveInbound } from '../lib/inboundAutoApprove'
import { breadcrumb } from '../lib/hangBreadcrumbs'

/**
 * Per-tab chat state for the terminal chat experience (PRD 319). Each tab that
 * is `dormant` (no live PTY — see sessions.ts) drives a headless `claude -p`
 * loop through the main-process chat engine (chatRunner.cjs, PRD 318) over the
 * `window.api.chat.*` IPC surface.
 *
 * Island store: it owns ONLY chat turns + run state, keyed by tabId. It does
 * not cross-subscribe to other stores (sessions/live). The durable transcript
 * already lives in the session JSONL via --session-id; this store is ephemeral.
 *
 * Flow per command:
 *   send() → window.api.chat.run(...) → engine spawns claude -p →
 *   chat:run:started → chat:run:output* → (chat:run:complete | needs-input | error)
 * First command for a tab creates the session (resume:false → --session-id);
 * later commands resume it (resume:true → --resume) so context carries forward.
 */

/** 'event' (PRD chat-feed-from-jsonl) = a JSONL transcript event of a kind
 *  with no dedicated turn role yet (mode, queue-operation, attachment,
 *  tool_use, usage, …) — reachable in the store for the downstream typed-
 *  renderer PRD; the Discussion timeline does not render it yet. */
export type ChatTurnRole = 'user' | 'assistant' | 'question' | 'error' | 'notice' | 'event'

export interface ToolUseTrace {
  id: string
  kind: 'skill' | 'mcp' | 'tool'
  label: string
  /** Populated only for Edit/Write tool_use events; undefined for every other kind. */
  diff?: { filePath: string; oldText?: string; newText?: string }
  /** The tool_use input's command/description/pattern/file_path, whichever applies —
   *  empty string when the tool took none of those. Drives toolChipLabel(). */
  detail?: string
  /** JSONL ref of the matching tool_result line — set when the result lands. */
  ref?: TranscriptEventRef
  /** Bounded preview of the tool_result body (max TOOL_RESULT_PREVIEW_MAX chars). */
  result?: string
  /** Epoch ms when the trace was created (tool-use broadcast). */
  startedAt?: number
}

/** Max chars kept in ToolUseTrace.result — the full body stays on disk via `ref`. */
export const TOOL_RESULT_PREVIEW_MAX = 2000

/** tool_use_id(s) + body text of a tool_result JSONL line's raw projection. */
function toolResultParts(raw: Record<string, unknown>): { ids: string[]; body: string } {
  const ids: string[] = []
  let body = ''
  const msg = raw.message as { content?: unknown } | undefined
  if (msg && Array.isArray(msg.content)) {
    for (const block of msg.content) {
      if (!block || typeof block !== 'object') continue
      const b = block as Record<string, unknown>
      if (b.type !== 'tool_result') continue
      if (typeof b.tool_use_id === 'string') ids.push(b.tool_use_id)
      if (typeof b.content === 'string') body = body ? body + '\n' + b.content : b.content
      else if (Array.isArray(b.content)) {
        for (const inner of b.content) {
          const t = (inner as { text?: unknown } | null)?.text
          if (typeof t === 'string') body = body ? body + '\n' + t : t
        }
      }
    }
  }
  if (!body) {
    const tur = raw.toolUseResult
    if (typeof tur === 'string') body = tur
    else if (tur && typeof tur === 'object') {
      const o = tur as Record<string, unknown>
      const v = [o.stdout, o.stderr, o.content].find((x) => typeof x === 'string' && x)
      body = typeof v === 'string' ? v : ''
    }
  }
  return { ids, body }
}

/**
 * Fill ref/result on the run's matching live trace: by tool_use id when the
 * line carries one, else the oldest trace without a result. Returns the same
 * array when nothing matches (no store churn).
 */
export function attachToolResult(
  traces: ToolUseTrace[],
  raw: Record<string, unknown>,
  ref: TranscriptEventRef | null | undefined,
): ToolUseTrace[] {
  const { ids, body } = toolResultParts(raw)
  const idx = ids.length
    ? traces.findIndex((t) => ids.includes(t.id))
    : traces.findIndex((t) => t.result === undefined)
  if (idx === -1) return traces
  const next = traces.slice()
  next[idx] = {
    ...next[idx],
    result: body.length > TOOL_RESULT_PREVIEW_MAX ? body.slice(0, TOOL_RESULT_PREVIEW_MAX) : body,
    ...(ref ? { ref } : {}),
  }
  return next
}

/** Renderer mirror of main's classifyToolUse + describeToolUseInput
 *  (src/main/lib/toolUseClassify.cjs — CJS can't be imported here); pinned by
 *  __tests__/toolTraceParity.test.ts. Exported for that test. */
export function traceFromToolUseBlock(b: Record<string, unknown>, startedAt: number | undefined): ToolUseTrace | null {
  if (typeof b.id !== 'string' || typeof b.name !== 'string') return null
  const name = b.name
  const input = b.input && typeof b.input === 'object' ? (b.input as Record<string, unknown>) : undefined
  const s = (v: unknown) => (typeof v === 'string' ? v : undefined)
  const cap = (v: unknown) => {
    const t = s(v)
    return t !== undefined && t.length > 4096 ? `${t.slice(0, 4096)}…` : t
  }
  let kind: ToolUseTrace['kind'] = 'tool'
  let label = name
  let diff: ToolUseTrace['diff']
  if (name === 'Skill') {
    kind = 'skill'
    label = s(input?.skill) ?? 'skill'
  } else if (name.startsWith('mcp__')) {
    kind = 'mcp'
    label = name.replace(/^mcp__/, '')
  } else if (input && typeof input.file_path === 'string') {
    if (name === 'Edit') diff = { filePath: input.file_path, oldText: cap(input.old_string), newText: cap(input.new_string) }
    else if (name === 'Write') diff = { filePath: input.file_path, newText: cap(input.content) }
  }
  const detail = s(input?.command) ?? s(input?.description) ?? s(input?.pattern) ?? s(input?.file_path) ?? ''
  return { id: b.id, kind, label, ...(diff ? { diff } : {}), detail, ...(startedAt !== undefined ? { startedAt } : {}) }
}

/** Index of the current exchange's assistant turn — the owner of a replayed
 *  tool line. Stops at the first user turn walking back, so a trace never
 *  attaches to a previous exchange; -1 = no owner yet (use liveToolUses). */
function ownerTurnIndex(turns: ChatTurn[]): number {
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i].role === 'user') return -1
    if (turns[i].role === 'assistant') return i
  }
  return -1
}

/** Union two trace lists by id (first wins; a missing startedAt is filled). */
function unionTraces(a: ToolUseTrace[] | undefined, b: ToolUseTrace[]): ToolUseTrace[] {
  if (!a?.length) return b
  if (!b.length) return a
  const out = a.slice()
  for (const t of b) {
    const i = out.findIndex((x) => x.id === t.id)
    if (i === -1) out.push(t)
    else if (out[i].startedAt === undefined && t.startedAt !== undefined) out[i] = { ...out[i], startedAt: t.startedAt }
  }
  return out
}

export interface ChatTurn {
  id: string
  role: ChatTurnRole
  /** Rendered text. For a question turn, the joined prompt; questions[] holds the items. */
  text: string
  questions?: string[]
  at: number
  /** Tools/skills/MCP calls that fired while producing this turn (assistant turns only). */
  toolUses?: ToolUseTrace[]
  /** Short sage-colored outcome label for a finished agent turn (e.g. "PRD ready for
   *  review") — mirrors epics-mock.jsx's Turn `outcome` field. Set only on the assistant
   *  turn pushed by chatRunner's own 'complete' event (see onComplete below) — the one
   *  signal chat.ts has that a run finished without error. Never set on an intermediate
   *  turn (e.g. the answerBody half of a needs-input round) or an errored run, since
   *  neither is a real "landed" signal. */
  outcome?: string
  /** JSONL TranscriptEvent kind for a transcript-feed-derived turn (set for
   *  every ingested event, including 'user'/'assistant' text turns). Absent
   *  on turns pushed by chatRunner's own IPC events. */
  kind?: string
  /** Byte range of the source JSONL line on disk (transcript-feed turns only)
   *  — the full untruncated line stays recoverable without holding it here. */
  ref?: TranscriptEventRef | null
  /** Bounded structured summary for a role:'event' turn (lib/chatSignals.ts),
   *  computed at ingest while the full payload is in hand. The typed event
   *  renderers (ChatTranscriptTurn.tsx) read this instead of re-parsing the
   *  280-char previewText; expanding a card re-reads the full line via `ref`. */
  signal?: ChatSignal
  /** Attribution fields lifted from the transcript-feed event's `raw`
   *  projection (see chatAttribution.ts) — undefined when the turn has none
   *  (chatRunner-pushed turns carry no `raw` at all). The header's chip row
   *  reads this instead of re-deriving it from a full payload the store
   *  never keeps. */
  attribution?: Attribution
  /** Who sent this prompt. Set only on the optimistic user turn dispatchSend
   *  pushes (fresh and dequeued sends alike) and kept through the in-place
   *  JSONL upgrade; absent on feed-only turns. */
  origin?: ChatPromptOrigin
}

/**
 * A user prompt submitted while a tab's turn is already running. Queued
 * client-side (chat.ts) and dispatched one at a time through the same
 * chatRunner FIFO lane a fresh manual send uses — never a second queue.
 */
export type ChatPromptOrigin = 'human' | 'external' | 'inbound-proposal' | 'question-reply'

/** Structured Needs-you reply forwarded to chat:run alongside origin 'question-reply'. */
export type ChatQuestionReply = NonNullable<Parameters<Window['api']['chat']['run']>[0]['questionReply']>

export interface PromptTicket {
  id: string
  tabId: string
  sessionId: string
  cwd: string
  text: string
  status: 'queued' | 'running' | 'dispatched-to-prd' | 'done' | 'failed' | 'needs-input'
  createdAt: number
  startedAt?: number
  completedAt?: number
  prdSlugs?: string[]
  /** For a 'needs-input' ticket: the id of the question ChatTurn it corresponds to, so the panel can scroll/highlight it. */
  questionTurnId?: string
  /** User-selected composer tag (PRD 774) — deterministic, never LLM-classified.
   *  Threaded into the PRD's frontmatter when this ticket dispatches to /develop. */
  tag?: TicketTag
  /**
   * Set when the user explicitly chose "Continue: <open item>" in the
   * composer's chain picker (PRD 775) instead of "New item". Holds the id of
   * the ROOT ticket whose chain this prompt continues — distinct from this
   * ticket's own `id`. When this ticket is later classified 'develop' and
   * dispatched, the PRD payload's sourcePromptId is `chainRootId` (not
   * `id`), and the resulting PRD slug is appended to the ROOT ticket's
   * prdSlugs, not this ticket's. Never set for a "New item" choice.
   */
  chainRootId?: string
  /**
   * Set once this ticket (or, for a continuation, its chain root) has minted
   * a real PromptSession (promptSessions.ts) and dispatched to a PRD — the
   * PromptSession's own `id`, passed to chat:create-prd as `sourcePromptId`
   * so a later deep link (PRD 807) has something real to resolve to. Unset
   * until dispatchToPrd() actually runs (classification/queueing may still
   * fail before that point).
   */
  promptSessionId?: string
  /**
   * Set when this ticket originated from an external source (Web Remote,
   * admin HTTP route, MCP tool, or the scheduler's own completion
   * notifications — see chatRunner.cjs's enqueueExternalPrompt) rather than
   * a human typing into the composer. External tickets MUST skip
   * classifyPromptTicket entirely in dequeueNext() and are always dispatched
   * inline — they were never a feature request, so they must never reach
   * dispatchToPrd()/chat:create-prd. Tickets with origin 'question-reply'
   * (an answer to the agent's Needs-you question) skip the classifier the
   * same way, alongside external ones: the answer must always reach the agent.
   */
  external?: boolean
  /** Resolved prompt origin forwarded to chat:run (explicit ?? external ? 'external' : 'human'). */
  origin?: ChatPromptOrigin
  /** Structured Needs-you reply (origin 'question-reply'); forwarded to chat:run on dequeue. */
  questionReply?: ChatQuestionReply
}

/** Minimal job-status shape a chain-resolution check needs — kept structural
 *  (not importing ScheduleJob from preload/api) so chat.ts stays free of a
 *  cross-store dependency; callers pass scheduleState's jobs array directly. */
export interface ChainJobStatus {
  slug: string
  status: string
}

/**
 * A dispatched-to-prd ticket's chain counts as resolved once every slug in
 * its prdSlugs has scheduler job status 'completed' — read from the
 * scheduler's own job list (scheduleState.ts), never a second polling
 * mechanism. A chain with no PRD slugs yet is not resolved (nothing to
 * offer as "done" — and it wouldn't be a chain to continue either).
 */
export function isChainResolved(ticket: PromptTicket, jobs: ChainJobStatus[]): boolean {
  const slugs = ticket.prdSlugs ?? []
  if (slugs.length === 0) return false
  return slugs.every((slug) => jobs.find((j) => j.slug === slug)?.status === 'completed')
}

export interface TabChat {
  turns: ChatTurn[]
  /** A run is in flight OR waiting in the queue — input is disabled. */
  running: boolean
  /** 1-based queue position while waiting behind a busy lane; 0 when active/idle. */
  queuedPosition: number
  /** The session has been created at least once → subsequent sends resume it. */
  started: boolean
  /** Live streamed assistant text for the in-flight run (replaced by finalMessage on complete). */
  stream: string
  /** Tool/skill/MCP calls accumulated for the in-flight run (mirrors `stream`). */
  liveToolUses: ToolUseTrace[]
  /** Kind of the latest event this turn (text delta vs tool_use); null between turns. */
  lastEventKind?: 'text' | 'tool' | null
  /** Prompts submitted while `running` was true, FIFO — dispatched one at a time on completion. */
  queue: PromptTicket[]
  /**
   * The ticket currently dequeued and in flight — 'queued' while its
   * classification round-trip is pending, 'running' once dispatched inline.
   * null/undefined when idle, or when the active run is a fresh manual
   * send() that never went through the queue (no ticket to represent it).
   * Finalization (pushTurn/applyError) assumes chatRunner's per-tab
   * concurrency-1 lane: no event for a later ticket can arrive before this
   * one's terminal event, so tabId alone is enough to identify which ticket
   * a completion/error belongs to.
   */
  activeTicket?: PromptTicket | null
  /**
   * Terminal-status tickets (done/failed/dispatched-to-prd), oldest first,
   * capped at TICKET_HISTORY_CAP — keeps a ticket visible through its full
   * lifecycle for the chat queue panel (PRD 750) instead of vanishing the
   * moment it's dispatched or completes.
   */
  ticketHistory?: PromptTicket[]
  /**
   * A voice transcript recognized while this tab is dormant (no PTY to
   * pty.write into) — set by voice.ts's onFinal, read (and cleared) by
   * voice.ts's armSubmit at auto-submit time, which sends it directly
   * through send() below rather than via any composer UI.
   */
  pendingVoiceText?: string
}

export type ChatSendResult =
  | { disposition: 'sent' }
  | { disposition: 'queued' }
  | { disposition: 'refused'; reason: 'terminal-attached' | 'empty-prompt' }

type ChatExternalSendOutcome =
  | ChatSendResult
  | { disposition: 'refused'; reason: 'completed' | 'unknown-target' }

interface ChatState {
  chats: Record<string, TabChat>
  /** Tabs for which history hydration has been attempted (exactly once per tab). */
  hydratedTabs: Record<string, true>
  /** Read (or lazily create) the chat slice for a tab. */
  get: (tabId: string) => TabChat
  /** Submit a user command for a tab. sessionId is the tab's sessionId. */
  send: (args: {
    tabId: string
    sessionId: string
    cwd: string
    prompt: string
    tag?: TicketTag
    /** Set when the composer's chain picker (PRD 775) chose "Continue: <open item>". */
    chainRootId?: string
    /** Set when this prompt originates from onExternalSend, not a human composer submit. */
    external?: boolean
    /** Explicit origin; defaults to 'external' when `external` is set, else 'human'. */
    origin?: ChatPromptOrigin
    /** Structured Needs-you reply; send with origin 'question-reply'. */
    questionReply?: ChatQuestionReply
  }) => ChatSendResult
  /** Reset a tab's chat thread: clears turns and run state (paired with sessions.newSession). */
  resetThread: (tabId: string) => void
  /** Remove one still-queued ticket (never delivered); main forgets its queued mark. */
  removeQueued: (tabId: string, ticketId: string) => void
  /**
   * Push an ephemeral, in-session-only notice turn (e.g. a slash-nav shortcut
   * acknowledgment). Does NOT touch running/stream/liveToolUses and is never
   * persisted via recordExchange — mirrors the IPC-driven applyNotice below.
   */
  pushNotice: (tabId: string, message: string) => void
  /** Set by voice.ts's onFinal for a dormant tab's recognized transcript. */
  setPendingVoiceText: (tabId: string, text: string) => void
  /** Consumed by voice.ts's armSubmit at auto-submit time. */
  clearPendingVoiceText: (tabId: string) => void
  /**
   * One-shot: load prior exchanges from the durable store and prepend them as
   * history turns. No-ops if already called for this tabId, if there are no
   * prior exchanges, or if the exchanges API is unavailable.
   */
  hydrate: (args: { tabId: string; cwd: string; sessionId: string }) => Promise<void>
  /** Drops a tab's chat slice entirely — called when a SessionTab closes. Never
   *  called for Epic ids (Epics live in this same store but are never removed
   *  via sessions.ts; their chat history persists for the Epic's own lifetime). */
  dropTab: (tabId: string) => void
  /** Drops an Epic's chat slice + de-dupe/feed bookkeeping (Epic deleted, or LRU eviction). */
  dropEpicChat: (epicId: string) => void
  /** Marks an Epic's chat as most recently viewed (LRU order). */
  touchEpicChat: (epicId: string) => void
  /** Evicts least-recently-viewed idle chats beyond `max`. Never the visible
   *  (attached / `keep`) Epic nor one with an in-flight run. */
  evictIdleChats: (max?: number, keep?: string) => void
}

/** Max Epic chats kept in memory; idle ones beyond this rehydrate on reopen. */
const MAX_RESIDENT_EPIC_CHATS = 8
/** Epic ids in view order, oldest first. Module-level bookkeeping (not state). */
let viewOrder: string[] = []

const EMPTY: TabChat = {
  turns: [],
  running: false,
  queuedPosition: 0,
  started: false,
  stream: '',
  liveToolUses: [], lastEventKind: null,
  queue: [],
  activeTicket: null,
  ticketHistory: [],
}

// Bounds ticketHistory's growth for a long-lived tab — the panel only ever
// needs the recent tail, not an unbounded audit log.
const TICKET_HISTORY_CAP = 20

function appendTicketHistory(history: PromptTicket[], ticket: PromptTicket): PromptTicket[] {
  const next = [...history, ticket]
  return next.length > TICKET_HISTORY_CAP ? next.slice(next.length - TICKET_HISTORY_CAP) : next
}

let seq = 0
function turnId(): string {
  seq += 1
  return `t${Date.now().toString(36)}-${seq}`
}

// The only outcome label chat.ts currently has real backing signal for: a run
// that reached chatRunner's 'complete' event (as opposed to 'error' or
// 'needs-input') finished without failing. Deliberately not "tests passed" or
// similar — no such signal exists here, only "the run completed cleanly".
const OUTCOME_LANDED = 'Landed'

const PRD_TITLE_MAX_LEN = 60

/** First ~60 chars of a ticket's text, trimmed at a word boundary — a mechanical
 *  title for the draft PRD, not real authoring (see dequeueNext's 'develop' branch). */
function deriveTitleFromTicketText(text: string): string {
  const trimmed = text.trim()
  if (trimmed.length <= PRD_TITLE_MAX_LEN) return trimmed
  const cut = trimmed.slice(0, PRD_TITLE_MAX_LEN)
  const lastSpace = cut.lastIndexOf(' ')
  return (lastSpace > 0 ? cut.slice(0, lastSpace) : cut).trim()
}

export const useChat = create<ChatState>((set, get) => ({
  chats: {},
  hydratedTabs: {},
  get: (tabId) => get().chats[tabId] ?? EMPTY,
  hydrate: async ({ tabId, cwd, sessionId }) => {
    // Idempotent: one-shot per tab regardless of outcome.
    if (get().hydratedTabs[tabId]) return
    set({ hydratedTabs: { ...get().hydratedTabs, [tabId]: true } })

    if (typeof window === 'undefined' || !window.api?.exchanges) return

    try {
      breadcrumb('chat.hydrate.start')
      const exchanges = await window.api.exchanges.list({ cwd, sessionId })
      breadcrumb('chat.hydrate.done', { exchanges: exchanges.length })
      if (!exchanges.length) return

      // API returns newest-first; reverse to chronological for display.
      const historyTurns: ChatTurn[] = []
      for (const ex of [...exchanges].reverse()) {
        const at = new Date(ex.ts).getTime()
        historyTurns.push({ id: turnId(), role: 'user', text: ex.prompt, at })
        historyTurns.push({ id: turnId(), role: 'assistant', text: ex.result, at })
      }

      const cur = get().chats[tabId] ?? EMPTY
      set({
        chats: {
          ...get().chats,
          [tabId]: {
            ...cur,
            // Prepend history before any live turns already in the store.
            turns: [...historyTurns, ...cur.turns],
            started: true,
          },
        },
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      window.api?.logs?.write('chat', 'warn', `exchange hydration failed for tab ${tabId}: ${msg}`)
    }
  },
  send: ({ tabId, sessionId, cwd, prompt, tag, chainRootId, external, origin, questionReply }) => {
    const resolvedOrigin: ChatPromptOrigin = origin ?? (external ? 'external' : 'human')
    const trimmed = prompt.trim()
    if (!trimmed) return { disposition: 'refused', reason: 'empty-prompt' }
    // PRD 831: Chat and Terminal are two mutually-exclusive views over the
    // same claude session for an Epic — a live Terminal-mode PTY (keyed by
    // the same sessionId) must never race a headless chatRunner resume.
    if (useEpicTerminal.getState().isAttached(tabId)) {
      toast.error('Terminal mode is active for this Epic — switch back to Chat to send a message.')
      return { disposition: 'refused', reason: 'terminal-attached' }
    }
    const cur = get().chats[tabId] ?? EMPTY
    if (cur.running) {
      // A turn is already in flight (or queued behind one) — queue this
      // prompt instead of dropping it. dequeueNext() dispatches it, in FIFO
      // order, once the current turn completes.
      const ticket: PromptTicket = {
        id: crypto.randomUUID(),
        tabId,
        sessionId,
        cwd,
        text: trimmed,
        status: 'queued',
        createdAt: Date.now(),
        tag,
        chainRootId,
        external,
        origin: resolvedOrigin,
        ...(questionReply ? { questionReply } : {}),
      }
      set({
        chats: {
          ...get().chats,
          [tabId]: { ...cur, queue: [...cur.queue, ticket] },
        },
      })
      // Record a HUMAN prompt in the ledger now, not at delivery, so a quote
      // of it verifies while it waits. External/question-reply never recorded.
      if (resolvedOrigin === 'human') {
        void Promise.resolve(window.api?.chat?.noteQueuedHumanPrompt?.({ sessionId, prompt: trimmed })).catch(() => {})
      }
      return { disposition: 'queued' }
    }
    // A fresh send resumes the tab's session regardless of any outstanding
    // needs-input ticket (chatRunner always resumes by sessionId) — so this
    // reply IS the answer. Clear the stale needs-input marker before
    // dispatching so the queue panel/composer stop treating the tab as
    // stalled once the reply is in flight.
    clearNeedsInput(tabId)
    dispatchSend({ tabId, sessionId, cwd, text: trimmed, tag, chainRootId, origin: resolvedOrigin, questionReply })
    return { disposition: 'sent' }
  },
  removeQueued: (tabId, ticketId) => {
    const cur = get().chats[tabId]
    const gone = cur?.queue.filter((t) => t.id === ticketId) ?? []
    if (gone.length === 0) return
    patch(tabId, (c) => ({ ...c, queue: c.queue.filter((t) => t.id !== ticketId) }))
    noteQueuedRemoved(gone)
  },
  resetThread: (tabId) => {
    noteQueuedRemoved(get().chats[tabId]?.queue ?? [])
    // A reset pairs with a NEW session (sessions.newSession) — its transcript
    // starts over at byte 0, so the feed's replay-dedup state must reset too
    // or the fresh file's offsets would collide with the old seen-set.
    feedIngest.delete(tabId)
    set({
      chats: {
        ...get().chats,
        [tabId]: { ...EMPTY },
      },
    })
  },
  pushNotice: (tabId, message) => {
    applyNotice(tabId, '', message)
  },
  setPendingVoiceText: (tabId, text) => {
    patch(tabId, (c) => ({ ...c, pendingVoiceText: text }))
  },
  clearPendingVoiceText: (tabId) => {
    patch(tabId, (c) => ({ ...c, pendingVoiceText: undefined }))
  },
  dropTab: (tabId) => {
    if (!(tabId in get().chats) && !(tabId in get().hydratedTabs)) return
    noteQueuedRemoved(get().chats[tabId]?.queue ?? [])
    feedIngest.delete(tabId)
    feedBacked.delete(tabId)
    const chats = { ...get().chats }
    delete chats[tabId]
    const hydratedTabs = { ...get().hydratedTabs }
    delete hydratedTabs[tabId]
    set({ chats, hydratedTabs })
  },
  dropEpicChat: (epicId) => {
    viewOrder = viewOrder.filter((id) => id !== epicId)
    get().dropTab(epicId)
  },
  touchEpicChat: (epicId) => {
    viewOrder = [...viewOrder.filter((id) => id !== epicId), epicId]
  },
  evictIdleChats: (max = MAX_RESIDENT_EPIC_CHATS, keep) => {
    for (const id of [...viewOrder]) {
      if (viewOrder.length <= max) break
      if (id === keep || (feedRefs.get(id) ?? 0) > 0) continue
      const c = get().chats[id]
      if (c && (c.running || c.queuedPosition > 0 || c.stream !== '' || c.liveToolUses.length > 0)) continue
      get().dropEpicChat(id)
    }
  },
}))

/** Queued tickets dropped undelivered: tell main to forget a human one's queued mark, or the
 *  scheduler message it stored for an external one. */
function noteQueuedRemoved(tickets: PromptTicket[]): void {
  for (const t of tickets) {
    if (t.origin !== 'human' && !t.external) continue
    void Promise.resolve(
      window.api?.chat?.noteQueuedHumanPromptRemoved?.({
        sessionId: t.sessionId,
        prompt: t.text,
        ...(t.external ? { externalTabId: t.tabId } : {}),
      }),
    ).catch(() => {})
  }
}

// ─── internal mutators driven by IPC events ────────────────────────────────

function patch(tabId: string, fn: (c: TabChat) => TabChat): void {
  const cur = useChat.getState().chats[tabId] ?? EMPTY
  useChat.setState({ chats: { ...useChat.getState().chats, [tabId]: fn(cur) } })
}

function pushTurn(
  tabId: string,
  turn: ChatTurn,
  extra: Partial<TabChat> = {},
  ticketStatus: 'done' | 'needs-input' = 'done',
  ticketExtra: Partial<PromptTicket> = {},
): void {
  patch(tabId, (c) => {
    // A question card the JSONL feed already created for this exchange (it
    // parsed the assistant line's stop-signal block) IS this ask — reuse it
    // rather than appending a second card, and point the ticket at it.
    const existingQ =
      turn.role === 'question' && turn.text && hasTranscriptFeed(tabId)
        ? findOpenQuestionTurn(c.turns, turn.text)
        : -1
    const ticketHistory = c.activeTicket
      ? appendTicketHistory(c.ticketHistory ?? [], {
          ...c.activeTicket,
          status: ticketStatus,
          completedAt: Date.now(),
          ...ticketExtra,
          ...(existingQ !== -1 ? { questionTurnId: c.turns[existingQ].id } : {}),
        })
      : (c.ticketHistory ?? [])
    // Reconciliation with the JSONL transcript feed (see the feed section at
    // the bottom of this file): when this tab renders from the feed, the JSONL
    // is authoritative once its line lands — a chatRunner completion whose
    // text already arrived as a feed turn MERGES into that turn (attaching
    // outcome/toolUses) instead of appending a duplicate. Never applied to a
    // tab without a feed: two genuinely separate runs may legitimately answer
    // with identical text ("Done.") and must both render.
    const dupIdx =
      hasTranscriptFeed(tabId) && (turn.role === 'assistant' || turn.role === 'user')
        ? findRecentDuplicateTurn(c.turns, turn.role, turn.text)
        : -1
    const turns =
      existingQ !== -1
        ? c.turns
        : dupIdx !== -1
        ? c.turns.map((t, i) =>
            i === dupIdx
              ? {
                  ...t,
                  outcome: turn.outcome ?? t.outcome,
                  toolUses: unionTraces(t.toolUses, c.liveToolUses),
                }
              : t,
          )
        : [...c.turns, { ...turn, toolUses: c.liveToolUses }]
    return {
      ...c,
      turns,
      running: false,
      queuedPosition: 0,
      stream: '',
      liveToolUses: [], lastEventKind: null,
      activeTicket: null,
      ticketHistory,
      ...extra,
    }
  })
  dequeueNext(tabId)
}

/**
 * Clears any ticket left in the 'needs-input' state for a tab, folding it
 * back to 'done' — called from the start of a fresh send() (the reply that
 * answers the stalled run) so the queue panel/composer stop treating the tab
 * as stalled once the answer is in flight. A no-op if none is outstanding.
 */
function clearNeedsInput(tabId: string): void {
  patch(tabId, (c) => {
    const history = c.ticketHistory ?? []
    if (!history.some((t) => t.status === 'needs-input')) return c
    return {
      ...c,
      ticketHistory: history.map((t) => (t.status === 'needs-input' ? { ...t, status: 'done' } : t)),
    }
  })
}

/**
 * Push a user turn and hand the prompt to chatRunner — the single path both
 * a fresh manual send() and a dequeued PromptTicket run through, so a queued
 * prompt executes exactly like an immediate one. `promptId` is set only when
 * this dispatch originated from a queued ticket (undefined for a fresh
 * manual send with no ticket) — threaded through to recordExchange.
 *
 * Every dispatch — fresh or dequeued — is represented by an `activeTicket` so
 * the queue panel has something to show for the in-flight turn even when
 * it's the only one. dequeueNext() already installs its own 'running' ticket
 * as activeTicket before calling here (chat.ts:298+), so `cur.activeTicket`
 * is reused when present; a fresh send() has none yet, so one is minted here.
 */
function dispatchSend(args: {
  tabId: string
  sessionId: string
  cwd: string
  text: string
  promptId?: string
  tag?: TicketTag
  chainRootId?: string
  origin?: ChatPromptOrigin
  questionReply?: ChatQuestionReply
}): void {
  const { tabId, sessionId, cwd, text, promptId, tag, chainRootId, origin, questionReply } = args
  const cur = useChat.getState().chats[tabId] ?? EMPTY
  const userTurn: ChatTurn = { id: turnId(), role: 'user', text, at: Date.now(), ...(origin ? { origin } : {}) }
  capturePromptSessionTurn(tabId, 'user', text)
  const activeTicket: PromptTicket = cur.activeTicket ?? {
    id: promptId ?? crypto.randomUUID(),
    tabId,
    sessionId,
    cwd,
    text,
    status: 'running',
    createdAt: Date.now(),
    startedAt: Date.now(),
    tag,
    chainRootId,
  }
  useChat.setState({
    chats: {
      ...useChat.getState().chats,
      [tabId]: { ...cur, turns: [...cur.turns, userTurn], running: true, queuedPosition: 0, stream: '', activeTicket },
    },
  })
  // Durable resume-vs-create decision: check the on-disk transcript (same
  // check the raw session uses) instead of the ephemeral `started` flag,
  // which goes stale across an app reload and produced the "Session ID
  // <uuid> is already in use" error on the first send after restart.
  transcriptExists(cwd, sessionId)
    .catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err)
      window.api?.logs?.write('chat', 'warn', `transcript-exists check failed for tab ${tabId}: ${msg}`)
      return cur.started
    })
    .then((resume) => window.api.chat.run({ tabId, sessionId, prompt: text, cwd, resume, promptId, origin, ...(questionReply ? { questionReply } : {}) }))
    .catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err)
      applyError(tabId, sessionId, msg)
    })
}

/**
 * Dequeue the oldest queued ticket (if any), FIFO. Runs classification
 * immediately as the ticket reaches the front of the queue — an in-session
 * judgment call, not a scheduled hop (see promptClassifier.ts) — then either
 * dispatches it inline through chatRunner or authors a mechanical draft PRD
 * from the ticket text and moves on to the next queued ticket.
 */
function dequeueNext(tabId: string): void {
  const cur = useChat.getState().chats[tabId] ?? EMPTY
  if (cur.queue.length === 0) return
  const [next, ...rest] = cur.queue
  // `running` must stay true across the classification round-trip (it can
  // take seconds — a real claude -p spawn, up to CLASSIFY_TIMEOUT_MS on
  // failure) so a manual send() during that window queues behind this
  // ticket instead of reading running:false and racing a second dispatch
  // for the same tabId, which chatRunner's per-tab exclusivity guard would
  // then silently drop. `activeTicket` mirrors that in-flight ticket so the
  // queue panel can show it (status still 'queued' during classification).
  patch(tabId, (c) => ({ ...c, queue: rest, running: true, queuedPosition: 0, activeTicket: next }))

  // External-origin tickets (Web Remote, admin HTTP route, MCP tool, or the
  // scheduler's own completion notifications — see PromptTicket.external)
  // were never a human's feature request, so they must never reach the
  // classifier and therefore can never be misrouted to dispatchToPrd().
  // Always dispatch inline, exactly like a non-'develop' verdict would.
  // A 'question-reply' ticket is the human's answer to the agent's own
  // Needs-you question — it must always reach the agent, never a PRD.
  if (next.external || next.origin === 'question-reply') {
    dispatchQueuedInline(tabId, next)
    return
  }

  // Epic tabs never reach the classifier. When this tab IS an Epic (same
  // "known PromptSession at tabId" test capturePromptSessionTurn uses), a
  // queued follow-up must stay inside that Epic's session — the agent drafts
  // any PRDs itself, linked to THIS Epic. Routing it through dispatchToPrd()
  // would mint a brand-new active Epic out of the follow-up's raw text
  // (resolveDispatchPromptSessionId's no-chainRootId branch), silently
  // forking the conversation out of session context. Sessions must never
  // create Epics without explicit user approval — only the New Epic card and
  // the propose→approve flow do that.
  // This check is deliberately synchronous/in-memory-only, unlike
  // resolveDispatchPromptSessionId's disk-fallback join — a ticket queued on
  // an Epic tab before that Epic has hydrated into memory can still slip
  // past here, get classified, and (if 'develop') land in dispatchToPrd(),
  // which resolves and joins the same Epic via disk but authors a mechanical
  // templated PRD instead of staying in-session. That's a known, accepted
  // gap (never a rogue mint — dispatchToPrd only ever joins or refuses now),
  // not a second bug: closing it would mean hydrating here on every dequeue,
  // which is out of scope for this fix (dequeueNext's ordering is untouched).
  if (usePromptSessions.getState().sessions[tabId]) {
    dispatchQueuedInline(tabId, next)
    return
  }

  // A 'discussion' ticket is the user declaring intent up front: the goal is
  // an interactive research conversation with the agent, not work to be
  // decomposed. Classifying it anyway would let a well-argued research
  // question read as 'develop' and silently become a queued PRD — the exact
  // outcome the tag exists to rule out. Skip the classifier entirely (and its
  // claude -p cost) and stay inline, permanently.
  if (isDiscussionTag(next.tag)) {
    dispatchQueuedInline(tabId, next)
    return
  }

  classifyPromptTicket(next.text, next.cwd).then((verdict) => {
    if (verdict === 'develop') {
      // Routed to a PRD, never delivered to the agent: clear its ledger queued
      // mark so a later identical fresh send records a new entry.
      noteQueuedRemoved([next])
      dispatchToPrd(tabId, next)
      return
    }
    dispatchQueuedInline(tabId, next)
  })
}

/** Shared by dequeueNext()'s external-skip branch and its non-'develop'
 *  classifier verdict — installs the ticket as 'running' and hands it to
 *  chatRunner via the same dispatchSend() path a fresh manual send() uses. */
function dispatchQueuedInline(tabId: string, ticket: PromptTicket): void {
  const running: PromptTicket = { ...ticket, status: 'running', startedAt: Date.now() }
  patch(tabId, (c) => ({ ...c, activeTicket: running }))
  dispatchSend({
    tabId: running.tabId,
    sessionId: running.sessionId,
    cwd: running.cwd,
    text: running.text,
    promptId: running.id,
    tag: running.tag,
    chainRootId: running.chainRootId,
    origin: running.origin ?? (running.external ? 'external' : 'human'),
    questionReply: running.questionReply,
  })
}

/**
 * Authors a mechanical, templated draft PRD from a ticket's raw text (not a
 * real decomposition — the user reviews/edits the draft in the Scheduler
 * tab's PRD editor before it runs; see PRD implementation notes) and
 * transitions the ticket to 'dispatched-to-prd' with prdSlugs populated on
 * success, or 'failed' with a notice turn on failure.
 */
/**
 * Resolves the real, independently-sessioned PromptSession (promptSessions.ts)
 * this dispatch's PRD should be linked to. A "New item" ticket (no
 * chainRootId) mints a fresh PromptSession. A continuation ("Continue: <open
 * item>") reuses the ROOT ticket's already-minted PromptSession, looked up
 * from ticketHistory — never mints a second one for the same chain. Falls
 * back to minting one if the root's id can't be resolved (defensive; should
 * not happen for a chain reachable via the composer's chain picker).
 */
/**
 * Appends the 'prd_created' PromptSessionEvent for a just-authored PRD,
 * chained off the session's current tail event. Shared by dispatchToPrd
 * (legacy tab-ticket flow) and dispatchPromptSessionToPrd (direct Epic
 * conversation flow, EpicDetail.tsx/EpicComposer.tsx) so there is exactly one
 * place that knows how to fold a new PRD into a PromptSession's audit chain.
 * Best-effort: logs and returns on failure, never throws into the caller.
 */
function appendPrdCreatedEvent(promptSessionId: string, slug: string): void {
  try {
    const tail = usePromptSessions.getState().events[promptSessionId]?.slice(-1)[0]
    if (!tail) {
      window.api?.logs?.write(
        'chat',
        'warn',
        `appendPrdCreatedEvent: PromptSession ${promptSessionId} has no tail event — skipping prd_created append for ${slug}`,
      )
      return
    }
    usePromptSessions.getState().appendPromptSessionEvent(promptSessionId, {
      kind: 'prd_created',
      causedByEventId: tail.id,
      prdSlug: slug,
    })
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    window.api?.logs?.write('chat', 'warn', `appendPrdCreatedEvent failed for ${promptSessionId}: ${msg}`)
  }
}

// Bound the in-memory PromptSessionEvent.text preview so the active-index.json
// read-modify-write stays small; the full text always lives in the durable
// transcript store (promptSessionTranscript.cjs), never only here.
const RESPONSE_EVENT_PREVIEW_MAX = 2000

/**
 * Persists one chat turn's FULL text to the durable per-Epic JSONL transcript
 * (PRD 863) — chat.ts's `tabId` equals the driving Epic's `promptSessionId`
 * whenever chat is rendered from EpicDetail/EpicComposer, so a known
 * PromptSession at that id is how this tells "this tab IS an Epic" from "this
 * is a plain dormant terminal tab with no Epic". No-op (never throws) for the
 * latter case, and best-effort on any IPC failure.
 */
function capturePromptSessionTurn(tabId: string, role: 'user' | 'assistant', text: string): void {
  const session = usePromptSessions.getState().sessions[tabId]
  if (!session) return
  try {
    void window.api?.promptSessionTranscript?.append(session.cwd, tabId, { role, text })
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    window.api?.logs?.write('chat', 'warn', `capturePromptSessionTurn failed for ${tabId}: ${msg}`)
  }
}

/**
 * Companion to capturePromptSessionTurn for an assistant reply: also chains a
 * 'response' PromptSessionEvent onto the PromptSession's event history, with
 * `text` truncated to a bounded preview (the full reply is already durably
 * captured by capturePromptSessionTurn). Best-effort — a missing tail event
 * (session not yet minted, or a race) just skips the append.
 */
function appendResponseEvent(promptSessionId: string, text: string): void {
  try {
    const tail = usePromptSessions.getState().events[promptSessionId]?.slice(-1)[0]
    if (!tail) return
    const preview =
      text.length > RESPONSE_EVENT_PREVIEW_MAX ? `${text.slice(0, RESPONSE_EVENT_PREVIEW_MAX)}…` : text
    usePromptSessions.getState().appendPromptSessionEvent(promptSessionId, {
      kind: 'response',
      causedByEventId: tail.id,
      text: preview,
    })
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    window.api?.logs?.write('chat', 'warn', `appendResponseEvent failed for ${promptSessionId}: ${msg}`)
  }
}

/**
 * Dispatches a prompt straight from an Epic's own conversation
 * (EpicDetail.tsx/EpicComposer.tsx) as a new PRD — the direct-Epic counterpart
 * of dispatchToPrd, which only the legacy tab-ticket queue can reach. No
 * PromptTicket/tabId queue machinery involved: the PromptSession IS the unit
 * of work, so this only needs its id, cwd, the prompt text, and a tag.
 * Returns the created PRD's slug on success, or null on failure (having
 * already toasted the error).
 */
export async function dispatchPromptSessionToPrd(
  promptSessionId: string,
  cwd: string,
  text: string,
  tag: TicketTag,
): Promise<string | null> {
  try {
    const result = await window.api.chat.createPrd({
      title: deriveTitleFromTicketText(text),
      cwd,
      estimateMinutes: 15,
      goal: text,
      acceptanceCriteria: [
        'Implement the request described in Goal.',
        'timeout 300 npm run typecheck passes',
      ],
      implementationNotes: `Target project: ${cwd}`,
      sourcePromptId: promptSessionId,
      tag,
    })
    if (!result?.ok) {
      toast.error(`PRD authoring failed: ${result?.error ?? 'unknown error'}`)
      return null
    }
    const filename = result.filename
    const slug = filename.endsWith('.md') ? filename.slice(0, -3) : filename
    appendPrdCreatedEvent(promptSessionId, slug)
    return slug
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    toast.error(`PRD authoring failed: ${msg}`)
    return null
  }
}

/**
 * Join-only: resolves the real, independently-sessioned PromptSession
 * (promptSessions.ts) this dispatch's PRD should be linked to, WITHOUT ever
 * minting a new one — sessions must never create Epics; only the New Epic
 * card and the propose→approve flow do that (2026-08-02 incident:
 * psess-msbv6w4d-10 was minted straight from a follow-up ticket's raw text).
 * A "New item" ticket (no chainRootId) must resolve to the driving tab's own
 * Epic (tabId === promptSessionId whenever chat is rendered from
 * EpicDetail/EpicComposer). A continuation ("Continue: <open item>") reuses
 * the ROOT ticket's already-minted PromptSession, looked up from
 * ticketHistory. Falls back to a disk read (hydrate) before giving up, so a
 * legitimate Epic that simply hasn't hydrated into the in-memory sessions
 * map yet is joined rather than refused. Returns null — never mints — when
 * no PromptSession can be resolved either way.
 */
async function resolveDispatchPromptSessionId(tabId: string, ticket: PromptTicket): Promise<string | null> {
  // Only an ACTIVE Epic may receive PRDs. A 'proposed' Epic hasn't passed the
  // Approve & start human gate — joining it here would let the scheduler pick
  // up and execute its PRDs while the Epic was never approved (the gate the
  // whole born-proposed law exists to enforce). A completed/archived Epic's
  // session is dead. Both refuse rather than join.
  const openEpic = (id: string | null | undefined): id is string =>
    !!id && usePromptSessions.getState().sessions[id]?.status === 'active'

  if (ticket.chainRootId) {
    const cur = useChat.getState().chats[tabId] ?? EMPTY
    const root = (cur.ticketHistory ?? []).find((t) => t.id === ticket.chainRootId)
    const rootEpicId = root?.promptSessionId ?? null
    if (rootEpicId) {
      // The root's Epic id was recorded at dispatch time, when that Epic was
      // necessarily active. If this store now KNOWS it under a non-active
      // status (approve was never given is impossible here; completed/archived
      // means the chain's session is dead), refuse locally for a clear error;
      // if the store simply doesn't know it, trust the recorded id — the
      // main-side ensureEpic join re-validates and refuses a dead Epic anyway.
      const known = usePromptSessions.getState().sessions[rootEpicId]
      if (!known || known.status === 'active') return rootEpicId
    }
  }

  if (openEpic(tabId)) return tabId

  await usePromptSessions.getState().hydrate(ticket.cwd)
  if (openEpic(tabId)) return tabId

  if (ticket.chainRootId) {
    window.api?.logs?.write(
      'chat',
      'warn',
      `continuation ticket ${ticket.id}: no resolvable PromptSession for chainRootId ${ticket.chainRootId} — refusing dispatch (sessions must never mint an Epic)`,
    )
  } else {
    window.api?.logs?.write(
      'chat',
      'warn',
      `ticket ${ticket.id}: no resolvable PromptSession for tab ${tabId} — refusing dispatch (sessions must never mint an Epic)`,
    )
  }
  return null
}

function dispatchToPrd(tabId: string, ticket: PromptTicket): void {
  const failPrd = (message: string): void => {
    patch(tabId, (c) => ({
      ...c,
      running: false,
      queuedPosition: 0,
      stream: '',
      liveToolUses: [], lastEventKind: null,
      activeTicket: null,
      ticketHistory: appendTicketHistory(c.ticketHistory ?? [], { ...ticket, status: 'failed', completedAt: Date.now() }),
    }))
    applyNotice(tabId, ticket.sessionId, message)
    toast.error(message)
    dequeueNext(tabId)
  }

  resolveDispatchPromptSessionId(tabId, ticket).then((promptSessionId) => {
    if (!promptSessionId) {
      failPrd(
        `→ Ticket ${ticket.id}: no Epic to dispatch this PRD into. Create one via the New Epic card (or approve a proposed one), then resend.`,
      )
      return
    }

    window.api.chat
      .createPrd({
        title: deriveTitleFromTicketText(ticket.text),
        cwd: ticket.cwd,
        estimateMinutes: 15,
        goal: ticket.text,
        acceptanceCriteria: [
          'Implement the request described in Goal.',
          'timeout 300 npm run typecheck passes',
        ],
        implementationNotes: `Target project: ${ticket.cwd}`,
        // The real PromptSession this dispatch is linked to — the driving
        // tab's own Epic for a "New item" ticket, or the ROOT ticket's
        // existing one for a continuation (PRD 775/813). Never freshly
        // minted here.
        sourcePromptId: promptSessionId,
        sourceTabId: ticket.tabId,
        tag: ticket.tag,
      })
      .then((result) => {
        if (!result?.ok) {
          failPrd(`→ PRD authoring failed for ticket ${ticket.id}: ${result?.error ?? 'unknown error'}`)
          return
        }
        const filename = result.filename
        const slug = filename.endsWith('.md') ? filename.slice(0, -3) : filename
        // Isolated from the ticket-finalization path below: the PRD file is
        // already written and real by this point, so a throw here (a stale
        // tail, a missing session) must never fall through to the outer
        // .catch() and get this dispatch mislabeled 'failed' — that would
        // leave a real PRD orphaned with no prdSlugs and invite a duplicate
        // re-dispatch. appendPrdCreatedEvent is itself best-effort (never throws).
        appendPrdCreatedEvent(promptSessionId, slug)
        // A continuation does NOT carry prdSlugs on its own history entry — the
        // slug is appended to the ROOT ticket's prdSlugs below instead, so the
        // chip UI (which iterates a ticket's prdSlugs) shows the whole chain
        // under the single root entry rather than splitting it across tickets.
        const dispatched: PromptTicket = {
          ...ticket,
          status: 'dispatched-to-prd',
          completedAt: Date.now(),
          promptSessionId,
          ...(ticket.chainRootId ? {} : { prdSlugs: [slug] }),
        }
        applyNotice(tabId, dispatched.sessionId, `→ dispatched to PRD ${filename} (ticket ${dispatched.id})`)
        patch(tabId, (c) => {
          let history = appendTicketHistory(c.ticketHistory ?? [], dispatched)
          if (ticket.chainRootId) {
            const rootId = ticket.chainRootId
            history = history.map((t) =>
              t.id === rootId ? { ...t, prdSlugs: [...(t.prdSlugs ?? []), slug] } : t,
            )
          }
          return {
            ...c,
            running: false,
            queuedPosition: 0,
            stream: '',
            liveToolUses: [], lastEventKind: null,
            activeTicket: null,
            ticketHistory: history,
          }
        })
        dequeueNext(tabId)
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err)
        failPrd(`→ PRD authoring failed for ticket ${ticket.id}: ${msg}`)
      })
  })
}

function applyError(tabId: string, _sessionId: string, message: string): void {
  // Finalize the in-flight ticket as 'failed' before pushTurn's own (generic,
  // 'done') finalization runs — pushTurn sees activeTicket already cleared
  // and no-ops, so the ticket lands in history exactly once.
  patch(tabId, (c) => {
    if (!c.activeTicket) return c
    return {
      ...c,
      activeTicket: null,
      ticketHistory: appendTicketHistory(c.ticketHistory ?? [], { ...c.activeTicket, status: 'failed', completedAt: Date.now() }),
    }
  })
  pushTurn(tabId, { id: turnId(), role: 'error', text: message, at: Date.now() })
  toast.error(message)
}

// Not a terminal event — the run may still legitimately reach complete/error
// afterward, so this must NOT touch running/stream/liveToolUses (unlike pushTurn).
function applyNotice(tabId: string, _sessionId: string, message: string): void {
  patch(tabId, (c) => ({
    ...c,
    turns: [...c.turns, { id: turnId(), role: 'notice', text: message, at: Date.now() }],
  }))
}

// ─── JSONL transcript feed (PRD chat-feed-from-jsonl) ──────────────────────
// The Epic Chat view's transcript is sourced from the JSONL events
// transcripts.cjs emits for the Epic's claudeSessionId (transcript:event:
// <tabId>, tabId = the Epic's id here) — the on-disk transcript is a strict
// superset of chatRunner's stream-json (mode/queue-operation/attachment/
// ai-title/… exist ONLY in the JSONL). chatRunner's stream stays wired as a
// low-latency live tap for in-flight text (`stream`), demoted from source of
// truth.
//
// RECONCILIATION / DE-DUPLICATION RULE (streamed-then-persisted turns):
// in-flight assistant text streams token-by-token into `stream` via
// chat:run:output (no added latency). The JSONL is authoritative once the
// line lands: an ingested assistant/user text event appends the turn and
// excises its own text from `stream` (so the same text never shows twice as
// turn + live tap), and whichever source arrives SECOND with identical
// (role, identity text) ANYWHERE in the live `turns` array is folded into the
// first — ingestTranscriptEvent folds a text event already pushed by
// chatRunner's complete/needs-input handlers (upgrading that turn in place so
// the JSONL's byte-exact text + `ref` win), and pushTurn merges a completion
// into an already-landed feed turn (attaching outcome/toolUses) instead of
// appending. Either arrival order renders the text exactly once.
//
// The two sources are separated by every EVENT of the run (tool_use,
// tool_result, usage, …), NOT by conversation turns — a single run can put
// hundreds of 'event' turns between the streamed copy and the JSONL line for
// the same assistant reply. findRecentDuplicateTurn therefore scans the
// WHOLE live `turns` array (bounded by FEED_TURNS_CAP, currently 1000), never
// a small trailing window — an earlier fixed-size window (20) missed a
// measured 35/98 real replies whose separation exceeded it.
//
// Reconciliation is NOT gated on whether a Chat view is currently attached.
// A run can complete while the Epic is on Terminal, another Epic is open, or
// the app is elsewhere — detachTranscriptFeed only tears down the live IPC
// listener; it deliberately never un-marks the tab as feed-backed (see
// feedBacked below). Gating dedupe on "attached right now" let an in-between
// completion append with no dedupe at all, so the next re-attach's replay
// landed the JSONL twin unmolested. The only case where two same-text
// assistant turns are legitimate is a tab that has NEVER had a transcript
// feed at all (no `claudeSessionId`/JSONL backing it) — there, two genuinely
// separate runs may both answer "Done." and both must render.
//
// "Identity text" is NOT the raw string for a user turn: the optimistic turn
// beginRun pushes holds what the human typed, while the JSONL holds what
// chatRunner actually sent — the same message behind ~1.4k chars of injected
// preamble. See turnIdentity/findRecentDuplicateTurn; comparing raw text made
// every prompt render twice.
//
// This feed NEVER writes the durable per-Epic stores: capturePromptSessionTurn
// / appendResponseEvent stay driven exclusively by chatRunner's own IPC
// events (dispatchSend/onComplete/onNeedsInput), so persisted Epic turns are
// neither double-written nor dropped by the feed.
//
// CAP BEHAVIOR (transcripts.cjs MAX_TRANSCRIPT_SUBS=20, LRU_CAP=6): an
// ATTACHED Chat feed's subscription is never evicted — only release()d subs
// enter the main-side LRU pool, and eviction touches that pool alone (an
// evicted idle sub just re-reads from byte 0 on its next attach). Opening
// many Epics therefore cannot silently kill a live Chat view's feed; the
// worst case is >20 SIMULTANEOUSLY-ATTACHED subscribers (Chat feeds + open
// Terminal-tab live views combined), where a new subscribe is rejected —
// surfaced via toast here, and the view renders empty-but-valid.

/** Bound on `turns` growth for a feed-backed tab — the main-side ring buffer
 *  already caps replay at 500 events; this caps live accumulation over a
 *  long session (paged reads are a separate PRD). */
const FEED_TURNS_CAP = 1000

/** Renderer-side refcounts + IPC listener disposers, keyed by tabId. Module-
 *  level (not zustand state): components never render these, and live.ts's
 *  equivalents (refs/unsubs) are store-internal bookkeeping too. */
const feedRefs = new Map<string, number>()
const feedUnsubs = new Map<string, () => void>()

/** "This tab is fed by a real JSONL transcript" — set on first attach and
 *  deliberately NOT cleared by detachTranscriptFeed (only feedRefs/feedUnsubs
 *  are, since those track the LIVE IPC listener). A tab that has ever been
 *  attached stays feed-backed while merely detached (Chat view switched away
 *  from), which is exactly the state reconciliation must keep working in:
 *  see hasTranscriptFeed and the RECONCILIATION comment above. Cleared only
 *  by dropTab, when the tab itself goes away. */
const feedBacked = new Set<string>()

/** Per-tab replay/rotation guard: `${byteOffset}:${indexWithinLine}` keys of
 *  every ingested event. A re-attach's buffer replay (the main-side LRU cache
 *  keeps the full ring) and a rotation's re-read from byte 0 re-emit lines we
 *  already ingested — identical keys, skipped — so switching views mid-Epic
 *  neither duplicates nor reorders history, and a rotated transcript only
 *  ingests genuinely new lines instead of wedging or doubling the view.
 *  Events within one line share a byteOffset and arrive in classifyLine's
 *  deterministic order, so the occurrence index disambiguates siblings. */
interface FeedIngestState {
  seen: Set<string>
  lastOffset: number
  lineIndex: number
}
const feedIngest = new Map<string, FeedIngestState>()

/**
 * Identity key for duplicate detection.
 *
 * For a USER turn the two sources do NOT carry the same string: `beginRun`
 * pushes an optimistic turn holding exactly what the human typed, while the
 * JSONL records what `chatRunner.cjs` actually sent — the same text with
 * ~1.4k chars of injected preamble bolted on the front (promptPreamble.ts).
 * A raw `text === text` comparison therefore never matched, and every prompt
 * rendered twice in the Discussion: once bare, once with the `≡` preamble
 * glyph. Compare the human body so the two forms of one message collapse.
 *
 * Assistant turns have the mirror-image asymmetry: when a run ends via the
 * `<<<SM_NEEDS_INPUT>>>` stop-signal protocol, the JSONL transcript feed
 * records the reply verbatim INCLUDING the trailing sentinel + questions-JSON
 * block, while the `chat:run:needs-input` handler (below) pushes a turn
 * holding only `signal.answerBody` — the same reply with that block already
 * stripped by chatRunner.cjs's `splitStopSignal`. Compare the stop-signal-
 * stripped body here too (stopSignal.ts's renderer-side mirror of that
 * function), so the two forms of one long assistant reply collapse into a
 * single turn instead of both landing (previously the reason very long
 * replies with questions rendered TWICE in the Discussion).
 */
function turnIdentity(role: ChatTurnRole, text: string): string {
  const t = text.trim()
  if (role === 'user') return splitInjectedPreamble(t).body.trim()
  if (role === 'assistant') return (splitStopSignal(t)?.body ?? t).trim()
  return t
}

/** Scans the WHOLE live `turns` array (bounded only by FEED_TURNS_CAP) for a
 *  same-(role, identity text) twin — see the RECONCILIATION comment above for
 *  why a small trailing window is wrong: the two sources are separated by
 *  every event of a run, not by conversation turns. */
function findRecentDuplicateTurn(turns: ChatTurn[], role: ChatTurnRole, text: string): number {
  const needle = turnIdentity(role, text)
  if (!needle) return -1
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i].role === role && turnIdentity(role, turns[i].text) === needle) return i
  }
  return -1
}

/** Index of a role:'question' turn with exactly `text`, located after the
 *  LAST role:'user' turn (i.e. within the current exchange), or -1. */
function findOpenQuestionTurn(turns: ChatTurn[], text: string): number {
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i].role === 'user') return -1
    if (turns[i].role === 'question' && turns[i].text === text) return i
  }
  return -1
}

function feedQuestionTurn(questions: string[], at: number, ref: TranscriptEventRef | null | undefined): ChatTurn {
  return { id: turnId(), role: 'question', questions, text: questions.join('\n'), at, ref }
}

function capTurns(turns: ChatTurn[]): ChatTurn[] {
  return turns.length > FEED_TURNS_CAP ? turns.slice(turns.length - FEED_TURNS_CAP) : turns
}

/** "This tab is (or has been) fed by a real JSONL transcript" — the gate for
 *  streamed-then-persisted dedupe reconciliation. Backed by `feedBacked`,
 *  NOT `feedRefs`: `feedRefs` tracks only the currently-attached IPC
 *  listener and goes to zero the instant the Chat view is switched away
 *  from, which would wrongly disable dedupe for a run that completes while
 *  detached. A tab that has never been feed-backed at all (no real
 *  `claudeSessionId`/transcript) correctly returns false, so two genuinely
 *  separate completions with identical text both render — see the
 *  RECONCILIATION comment above. */
export function hasTranscriptFeed(tabId: string): boolean {
  return feedBacked.has(tabId)
}

/**
 * Fold one transcripts.cjs event into a tab's chat slice, given the slice
 * `c` to fold onto. Text events of kind 'user'/'assistant' become real
 * turns (deduped against chatRunner-pushed twins — see the reconciliation
 * rule above); every other kind — including JSONL-only kinds unreachable
 * via chatRunner (mode, queue-operation, attachment, ai-title, …) — lands
 * as a role:'event' turn carrying `kind` + bounded previewText + `ref`
 * (never the full data body: a tool_use input can be hundreds of KB, and
 * holding it per-turn is the exact memory cliff the classifier's ref design
 * exists to avoid).
 *
 * Pure w.r.t. the store: returns the next slice rather than calling patch()
 * itself, so a whole batch of events can be folded through one `c` value
 * and committed with a single store write — see ingestTranscriptEvents.
 * The feedIngest de-dupe-seen bookkeeping is module state (not part of `c`)
 * and is still mutated per event, in order, exactly as before.
 */
function applyTranscriptEvent(tabId: string, c: TabChat, ev: TranscriptEvent): TabChat {
  if (ev.ref) {
    const st = feedIngest.get(tabId) ?? { seen: new Set<string>(), lastOffset: -1, lineIndex: -1 }
    if (ev.ref.byteOffset === st.lastOffset) st.lineIndex += 1
    else {
      st.lastOffset = ev.ref.byteOffset
      st.lineIndex = 0
    }
    feedIngest.set(tabId, st)
    const key = `${ev.ref.byteOffset}:${st.lineIndex}`
    if (st.seen.has(key)) return c
    st.seen.add(key)
  }
  const raw = (ev.raw ?? {}) as Record<string, unknown>
  const at = typeof raw.timestamp === 'string' ? Date.parse(raw.timestamp) || Date.now() : Date.now()
  // Meta/sidechain lines (caveat banners, subagent traffic) are not the
  // user's own conversation — keep them reachable as 'event' turns, never
  // as user/assistant bubbles.
  const isMeta = raw.isMeta === true || raw.isSidechain === true
  const attribution = extractAttribution(raw)
  const data = ev.data as { message?: { content?: unknown } } | string | null | undefined
  const textData =
    typeof data === 'string'
      ? data
      : typeof (data as { message?: { content?: unknown } } | null | undefined)?.message?.content === 'string'
        ? ((data as { message: { content: string } }).message.content)
        : null
  if ((ev.kind === 'assistant' || ev.kind === 'user') && textData !== null && !isMeta) {
    const role = ev.kind
    let stream = c.stream
    if (c.running && role === 'assistant' && stream) {
      // The live tap already streamed this text — excise it so the turn
      // and the in-flight stream never show the same text simultaneously.
      const idx = stream.indexOf(textData)
      if (idx !== -1) stream = stream.slice(0, idx) + stream.slice(idx + textData.length)
    }
    // A stop-signal block on an assistant line is the ask itself — the feed
    // creates its question card (reconciled with a live needs-input twin)
    // so a rebuilt Discussion still shows unanswered questions.
    const qs = role === 'assistant' ? parseStopSignalQuestions(textData) : null
    const qText = qs?.length ? qs.join('\n') : null
    const dupIdx = findRecentDuplicateTurn(c.turns, role, textData)
    if (dupIdx !== -1) {
      // A twin already landed. If it came from the feed (it has a `ref`),
      // this is a genuinely repeated line — drop it. Otherwise it is the
      // optimistic turn beginRun pushed on send, and the JSONL is
      // authoritative: UPGRADE it in place rather than discarding the
      // richer record. Dropping the feed turn instead would cost the
      // byte-exact text, `Show raw`, the branch chip and the `≡` preamble
      // disclosure — everything CLAUDE.md's promptPreamble contract needs.
      if (c.turns[dupIdx].ref) return { ...c, stream }
      const upgraded = c.turns.map((t, i) =>
        i === dupIdx
          ? { ...t, text: textData, at, kind: ev.kind, ref: ev.ref, attribution: attribution ?? t.attribution }
          : t,
      )
      if (qs && qText) {
        let qIdx = -1
        for (let i = dupIdx + 1; i < upgraded.length && upgraded[i].role !== 'user'; i++) {
          if (upgraded[i].role === 'question' && upgraded[i].text === qText) {
            qIdx = i
            break
          }
        }
        if (qIdx !== -1) {
          if (!upgraded[qIdx].ref) upgraded[qIdx] = { ...upgraded[qIdx], ref: ev.ref }
        } else {
          upgraded.splice(dupIdx + 1, 0, feedQuestionTurn(qs, at, ev.ref))
        }
      }
      return { ...c, stream, turns: capTurns(upgraded) }
    }
    const assistantTurn: ChatTurn = { id: turnId(), role, text: textData, at, kind: ev.kind, ref: ev.ref, attribution }
    if (role === 'assistant' && !c.running && c.liveToolUses.length && ownerTurnIndex(c.turns) === -1) {
      // Replay: the exchange's first assistant turn adopts traces parked
      // in liveToolUses (a live run lands them via pushTurn instead).
      assistantTurn.toolUses = unionTraces(assistantTurn.toolUses, c.liveToolUses)
      c = { ...c, liveToolUses: [] }
    }
    if (qs && qText) {
      // No assistant twin (e.g. a live needs-input with an empty answerBody
      // pushed only its question card) — adopt a ref-less live card from the
      // current exchange rather than adding a second one.
      const liveQ = findOpenQuestionTurn(c.turns, qText)
      if (liveQ !== -1 && !c.turns[liveQ].ref) {
        const turns = c.turns.slice()
        turns[liveQ] = { ...turns[liveQ], ref: ev.ref }
        turns.splice(liveQ, 0, assistantTurn)
        return { ...c, stream, turns: capTurns(turns) }
      }
      return { ...c, stream, turns: capTurns([...c.turns, assistantTurn, feedQuestionTurn(qs, at, ev.ref)]) }
    }
    return { ...c, stream, turns: capTurns([...c.turns, assistantTurn]) }
  }
  // Bounded structured summary for the typed renderers — computed HERE, while
  // ev.data/ev.raw are still in hand from IPC (the store never keeps them).
  if (ev.kind === 'tool_use') {
    try {
      c = applyToolUseLine(c, raw)
    } catch {
      // A malformed tool_use must never drop the event.
    }
  }
  if (ev.kind === 'tool_result') {
    try {
      const nextTraces = c.liveToolUses.length ? attachToolResult(c.liveToolUses, raw, ev.ref) : c.liveToolUses
      if (nextTraces !== c.liveToolUses) c = { ...c, liveToolUses: nextTraces }
      else {
        const oi = ownerTurnIndex(c.turns)
        const owned = oi === -1 ? undefined : c.turns[oi].toolUses
        if (owned?.length) {
          const next = attachToolResult(owned, raw, ev.ref)
          if (next !== owned) {
            const turns = c.turns.slice()
            turns[oi] = { ...turns[oi], toolUses: next }
            c = { ...c, turns }
          }
        }
      }
    } catch {
      // A malformed result must never drop the event.
    }
  }
  let signal: ChatSignal | undefined
  try {
    signal = summarizeSignal(ev.kind, ev.data, ev.raw)
  } catch {
    // A malformed payload must never drop the event — the generic Signal
    // card renders from previewText/ref with an explicit empty state.
    signal = undefined
  }
  return {
    ...c,
    turns: capTurns([
      ...c.turns,
      { id: turnId(), role: 'event', text: ev.previewText ?? '', at, kind: ev.kind, ref: ev.ref, signal, attribution },
    ]),
  }
}

/**
 * Create (or backfill startedAt on) a trace per tool_use block of a JSONL
 * tool_use line, so a replayed run has traces. Dedup scope = liveToolUses +
 * the owner turn's toolUses, by id. startedAt comes only from raw.timestamp.
 */
function applyToolUseLine(c: TabChat, raw: Record<string, unknown>): TabChat {
  const content = (raw.message as { content?: unknown } | undefined)?.content
  if (!Array.isArray(content)) return c
  const parsed = typeof raw.timestamp === 'string' ? Date.parse(raw.timestamp) : NaN
  const startedAt = Number.isFinite(parsed) ? parsed : undefined
  for (const block of content) {
    if (!block || typeof block !== 'object' || (block as { type?: unknown }).type !== 'tool_use') continue
    const trace = traceFromToolUseBlock(block as Record<string, unknown>, startedAt)
    if (!trace) continue
    const li = c.liveToolUses.findIndex((t) => t.id === trace.id)
    if (li !== -1) {
      if (c.liveToolUses[li].startedAt === undefined && startedAt !== undefined) {
        const live = c.liveToolUses.slice()
        live[li] = { ...live[li], startedAt }
        c = { ...c, liveToolUses: live }
      }
      continue
    }
    const oi = ownerTurnIndex(c.turns)
    if (oi === -1) {
      c = { ...c, liveToolUses: [...c.liveToolUses, trace] }
      continue
    }
    const owned = c.turns[oi].toolUses ?? []
    const ti = owned.findIndex((t) => t.id === trace.id)
    let nextOwned: ToolUseTrace[]
    if (ti === -1) nextOwned = [...owned, trace]
    else if (owned[ti].startedAt === undefined && startedAt !== undefined) {
      nextOwned = owned.slice()
      nextOwned[ti] = { ...owned[ti], startedAt }
    } else continue
    const turns = c.turns.slice()
    turns[oi] = { ...turns[oi], toolUses: nextOwned }
    c = { ...c, turns }
  }
  return c
}

/**
 * Fold one transcripts.cjs event into the tab's chat slice — ONE store
 * commit. Exported for unit tests; production callers go through
 * attachTranscriptFeed, which now uses ingestTranscriptEvents (batched).
 */
export function ingestTranscriptEvent(tabId: string, ev: TranscriptEvent): void {
  patch(tabId, (c) => applyTranscriptEvent(tabId, c, ev))
}

/**
 * Fold an ORDERED batch of transcripts.cjs events into the tab's chat slice
 * with exactly ONE store commit, instead of one per event — see
 * transcript-batch-flush. Events are applied in array order through the
 * same fold `applyTranscriptEvent` uses per-event, so the result is
 * byte-identical to calling ingestTranscriptEvent once per event in order;
 * only the number of store writes changes.
 */
export function ingestTranscriptEvents(tabId: string, events: TranscriptEvent[]): void {
  if (events.length === 0) return
  if (events.length >= 200) breadcrumb('chat.replay', { events: events.length })
  patch(tabId, (c) => events.reduce((acc, ev) => applyTranscriptEvent(tabId, acc, ev), c))
}

/**
 * Attach the JSONL transcript feed for a tab (refcounted — mirrors live.ts's
 * subscribe). First attach registers the transcript:event listener BEFORE
 * awaiting transcript:subscribe (no live append missed), then drains the
 * main-side ring buffer as replay. Marks the tab hydrated SYNCHRONOUSLY so
 * the exchange-based hydrate() no-ops for feed-backed tabs — the JSONL replay
 * is a strict superset of the exchange store, and letting both run would
 * prepend duplicate history. Rolled back on subscribe failure so a later
 * mount can still fall back to exchange hydration.
 *
 * A brand-new session whose transcript file doesn't exist yet subscribes
 * cleanly (transcripts.cjs watches the path and mkdirs the dir) with an empty
 * replay — the view renders empty-but-valid and fills in live.
 */
export function attachTranscriptFeed(args: { tabId: string; cwd: string; sessionUuid: string }): void {
  const { tabId, cwd, sessionUuid } = args
  useChat.getState().touchEpicChat(tabId)
  useChat.getState().evictIdleChats(MAX_RESIDENT_EPIC_CHATS, tabId)
  // No transcripts IPC surface (non-renderer import, component tests with a
  // partial window.api mock) → no feed; the tab falls back to exchange
  // hydration exactly as before this PRD.
  const transcripts = typeof window !== 'undefined' ? window.api?.transcripts : undefined
  if (!transcripts?.onEvent || !transcripts.subscribe || !transcripts.buffer) return
  const next = (feedRefs.get(tabId) ?? 0) + 1
  feedRefs.set(tabId, next)
  if (next > 1) return
  feedBacked.add(tabId)
  useChat.setState({ hydratedTabs: { ...useChat.getState().hydratedTabs, [tabId]: true } })
  const off = window.api.transcripts.onEvent(tabId, (events) => ingestTranscriptEvents(tabId, events))
  feedUnsubs.set(tabId, off)
  window.api.transcripts
    .subscribe({ tabId, cwd, sessionUuid })
    .then(async (r) => {
      if (!feedRefs.has(tabId)) return // detached while the subscribe was in flight
      if (!r.ok) {
        toast.error(`Chat transcript feed unavailable: ${r.error ?? 'subscribe failed'}`)
        off()
        feedUnsubs.delete(tabId)
        feedRefs.delete(tabId)
        feedBacked.delete(tabId)
        const hydratedTabs = { ...useChat.getState().hydratedTabs }
        delete hydratedTabs[tabId]
        useChat.setState({ hydratedTabs })
        return
      }
      const events = await window.api.transcripts.buffer(tabId)
      ingestTranscriptEvents(tabId, events)
    })
    .catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err)
      window.api?.logs?.write('chat', 'warn', `transcript feed attach failed for ${tabId}: ${msg}`)
    })
}

/**
 * Detach one consumer. At refcount 0 the IPC listener is removed and the
 * main-side sub is release()d (transcript:unsubscribe) — NOT closed — so it
 * parks in the LRU cache and a revisit resumes from the persisted offset.
 * feedIngest's seen-set is kept: the replay served on re-attach is deduped
 * against it (see FeedIngestState). `feedBacked` is likewise kept — this tab
 * stays reconciliation-eligible while merely detached, only dropTab clears
 * it (see hasTranscriptFeed).
 */
export function detachTranscriptFeed(tabId: string): void {
  const cur = feedRefs.get(tabId)
  if (!cur) return
  if (cur > 1) {
    feedRefs.set(tabId, cur - 1)
    return
  }
  feedRefs.delete(tabId)
  feedUnsubs.get(tabId)?.()
  feedUnsubs.delete(tabId)
  void window.api?.transcripts?.unsubscribe(tabId)
}

// ─── one-time global IPC subscription ──────────────────────────────────────
// Wired at module load (like live.ts subscribes to transcript events). Guarded
// so a non-renderer import (tests) doesn't throw on a missing window.api.

if (typeof window !== 'undefined' && window.api?.chat) {
  window.api.chat.onQueued(({ tabId, position }) => {
    patch(tabId, (c) => ({ ...c, running: true, queuedPosition: position }))
  })
  window.api.chat.onRunStarted(({ tabId }) => {
    patch(tabId, (c) => ({ ...c, running: true, started: true, queuedPosition: 0, stream: '', liveToolUses: [], lastEventKind: null }))
  })
  window.api.chat.onOutput(({ tabId, delta }) => {
    patch(tabId, (c) => ({ ...c, stream: c.stream + delta, lastEventKind: 'text' }))
  })
  window.api.chat.onToolUse(({ tabId, id, kind, label, diff, detail }) => {
    // The JSONL line may have created this trace first — never add a twin.
    patch(tabId, (c) => ({ ...c, liveToolUses: unionTraces(c.liveToolUses, [{ id, kind, label, diff, detail, startedAt: Date.now() }]), lastEventKind: 'tool' }))
  })
  window.api.chat.onComplete(({ tabId, finalMessage }) => {
    capturePromptSessionTurn(tabId, 'assistant', finalMessage)
    appendResponseEvent(tabId, finalMessage)
    pushTurn(tabId, { id: turnId(), role: 'assistant', text: finalMessage, at: Date.now(), outcome: OUTCOME_LANDED })
  })
  window.api.chat.onNeedsInput(({ tabId, questions: rawQuestions, answerBody }) => {
    const questionTurnId = turnId()
    const questions = normalizeQuestions(rawQuestions)
    if (answerBody && answerBody.trim()) {
      capturePromptSessionTurn(tabId, 'assistant', answerBody)
      appendResponseEvent(tabId, answerBody)
      // Two turns: the answer body renders as a normal assistant bubble
      // (with the run's accumulated tool-use trace), the question card
      // beneath it carries no tool-use trace of its own. Same feed
      // reconciliation as pushTurn: if the JSONL already landed this text
      // as a feed turn, don't append a duplicate.
      patch(tabId, (c) => {
        const dup = hasTranscriptFeed(tabId) && findRecentDuplicateTurn(c.turns, 'assistant', answerBody) !== -1
        return {
          ...c,
          turns: dup
            ? c.turns
            : [...c.turns, { id: turnId(), role: 'assistant', text: answerBody, at: Date.now(), toolUses: c.liveToolUses }],
          liveToolUses: [], lastEventKind: null,
        }
      })
      pushTurn(
        tabId,
        {
          id: questionTurnId,
          role: 'question',
          text: questions.join('\n'),
          questions,
          at: Date.now(),
        },
        {},
        'needs-input',
        { questionTurnId },
      )
      return
    }
    pushTurn(
      tabId,
      {
        id: questionTurnId,
        role: 'question',
        text: questions.join('\n'),
        questions,
        at: Date.now(),
      },
      {},
      'needs-input',
      { questionTurnId },
    )
  })
  window.api.chat.onError(({ tabId, sessionId, message }) => {
    applyError(tabId, sessionId, message)
  })
  window.api.chat.onNotice(({ tabId, sessionId, message }) => {
    applyNotice(tabId, sessionId, message)
  })
  // External caller (Web Remote / admin HTTP route / MCP tool, PRD 753)
  // pushing a prompt into an open tab's queue from outside the renderer. The
  // target id may be either an open SessionTab id or an Epic (PromptSession)
  // id — a scheduler-originated status prompt (scheduler.cjs's
  // notifyOriginatingTab) can carry either, since a PRD dispatched straight
  // from an Epic's own composer never had a SessionTab in the first place.
  // Resolves the live sessionId/cwd from whichever store actually has it and
  // hands off to the SAME send() path a manual composer submit uses — no
  // separate queuing logic. A completed/archived Epic is refused outright
  // (its claudeSessionId is dead, see CLAUDE.md); the mutual-exclusivity
  // Terminal guard in send() (PRD 831) still applies since we pass the same
  // tabId an Epic's Terminal attachment is keyed by. No-ops (with a log line
  // naming both lookups) if neither an open tab nor a known Epic matches.
  window.api.chat.onExternalSend(({ tabId, prompt, sessionId, cwd, requestId, humanRelay }) => {
    // Ambient Agent voice: the owner's own dictated words, sent as a human prompt.
    const via = humanRelay === 'ambient' ? { origin: 'human' as const } : { external: true }
    const report = (result: ChatExternalSendOutcome): void => {
      if (typeof requestId !== 'string') return
      try {
        void window.api?.chat?.reportExternalSendResult?.({ requestId, ...result })?.catch?.(() => {})
      } catch {
        // reporting is best-effort; never let it break the send path
      }
    }
    const tab = useSessions.getState().tabs.find((t) => t.id === tabId)
    if (tab) {
      report(useChat.getState().send({ tabId, sessionId: tab.sessionId, cwd: tab.cwd, prompt, ...via }))
      return
    }
    const epic = usePromptSessions.getState().sessions[tabId]
    if (epic) {
      if (epic.status === 'completed') {
        window.api?.logs?.write(
          'chat',
          'warn',
          `external send ignored: Epic ${tabId} is completed/archived — its claudeSessionId is dead`,
        )
        report({ disposition: 'refused', reason: 'completed' })
        return
      }
      report(useChat.getState().send({ tabId, sessionId: epic.claudeSessionId, cwd: epic.cwd, prompt, ...via }))
      return
    }
    // Epic not loaded in this renderer yet (e.g. another project): main already
    // resolved and active-checked it, so trust the payload.
    if (typeof sessionId === 'string' && sessionId && typeof cwd === 'string' && cwd) {
      report(useChat.getState().send({ tabId, sessionId, cwd, prompt, ...via }))
      return
    }
    window.api?.logs?.write(
      'chat',
      'warn',
      `external send ignored: ${tabId} matches neither an open tab nor a known Epic`,
    )
    report({ disposition: 'refused', reason: 'unknown-target' })
  })
  // Main verified a human-requested cross-project proposal (crossProjectFeedback.cjs)
  // and stamped it — approve + start it without the button. Guarded: older
  // preloads / test harnesses lack the channel.
  if (typeof window.api?.promptSessions?.onInboundAutoApprove === 'function') {
    window.api.promptSessions.onInboundAutoApprove(({ cwd, epicId }) => {
      void autoApproveInbound(cwd, epicId)
    })
  }
}
