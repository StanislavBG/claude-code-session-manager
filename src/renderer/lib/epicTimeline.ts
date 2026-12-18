import type { ChatTurn } from '../state/chat'
import type { PromptSessionEvent } from '../state/promptSessions'
import { visibleFeedTurns } from '../components/ChatTranscriptTurn'
import { splitStopSignal } from './stopSignal'
import { isToolFamilyKind } from './chatSignals'
import { filterTurnsByVerbosity, type ChatVerbosity } from './chatVerbosity'
import { questionCardStates, type QuestionCardState } from './questionCardState'
import { bareSlug } from './depSlugResolve'

export type ValidationVerdict = 'unvalidated' | 'validating' | 'verified' | 'refuted'
export type PrdOutcome = NonNullable<PromptSessionEvent['outcome']>
export type TimelineEvent = PromptSessionEvent & { kind: 'prd_created' | 'closed' | 'response' }

export type TimelineItem =
  | {
      kind: 'turn'
      at: number
      turn: ChatTurn
      /** Index within `visibleTurns`. */
      index: number
      /** Same value nearestPrecedingUserPrompt(visibleTurns, index) yields. */
      precedingUserPrompt: string | undefined
      /** Set on role 'question' turns only — whether the card is still the live ask. */
      questionCardState?: QuestionCardState
      /** Assistant turns only: the run of tool_use/tool_result event turns
       *  that follows this reply, folded onto it (count + tool names). */
      toolTurns?: { count: number; names: string[] }
      /** Assistant turns only: thinking event turns in that same run. */
      thinkingCount?: number
    }
  | { kind: 'event'; at: number; event: TimelineEvent }

export interface EpicTimeline {
  visibleTurns: ChatTurn[]
  hiddenCount: number
  revealLevel: ReturnType<typeof filterTurnsByVerbosity>['revealLevel']
  /** Keyed by bareSlug(prdSlug) — look it up the same way. */
  latestValidationBySlug: Map<string, ValidationVerdict>
  /** Keyed by bareSlug(prdSlug): the outcome of the newest response event
   *  carrying both a prdSlug and an outcome — what a PRD finished as, still
   *  known after its queue row is gone. */
  latestOutcomeBySlug: Map<string, PrdOutcome>
  timeline: TimelineItem[]
  /** Index in `visibleTurns` of the last assistant turn, or -1. */
  lastAssistantIndex: number
}

/**
 * Pure derivation of the Epic Discussion timeline (chat turns + audit events).
 * Depends only on `turns`, `sessionEvents`, `verbosity` — never on the live
 * stream — so callers memoize it on those. Time O(n log n) (final sort; the
 * rest is O(n) single passes, including the preceding-user-prompt lookup that
 * was O(n²) via indexOf per turn). Space O(n).
 */
export function buildEpicTimeline(
  turns: ChatTurn[],
  sessionEvents: PromptSessionEvent[],
  verbosity: ChatVerbosity,
): EpicTimeline {
  const feed = visibleFeedTurns(turns)
  const { visible: visibleTurns, hiddenCount, revealLevel } = filterTurnsByVerbosity(feed, verbosity)
  const attached = attachToolRuns(feed)

  // One forward pass: index, preceding-user-prompt (nearest non-event turn's
  // text when it is a user turn), and the last assistant index.
  // Computed over the unfiltered `turns` so a hidden human reply or newer
  // question still closes an older card.
  const cardStates = questionCardStates(turns)
  const turnItems: TimelineItem[] = new Array(visibleTurns.length)
  let lastAssistantIndex = -1
  let prevNonEvent: ChatTurn | undefined
  for (let i = 0; i < visibleTurns.length; i++) {
    const t = visibleTurns[i]
    turnItems[i] = {
      kind: 'turn',
      at: t.at,
      turn: t,
      index: i,
      precedingUserPrompt: prevNonEvent?.role === 'user' ? prevNonEvent.text : undefined,
      questionCardState: t.role === 'question' ? cardStates.get(t.id) : undefined,
    }
    const att = t.role === 'assistant' ? attached.get(t) : undefined
    if (att) {
      const item = turnItems[i] as Extract<TimelineItem, { kind: 'turn' }>
      if (att.count > 0) item.toolTurns = { count: att.count, names: att.names }
      if (att.thinking > 0) item.thinkingCount = att.thinking
    }
    if (t.role === 'assistant') lastAssistantIndex = i
    if (t.role !== 'event') prevNonEvent = t
  }

  // A completed turn's 'response' event duplicates an already-rendered
  // assistant turn (compared on the stop-signal-stripped text); drop those.
  const assistantTurnTexts = new Set<string>()
  for (const t of turns) {
    if (t.role === 'assistant') assistantTurnTexts.add(splitStopSignal(t.text)?.body ?? t.text)
  }
  const isDuplicateResponseEvent = (e: PromptSessionEvent): boolean => {
    if (!e.text) return false
    if (assistantTurnTexts.has(e.text)) return true
    // appendResponseEvent truncates with a trailing '…' — match the prefix too.
    if (e.text.endsWith('…')) {
      const prefix = e.text.slice(0, -1)
      for (const text of assistantTurnTexts) {
        if (text.startsWith(prefix)) return true
      }
    }
    return false
  }

  // Keyed by bareSlug: a PRD's finish event carries the numbered slug
  // (3309-x) but the validator's verdict carries the bare one (x). Later
  // events overwrite earlier ones for the same PRD.
  const latestValidationBySlug = new Map<string, ValidationVerdict>()
  const latestOutcomeBySlug = new Map<string, PrdOutcome>()
  const eventItems: TimelineItem[] = []
  for (const e of sessionEvents) {
    if (e.kind === 'response' && e.prdSlug && e.validation) latestValidationBySlug.set(bareSlug(e.prdSlug), e.validation)
    if (e.kind === 'response' && e.prdSlug && e.outcome) latestOutcomeBySlug.set(bareSlug(e.prdSlug), e.outcome)
    if (e.kind === 'prd_created' || e.kind === 'closed' || (e.kind === 'response' && !isDuplicateResponseEvent(e))) {
      eventItems.push({ kind: 'event', at: Date.parse(e.at), event: e as TimelineEvent })
    }
  }

  const timeline = [...turnItems, ...eventItems].sort((a, b) => a.at - b.at)
  return { visibleTurns, hiddenCount, revealLevel, latestValidationBySlug, latestOutcomeBySlug, timeline, lastAssistantIndex }
}

function toolNameOf(t: ChatTurn): string {
  return t.signal?.tool?.label || t.kind || 'tool'
}

/**
 * For each assistant turn, the run of tool_use/tool_result/thinking event
 * turns that directly follows it (until the next non-event turn or a
 * different event kind). tool_use names are listed once each, in order;
 * tool_result turns are not counted separately (they answer a tool_use).
 * Computed over the full deduped feed so it is level-independent.
 */
function attachToolRuns(feed: ChatTurn[]): Map<ChatTurn, { count: number; names: string[]; thinking: number }> {
  const out = new Map<ChatTurn, { count: number; names: string[]; thinking: number }>()
  let owner: { count: number; names: string[]; thinking: number } | null = null
  for (const t of feed) {
    if (t.role === 'assistant') {
      owner = { count: 0, names: [], thinking: 0 }
      out.set(t, owner)
      continue
    }
    if (t.role !== 'event') { owner = null; continue }
    if (!owner) continue
    if (isToolFamilyKind(t.kind)) {
      owner.count++
      const n = toolNameOf(t)
      if (!owner.names.includes(n)) owner.names.push(n)
    } else if (t.kind === 'content_thinking') {
      owner.thinking++
    } else if (t.kind !== 'tool_result') {
      owner = null
    }
  }
  return out
}

export type UpdateTone = 'needs' | 'done' | 'neutral'
export type UpdateEventItem = Extract<TimelineItem, { kind: 'event' }>
export interface UpdatesGroup {
  kind: 'updates'
  /** Stable key: the first item's event id. */
  key: string
  at: number
  items: UpdateEventItem[]
  tone: UpdateTone
  summary: string
}
export type GroupedTimelineItem = TimelineItem | UpdatesGroup

/** Tone of one scheduler/validator update. */
export function updateTone(e: PromptSessionEvent): UpdateTone {
  if (e.outcome === 'failed' || e.outcome === 'needs_review' || e.validation === 'refuted') return 'needs'
  if (e.outcome === 'completed' || e.validation === 'verified') return 'done'
  return 'neutral'
}

/** One-line text of an update row. */
export function updateText(e: PromptSessionEvent): string {
  if (e.kind === 'prd_created') return `dispatched to PRD #${e.prdSlug ?? ''}`
  const line = (e.text ?? '').split('\n').map((l) => l.trim()).find((l) => l.length > 0)
  return line ?? (e.prdSlug ? `PRD ${e.prdSlug}` : 'update')
}

/** Notices that keep their own card at every level and split a run. */
function isGroupable(e: TimelineEvent): boolean {
  if (e.kind === 'prd_created') return true
  if (e.kind !== 'response') return false
  if (e.notice === 'job-not-queued' || e.notice === 'owner-comment') return false
  if (e.notice === 'cross-project-reply' && (e.reply?.outcome === 'blocked' || e.reply?.outcome === 'question')) return false
  if ((e as { proposal?: unknown }).proposal) return false
  return true
}

/**
 * Collapse each run of consecutive groupable events (response + prd_created)
 * into one `updates` group. Turns, `closed` events and never-grouped notices
 * end a run and pass through unchanged. Pure, O(n); apply after the memoised
 * buildEpicTimeline.
 */
export function groupUpdateRuns(items: TimelineItem[]): GroupedTimelineItem[] {
  const out: GroupedTimelineItem[] = []
  let run: UpdateEventItem[] = []
  const flush = () => {
    if (run.length === 0) return
    const tones = run.map((i) => updateTone(i.event))
    const last = tones[tones.length - 1]
    out.push({
      kind: 'updates',
      key: run[0].event.id,
      at: run[0].at,
      items: run,
      tone: tones.includes('needs') ? 'needs' : last === 'done' ? 'done' : 'neutral',
      summary: updateText(run[run.length - 1].event),
    })
    run = []
  }
  for (const it of items) {
    if (it.kind === 'event' && isGroupable(it.event)) { run.push(it); continue }
    flush()
    out.push(it)
  }
  flush()
  return out
}
