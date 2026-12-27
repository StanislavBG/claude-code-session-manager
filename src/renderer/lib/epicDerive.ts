import type { PromptSession, PromptSessionEvent } from '../state/promptSessions'
import type { TabChat, ChatTurn } from '../state/chat'
import type { ScheduleJob, PrdListItem } from '../../preload/api'
import type { EpicUsage } from '../state/epicUsage'
import { formatCompactCount } from './formatCompactCount'
import { bareSlug } from './depSlugResolve'
import { epicHasOpenQuestion, parkedJobLine } from './needsHuman'

/**
 * Already-selected store snapshots the Epics workspace joins across —
 * plain data, never a zustand selector itself (selectors that build fresh
 * arrays/objects trip the useSyncExternalStore reference-equality trap; see
 * CLAUDE.md's "Avoid" section). Callers select these slices from
 * usePromptSessions/useChat/useScheduleState once and pass them in.
 */
export interface EpicSnapshots {
  sessions: Record<string, PromptSession>
  /** Keyed by Epic id — useChat's `chats` uses the PromptSession id as its tabId/chat key. */
  chats: Record<string, TabChat>
  jobs: ScheduleJob[]
  prds: PrdListItem[]
  /** Keyed by Epic id — batched from `transcripts:usageFor`, see epicUsage.ts.
   *  Optional: older callers that haven't wired the fetch yet just omit tokens. */
  usage?: Record<string, EpicUsage>
  /** Keyed by Epic id — usePromptSessions' own `events` store shape (PRD
   *  986/987). Optional: callers that haven't wired it up simply never
   *  surface 'refuted' — epicDisplayStatus falls back to 'failed'/'attention'
   *  from job status alone, its pre-987 behavior. */
  events?: Record<string, PromptSessionEvent[]>
  /** Keyed by Epic id — bare slugs of refuted PRDs the main process reports as
   *  repaired (`promptSessions.repairedRefutations`). Optional: without it a
   *  refutation clears only when the same PRD is verified later. */
  repaired?: Record<string, string[]>
}

/**
 * Bare slugs whose newest verified/refuted event is refuted and that are not
 * in `repaired`. Events are read in array order: the chain is append-only, so
 * a later entry is newer. A refuted event with no prdSlug can be matched to no
 * later verdict or repair, so it always stays open, as ''. Builds a fresh
 * array: call it in render, never in a zustand selector.
 */
export function openRefutations(events: readonly PromptSessionEvent[], repaired: readonly string[] = []): string[] {
  const open = new Set<string>()
  for (const e of events) {
    if (e.kind !== 'response') continue
    const slug = bareSlug(e.prdSlug ?? '')
    if (e.validation === 'refuted') open.add(slug)
    else if (e.validation === 'verified' && slug) open.delete(slug)
  }
  return [...open].filter((slug) => slug === '' || !repaired.includes(slug))
}

export type EpicDisplayStatus =
  | 'running'
  | 'needs'
  | 'refuted'
  | 'failed'
  | 'attention'
  | 'queued'
  | 'completed'
  | 'proposed'
  | 'active'

/** NewEpicCard.tsx writes goalText as `${title}\n\n${goal}` (no separate
 *  title field on PromptSession) — split back apart for the header's h1 +
 *  goal paragraph, and for any other surface (e.g. a toast) that needs an
 *  Epic's display title. Older Epics with no blank-line separator render the
 *  whole text as the title with no goal paragraph. */
export function splitTitleAndGoal(goalText: string): { title: string; goal: string } {
  const idx = goalText.indexOf('\n\n')
  if (idx === -1) return { title: goalText, goal: '' }
  return { title: goalText.slice(0, idx), goal: goalText.slice(idx + 2) }
}

/**
 * Derived Epic-level status per the design spec's status vocabulary.
 *
 * Precedence, highest first: `completed` → `proposed` → `needs` (chat
 * needs-input) → `refuted` (a PRD claimed success, its newest verdict from this
 * Epic's own validation pass is refuted, and no checked repair of it exists —
 * see openRefutations) → `failed` (any job with status
 * 'failed') → `attention` (any job with status 'needs_review' — a park the
 * scheduler is self-healing, never a question) → `running` →
 * `queued` → `active`.
 *
 * `refuted` ranks above `failed` deliberately (PRD 987): a PRD that reported
 * success, got a green queue row, and was then caught by the authoring
 * Epic's own verification NOT actually delivering its acceptance criteria is
 * the single most urgent thing an Architect can be shown — more urgent than
 * a PRD that failed honestly, because a `failed` job never lied about its
 * own state. A terminal bad outcome (`refuted`/`failed`/`attention`) outranks
 * an in-flight run because a later PRD running does not discharge the
 * Architect's obligation to deal with the one that already broke —
 * surfacing "still running" while hiding a broken PRD underneath it would
 * let it silently rot. `needs` (a stalled chat question) outranks all three
 * because it blocks the whole Epic's session, not just one PRD.
 */
export function epicDisplayStatus(epicId: string, snapshots: EpicSnapshots): EpicDisplayStatus {
  const session = snapshots.sessions[epicId]
  if (session?.status === 'completed') return 'completed'
  // A proposal has spent nothing and started nothing — it outranks every
  // in-flight signal below because the only meaningful action on it is
  // approve-or-discard.
  if (session?.status === 'proposed') return 'proposed'

  const chat = snapshots.chats[epicId]
  if (epicHasOpenQuestion(epicId, snapshots.chats)) return 'needs'

  const epicEvents = snapshots.events?.[epicId] ?? []
  if (openRefutations(epicEvents, snapshots.repaired?.[epicId]).length > 0) return 'refuted'

  const epicJobs = snapshots.jobs.filter((j) => j.sourcePromptId === epicId)
  // A cancelled row (main's cancelled: true) was a human's decision — never a failure or a park.
  if (epicJobs.some((j) => j.status === 'failed' && j.cancelled !== true)) return 'failed'
  if (epicJobs.some((j) => j.status === 'needs_review' && j.cancelled !== true)) return 'attention'

  const chatQueuedPosition = chat?.queuedPosition ?? 0
  const chatRunning = chat?.running === true && chatQueuedPosition === 0
  const jobRunning = epicJobs.some((j) => j.status === 'running')
  if (chatRunning || jobRunning) return 'running'

  const chatQueued = chat?.running === true && chatQueuedPosition > 0
  // A job waiting only on something outside is not queued work.
  const jobQueued = epicJobs.some((j) => j.status === 'pending' && !j.outsideWait)
  if (chatQueued || jobQueued) return 'queued'

  // Nothing in flight. The Epic's REAL state is what shows — it is 'active'
  // (started, session alive, just idle right now), never a state that does not
  // exist. This used to return 'draft', a label for a nonexistent Epic state,
  // displayed in place of the true one. `running`/`queued`/`needs` above are
  // SESSION activity shown on the Epic's row, not Epic state; only these last
  // two lines and the completed/proposed checks report actual status.
  // See prompt-sessions/README.md#lifecycle.
  return 'active'
}

/**
 * Human-readable detail for a 'queued' Epic — distinguishes "the chat run is
 * literally waiting on the machine-wide session-slot pool" (chatRunner.cjs's
 * chat:run:queued position) from "a PRD is queued behind the scheduler" so a
 * hover/hidden-when-idle tooltip can say something more specific than the
 * bare 'queued' chip label. Also covers 'failed'/'attention' — names the
 * responsible PRD slug so colour is never the only carrier of the signal.
 * An 'active' Epic whose only pending jobs wait on something outside gets
 * 'waiting for: <what>'.
 * Returns undefined for any other status (or when no queue signal is
 * currently present).
 */
export function epicQueuedDetail(epicId: string, snapshots: EpicSnapshots): string | undefined {
  // Checked ahead of the chat-queue branch below to match epicDisplayStatus's
  // own precedence (failed/attention outrank queued) — otherwise an Epic
  // whose chat is ALSO queued behind the session-slot pool could show a
  // "failed" chip next to a "queued — waiting on a session slot" tooltip.
  const epicJobs = snapshots.jobs.filter((j) => j.sourcePromptId === epicId)
  const failedJob = epicJobs.find((j) => j.status === 'failed' && j.cancelled !== true)
  if (failedJob) {
    return `failed — PRD ${failedJob.slug} did not complete`
  }
  const needsReviewJob = epicJobs.find((j) => j.status === 'needs_review' && j.cancelled !== true)
  if (needsReviewJob) {
    // A park is the scheduler's own self-heal, never a question for the human.
    return parkedJobLine(needsReviewJob)
  }
  const chat = snapshots.chats[epicId]
  const chatQueuedPosition = chat?.queuedPosition ?? 0
  if (chat?.running === true && chatQueuedPosition > 0) {
    return `queued — waiting on a session slot (position ${chatQueuedPosition})`
  }
  if (epicJobs.some((j) => j.status === 'pending' && !j.outsideWait)) {
    return 'queued — waiting for the scheduler'
  }
  const waitsFor = new Set(epicJobs.flatMap((j) => (j.status === 'pending' && j.outsideWait ? [j.outsideWait.waitsFor] : [])))
  if (waitsFor.size > 0) return `waiting for: ${[...waitsFor].join(', ')}`
  return undefined
}

export interface EpicPrd {
  slug: string
  title: string
  cwd: string
  mtimeMs: number
  estimateMinutes: number | null
  parallelGroup: number
  /** The joined job's status; 'draft' when no scheduler job row exists yet
   *  AND this PRD isn't archived; the archived PRD's resolved outcome
   *  ('completed'/'failed') when it is — a completed PRD's job row can age
   *  out of queue.json into history.jsonl, so a missing job row does NOT
   *  mean "never ran" once `archived` is true. */
  status: ScheduleJob['status'] | 'draft'
  /** True when this PRD's source .md now lives in `prds-archived/` — its
   *  job already ran to completion (or failure) and the file was moved out
   *  of the live `prds/` dir. See PrdListItem.archived. */
  archived: boolean
  /** True when the joined job carries main's cancelled: true (cancelledRow.cjs) — a human cancelled it. */
  cancelled?: boolean
  job: ScheduleJob | null
}

/**
 * Joins the cwd-scoped shared PRD fetch (`useScheduledPrds(cwd)` /
 * `requestScheduledPrds(cwd)` — one coalesced `listPrds(cwd)` IPC call per
 * cwd) file entries with schedule jobs on
 * `sourcePromptId === epicId` — the PRDs + Runs tabs' data source. A PRD
 * file with no matching job row reports status 'draft' UNLESS it's archived,
 * in which case the file's own `archivedStatus` (completed/failed) stands in
 * for the missing/aged-out job row — an Epic's real historical PRD count
 * must include these, not just its currently-pending ones.
 */
export function epicPrds(epicId: string, snapshots: EpicSnapshots): EpicPrd[] {
  const jobsBySlug = new Map(snapshots.jobs.filter((j) => j.sourcePromptId === epicId).map((j) => [j.slug, j]))
  return snapshots.prds
    .filter((p) => p.sourcePromptId === epicId)
    .map((p) => {
      const job = jobsBySlug.get(p.slug) ?? null
      const archived = p.archived === true
      const status = job?.status ?? (archived ? (p.archivedStatus ?? 'completed') : 'draft')
      return {
        slug: p.slug,
        title: p.title,
        cwd: p.cwd,
        mtimeMs: p.mtimeMs,
        estimateMinutes: p.estimateMinutes,
        parallelGroup: p.parallelGroup,
        status,
        archived,
        ...(job?.cancelled === true ? { cancelled: true } : {}),
        job,
      }
    })
}

export interface EpicStats {
  turns: number
  toolCalls: number
  /** Formatted k/M token total (e.g. "1.2M"), or null when no usage has been
   *  fetched yet for this Epic — callers omit the metric rather than show 0. */
  tokens: string | null
  /** Compact size of the Epic's current context (`lastContext`, e.g. "412K"),
   *  or null when unknown. */
  context: string | null
  /** The same context as a share of the session's window, or null when either
   *  number is unknown. */
  contextUse: ContextUse | null
}

/** 'high' = new work belongs in a New Session. */
export type ContextLevel = 'good' | 'caution' | 'high'

export interface ContextUse {
  /** Whole number, capped at 100. */
  pct: number
  level: ContextLevel
  /** Compact token counts, e.g. '168K' of '400K'. */
  used: string
  window: string
}

const CONTEXT_CAUTION_PCT = 33
const CONTEXT_HIGH_PCT = 70

const formatContextTokens = (n: number) => formatCompactCount(n, { suffixCase: 'upper' })

/**
 * How full a session's context window is, or null when either number is
 * unknown. The level comes from the rounded pct, so it always agrees with the
 * number on screen. Builds a fresh object: call it in render, never in a
 * zustand selector.
 */
export function epicContextUse(usage: EpicUsage | undefined): ContextUse | null {
  const used = usage?.lastContext ?? 0
  const window = usage?.contextWindow ?? 0
  if (!(used > 0 && window > 0)) return null
  const pct = Math.min(100, Math.round((100 * used) / window))
  const level = pct >= CONTEXT_HIGH_PCT ? 'high' : pct >= CONTEXT_CAUTION_PCT ? 'caution' : 'good'
  return { pct, level, used: formatContextTokens(used), window: formatContextTokens(window) }
}

/**
 * `{ turns, toolCalls, tokens }` derived from useChat's turns + the batched
 * epicUsage store for this Epic's key — null when the chat hasn't been
 * hydrated yet (never "0, 0", which would misleadingly read as "no activity"
 * rather than "not loaded").
 */
export function epicStats(epicId: string, snapshots: EpicSnapshots): EpicStats | null {
  const chat = snapshots.chats[epicId]
  if (!chat) return null
  const turns: ChatTurn[] = chat.turns
  const toolCalls = turns.reduce((sum, t) => sum + (t.toolUses?.length ?? 0), 0)
  const usage = snapshots.usage?.[epicId]
  const totalTokens = usage ? usage.inputTokens + usage.outputTokens : 0
  const tokens = totalTokens > 0 ? formatCompactCount(totalTokens) : null
  const lastContext = typeof usage?.lastContext === 'number' && usage.lastContext > 0 ? usage.lastContext : null
  const context = lastContext !== null ? formatContextTokens(lastContext) : null
  return { turns: turns.length, toolCalls, tokens, context, contextUse: epicContextUse(usage) }
}
