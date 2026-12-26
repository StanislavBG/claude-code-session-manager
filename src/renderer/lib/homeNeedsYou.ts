// Pure row-model for the Global Home "Needs you" section (Home Screen A
// design). Joins four REAL signals that already gate on a human somewhere
// in the app — nothing here is fabricated:
//   - a `proposed` Epic (the human gate that replaced the feedback folder —
//     see EpicApprovalBar.tsx)
//   - a chat ticket in `needs-input` (the composer's stop-signal protocol)
//   - a scheduler job in `failed` / `needs_review` (the queue's own verdict)
//   - a scheduler job `quarantined` (no createdVia provenance — the
//     PRD-authoring lockdown gate; see scheduler.cjs's reconcile())
//   - an open item an outside app posted (window.api.needsYou — main's
//     feedback-remote/needsYouStore.cjs)
// Rows are ordered by what holds up work: an open question holds up a session, a proposal can wait.
// Kept dependency-free (plain shapes, no store imports) so it is
// unit-testable without mocking zustand — same shape as homeSessionRows.ts.
import { projectNameFromCwd } from './homeProjectRows'

// Mirrors QUARANTINE_ESCALATE_MS in src/main/lib/scheduler/schedulerConfig.cjs — that
// side is authoritative for the warn-log escalation
// (scheduler.cjs's findStaleQuarantinedJobs); this only decides when a
// quarantined row's Home tone/label switches from "needs adoption" to
// "stale, needs adoption" so a stranded row reads differently at a glance.
export const QUARANTINE_ESCALATE_MS = 24 * 60 * 60 * 1000

export interface ProposedEpicLite {
  id: string
  cwd: string
  goalText: string
  tag?: string
}

export interface TicketLite {
  id: string
  tabId: string
  cwd: string
  status: string
  text: string
}

export interface ScheduleJobLite {
  slug: string
  title: string
  cwd: string | null
  status: string
  error: string | null
  /** Bounded status-transition trail (see ScheduleJobStatusHistoryEntry) —
   *  only the `to === 'quarantined'` entry's `at` is read here, to compute
   *  how long a quarantined row has sat un-adopted. */
  statusHistory?: { to: string; at: string }[]
  /** Set by findOverrunningJobs' escalation stamp while status is 'running'; cleared on finish/reap/reset. */
  overrun?: { ratio: number; ranMs: number; estimateMinutes: number; at: string }
  /** True when a human cancelled this row — set only by main (cancelledRow.cjs); never re-derived here. */
  cancelled?: boolean
}

/** Structural subset of preload's NeedsYouItem — kept local so this module stays dependency-free. */
export interface OutsideItemLite {
  app: string
  id: string
  title: string
  why: string
  link: string | null
  options: string[] | null
  status: string
  createdAt: string
  /** The session the item belongs to; the item is linked only when `cwd` is set too. */
  epicId?: string
  cwd?: string
}

export type NeedsYouKind =
  | 'proposed-epic'
  | 'needs-input'
  | 'job-failed'
  | 'job-quarantined'
  | 'job-overrunning'
  | 'outside-item'

export interface NeedsYouRow {
  id: string
  kind: NeedsYouKind
  label: string
  detail: string
  meta: string
  project: string | null
  /** Full project folder for 'proposed-epic' / 'needs-input' / linked 'outside-item' rows — Open session activates its tab. */
  cwd?: string
  /** Epic id for 'proposed-epic' / 'needs-input' / linked 'outside-item' rows (drives Approve/Open actions). */
  epicId: string | null
  /** Job slug for 'job-failed' / 'job-quarantined' rows (drives Retry / Adopt). */
  jobSlug: string | null
  /** 'job-quarantined' only — true once the row has sat un-adopted past
   *  QUARANTINE_ESCALATE_MS. Drives the row's tone/label on Home. */
  escalated?: boolean
  /** 'outside-item' only — the posting app's name. */
  app?: string
  /** 'outside-item' only — the item's id within its app (answer key with `app`). */
  itemId?: string
  /** 'outside-item' only — the app's link for the item, if any. */
  link?: string | null
  /** 'outside-item' only — the answer choices; null = informational, no buttons. */
  options?: string[] | null
  /** 'outside-item' from the tool-risk guard only — the refused call, answered via window.api.needsYou.confirmTool. */
  confirm?: ToolConfirmation
}

/** A tool-risk 'confirm' request, read back from its Needs-you item. */
export interface ToolConfirmation {
  tool: string
  /** Readable one-line args summary ('' when the guard recorded none). */
  summary: string
  /** sha256 hex digest of the call's arguments — the clearance key. */
  argsDigest: string
}

/** needsYouStore.cjs CONFIRM_APP — the app tool-risk confirmation items are posted under. */
export const TOOL_CONFIRM_APP = 'tool-risk'

/**
 * Reads tool, args summary and args digest out of a tool-risk confirmation
 * item (needsYouStore.cjs postConfirmationRequest writes them into `why` as
 * "… tried `<tool>[: <summary>]`, … Args digest: <hex>."). Null for any other
 * item, or when the digest is missing — then no Approve / Deny is offered.
 */
export function parseToolConfirmation(item: Pick<OutsideItemLite, 'app' | 'why' | 'title'>): ToolConfirmation | null {
  if (item.app !== TOOL_CONFIRM_APP) return null
  const digest = /Args digest: ([0-9a-f]{64})\b/.exec(item.why)
  if (!digest) return null
  const tried = /tried `([^`]+)`/.exec(item.why)
  const what = tried ? tried[1] : item.title.replace(/^Confirm /, '')
  const sep = what.indexOf(': ')
  const tool = (sep === -1 ? what : what.slice(0, sep)).trim()
  if (!tool) return null
  return { tool, summary: sep === -1 ? '' : what.slice(sep + 2).trim(), argsDigest: digest[1] }
}

/** App-name prefix of a note a session posts about itself (`session.<project folder name>`). */
const SESSION_APP_PREFIX = 'session.'

/** Finds the recorded quarantine timestamp, if any — see ScheduleJobLite.statusHistory. */
function quarantinedAtMs(job: ScheduleJobLite): number | null {
  const entry = (job.statusHistory ?? []).find((h) => h.to === 'quarantined')
  if (!entry) return null
  const ms = Date.parse(entry.at)
  return Number.isNaN(ms) ? null : ms
}

/**
 * Builds the unified "needs you" list. `sessions` must already be scoped to
 * every hydrated Epic (active + archived merge, same map Home's other cards
 * read) — only `status === 'proposed'` entries surface here since archived
 * Epics are 'completed'. `chats` keys on Epic id (== tabId); only chats
 * whose most recent ticket is 'needs-input' surface. `jobs` is the
 * scheduler snapshot; 'failed' / 'quarantined' surface ('needs_review' never —
 * the scheduler is fixing it).
 * `now` defaults to Date.now() and only affects a quarantined row's
 * `escalated` flag — pass it explicitly in tests for determinism.
 * `outside` is window.api.needsYou.list()'s items; only `status === 'open'`
 * entries surface.
 * Order: questions, tool confirmations (oldest first), jobs, the other outside
 * items (newest `createdAt` first, unreadable dates last), proposed Epics.
 */
export function buildNeedsYouRows(
  sessions: Record<string, ProposedEpicLite>,
  chats: Record<string, { ticketHistory?: TicketLite[] }>,
  jobs: ScheduleJobLite[],
  now: number = Date.now(),
  outside: readonly OutsideItemLite[] = [],
): NeedsYouRow[] {
  const proposals: NeedsYouRow[] = []
  const questions: NeedsYouRow[] = []
  const jobRows: NeedsYouRow[] = []
  const confirms: NeedsYouRow[] = []
  const notes: NeedsYouRow[] = []

  for (const id of Object.keys(sessions)) {
    const s = sessions[id]
    proposals.push({
      id: `proposed:${id}`,
      kind: 'proposed-epic',
      label: 'Proposed Epic — awaiting approval',
      detail: s.goalText,
      meta: s.tag ? `tag: ${s.tag}` : 'Filed for you to decide on. Nothing has run.',
      project: projectNameFromCwd(s.cwd),
      cwd: s.cwd,
      epicId: id,
      jobSlug: null,
    })
  }

  for (const epicId of Object.keys(chats)) {
    const history = chats[epicId]?.ticketHistory ?? []
    const last = history[history.length - 1]
    if (!last || last.status !== 'needs-input') continue
    questions.push({
      id: `needs-input:${last.id}`,
      kind: 'needs-input',
      label: 'Session is asking a question',
      detail: last.text,
      meta: 'Stopped mid-run, waiting on your reply.',
      project: projectNameFromCwd(last.cwd),
      cwd: last.cwd,
      epicId,
      jobSlug: null,
    })
  }

  for (const job of jobs) {
    // Quarantined is deliberately NOT folded into the failed
    // branch below: it must never offer Retry (re-running an unstamped PRD
    // is exactly what quarantine exists to prevent) and has its own action
    // — adopt (or archive) from the Scheduler tab.
    if (job.status === 'quarantined') {
      const quarantinedAt = quarantinedAtMs(job)
      const ageMs = quarantinedAt != null ? now - quarantinedAt : null
      const escalated = ageMs != null && ageMs >= QUARANTINE_ESCALATE_MS
      jobRows.push({
        id: `job:${job.slug}`,
        kind: 'job-quarantined',
        label: escalated ? 'Quarantined PRD — stale, needs adoption' : 'Scheduler PRD quarantined',
        detail: job.title || job.slug,
        meta:
          ageMs != null
            ? `No createdVia provenance for ${Math.round(ageMs / (60 * 60 * 1000))}h — adopt it to run, or archive from the Scheduler tab.`
            : 'No createdVia provenance. Adopt it to run, or archive from the Scheduler tab.',
        project: job.cwd ? projectNameFromCwd(job.cwd) : null,
        epicId: null,
        jobSlug: job.slug,
        escalated,
      })
      continue
    }
    // Overrun is stamped only while status stays 'running' and cleared on
    // finish/reap/reset (scheduler.cjs) — but gate on status here too in case
    // a stale field ever survives on a terminal row on disk.
    if (job.status === 'running' && job.overrun) {
      const { ratio, ranMs, estimateMinutes } = job.overrun
      jobRows.push({
        id: `job:${job.slug}`,
        kind: 'job-overrunning',
        label: 'Scheduler job running over its own estimate',
        detail: job.title || job.slug,
        meta: `Ran ${Math.round(ranMs / 60_000)}m vs ${estimateMinutes}m estimate (${ratio.toFixed(1)}x). `
          + 'Check the run log, then let it finish or cancel it via scheduler_cancel_job.',
        project: job.cwd ? projectNameFromCwd(job.cwd) : null,
        epicId: null,
        jobSlug: job.slug,
      })
      continue
    }
    // needs_review is deliberately absent: a parked PRD self-heals (scheduler
    // ladder), so it is the scheduler's work, not a request for the human.
    // A cancelled row was a human's decision, not a failure to act on.
    if (job.status !== 'failed' || job.cancelled === true) continue
    jobRows.push({
      id: `job:${job.slug}`,
      kind: 'job-failed',
      label: 'Scheduler job failed',
      detail: job.title || job.slug,
      meta: job.error ?? 'No error detail recorded.',
      project: job.cwd ? projectNameFromCwd(job.cwd) : null,
      epicId: null,
      jobSlug: job.slug,
    })
  }

  const createdMs = (it: OutsideItemLite) => Date.parse(it.createdAt) || 0
  const open = outside.filter((it) => it.status === 'open')
  const toRow = (it: OutsideItemLite, confirm: ToolConfirmation | null): NeedsYouRow => {
    const link = it.epicId && it.cwd ? { epicId: it.epicId, cwd: it.cwd } : null
    const project = link ? projectNameFromCwd(link.cwd) : ''
    return {
      id: `outside:${it.app}:${it.id}`,
      kind: 'outside-item',
      label: it.title,
      detail: it.why,
      meta: link && it.app.startsWith(SESSION_APP_PREFIX) ? `Left by a session in ${project}` : it.app,
      project,
      epicId: null,
      ...link,
      jobSlug: null,
      app: it.app,
      itemId: it.id,
      link: it.link,
      options: it.options,
      ...(confirm ? { confirm } : {}),
    }
  }
  for (const it of [...open].sort((a, b) => createdMs(a) - createdMs(b))) {
    const confirm = parseToolConfirmation(it)
    if (confirm) confirms.push(toRow(it, confirm))
  }
  for (const it of [...open].sort((a, b) => createdMs(b) - createdMs(a))) {
    if (!parseToolConfirmation(it)) notes.push(toRow(it, null))
  }

  return [...questions, ...confirms, ...jobRows, ...notes, ...proposals]
}
