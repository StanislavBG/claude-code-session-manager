import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useChat, attachTranscriptFeed, detachTranscriptFeed, type ChatTurn } from '../../state/chat'
import { buildEpicTimeline, groupUpdateRuns, updateTone, updateText, type TimelineEvent } from '../../lib/epicTimeline'
import { FoldLine, FoldTimeline } from '../chat/FoldLine'
import { bareSlug } from '../../lib/depSlugResolve'
import { usePromptSessions, type PromptSession, type PromptSessionEvent } from '../../state/promptSessions'
import { useScheduleState } from '../../state/scheduleState'
import { useEpicUsage } from '../../state/epicUsage'
import { useEpicTerminal, isWebRemote, WEB_TERMINAL_TOOLTIP, type EpicTerminalMode } from '../../state/epicTerminal'
import { EpicTerminalPane } from './EpicTerminalPane'
import { EpicAppPreview } from './EpicAppPreview'
import { EpicSessionActions } from './EpicSessionActions'
import { useCompleteSession } from './useCompleteSession'
import { EpicChangesView } from './EpicChangesView'
import { epicDisplayStatus, epicPrds, epicStats, openRefutations, splitTitleAndGoal, type ContextUse, type EpicSnapshots, type EpicPrd } from '../../lib/epicDerive'
import { CONTEXT_TONE, epicKindLabel, EpicAgentCliChip, EpicStartedByTag, EpicWorktreeChip, WORKTREE_TONE, InboundProposalCard } from './epic-primitives'
import { agentCliLabel } from '../../lib/agentCliCatalog'
import { useEffectiveModelInfo } from '../../lib/effectiveModelInfo'
import { formatEffectiveRuntimeLine, formatCompactRuntime } from './EffectiveRuntimeLine'
import { useBranch } from '../../lib/useBranch'
import { ChatPanelActivity, useChatPanel } from '../chat/ChatPanel'
import { inboundFeedbackOrigin, inboundSeriesSiblings } from '../../lib/epicOrigin'
import { EpicQueuePanel } from './EpicQueuePanel'
import { PrdStatusPill, SchBadge, verdictLabel, prdStatusFor, resolveValidatedStatus, STATUS_TONE, type PrdDisplayStatus } from '../tabs/scheduler/sched-primitives'
import { Turn, EventDivider, AMBER_TINT, AMBER_TEXT, briefTextFor, liveStepLabel } from '../ChatTranscriptTurn'
import { LiveStep } from '../chat/LiveStep'
import { SessionSummaryCard, splitHeadline, stripMarkdown, useReplySummaries, type SummaryChip } from '../chat/SessionSummaryCard'
import { extractFilePaths } from '../../lib/chatFileLinks'
import { openLinkifiedFilePath } from '../../lib/handleChatLinkClick'
import { splitStopSignal } from '../../lib/stopSignal'
import { scrollWithin } from '../../lib/scrollWithin'
import { EpicIntakeCard } from './EpicIntakeCard'
import { BackgroundBuildStatus } from './BackgroundBuildStatus'
import { BuildResultCard } from './BuildResultCard'
import { ArtifactReadyCard } from './ArtifactReadyCard'
import { CrossProjectReplyCard, CrossProjectReplyReceipt } from './CrossProjectReplyCard'
import { OwnerCommentCard } from './OwnerCommentCard'
import { useMacros } from '../../lib/useMacros'
import { openPrdSlug, openAgentLibrary } from '../../lib/epicNav'
import { StatusPill, chatToneFor, type ChatLiveState, type ChatTone } from '../chat/StatusPill'
import { DetailMenu, useDetailLevelKeys } from '../chat/DetailMenu'
import { RawLog, rawRowsFrom, type RawEvent, type RawLogRow, type RawTone } from '../chat/RawLog'
import { hasOpenQuestion, hasOpenFeedQuestion } from '../../lib/needsHuman'
import { AlmanacIcon } from '../layout/AlmanacIcon'
import { RunLogViewer } from '../tabs/plans/RunLogViewer'
import { formatAgo, formatDuration, formatTimingLabel } from '../../lib/formatTime'
import { renderChatMarkdown } from '../../lib/renderChatMarkdown'
import { toast } from '../../state/toast'
import { useScheduledPrds } from '../../lib/useScheduledPrds'
import type { ScheduleJob } from '../../../preload/api'
import { parseTranscriptTurns, selectNewTurns } from '../../lib/terminalHandoffTranscript'
import { useChatPrefs, resolveProjectVerbosity } from '../../state/chatPrefs'
import { EPIC_FEED_COLUMN_CLASS, SESSION_COLUMN_CLASS, SESSION_GUTTER_CLASS } from './feedColumn'
import { timeMarkerIdsFor, withTimeMarker } from './timeMarkers'
import {
  ASSISTANT_CLAMP_CHARS,
  showsToolStrip,
  showsInjectedPreamble,
  openingPromptClamp,
  foldsStartOpen,
} from '../../lib/chatVerbosity'

/**
 * Parses the Terminal session's own JSONL transcript, filters to turns not
 * already captured by the durable per-Epic store, and appends each through
 * promptSessionTranscript. Best-effort end to end — a missing/unreadable
 * transcript or an IPC failure resolves to 0 captured rather than throwing,
 * so returnToChat's placeholder fallback always has a safe count to render.
 * Returns the number of newly captured turns.
 */
async function captureTerminalHandoffTurns(cwd: string, epicId: string, sessionId: string): Promise<number> {
  try {
    const { turns: existingTurns } = await window.api.promptSessionTranscript.read(cwd, epicId)
    const lastCapturedAt = existingTurns.length > 0 ? existingTurns[existingTurns.length - 1].at : null
    const result = await window.api.promptSessions.readSessionTranscript({ cwd, sessionId })
    if (!result.exists || !result.text) return 0
    const parsed = parseTranscriptTurns(result.text)
    const fresh = selectNewTurns(parsed, lastCapturedAt)
    for (const turn of fresh) {
      await window.api.promptSessionTranscript.append(cwd, epicId, {
        role: turn.role,
        text: turn.text,
        at: turn.at,
      })
    }
    return fresh.length
  } catch {
    return 0
  }
}

/**
 * Right pane of the redesigned Epics workspace — header (status/kind/project
 * tags, title, goal, actions) + meta row + Discussion/PRDs/Runs view tabs.
 * Built from session-manager-operations/design-mocks/epics/DESIGN_SPEC.md
 * ("Right pane") + epics-mock.jsx's EpicDetail/Turn/ToolStrip, translated
 * from inline styles to Tailwind Almanac tokens.
 *
 * Supersedes PromptSessionConversation.tsx as the Epic conversation surface
 * (that file is retired by PRD 829, not here — keep it compiling until then).
 * The Discussion timeline reuses PromptSessionConversation's own merge logic
 * (chat turns + prd_created/closed events, sorted by time) and the shared
 * Turn renderer from ChatTranscriptTurn.tsx, extended behind a new prop
 * (toolStripVariant) rather than forked.
 *
 * PRDs/Runs tab real content is PRD 828's sibling — this file renders
 * placeholder empty states for both. The composer (827-epic-composer) and
 * New Epic card (827-new-epic-card) are separate wave siblings; this file
 * never renders a composer.
 */

const EMPTY_EVENTS: PromptSessionEvent[] = []

/** `35m` / `2h 10m` from a millisecond span. */
export function formatSummaryDuration(ms: number): string {
  const total = Math.max(0, Math.round((Number.isFinite(ms) ? ms : 0) / 60000))
  const h = Math.floor(total / 60)
  const m = total % 60
  return h > 0 ? `${h}h ${m}m` : `${m}m`
}

const HAS_EXTENSION = /\.[A-Za-z0-9]+$/

/** Up to 4 unique file paths with an extension mentioned across the last 3 assistant turns. */
export function summaryFilePaths(turns: readonly ChatTurn[]): string[] {
  const out: string[] = []
  const lastThree = turns.filter((t) => t.role === 'assistant').slice(-3)
  for (const t of lastThree) {
    for (const p of extractFilePaths(splitStopSignal(t.text)?.body ?? t.text)) {
      const base = p.split('/').pop() ?? p
      if (!HAS_EXTENSION.test(base) || out.includes(p)) continue
      out.push(p)
      if (out.length >= 4) return out
    }
  }
  return out
}
const EMPTY_JOBS: ScheduleJob[] = []
const EMPTY_TURNS: ChatTurn[] = []

type ViewKey = 'discussion' | 'prds' | 'runs' | 'changes'

/**
 * The Epic's h1, editable in place — the ONE surface where a session's title
 * can be corrected in its full view (the queue row's menu offers the same
 * rename against the same `renameEpic`). Deliberately title-only: the goal
 * paragraph below it is the session's first prompt, already sent to the
 * agent, so editing it would rewrite history without changing what ran.
 * Save is disabled until dirty + non-empty; ⌘/Ctrl+Enter saves, Escape cancels.
 * Title and goal are both height-capped with an inner scroll so a huge opening
 * prompt cannot crowd out the transcript — keep the clamp.
 */
function EpicTitle({ epicId, title, goal }: { epicId: string; title: string; goal: string }) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(title)
  const [saving, setSaving] = useState(false)
  const inputRef = useRef<HTMLInputElement | null>(null)
  // Cancel/unmount can beat an in-flight save — guard the post-await setState.
  const liveRef = useRef(true)
  useEffect(() => () => {
    liveRef.current = false
  }, [])

  const open = () => {
    setDraft(title)
    setEditing(true)
    // focus after the input actually mounts
    setTimeout(() => inputRef.current?.select(), 0)
  }

  const canSave = draft.trim().length > 0 && draft.trim() !== title.trim() && !saving

  const save = async () => {
    if (!canSave) return
    setSaving(true)
    try {
      await usePromptSessions.getState().renameEpic(epicId, draft, goal)
      if (liveRef.current) {
        setEditing(false)
        setSaving(false)
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
      if (liveRef.current) setSaving(false)
    }
  }

  if (!editing) {
    return (
      <div className="group flex min-w-0 flex-1 items-start gap-1.5">
        <h1
          className="m-0 min-w-0 flex-1 max-h-[max(2.6em,15vh)] overflow-y-auto overscroll-contain font-serif text-2xl font-semibold leading-tight text-fg"
          title={title}
          data-testid="epic-detail-title"
        >
          {title}
        </h1>
        <button
          type="button"
          onClick={open}
          title="Rename this session"
          aria-label="Rename this session"
          data-testid="epic-detail-title-edit"
          className="mt-1 shrink-0 rounded p-0.5 text-fg-faint opacity-0 transition-opacity hover:text-fg focus:opacity-100 group-hover:opacity-100"
        >
          <svg viewBox="0 0 16 16" width={13} height={13} aria-hidden="true">
            <path
              d="M11.5 2.5l2 2L6 12l-3 1 1-3 7.5-7.5z"
              fill="none"
              stroke="currentColor"
              strokeWidth={1.4}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </button>
      </div>
    )
  }

  return (
    <div
      className="flex items-center gap-1.5"
      onKeyDown={(ev) => {
        if (ev.key === 'Escape') {
          ev.stopPropagation()
          setEditing(false)
        } else if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') {
          ev.stopPropagation()
          void save()
        }
      }}
    >
      <input
        ref={inputRef}
        autoFocus
        type="text"
        value={draft}
        onChange={(ev) => setDraft(ev.target.value)}
        placeholder="Title"
        aria-label="Session title"
        data-testid="epic-detail-title-input"
        className="w-full min-w-0 rounded-md border border-rule bg-bg-elev px-2 py-1 font-serif text-2xl font-semibold leading-tight text-fg outline-none focus:border-accent"
      />
      <button
        type="button"
        onClick={() => setEditing(false)}
        disabled={saving}
        data-testid="epic-detail-title-cancel"
        className="shrink-0 rounded-md px-2.5 py-1 text-[11.5px] font-semibold text-fg-faint hover:text-fg disabled:opacity-40"
      >
        Cancel
      </button>
      <button
        type="button"
        onClick={() => void save()}
        disabled={!canSave}
        data-testid="epic-detail-title-save"
        className="shrink-0 rounded-md bg-accent px-2.5 py-1 text-[11.5px] font-semibold text-white disabled:opacity-40"
      >
        Save
      </button>
    </div>
  )
}

/**
 * PRD 3119 — opens Project Home for a finished build. Routes through the same
 * App.tsx `sm:navigate` → navigate() setter the left nav and the other Epic
 * jumps (lib/epicNav) use. The Epic is shown inside its own project's tab, so
 * the active tab's cwd is this Epic's cwd; ProjectHome keeps its Pages /
 * Videos sub-tab in local state with no deep link, so opening Project Home is
 * the whole action (buildOutput is accepted for when one exists).
 */
function openProjectHome(): void {
  window.dispatchEvent(new CustomEvent('sm:navigate', { detail: 'project-home' }))
}

/**
 * Renders a 'response' PromptSessionEvent — a bounded preview by default
 * (the in-memory event carries at most RESPONSE_EVENT_PREVIEW_MAX chars,
 * chat.ts). When the preview looks truncated (ends in the '…' chat.ts
 * appends), offers an expand toggle that lazily reads the durable per-Epic
 * transcript store for the full text of the assistant turn closest in time
 * to this event, rather than clipping it with no way to see the rest.
 */
const UPDATE_TIME_FMT = new Intl.DateTimeFormat('en-US', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'America/Los_Angeles' })
/** hh:mm in America/Los_Angeles for an updates-fold row. */
function formatUpdateTime(at: number): string {
  return Number.isFinite(at) ? UPDATE_TIME_FMT.format(at) : ''
}

function ResponseEvent({
  event,
  cwd,
  epicId,
}: {
  event: PromptSessionEvent
  cwd: string
  epicId: string
}) {
  const [expanded, setExpanded] = useState(false)
  const [fullText, setFullText] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const truncated = (event.text ?? '').endsWith('…')

  const onToggle = () => {
    if (!expanded && truncated && fullText === null && !loading) {
      setLoading(true)
      window.api.promptSessionTranscript
        .read(cwd, epicId)
        .then(({ turns }) => {
          const eventAt = Date.parse(event.at)
          const assistantTurns = turns.filter((t) => t.role === 'assistant')
          if (assistantTurns.length === 0) return
          const closest = assistantTurns.reduce((best, t) => {
            const bestDelta = Math.abs(Date.parse(best.at) - eventAt)
            const delta = Math.abs(Date.parse(t.at) - eventAt)
            return delta < bestDelta ? t : best
          })
          setFullText(closest.text)
        })
        .catch(() => {})
        .finally(() => setLoading(false))
    }
    setExpanded((v) => !v)
  }

  const displayText = expanded && fullText ? fullText : (event.text ?? '')
  const displayHtml = useMemo(() => renderChatMarkdown(displayText), [displayText])
  // PRD 3119 — a macro background build's finish notice (scheduler.cjs
  // notifyOriginatingTab, PRD 3116) renders as a DONE / FAILED card. Placed
  // after every hook above so the branch never changes hook order.
  if (event.notice === 'build-done' || event.notice === 'build-failed') {
    return <BuildResultCard event={event} cwd={cwd} epicId={epicId} onOpenProjectHome={openProjectHome} />
  }
  // An 'artifact-ready' notice (lib/epic/artifactNotice.cjs) — after every hook above too.
  if (event.notice === 'artifact-ready') {
    return <ArtifactReadyCard event={event} cwd={cwd} />
  }
  // A reply from another project (feedback_reply) and the sender's receipt —
  // also after every hook above, so hook order never changes.
  if (event.notice === 'owner-comment') {
    return <OwnerCommentCard event={event} />
  }
  if (event.notice === 'cross-project-reply') {
    return <CrossProjectReplyCard event={event} />
  }
  if (event.notice === 'cross-project-reply-sent') {
    return <CrossProjectReplyReceipt event={event} />
  }
  // A 'response' event with outcome 'needs_review' is written exclusively by
  // scheduler.cjs's flushDueReviewNotices once a parked job's self-heal ladder gives up or its
  // hold time passes — see that function's own doc comment. It is a
  // scheduler notice routed back to THIS Epic, not a status update, so it
  // gets its own amber treatment + an explicit marker rather than blending
  // into ordinary assistant prose or the neutral STATUS_TONE.needs_review
  // pill used elsewhere for PRD status chips.
  // PRD 2950 — macros:dispatch-job (macroJobIpc.cjs) appends this when a
  // macro's background build could not be queued for this Epic, so the Epic
  // never reads as a silently running session. Distinct from the needs_review
  // scheduler notice: no PRD ever existed.
  const isJobNotQueued = event.notice === 'job-not-queued'
  const isSchedulerNotice = !isJobNotQueued && event.outcome === 'needs_review'
  // PRD 987 — fold the Epic's own validation verdict (PRD 986's
  // event.validation) into the tone: a job that self-reported 'completed'
  // but hasn't been verified by this Epic renders in the neutral CLAIMED
  // tone, never green on its own say-so.
  const validatedStatus = event.outcome && !isSchedulerNotice
    ? resolveValidatedStatus(event.outcome, event.validation)
    : null
  const tone = validatedStatus ? STATUS_TONE[validatedStatus] : null
  const accessibleLabel = isJobNotQueued
    ? `Notice — build not queued: ${event.text ?? ''}`
    : isSchedulerNotice
    ? `Scheduler notice from a stopped PRD${event.prdSlug ? ` (PRD ${event.prdSlug})` : ''}: ${event.text ?? ''}`
    : event.prdSlug && tone
      ? `PRD ${event.prdSlug} — ${tone.label}`
      : undefined

  return (
    <div
      data-testid={isJobNotQueued ? 'epic-job-not-queued-notice' : 'epic-response-event'}
      aria-label={accessibleLabel}
      className={`break-words text-center text-[11px] ${
        isJobNotQueued || isSchedulerNotice
          ? `border ${AMBER_TINT} ${AMBER_TEXT} rounded-lg px-2.5 py-1.5`
          : tone
            ? `${tone.bg} ${tone.text} rounded-lg px-2 py-1`
            : 'text-fg-faint'
      }`}
    >
      {isJobNotQueued && (
        <div
          className={`mb-1 flex items-center justify-center gap-1.5 font-mono text-[10px] font-semibold uppercase tracking-wide ${AMBER_TEXT}`}
          data-testid="epic-job-not-queued-marker"
        >
          <span aria-hidden="true">⚠️</span>
          Build not queued
        </div>
      )}
      {isSchedulerNotice && (
        <div
          className={`mb-1 flex items-center justify-center gap-1.5 font-mono text-[10px] font-semibold uppercase tracking-wide ${AMBER_TEXT}`}
          data-testid="epic-response-question-marker"
        >
          <span aria-hidden="true">⚠️</span>
          Scheduler notice — PRD stopped
        </div>
      )}
      <span aria-hidden="true">— </span>
      {/* Reuses the same renderChatMarkdown() the Discussion timeline's chat
       *  Turn bubbles render through (ChatTranscriptTurn.tsx) so a PRD result
       *  containing markdown (bold, code, lists) formats instead of showing
       *  literal asterisks/backticks. marked can emit any of <p>/<ul>/<ol>/
       *  <pre>/<blockquote>/<h1-6>/<table> depending on the source text —
       *  the blanket `[&_*]:inline [&_*]:m-0` override forces every one of
       *  them inline with no margin so this stays a single-line, centered
       *  '— ... —' event even for markdown well beyond a stray paragraph,
       *  rather than only guarding the one <p> case a hand-picked selector
       *  list would miss. */}
      <span
        data-testid="epic-response-event-text"
        className="prose-chat inline [&_*]:m-0 [&_*]:inline"
        dangerouslySetInnerHTML={{ __html: displayHtml }}
      />
      <span aria-hidden="true"> —</span>
      {truncated && (
        <button
          type="button"
          onClick={onToggle}
          className="ml-1.5 text-accent hover:underline"
          data-testid="epic-response-event-toggle"
        >
          {loading ? 'loading…' : expanded ? 'show less' : 'show more'}
        </button>
      )}
    </div>
  )
}

function EmptyPlaceholder({ text }: { text: string }) {
  return (
    <div className="rounded-xl border border-dashed border-rule px-6 py-8 text-center text-sm leading-relaxed text-fg-faint">
      {text}
    </div>
  )
}

// Relative ages per the mock's EMeta ("opened 2 days ago · last activity
// 26m ago") — absolute timestamps read as a log, not an almanac.
function formatWhen(value: string | number): string {
  const d = new Date(value)
  return Number.isNaN(d.getTime()) ? '—' : formatAgo(d.getTime(), Date.now())
}

/** A PRD file with no matching queue.json job row reads 'draft'
 *  (epicPrds.status carries the raw ScheduleJobStatus otherwise) — map the
 *  one status word STATUS_TONE doesn't key on ('pending') to its Almanac
 *  display name ('queued') rather than forking a second tone table. A
 *  human-cancelled PRD (EpicPrd.cancelled, main's flag) reads 'cancelled',
 *  never the 'failed' its raw status carries. */
function prdPillStatus(prd: Pick<EpicPrd, 'status' | 'cancelled'>): PrdDisplayStatus {
  if (prd.cancelled === true) return 'cancelled'
  return prd.status === 'pending' ? 'queued' : (prd.status as PrdDisplayStatus)
}

/** Lazy, cached PRD line count — no field for this on EpicPrd/PrdListItem,
 *  so this reads the file body via schedule.readPrd on first render of each
 *  slug and remembers the result module-wide (cards remount often as the
 *  Epic list re-groups/re-sorts). Absent in test mocks that don't stub
 *  readPrd — guarded, so those cards just render without a line count. */
const prdLineCountCache = new Map<string, number | null>()

function usePrdLineCount(slug: string): number | null {
  const [count, setCount] = useState<number | null>(() => prdLineCountCache.get(slug) ?? null)

  useEffect(() => {
    const cached = prdLineCountCache.get(slug)
    if (cached !== undefined) {
      setCount(cached)
      return
    }
    if (typeof window.api?.schedule?.readPrd !== 'function') return
    let cancelled = false
    window.api.schedule
      .readPrd(slug)
      .then((res) => {
        const lines = res.ok && res.text ? res.text.split('\n').length : null
        prdLineCountCache.set(slug, lines)
        if (!cancelled) setCount(lines)
      })
      .catch(() => {
        prdLineCountCache.set(slug, null)
        if (!cancelled) setCount(null)
      })
    return () => {
      cancelled = true
    }
  }, [slug])

  return count
}

function PrdCard({ prd }: { prd: EpicPrd }) {
  const lineCount = usePrdLineCount(prd.slug)
  return (
    <div
      className="grid grid-cols-[18px_minmax(0,1fr)_auto] items-start gap-3 rounded-xl border border-line bg-bg-hi p-3.5"
      data-testid="epic-prd-card"
    >
      <span className="mt-0.5 text-accent" aria-hidden="true">
        <AlmanacIcon name="file" size={16} />
      </span>
      <span className="min-w-0">
        <span className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-[12.5px] font-semibold text-fg">{prd.slug}</span>
          <PrdStatusPill status={prdPillStatus(prd)} />
          {prd.archived && (
            <span
              className="text-[11px] font-semibold text-fg-faint"
              data-testid="epic-prd-archived-tag"
              title="This PRD's source file has been archived — its job already ran to completion"
            >
              archived
            </span>
          )}
          {lineCount !== null && (
            <span className="font-mono text-[11px] text-fg-faint" data-testid="epic-prd-line-count">
              {lineCount} lines
            </span>
          )}
        </span>
        {prd.title && <span className="mt-1 block text-[12.5px] leading-relaxed text-fg-faint">{prd.title}</span>}
      </span>
      <button
        type="button"
        onClick={() => openPrdSlug(prd.slug)}
        title={`Open PRD "${prd.slug}" in Scheduler`}
        data-testid="epic-prd-open"
        className="inline-flex items-center text-fg-faint hover:text-fg-dim"
      >
        <AlmanacIcon name="arrowright" size={15} />
      </button>
    </div>
  )
}

function RunCard({ job }: { job: ScheduleJob }) {
  const [showLog, setShowLog] = useState(false)
  const startedMs = job.startedAt ? Date.parse(job.startedAt) : null
  const finishedMs = job.finishedAt ? Date.parse(job.finishedAt) : null
  const runtime =
    startedMs !== null && finishedMs !== null
      ? formatTimingLabel(finishedMs - startedMs)
      : startedMs !== null && job.status === 'running'
        ? formatDuration(Date.now() - startedMs)
        : null

  return (
    <div className="grid gap-2 rounded-xl border border-line bg-bg-hi p-3.5" data-testid="epic-run-card">
      <div className="flex flex-wrap items-center gap-2.5">
        <span className="font-mono text-[12.5px] font-semibold text-fg">{job.slug}</span>
        <SchBadge status={job.status} />
        {runtime && <span className="font-mono text-[11px] text-fg-faint">{runtime}</span>}
        {job.exitCode !== null && <span className="font-mono text-[11px] text-fg-faint">exit {job.exitCode}</span>}
        {job.verifierVerdict && (
          <span className="font-mono text-[11px] text-fg-faint">{verdictLabel(job.verifierVerdict)}</span>
        )}
        {job.runId && (
          <button
            type="button"
            onClick={() => setShowLog(true)}
            data-testid="epic-run-view-log"
            className="ml-auto text-[11.5px] font-semibold text-fg-dim hover:text-fg"
          >
            View log →
          </button>
        )}
      </div>
      <div className="flex flex-wrap gap-3 font-mono text-[11px] text-fg-faint">
        <span>started {startedMs !== null ? formatAgo(startedMs, Date.now()) : '—'}</span>
        <span>finished {finishedMs !== null ? formatAgo(finishedMs, Date.now()) : '—'}</span>
      </div>
      {showLog && job.runId && (
        <RunLogViewer runId={job.runId} slug={job.slug} title={job.title || job.slug} onClose={() => setShowLog(false)} />
      )}
    </div>
  )
}

/** A finished run whose job row already left queue.json — synthesized from
 *  the Epic's archived PRD (PRD 3118). No runId survives, so no log link. */
function FinishedRunCard({ prd }: { prd: EpicPrd }) {
  const status: PrdDisplayStatus = prd.status === 'failed' ? 'failed' : 'completed'
  return (
    <div className="grid gap-2 rounded-xl border border-line bg-bg-hi p-3.5" data-testid="epic-run-card" data-finished="true">
      <div className="flex flex-wrap items-center gap-2.5">
        <span className="font-mono text-[12.5px] font-semibold text-fg">{prd.slug}</span>
        <PrdStatusPill status={status} />
      </div>
      {prd.title && prd.title !== prd.slug && <div className="text-[12.5px] text-fg-dim">{prd.title}</div>}
    </div>
  )
}

/** Header meta-line state phrase per chat tone (design: chat-redesign 02). */
export function headerStatePhrase(tone: ChatTone, openQuestions: number, finishedWhen: string | null, startedAt: number | null = null, now: number = Date.now()): string {
  switch (tone) {
    case 'needs': {
      const n = Math.max(1, openQuestions)
      return `${n} question${n === 1 ? '' : 's'} waiting`
    }
    case 'working': return startedAt === null ? 'running' : `started ${Math.max(0, Math.floor((now - startedAt) / 60000))}m ago`
    case 'waiting': return 'waiting'
    case 'done': return finishedWhen ? `finished ${finishedWhen}` : 'finished'
    case 'problem': return 'a check failed'
  }
}

/** Latest activity timestamp across the Epic's audit events + chat turns,
 *  falling back to the Epic's own createdAt when neither has fired yet. */
function lastActivityAt(session: PromptSession, events: PromptSessionEvent[], turns: { at: number }[]): number {
  const times = [
    ...events.map((e) => Date.parse(e.at)),
    ...turns.map((t) => t.at),
  ].filter((n) => !Number.isNaN(n))
  if (!times.length) return Date.parse(session.createdAt)
  return Math.max(...times)
}

interface Props {
  promptSession: PromptSession
  /** Wired from EpicsWorkspace (the shared parent of this component and the
   *  sibling EpicComposer) — forwarded to every Turn rendered in the
   *  Discussion timeline so its hover "Quote" button can seed the composer's
   *  reply-context strip. Omitted entirely for callers with no composer to
   *  seed. */
  onQuote?: (text: string) => void
}

/**
 * Plain underlined text tabs for the Discussion/PRDs/Runs switch — local to
 * EpicDetail (not the shared ViewTabs.tsx pill switcher other screens use;
 * this surface's target design is a text-tab row, not a bordered pill group).
 */
function DetailTabs({
  options,
  active,
  onChange,
}: {
  options: { key: ViewKey; label: string }[]
  active: ViewKey
  onChange: (v: ViewKey) => void
}) {
  return (
    <div className="flex items-center gap-[22px]" role="tablist">
      {options.map(({ key, label }) => (
        <button
          key={key}
          type="button"
          role="tab"
          aria-selected={active === key}
          onClick={() => onChange(key)}
          className={`pb-1 text-[13px] ${active === key ? 'border-b-2 border-fg font-semibold text-fg' : 'text-fg-dim'}`}
        >
          {label}
        </button>
      ))}
    </div>
  )
}

/** Session facts moved out of the header into Activity ▸ About this session. */
function EpicAboutChips({ promptSession, context, contextUse }: { promptSession: PromptSession; context?: string | null; contextUse?: ContextUse | null }) {
  const { cwd } = promptSession
  const agentType = promptSession.agentType
  const developLoopOff = promptSession.developLoop === false
  const nonClaudeCli = agentCliLabel(promptSession.agentCli) !== null
  const runtimeInfo = useEffectiveModelInfo(cwd, agentType ?? null, { model: promptSession.model, effort: promptSession.effort })
  const branch = useBranch(cwd)
  const isCompleted = promptSession.status === 'completed'
  const worktreeBranch = !isCompleted ? promptSession.worktree?.branch ?? branch : null
  const worktreeStatus = promptSession.worktree?.status
  const branchText = worktreeBranch
    ? `${worktreeBranch}${worktreeStatus && worktreeStatus !== 'active' ? ` (${WORKTREE_TONE[worktreeStatus].label})` : ''}`
    : null
  return (
    <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-fg-dim">
      {agentType ? (
        <button
          type="button"
          onClick={() => openAgentLibrary(agentType)}
          title={`Agent: ${agentType}${runtimeInfo && !nonClaudeCli ? ` — ${formatEffectiveRuntimeLine(runtimeInfo).text}` : ''} — click to open on the Agents page`}
          data-testid="epic-agent-tag"
          className="hover:text-fg"
        >
          {runtimeInfo && !nonClaudeCli ? formatCompactRuntime(runtimeInfo) : agentType}
        </button>
      ) : (
        <span data-testid="epic-no-agent-chip" className="rounded border border-line px-1.5 py-px text-fg-faint">No agent</span>
      )}
      {!agentType && runtimeInfo && !nonClaudeCli && (
        <span data-testid="epic-runtime-line" title={formatEffectiveRuntimeLine(runtimeInfo).text}>
          {formatCompactRuntime(runtimeInfo)}
        </span>
      )}
      {developLoopOff && (
        <span data-testid="epic-develop-loop-off-chip" className="rounded border border-line px-1.5 py-px text-fg-faint">Develop loop off</span>
      )}
      {branchText && <span data-testid="epic-detail-branch">{branchText}</span>}
      {!isCompleted && <EpicWorktreeChip worktree={promptSession.worktree} small />}
      {context && (
        <span
          data-testid="epic-detail-context"
          className={contextUse ? CONTEXT_TONE[contextUse.level].text : undefined}
          title={
            contextUse
              ? `Context ${contextUse.used} of ${contextUse.window} tokens — re-read by every turn${contextUse.level === 'high' ? '; new work is better in a New Session' : ''}`
              : `Context ${context} tokens — re-read by every turn`
          }
        >
          {contextUse ? `context ${contextUse.pct}%` : `context ${context}`}
        </span>
      )}
    </div>
  )
}

/** The session's checkout while it has unmerged files; chat file links resolve
 *  there first, then in the project folder. */
export function liveWorktreeDir({ worktree }: PromptSession): string | undefined {
  return worktree && (worktree.status === 'active' || worktree.status === 'needs_merge_resolution') ? worktree.dir : undefined
}

export function EpicDetail(props: Props) {
  // Keyed by Epic so the detail view's own state resets on Epic change; the
  // side panel lives in EpicsWorkspace and keeps its tabs per session.
  return <EpicDetailInner key={props.promptSession.id} {...props} />
}

function EpicDetailInner({ promptSession, onQuote }: Props) {
  const panel = useChatPanel()
  const onOpenActivity = panel?.openActivity
  const epicId = promptSession.id
  const { cwd, claudeSessionId: sessionId } = promptSession
  const isCompleted = promptSession.status === 'completed'
  const linkCwd = liveWorktreeDir(promptSession)

  const chat = useChat((s) => s.chats[epicId])
  const hydrate = useChat((s) => s.hydrate)
  const sessions = usePromptSessions((s) => s.sessions)
  // Stored reference (or undefined) — never a freshly-built value.
  const epicUsage = useEpicUsage((s) => s.usage[epicId])
  const sessionEvents = usePromptSessions((s) => s.events[epicId]) ?? EMPTY_EVENTS
  const isInboundProposal = promptSession.status === 'proposed' && inboundFeedbackOrigin(promptSession) !== null
  const proposalSiblings = useMemo(
    () => (isInboundProposal ? inboundSeriesSiblings(promptSession, Object.values(sessions)) : []),
    [isInboundProposal, promptSession, sessions],
  )
  const markCompleted = usePromptSessions((s) => s.markCompleted)
  const reopenEpic = usePromptSessions((s) => s.reopenEpic)
  const [resuming, setResuming] = useState(false)
  const appendPromptSessionEvent = usePromptSessions((s) => s.appendPromptSessionEvent)
  const scheduleJobs = useScheduleState((s) => s.snapshot?.jobs) ?? EMPTY_JOBS

  const webRemote = isWebRemote()
  const mode = useEpicTerminal((s) => (webRemote ? 'chat' : (s.modes[epicId] ?? 'chat')))
  const setMode = useEpicTerminal((s) => s.setMode)
  const lastTurn = chat?.turns?.[chat.turns.length - 1]
  const lastErrorId = lastTurn?.role === 'error' ? lastTurn.id : null
  useEffect(() => {
    if (!webRemote || !lastErrorId) return
    toast.info('This message could not be sent from the web UI. Turn on remote control on the computer itself (Settings → Web remote) to send messages and run sessions from here.')
  }, [webRemote, lastErrorId])
  const setAttached = useEpicTerminal((s) => s.setAttached)

  // captureTerminalHandoffTurns previously ran ONLY on the explicit "Return
  // to Chat" click — an Epic left open in Terminal mode (app closed while
  // attached, or the user browses to a different Epic without ever toggling
  // back) silently dropped those turns from the durable transcript. Periodic
  // flush while attached, plus a flush on the effect's own cleanup (mode
  // change, epicId change, or unmount — the closure still holds the OLD
  // epicId/sessionId at that point), closes the gap without a capture on
  // every keystroke. Best-effort, same posture as the handoff call site.
  useEffect(() => {
    if (mode !== 'terminal') return
    const flush = () => {
      void captureTerminalHandoffTurns(cwd, epicId, sessionId)
    }
    const interval = window.setInterval(flush, 30_000)
    return () => {
      window.clearInterval(interval)
      flush()
    }
  }, [mode, cwd, epicId, sessionId])

  const [view, setView] = useState<ViewKey>('discussion')
  const prds = useScheduledPrds(cwd)
  const [markingCompleted, setMarkingCompleted] = useState(false)
  const completeNow = () => {
    setMarkingCompleted(true)
    // markCompleted kills the Epic's PTY and chat run; drop the terminal
    // attachment with it so a completed Epic can't leave chat.ts's send()
    // guard latched on a session that no longer exists.
    setAttached(epicId, false)
    setMode(epicId, 'chat')
    // markCompleted toasts and rolls its own state back on a rejected write —
    // nothing further to handle here beyond releasing the busy flag.
    void markCompleted(epicId, 'EpicDetail')
      .catch(() => {})
      .finally(() => setMarkingCompleted(false))
  }
  const completeSession = useCompleteSession({ cwd, epicId, complete: completeNow })
  const [goalExpanded, setGoalExpanded] = useState(false)
  // Header row the Purge confirm panel is portaled into (state, not a ref, so the portal re-renders once it mounts).
  const [purgeConfirmSlot, setPurgeConfirmSlot] = useState<HTMLDivElement | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    // JSONL transcript feed = the Chat view's source of truth (PRD
    // chat-feed-from-jsonl). Attach synchronously marks the tab hydrated so
    // the exchange-based hydrate() below no-ops (the JSONL replay is a strict
    // superset of the exchange store); hydrate() stays as the fallback for a
    // rejected subscription (attach rolls the marker back on failure, so the
    // NEXT mount hydrates from exchanges instead). The feed stays attached
    // across Chat↔Terminal mode switches (this component stays mounted), so
    // a Terminal stint's turns flow into the same feed with no duplication,
    // drop, or reorder — both views are the same claude session.
    attachTranscriptFeed({ tabId: epicId, cwd, sessionUuid: sessionId })
    void hydrate({ tabId: epicId, cwd, sessionId })
    return () => detachTranscriptFeed(epicId)
  }, [epicId])

  // Tab state resets to Discussion on every Epic change.
  useEffect(() => {
    setView('discussion')
    setGoalExpanded(false)
  }, [epicId])

  // Raw slices only — never derive inside the selector (zustand v5 compares
  // snapshots by reference; a freshly-built value re-renders forever).
  const globalVerbosity = useChatPrefs((s) => s.verbosity)
  const perProjectVerbosity = useChatPrefs((s) => s.perProject)
  const hydrateChatPrefs = useChatPrefs((s) => s.hydrate)
  const setProjectVerbosity = useChatPrefs((s) => s.setProjectVerbosity)
  useEffect(() => { void hydrateChatPrefs(cwd) }, [hydrateChatPrefs, cwd])
  useDetailLevelKeys((level) => setProjectVerbosity(cwd, level))
  const verbosity = resolveProjectVerbosity(globalVerbosity, perProjectVerbosity, cwd)
  const replySummaries = useReplySummaries(cwd, promptSession.claudeSessionId)

  const turns = chat?.turns ?? EMPTY_TURNS
  const running = chat?.running ?? false
  // role:'event' turns are JSONL transcript-feed events (mode, attachment,
  // queue-operation, tool_use, usage, …) — ChatTranscriptTurn.tsx's Turn
  // routes every one of them to a typed renderer (never filtered by kind).
  // visibleFeedTurns drops only the two permitted exact-duplicate cases: a
  // repeated ai-title and a last-prompt duplicating the preceding user turn.
  // Verbosity dial (lib/chatVerbosity.ts) is a pure DISPLAY filter applied
  // after dedup; the whole derivation lives in buildEpicTimeline, memoized on
  // turns/events/verbosity only so live-stream deltas never recompute it.
  const { visibleTurns, latestValidationBySlug, latestOutcomeBySlug, timeline, lastAssistantIndex } = useMemo(
    () => buildEpicTimeline(turns, sessionEvents, verbosity),
    [turns, sessionEvents, verbosity],
  )
  // Raw level: every turn (unfiltered chat.turns) + the Epic's scheduler
  // events, merged by time inside rawRowsFrom.
  const isRaw = verbosity === 'raw'
  const rawRows = useMemo(() => {
    if (!isRaw) return []
    const evs: RawEvent[] = []
    for (const e of sessionEvents) {
      if (e.kind !== 'response' && e.kind !== 'prd_created' && e.kind !== 'closed') continue
      const tone: RawTone = e.kind === 'closed'
        ? 'neutral'
        : e.validation === 'refuted' || e.outcome === 'failed' || e.outcome === 'needs_review'
          ? 'failed'
          : e.validation === 'verified' || e.outcome === 'completed'
            ? 'passed'
            : 'neutral'
      const text = e.kind === 'prd_created' ? `dispatched to PRD #${e.prdSlug ?? ''}` : e.kind === 'closed' ? 'epic closed' : (e.text ?? '')
      evs.push({ at: Date.parse(e.at), text, tone })
    }
    return rawRowsFrom(turns, evs)
  }, [isRaw, turns, sessionEvents])
  const onShowRaw = useCallback(() => setProjectVerbosity(cwd, 'raw'), [setProjectVerbosity, cwd])
  // Runs of scheduler/validator updates fold into one `N updates` line —
  // applied after the memoised derivation so its memo contract is unchanged.
  const groupedTimeline = useMemo(() => groupUpdateRuns(timeline), [timeline])
  // Coarse time markers (brief/standard only) — computed at render, never stored.
  const timeMarkerIds = useMemo(
    () => timeMarkerIdsFor(verbosity, visibleTurns),
    [verbosity, visibleTurns],
  )
  // Raw renderAfter: open question cards by turn id, built once per timeline.
  const openQuestions = useMemo(() => {
    const m = new Map<string, Extract<(typeof timeline)[number], { kind: 'turn' }>>()
    for (const t of timeline) if (t.kind === 'turn' && t.questionCardState === 'open') m.set(t.turn.id, t)
    return m
  }, [timeline])
  const [updateFoldOpen, setUpdateFoldOpen] = useState<Record<string, boolean>>({})
  const [revealedUpdates, setRevealedUpdates] = useState<Record<string, boolean>>({})
  const updatesStartOpen = foldsStartOpen(verbosity)
  const clampBodyChars = ASSISTANT_CLAMP_CHARS[verbosity]
  // The Epic's first user turn is its opening prompt (see
  // OPENING_PROMPT_CLAMP_CHARS) — a thin expandable line, not a wall of text.
  const openingClamp = openingPromptClamp(verbosity)
  // Tool cards are a level-1/2 affordance only; at 3–5 file changes still
  // surface through the separate attachment/edited_text_file event turns.
  const toolStripVariant = showsToolStrip(verbosity) ? ('collapsible' as const) : ('hidden' as const)
  // chatRunner's injected instruction blocks (lib/promptPreamble.ts) are
  // machinery, not conversation — collapsed behind a ≡ glyph everywhere
  // except the single loudest level, which means "show me the raw record".
  const injectedPreamble = showsInjectedPreamble(verbosity) ? ('shown' as const) : ('hidden' as const)
  useEffect(() => {
    // Discussion only — a running Epic must never yank the Changes (or
    // PRDs/Runs) view to the bottom on every stream delta.
    if (view !== 'discussion') return
    const el = scrollRef.current
    if (el) el.scrollTop = el.scrollHeight
    // Auto-scroll to bottom on Epic switch, on switching back to Discussion,
    // and as the live stream grows (chat?.stream.length keeps this firing
    // while a turn is still in flight, not just once it lands in `turns`).
  }, [epicId, view, timeline.length, running, chat?.stream.length])

  // Which open refutations main counts as repaired. Keyed on primitives; the
  // newest event id is needed because a repair's own VERIFIED event changes
  // neither the open slugs nor the queue rows.
  const openRefuted = openRefutations(sessionEvents)
  const openRefutedKey = openRefuted.length > 0 ? JSON.stringify(openRefuted) : ''
  const newestEventId = sessionEvents[sessionEvents.length - 1]?.id ?? ''
  const jobStatusKey = scheduleJobs
    .filter((j) => j.sourcePromptId === epicId)
    .map((j) => `${j.slug}:${j.status}`)
    .join('|')
  const [repairedAnswer, setRepairedAnswer] = useState<{ epicId: string; slugs: string[] } | null>(null)
  useEffect(() => {
    if (!openRefutedKey) {
      setRepairedAnswer(null)
      return
    }
    let stale = false
    // No answer (failed call, or a bridge without the method) keeps the refuted label.
    const settle = (slugs: string[] | undefined) => {
      if (!stale) setRepairedAnswer(slugs ? { epicId, slugs } : null)
    }
    Promise.resolve(window.api?.promptSessions?.repairedRefutations?.({ cwd, epicId }))
      .then((r) => settle(r?.repaired), () => settle(undefined))
    return () => { stale = true }
  }, [cwd, epicId, openRefutedKey, newestEventId, jobStatusKey])

  // Narrow chats snapshot: the derive helpers only index this Epic's own
  // entry, and subscribing to the whole `chats` record would re-render this
  // component on every streaming token of ANY chat (PRD 833 I6).
  const snapshots: EpicSnapshots = {
    sessions,
    chats: chat ? { [epicId]: chat } : {},
    jobs: scheduleJobs,
    prds,
    events: { [epicId]: sessionEvents },
    repaired: repairedAnswer?.epicId === epicId ? { [epicId]: repairedAnswer.slugs } : undefined,
    usage: epicUsage ? { [epicId]: epicUsage } : undefined,
  }
  // Background-build Epic = launched by a macro with `job` set (Demo Video,
  // Project Home pages, …): it never runs a chat turn, so the Discussion
  // carries a BackgroundBuildStatus line instead (useMacroLaunch.ts).
  const { macros } = useMacros()
  const sourceMacroId = promptSession.source?.macroId
  const isBackgroundBuild = useMemo(
    () => !!sourceMacroId && macros.some((m) => m.id === sourceMacroId && !!m.job),
    [macros, sourceMacroId],
  )
  const prdCreatedSlugs = useMemo(
    () => sessionEvents.flatMap((e) => (e.kind === 'prd_created' && e.prdSlug ? [e.prdSlug] : [])),
    [sessionEvents],
  )
  const buildNotQueued = useMemo(
    () => sessionEvents.some((e) => e.kind === 'response' && e.notice === 'job-not-queued'),
    [sessionEvents],
  )
  const status = epicDisplayStatus(epicId, snapshots)
  // Same live inputs as lib/chatStatus.ts.
  const liveChatState: ChatLiveState = chat?.running
    ? 'running'
    : hasOpenQuestion(chat?.ticketHistory) || hasOpenFeedQuestion(turns)
      ? 'needs-input'
      : 'idle'
  // One start time for the header phrase and the in-flight Turn's age.
  const liveStartedAt: number | null = useMemo(() => {
    const ticketStart = chat?.activeTicket?.startedAt
    if (typeof ticketStart === 'number') return ticketStart
    const toolStarts = (chat?.liveToolUses ?? [])
      .map((u) => u.startedAt)
      .filter((n): n is number => typeof n === 'number')
    return toolStarts.length ? Math.min(...toolStarts) : null
  }, [chat?.activeTicket?.startedAt, chat?.liveToolUses])
  // Raw level: the in-flight turn is rows too (stream text + live tool uses),
  // appended after the sorted log — never a Claude card.
  const liveRawRows = useMemo((): RawLogRow[] => {
    const at = liveStartedAt ?? Date.now()
    const rows: RawLogRow[] = []
    const stream = chat?.stream ?? ''
    if (stream) rows.push({ kind: 'turn', turn: { id: 'live-text', role: 'assistant', text: stream, at } })
    for (const trace of chat?.liveToolUses ?? []) rows.push({ kind: 'tool', trace, at: trace.startedAt ?? at })
    return rows
  }, [chat?.stream, chat?.liveToolUses, liveStartedAt])
  const rawLogRows = useMemo(
    () => (isRaw && liveRawRows.length ? [...rawRows, ...liveRawRows] : rawRows),
    [isRaw, rawRows, liveRawRows],
  )
  const chatTone = chatToneFor(status, liveChatState)
  const attachedPrds = epicPrds(epicId, snapshots)
  const isSummary = verbosity === 'summary'
  const summaryCard = useMemo(() => {
    if (!isSummary) return null
    const convo = turns.filter((t) => t.role === 'user' || t.role === 'assistant')
    const assistants = turns.filter((t) => t.role === 'assistant')
    const span = convo.length > 1 ? convo[convo.length - 1].at - convo[0].at : 0
    const lastReply = assistants.length ? (splitStopSignal(assistants[assistants.length - 1].text)?.body ?? assistants[assistants.length - 1].text) : ''
    const { headline, body } = splitHeadline(stripMarkdown(replySummaries.latest ?? lastReply))
    const toolCount = assistants.reduce((n, t) => n + (t.toolUses?.length ?? 0), 0)
    return {
      meta: `${convo.length} turn${convo.length === 1 ? '' : 's'} · ${formatSummaryDuration(span)}`,
      headline,
      body,
      files: summaryFilePaths(turns),
      toolCount,
      toolTurns: assistants.filter((t) => (t.toolUses?.length ?? 0) > 0).length,
    }
  }, [isSummary, turns, replySummaries.latest])
  const stats = epicStats(epicId, snapshots)

  // Job row is the source of truth for Runs (not the PRD join) so a job
  // whose PRD file was later archived still lists.
  const epicRuns = useMemo(() => scheduleJobs.filter((j) => j.sourcePromptId === epicId), [scheduleJobs, epicId])
  // A finished job leaves queue.json (PRD 3118), so this Epic's archived PRDs
  // with no live job row also list as finished runs — the live row wins on a
  // shared slug. Same sourcePromptId join the PRDs tab (epicPrds) uses.
  const finishedRuns = useMemo(() => {
    const liveSlugs = new Set(epicRuns.map((j) => j.slug))
    return epicPrds(epicId, { sessions: {}, chats: {}, jobs: epicRuns, prds }).filter(
      (p) => p.archived && !liveSlugs.has(p.slug),
    )
  }, [epicRuns, prds, epicId])
  const runsCount = epicRuns.length + finishedRuns.length

  const { title, goal } = splitTitleAndGoal(promptSession.goalText)

  // Title-row turn count: user+assistant turns only — `turns` also carries
  // 'event'/'question'/'error'/'notice' roles (transcript-feed ingestion),
  // which would inflate a reader-facing "N turns" count.
  const conversationTurnCount = turns.filter((t) => t.role === 'user' || t.role === 'assistant').length
  const openQuestionCount = Math.max(
    timeline.filter((item) => item.kind === 'turn' && item.questionCardState === 'open').length,
    (chat?.ticketHistory ?? []).filter((t) => t.status === 'needs-input').length,
  )
  const statePhrase = headerStatePhrase(
    chatTone,
    openQuestionCount,
    conversationTurnCount > 0 ? formatWhen(lastActivityAt(promptSession, sessionEvents, turns)) : null,
    liveStartedAt,
  )
  const metaTitle = [
    `opened ${formatWhen(promptSession.createdAt)}`,
    `${stats?.toolCalls ?? 0} tool calls`,
    stats?.tokens ? `${stats.tokens} tokens` : null,
    `session ${sessionId}`,
  ]
    .filter(Boolean)
    .join(' · ')

  const views: { key: ViewKey; label: string }[] = [
    { key: 'discussion', label: 'Discussion' },
    { key: 'prds', label: `PRDs ${attachedPrds.length}` },
    { key: 'runs', label: `Runs ${runsCount}` },
    { key: 'changes', label: 'Changes' },
  ]

  // Mutual exclusion: a chatRunner run in flight (or queued behind one) for
  // this Epic must finish before Terminal mode can attach the same
  // claudeSessionId — otherwise a headless resume and an interactive resume
  // would race on the same transcript.
  const chatBusy = running || (chat?.queuedPosition ?? 0) > 0
  const terminalDisabledReason = webRemote
    ? WEB_TERMINAL_TOOLTIP
    : chatBusy
    ? 'Chat is running or queued for this session — wait for it to finish before switching to Terminal.'
    : null

  // Returning to Chat (manual toggle or the pane reporting a PTY exit) records
  // a 'response'-kind marker on the Epic's event chain so the Discussion
  // thread's audit trail stays honest. The marker text is the real turns
  // captured from the Terminal session's transcript where available — the
  // 'Iterated in Terminal view' string below is only ever used as a fallback,
  // for when nothing parseable came back.
  const returnToChat = () => {
    // Explicit handoff back to Chat is the ONE place a Terminal-mode PTY is
    // torn down by the user (browsing to another Epic no longer kills it, so
    // the session survives). Chat and Terminal are mutually-exclusive views
    // over one claudeSessionId: the interactive claude has to be gone before
    // chatRunner may `--resume` the same session. Idempotent no-op when the
    // PTY already exited on its own.
    window.api.pty.kill(sessionId)
    setAttached(epicId, false)

    void captureTerminalHandoffTurns(cwd, epicId, sessionId).then((capturedCount) => {
      // Read the tail fresh rather than off the render-snapshotted
      // `sessionEvents` — appendPromptSessionEvent's tail-chain check needs
      // the CURRENT tail, not whatever was current when EpicDetail last
      // rendered.
      const liveEvents = usePromptSessions.getState().events[epicId] ?? []
      const tail = liveEvents[liveEvents.length - 1] ?? null
      if (!tail) return
      appendPromptSessionEvent(epicId, {
        kind: 'response',
        causedByEventId: tail.id,
        text:
          capturedCount > 0
            ? `Iterated in Terminal view (${capturedCount} turn${capturedCount === 1 ? '' : 's'} captured)` // real turns, not a fallback
            : 'Iterated in Terminal view', // fallback: nothing parseable was captured
      })
    })
    setMode(epicId, 'chat')
  }

  const onModeChange = (next: EpicTerminalMode) => {
    if (next === mode) return
    if (webRemote) return // no pty call from the browser build
    if (next === 'terminal') {
      // Re-read the LIVE chat state, not the render snapshot: a run can start
      // between the last render and this click (external send, dequeued
      // ticket, Web Remote prompt) — spawning a PTY then would double-attach
      // the claudeSessionId (PRD 833 I1).
      const live = useChat.getState().chats[epicId]
      const liveBusy = Boolean(live?.running) || (live?.queuedPosition ?? 0) > 0
      if (terminalDisabledReason || liveBusy) {
        toast.info('Chat is running or queued for this session — wait for it to finish before switching to Terminal.')
        return
      }
      setMode(epicId, 'terminal')
      return
    }
    returnToChat()
  }

  return (
    <section className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-bg" data-testid="epic-detail">
      {/* The size container DetailMenu's cqw width reads. z-10 keeps its open menu above the scroller below,
          whatever stacking context the container makes. */}
      <header className={`relative z-10 shrink-0 border-b border-line pt-3 [container-type:inline-size] ${SESSION_GUTTER_CLASS}`}>
        {/* Tags sit above the row so the title h1 and the actions share one row at every level. */}
        <div className="mb-1 flex min-w-0 items-center gap-2" data-testid="epic-detail-tags">
          <StatusPill tone={chatTone} />
          <span className="flex min-w-0 items-center gap-1.5 truncate text-[13px] text-fg-dim" data-testid="epic-detail-meta-line" title={metaTitle}>
            {promptSession.tag && <span data-testid="epic-detail-kind">{epicKindLabel(promptSession.tag)}</span>}
            <EpicAgentCliChip cli={promptSession.agentCli} model={promptSession.agentCliModel} />
            <EpicStartedByTag epic={promptSession} />
            <span data-testid="epic-detail-state-phrase">{`${promptSession.tag ? '· ' : ''}${statePhrase} · ${conversationTurnCount} turn${conversationTurnCount === 1 ? '' : 's'}`}</span>
          </span>
        </div>
        <div className="flex flex-wrap items-start gap-x-3.5 gap-y-2" data-testid="epic-detail-header-row">
          <div className="min-w-[min(60%,520px)] flex-1">
            <div className="flex min-w-0 items-baseline gap-2 font-serif text-[20px] font-semibold" style={{ fontFamily: 'Newsreader, serif' }}>
              <EpicTitle epicId={epicId} title={title} goal={goal} />
            </div>
            {/* Read-only by design: this paragraph is the session's first
                prompt, already sent — see EpicTitle's header comment. */}
            {goal && (
              <div className="mt-1 flex min-w-0 items-baseline gap-2" data-testid="epic-detail-goal-row">
                <p
                  className={`m-0 min-w-0 flex-1 text-[13.5px] leading-relaxed text-fg-dim ${goalExpanded ? '' : 'line-clamp-1'}`}
                  data-testid="epic-detail-goal"
                >
                  {goal}
                </p>
                {goal.length > 120 && (
                  <button
                    type="button"
                    onClick={() => setGoalExpanded((v) => !v)}
                    data-testid="epic-detail-goal-more"
                    className="shrink-0 text-[11px] font-semibold text-accent hover:underline"
                  >
                    {goalExpanded ? 'less' : 'more'}
                  </button>
                )}
              </div>
            )}
          </div>
          <div className="ml-auto flex max-w-full shrink-0 flex-wrap items-center justify-end gap-0.5" data-testid="epic-detail-actions">
            {onOpenActivity && (
              <button
                type="button"
                onClick={onOpenActivity}
                data-testid="epic-activity-open"
                className="rounded-md px-2 py-1.5 text-xs font-semibold text-fg-dim hover:bg-hi"
              >
                Activity
              </button>
            )}
            {!isCompleted && (
              <div
                className="inline-flex items-center gap-0.5 rounded-md border border-line bg-bg-hi p-0.5"
                data-testid="epic-mode-toggle"
              >
                <button
                  type="button"
                  onClick={() => onModeChange('chat')}
                  aria-pressed={mode === 'chat'}
                  data-testid="epic-mode-chat"
                  className={`rounded px-2 py-1 text-xs font-semibold ${mode === 'chat' ? 'bg-bg text-fg shadow-sm' : 'text-fg-faint hover:text-fg-dim'}`}
                >
                  Chat
                </button>
                <button
                  type="button"
                  onClick={() => onModeChange('terminal')}
                  aria-pressed={mode === 'terminal'}
                  disabled={Boolean(terminalDisabledReason)}
                  title={terminalDisabledReason ?? 'Switch to an interactive terminal for this session'}
                  data-testid="epic-mode-terminal"
                  className={`rounded px-2 py-1 text-xs font-semibold disabled:cursor-not-allowed disabled:opacity-50 ${mode === 'terminal' ? 'bg-bg text-fg shadow-sm' : 'text-fg-faint hover:text-fg-dim'}`}
                >
                  Terminal
                </button>
              </div>
            )}
            {isCompleted ? (
              <button
                type="button"
                onClick={async () => {
                  setResuming(true)
                  try {
                    await reopenEpic(epicId, 'EpicDetail')
                  } catch (err: unknown) {
                    toast.error(err instanceof Error ? err.message : String(err))
                  } finally {
                    setResuming(false)
                  }
                }}
                disabled={resuming}
                title="Reopen this session and continue the same conversation"
                data-testid="epic-resume"
                className="rounded-md bg-accent px-2 py-1.5 text-xs font-semibold text-white hover:bg-accent/90 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {resuming ? 'Resuming…' : 'Resume'}
              </button>
            ) : (
              <>
                {promptSession.status === 'active' && !webRemote && <EpicAppPreview epicId={epicId} cwd={cwd} />}
                <button
                  type="button"
                  onClick={completeSession.request}
                  disabled={completeSession.busy || markingCompleted || mode === 'terminal'}
                  title={mode === 'terminal' ? 'Switch back to Chat before marking this session completed — it would kill the live Terminal session.' : undefined}
                  data-testid="epic-mark-completed"
                  className="rounded-md border border-line bg-bg-hi px-2 py-1.5 text-xs font-semibold text-fg-dim hover:bg-hi disabled:opacity-50"
                >
                  {markingCompleted ? 'Marking…' : 'Mark completed'}
                </button>
              </>
            )}
            <EpicSessionActions epicId={epicId} confirmSlot={purgeConfirmSlot} />
            <DetailMenu value={verbosity} onChange={(level) => setProjectVerbosity(cwd, level)} />
          </div>
        </div>
        <div ref={setPurgeConfirmSlot} data-testid="epic-purge-confirm-slot" />

        {promptSession.worktree?.status === 'needs_merge_resolution' && (
          <div
            data-testid="epic-worktree-conflict-banner"
            className="mt-3 flex flex-wrap items-center gap-3 rounded-md border border-delta-bad/40 bg-delta-bad/10 px-3 py-2 text-xs text-delta-bad"
          >
            <span className="font-semibold">Merge conflict</span>
            <span className="text-fg-dim">
              {promptSession.worktree.conflictReason ?? 'Automatic merge failed.'} Branch{' '}
              <code className="font-mono">{promptSession.worktree.branch}</code> and its worktree are left intact —
              merging it is yours to do in git.
            </span>
            <div className="ml-auto flex shrink-0 gap-1.5">
              <button
                type="button"
                onClick={() => onModeChange('terminal')}
                data-testid="epic-worktree-resolve-in-terminal"
                className="rounded-md border border-delta-bad/40 bg-bg px-2.5 py-1 text-xs font-semibold text-delta-bad hover:bg-delta-bad/10"
              >
                Resolve in Terminal
              </button>
            </div>
          </div>
        )}

        {mode === 'chat' && (
          <div className="flex flex-wrap items-center gap-3 border-t border-line pt-1">
            <DetailTabs options={views} active={view} onChange={setView} />
          </div>
        )}
      </header>
      {completeSession.dialog}

      {mode === 'terminal' ? (
        <div className="min-h-0 flex-1" data-testid="epic-terminal-pane-wrap">
          {/* Keyed by sessionId: forces a full unmount/remount when the
           *  selected Epic changes rather than reusing this instance across
           *  two different claudeSessionIds (spawnedRef/exited state assume
           *  a single session's lifetime). */}
          <EpicTerminalPane key={sessionId} epicId={epicId} cwd={cwd} sessionId={sessionId} onReturnToChat={returnToChat} />
        </div>
      ) : (
      <div ref={scrollRef} className={`min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto py-3 ${SESSION_GUTTER_CLASS}`} data-testid="epic-detail-body">
        {view === 'discussion' && (
          <div className={SESSION_COLUMN_CLASS} data-testid="epic-feed-wrap">
          <div className={EPIC_FEED_COLUMN_CLASS}>
            {attachedPrds.length > 0 && (
              <div className="flex flex-wrap items-center gap-2 border-b border-line pb-3" data-testid="epic-attached-prds">
                <span className="font-mono text-[10.5px] font-semibold uppercase tracking-wide text-fg-faint">attached</span>
                {attachedPrds.map((p) => (
                  <button
                    key={p.slug}
                    type="button"
                    onClick={() => setView('prds')}
                    className="inline-flex items-center gap-1.5 rounded-full border border-line bg-bg-hi px-2.5 py-1 font-mono text-[11px] text-fg-dim hover:bg-hi"
                  >
                    {p.title || p.slug}
                  </button>
                ))}
              </div>
            )}

            {timeline.length === 0 && !running && isInboundProposal && (
              <InboundProposalCard epic={promptSession} siblings={proposalSiblings} />
            )}

            {timeline.length === 0 && !running && !isInboundProposal && (
              <div
                // A goal can run to thousands of words; cap the placeholder's
                // height so it scrolls inside its own box rather than pushing
                // the composer off-screen.
                className="max-h-[40vh] overflow-y-auto rounded-xl border border-dashed border-rule px-6 py-8 text-center text-sm leading-relaxed whitespace-pre-wrap text-fg-faint"
                data-testid="epic-seed-goal"
              >
                {promptSession.goalText}
              </div>
            )}

            {isRaw && (
              <>
                <RawLog rows={rawLogRows} renderAfter={(row) => {
                  if (row.kind !== 'turn') return null
                  const item = openQuestions.get(row.turn.id)
                  if (!item) return null
                  return (
                  <div id={`epic-detail-turn-${item.turn.id}`} className="min-w-0">
                    <Turn
                      turn={item.turn}
                      cwd={cwd}
                      linkCwd={linkCwd}
                      tabId={epicId}
                      sessionId={sessionId}
                      consentActionDisabled={running}
                      enableRawSessionActions={false}
                      precedingUserPrompt={item.precedingUserPrompt}
                      questionCardState="open"
                      onQuote={onQuote}
                      onShowRaw={onShowRaw}
                      level={verbosity}
                    />
                  </div>
                  )
                }} />
              </>
            )}
            {isSummary && summaryCard && (() => {
              const openQuestions = timeline.filter((item) => item.kind === 'turn' && item.questionCardState === 'open')
              const firstQ = openQuestions[0]
              const chips: SummaryChip[] = [
                ...summaryCard.files.map((p) => ({ label: p.split('/').pop() ?? p, onClick: () => { void openLinkifiedFilePath(p, linkCwd || cwd, linkCwd && linkCwd !== cwd ? [cwd] : []) } })),
                ...attachedPrds.slice(0, 4).map((p) => ({ label: p.slug, onClick: () => openPrdSlug(p.slug) })),
              ]
              const needsYou = firstQ && firstQ.kind === 'turn'
                ? (firstQ.turn.text.split('\n').find((l) => l.trim())?.trim() || 'Claude has a question for you.')
                : undefined
              const jump = () => {
                const container = scrollRef.current
                if (!container || !firstQ || firstQ.kind !== 'turn') return
                const target = container.querySelector<HTMLElement>(`[id="epic-detail-turn-${firstQ.turn.id}"]`)
                if (target) scrollWithin(container, target, { behavior: 'smooth' })
              }
              return (
                <>
                  <SessionSummaryCard
                    meta={summaryCard.meta}
                    headline={summaryCard.headline}
                    body={summaryCard.body}
                    chips={chips}
                    needsYou={needsYou}
                    onJumpToNeedsYou={jump}
                    onReadConversation={() => setProjectVerbosity(cwd, 'standard')}
                  />
                  {summaryCard.toolCount > 0 && (
                    <div data-testid="epic-summary-tools" className="min-w-0">
                      <FoldLine
                        variant="tools"
                        count={summaryCard.toolCount}
                        summary=""
                        trailing={<span className="text-fg-dim">· across {summaryCard.toolTurns} turn{summaryCard.toolTurns === 1 ? '' : 's'}</span>}
                        open={false}
                        onToggle={() => setProjectVerbosity(cwd, 'detail')}
                      >
                        {null}
                      </FoldLine>
                    </div>
                  )}
                  {running && (
                    <div data-testid="epic-summary-working" className="min-w-0">
                      <LiveStep
                        label={liveStepLabel(chat?.liveToolUses?.[chat.liveToolUses.length - 1])}
                        startedAt={liveStartedAt ?? undefined}
                        onStop={() => window.api.chat.cancel(epicId)}
                      />
                    </div>
                  )}
                  {openQuestions.map((item) => item.kind === 'turn' ? (
                    <div key={`summary-q-${item.turn.id}`} id={`epic-detail-turn-${item.turn.id}`} className="min-w-0">
                      <Turn
                        turn={item.turn}
                        cwd={cwd}
                        linkCwd={linkCwd}
                        tabId={epicId}
                        sessionId={sessionId}
                        consentActionDisabled={running}
                        enableRawSessionActions={false}
                        precedingUserPrompt={item.precedingUserPrompt}
                        questionCardState="open"
                        onQuote={onQuote}
                        onShowRaw={onShowRaw}
                        level={verbosity}
                      />
                    </div>
                  ) : null)}
                </>
              )
            })()}
            {!isRaw && !isSummary && groupedTimeline.map((item) => {
              const renderEvent = (e: TimelineEvent) => {

                if (e.kind === 'prd_created') {
                  const prdJob = scheduleJobs.find((j) => j.slug === e.prdSlug) ?? null
                  const bare = e.prdSlug ? bareSlug(e.prdSlug) : undefined
                  const validation = bare ? latestValidationBySlug.get(bare) : undefined
                  const outcome = bare ? latestOutcomeBySlug.get(bare) : undefined
                  // A finished PRD's queue row is gone; its finish event's outcome is what
                  // remains. A validate PRD never gets a verdict of its own, so its outcome
                  // stands as-is; any other PRD folds in its verdict.
                  const prdStatus: PrdDisplayStatus = prdJob
                    ? prdStatusFor(prdJob, validation)
                    : outcome
                      ? (bare!.startsWith('validate-') ? outcome : resolveValidatedStatus(outcome, validation))
                      : validation === 'verified' || validation === 'refuted'
                        ? validation
                        : prdStatusFor(null, validation)
                  const tone = STATUS_TONE[prdStatus]
                  const prdStatusLabel = `PRD "${e.prdSlug}" — ${tone.label} — open in Scheduler`
                  return (
                    <div key={e.id} data-testid="epic-prd-event" className="flex justify-center">
                      <button
                        type="button"
                        onClick={() => openPrdSlug(e.prdSlug!)}
                        title={prdStatusLabel}
                        aria-label={prdStatusLabel}
                        className={`rounded-full px-2.5 py-1 font-mono text-[11px] hover:brightness-95 ${tone.bg} ${tone.text}${tone.border ? ' ring-1 ring-inset ring-line' : ' border border-transparent'}`}
                      >
                        → dispatched to PRD #{e.prdSlug}
                      </button>
                    </div>
                  )
                }
                if (e.kind === 'response') {
                  return <ResponseEvent key={e.id} event={e} cwd={cwd} epicId={epicId} />
                }
                return (
                  <div key={e.id} data-testid="epic-closed-event">
                    <EventDivider label="epic" value="closed" />
                  </div>
                )
              }
              if (item.kind === 'updates') {
                const open = updateFoldOpen[item.key] ?? updatesStartOpen
                return (
                  <div key={`updates-${item.key}`} data-testid="epic-updates-group" className="min-w-0">
                    <FoldLine
                      variant="updates"
                      count={item.items.length}
                      summary={item.summary}
                      tone={item.tone}
                      open={open}
                      onToggle={() => setUpdateFoldOpen((m) => ({ ...m, [item.key]: !open }))}
                    >
                      {item.items.map((u) => {
                        const ev = u.event
                        const shown = revealedUpdates[ev.id] === true
                        return (
                          <div key={ev.id}>
                            <button
                              type="button"
                              data-testid="epic-update-row"
                              aria-expanded={shown}
                              onClick={() => setRevealedUpdates((m) => ({ ...m, [ev.id]: !shown }))}
                              className="block w-full border-0 bg-transparent p-0 text-left"
                            >
                              <FoldTimeline rows={[{ time: formatUpdateTime(u.at), tone: updateTone(ev), text: updateText(ev) }]} />
                            </button>
                            {shown && renderEvent(ev)}
                          </div>
                        )
                      })}
                    </FoldLine>
                  </div>
                )
              }
              if (item.kind === 'event') return renderEvent(item.event)
              const node = (() => {
                {
                  const t = item.turn
                  const { index: i, precedingUserPrompt } = item
                  // The Epic's very first turn IS its opening prompt — when
                  // this Epic carries composeEpicIntake's structured sections
                  // (absent on Epics minted before this field existed, or on
                  // ones whose opening prompt carried none), render it as the
                  // AIM briefing card instead of the ordinary flat-text bubble.
                  // Renders from `sections` data only, never by re-parsing
                  // `t.text`.
                  if (i === 0 && t.role === 'user' && promptSession.sections && promptSession.sections.length > 0) {
                    return (
                      <div key={t.id} id={`epic-detail-turn-${t.id}`} className="min-w-0">
                        <EpicIntakeCard
                          sections={promptSession.sections}
                          at={t.at}
                          openingPrompt={promptSession.openingPrompt ?? t.text}
                          backgroundBuild={isBackgroundBuild}
                        />
                      </div>
                    )
                  }
                  return (
                    <div key={t.id} id={`epic-detail-turn-${t.id}`} className="min-w-0">
                      <Turn
                        turn={t}
                        cwd={cwd}
                        linkCwd={linkCwd}
                        tabId={epicId}
                        sessionId={sessionId}
                        runActive={running && t.role === 'assistant' && i === lastAssistantIndex}
                        consentActionDisabled={running}
                        enableRawSessionActions={false}
                        inlineFilePreview
                        toolStripVariant={toolStripVariant}
                        clampBodyChars={i === 0 && t.role === 'user' ? openingClamp : clampBodyChars}
                        injectedPreamble={injectedPreamble}
                        precedingUserPrompt={precedingUserPrompt}
                        questionCardState={item.questionCardState}
                        onQuote={onQuote}
                        onShowRaw={onShowRaw}
                        level={verbosity}
                        briefText={verbosity === 'brief' && t.role === 'assistant' ? briefTextFor(t, replySummaries.rows) : undefined}
                      />
                    </div>
                  )
                }
              })()
              return withTimeMarker(node, item.turn, timeMarkerIds)
            })}

            {/* In-flight turn: chat.stream/liveToolUses accumulate on
                chat:run:output/tool-use deltas but never land in `turns`
                until pushTurn fires on complete/error/needs-input — without
                this the whole turn was dead air (PRD 837). Keyed by epicId
                (chat is `chats[epicId]`), so switching Epics swaps in that
                Epic's own in-flight state, never leaking the previous one's
                partial stream. Replaced by the real turn the instant
                pushTurn's single atomic set() flips running:false and
                appends it — no separate teardown step, so no flicker of
                both being on screen together. */}
            {running && !isSummary && !isRaw && !(chat && chat.queuedPosition > 0) && (
              <div key={`epic-live-turn-${epicId}`} data-testid="epic-live-turn">
                <Turn
                  turn={{
                    id: `${epicId}-live`,
                    role: 'assistant',
                    text: chat?.stream ?? '',
                    toolUses: chat?.liveToolUses,
                    at: liveStartedAt ?? Date.now(),
                  }}
                  liveStartedAt={liveStartedAt ?? undefined}
                  cwd={cwd}
                  linkCwd={linkCwd}
                  tabId={epicId}
                  sessionId={sessionId}
                  runActive
                  streaming
                  onStop={() => window.api.chat.cancel(epicId)}
                  consentActionDisabled={running}
                  enableRawSessionActions={false}
                  inlineFilePreview
                  // Deliberately NOT dialled down: while a run is in flight
                  // this strip ("working · N tools") is the only progress
                  // signal there is, so hiding it at levels 3-5 would leave
                  // the user staring at a bare "working…" with no idea what
                  // is happening. Same reasoning as the question/notice
                  // exemption in chatVerbosity.ts — the dial governs the
                  // RECORD of what happened, never live interaction. Once the
                  // run lands as a real turn above, it obeys the dial.
                  toolStripVariant="collapsible"
                  // Deliberately NOT clamped: this bubble is the live stream,
                  // and re-clamping it on every delta would fight the user's
                  // own expand toggle mid-run. The clamp applies once the run
                  // lands as a real turn above.
                />
              </div>
            )}

            <BackgroundBuildStatus
              isBackgroundBuild={isBackgroundBuild}
              prdCreatedSlugs={prdCreatedSlugs}
              jobs={scheduleJobs}
              notQueued={buildNotQueued}
              onOpenPrd={openPrdSlug}
            />

            {!isSummary && <EpicQueuePanel chat={chat} />}
          </div>
          </div>
        )}

        {view === 'prds' && (
          <div className={`${SESSION_COLUMN_CLASS} grid grid-cols-[minmax(0,1fr)] gap-4`} data-testid="epic-prds-placeholder">
            {attachedPrds.length === 0 ? (
              <EmptyPlaceholder text="No PRD yet for this session. Ask Claude in the thread — it will attach here." />
            ) : (
              <>
                <div className="grid gap-2">
                  {attachedPrds.map((p) => (
                    <PrdCard key={p.slug} prd={p} />
                  ))}
                </div>
                <p className="m-0 text-[12.5px] leading-relaxed text-fg-faint">
                  Accepting a PRD hands it to the Scheduler as a <span className="font-mono">claude -p</span> job.
                </p>
              </>
            )}
          </div>
        )}

        {view === 'runs' && (
          <div className={`${SESSION_COLUMN_CLASS} grid grid-cols-[minmax(0,1fr)] gap-2`} data-testid="epic-runs-placeholder">
            {runsCount === 0 ? (
              <EmptyPlaceholder text="No agent runs in this session yet." />
            ) : (
              <>
                {epicRuns.map((j) => <RunCard key={j.slug} job={j} />)}
                {finishedRuns.map((p) => <FinishedRunCard key={p.slug} prd={p} />)}
              </>
            )}
          </div>
        )}

        {view === 'changes' && (
          <EpicChangesView promptSession={promptSession} onSent={() => setView('discussion')} />
        )}
      </div>
      )}
      <ChatPanelActivity
        turns={turns}
        liveToolUses={chat?.liveToolUses}
        running={chat?.running}
        about={<EpicAboutChips promptSession={promptSession} context={stats?.context} contextUse={stats?.contextUse} />}
      />
    </section>
  )
}
