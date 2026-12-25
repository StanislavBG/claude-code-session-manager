'use strict';

/**
 * rcaReport.cjs — writes a deterministic Root Cause Analysis report into the
 * run directory when a scheduler job is parked in `needs_review`.
 *
 * Mirrors the dodDrainHook.cjs pattern: fire-and-forget, idempotent,
 * kill-switched, never throws to the caller. Unlike the DoD gate this fires
 * per-job at the needs_review transition, not at queue drain.
 *
 * This module creates NOTHING but a markdown file next to the run's own log.
 * It used to file a `proposed` Epic per parked job; Epics are now created in
 * exactly one place — the human pressing New Epic (see epicMint.cjs's
 * SINGLE-CREATOR LAW). Surfacing the parked job back to a human is the
 * scheduler's job (flushDueReviewNotices → appendResponseEventIfKnown), which
 * routes it into the Epic that AUTHORED the PRD rather than opening a
 * sibling Epic about it.
 *
 * No LLM calls live here — the RCA body is assembled deterministically from
 * the run's meta.json, log tail, and the original PRD's acceptance-criteria
 * section. When an Opus auto-fix investigation later runs (spawnInvestigation
 * in scheduler.cjs) and produces a root-cause summary, that text is folded
 * into this SAME file's "Investigation analysis" section via a second call
 * with the same (slug, runId) — never a duplicate file.
 *
 * Kill-switch: SM_RCA_DISABLE=1 (mirrors SM_DOD_DISABLE / SM_SUPERVISOR_DISABLE).
 *
 * Electron-free by design (no require('electron')) so tests stay hermetic —
 * it only reads run artifacts and writes one markdown file into the run dir
 * the caller already owns.
 */

const fs = require('node:fs');
const path = require('node:path');
const { splitFrontmatter } = require('../prd/prdFrontmatter.cjs');
const { readTail } = require('../util/fileTail.cjs');
const { readLastResultObject } = require('./launchFailure.cjs');
const {
  resolvePrdWriteDir,
  resolveEpicPrdWriteDir,
  listEpicPrdDirs,
  listArchivedPrdDirs,
  isSafeEpicId,
} = require('../prd/prdLocations.cjs');
const atomicFs = require('../util/atomicFs.cjs');

// ─── VERDICT_LABELS — deliberate duplicate ──────────────────────────────────
// Mirrors src/renderer/components/tabs/scheduler/sched-primitives.tsx:123-131.
// The main process cannot import renderer TSX, so this vocabulary is kept in
// sync by hand. If you change one, change the other.
const VERDICT_LABELS = {
  halt: 'verifier halted',
  deps_unmet: 'dependencies unmet',
  transcript_errors: 'transcript had errors',
  verify_unavailable: 'verify unavailable',
  uncommitted_changes: 'uncommitted changes',
  no_verdict_sentinel: 'no commit or verdict sentinel',
  abandoned_background_task: 'abandoned auto-backgrounded task',
  pass_no_commit: 'PASS sentinel but no commit landed',
  run_commit_not_landed: 'run made a commit that never landed',
  sentinel_fail: 'executor reported SCHEDULER_VERDICT: FAIL',
  pass_no_commit_already_shipped: 'PASS with no commit — deliverables already shipped',
  pass_no_commit_prior_run_verified: 'PASS with no commit — prior run of this slug already landed the work',
  pass_no_commit_plan_review: 'plan-reviewer returned its structured review — no commit expected',
  pass_no_commit_report_handler: 'report-handler returned its structured decision — no commit expected',
  pass_no_commit_validator_verdicts: 'validator returned its structured verdicts — no commit expected',
  silent_no_op: 'no commit, clean tree — no evidence of work',
  blocked_by_foreign_wip_streak: 'blocked by a sibling job\'s foreign WIP 3x in a row',
};

function humanVerdict(verdict) {
  return VERDICT_LABELS[verdict] ?? verdict ?? 'unknown';
}

// ─── Failure-class matching (deterministic, no LLM) ─────────────────────────

const FAILURE_CLASSES = {
  ALREADY_SHIPPED: 'already-shipped',
  SELF_QUEUE: 'self-queue',
  STUCK_LOOP: 'stuck-loop',
  POST_AC_OVERRUN: 'post-ac-overrun',
  NO_SENTINEL: 'no-sentinel',
  UNCOMMITTED: 'uncommitted-changes',
  TRANSCRIPT_ERRORS: 'transcript-errors',
  ABANDONED_BACKGROUND_TASK: 'abandoned-background-task',
  BLOCKED_BY_FOREIGN_WIP: 'blocked-by-foreign-wip',
  EXECUTOR_FAIL: 'executor-fail',
  UNKNOWN: 'unknown',
};

// ─── Recovery actions — one per failure class, machine-readable ────────────
// Closed set the scheduler routes on: 'archive' (stale re-run, do not
// re-queue — also the closest fit for BLOCKED_BY_FOREIGN_WIP: there is
// nothing to investigate, and re-queuing is already owned by
// reconcile()'s requeueForeignWipBlockedJobs, not this action), 'resume-and-commit'
// (PRD 1111's --resume dispatch owns this), 'verify-and-close' (the work
// likely landed, just missing its sentinel), 'investigate' (the only class that still buys a
// fix-plan investigation).
const RECOVERY_ACTIONS = {
  [FAILURE_CLASSES.ALREADY_SHIPPED]: 'archive',
  [FAILURE_CLASSES.SELF_QUEUE]: 'investigate',
  [FAILURE_CLASSES.STUCK_LOOP]: 'investigate',
  [FAILURE_CLASSES.POST_AC_OVERRUN]: 'investigate',
  [FAILURE_CLASSES.NO_SENTINEL]: 'verify-and-close',
  [FAILURE_CLASSES.UNCOMMITTED]: 'resume-and-commit',
  [FAILURE_CLASSES.TRANSCRIPT_ERRORS]: 'investigate',
  // NOT 'resume-and-commit': that action is only ever actually dispatched by
  // selectResumeRecoveryTarget in scheduler.cjs, which gates strictly on
  // verifierVerdict === 'uncommitted_changes' plus a sessionId + recorded
  // uncommittedPaths — none of which an abandoned_background_task job has.
  // Labeling it 'resume-and-commit' here would be pure telemetry fiction (the
  // RCA report / job.rcaRecoveryAction would claim a resume attempt that
  // never happens); 'investigate' is what actually runs (spawnInvestigation),
  // and buildInvestigationPrompt's abandoned-background-task note is what
  // carries the "check for salvaged work, commit before re-implementing"
  // guidance into that cold-read investigation.
  [FAILURE_CLASSES.ABANDONED_BACKGROUND_TASK]: 'investigate',
  [FAILURE_CLASSES.BLOCKED_BY_FOREIGN_WIP]: 'archive',
  [FAILURE_CLASSES.EXECUTOR_FAIL]: 'investigate',
  [FAILURE_CLASSES.UNKNOWN]: 'investigate',
};

/** Pure — returns the closed-set recovery action for a failure class, defaulting to 'investigate'. */
function recoveryActionFor(failureClass) {
  return RECOVERY_ACTIONS[failureClass] ?? 'investigate';
}

const PREVENTION_HINTS = {
  [FAILURE_CLASSES.ALREADY_SHIPPED]:
    "This run found its acceptance criteria already satisfied by a prior commit and correctly made no change, so no commit landed and the verifier returned `pass_no_commit`. This is a stale re-run, not an execution failure — the PRD's `.md` was never moved out of `session-manager-operations/scheduler/prds/` after the work shipped. Archive the PRD into `session-manager-operations/scheduler/prds-archived/` instead of re-queuing or re-running it.",
  [FAILURE_CLASSES.SELF_QUEUE]:
    "This run either invoked /develop or /process-feedback from inside its own headless execution, or backgrounded a long-running command (e.g. a verification/test run) and called Monitor, TaskOutput, or ScheduleWakeup to check back later — all are the 'you ARE the executor — never re-queue or self-schedule' anti-pattern. A headless PRD run must perform its own acceptance criteria directly and has no next turn to resume it (standards.md → Execution discipline).",
  [FAILURE_CLASSES.STUCK_LOOP]:
    'Bound every command with `timeout <N> <cmd>` — never leave an unbounded `until`/`while true`/`sleep` poll in a PRD body (PRD_AUTHORING.md loop-hang guidance).',
  [FAILURE_CLASSES.POST_AC_OVERRUN]:
    'Stop at the acceptance checklist — do not add "while we\'re here" work (generators, fixtures, extra polish) once the last AC item is satisfied (PRD_AUTHORING.md post-AC-overrun incident).',
  [FAILURE_CLASSES.NO_SENTINEL]:
    'End every run with a truthful `SCHEDULER_VERDICT: PASS`/`FAIL` sentinel as the literal last line, after the finish-protocol commit has landed.',
  [FAILURE_CLASSES.UNCOMMITTED]:
    'Stage the exact paths you created or modified — never a blanket/wildcard git-add of the whole tree, since the queue can run sibling jobs against this same working tree and a blanket add sweeps up their in-flight edits — and `git commit` as the final finish-protocol step before printing the verdict sentinel; never end a run with a dirty working tree.',
  [FAILURE_CLASSES.TRANSCRIPT_ERRORS]:
    'Recover or annotate every error within ~10 lines (e.g. `# expected/handled: <why>`) instead of leaving a bare Traceback near the end of the transcript.',
  [FAILURE_CLASSES.ABANDONED_BACKGROUND_TASK]:
    'A headless run cannot receive a background-task completion notification — never let a long Bash command auto-background past its foreground timeout and then wait for it. Run long commands with an explicit bound (`timeout <N> <cmd>`) so they finish in the foreground, or poll their output file directly instead of waiting on Monitor/notification.',
  [FAILURE_CLASSES.BLOCKED_BY_FOREIGN_WIP]:
    'This job correctly reported `SCHEDULER_VERDICT: BLOCKED_BY_FOREIGN_WIP` against a sibling job\'s in-flight, uncommitted files three times in a row — auto-requeue is exhausted (reconcile() only clears this once the blocked paths go clean). This is not a defect in this PRD\'s own work: check on the sibling job/human that owns the still-dirty path(s) named on the job row, and either wait for them to commit or manually reset this job to `pending` once the tree is clear. Do not author a fix-plan PRD against it.',
  [FAILURE_CLASSES.EXECUTOR_FAIL]:
    "The executor ended `SCHEDULER_VERDICT: FAIL` and stated why — read its reason under 'What happened'. That stated reason, not a log-tail pattern, is what to fix. If the blocker is a step only a person can do (an account, dashboard or signing action), it belongs behind a preflight hold, not in the job body (PRD_AUTHORING.md §6).",
  [FAILURE_CLASSES.UNKNOWN]:
    'Re-run the acceptance criteria gate locally against the failure log to pin down the specific break before re-queuing.',
};

/**
 * Extract the <RCA>...</RCA> block an investigation agent is instructed to
 * print before authoring its fix-plan PRD (see spawnInvestigation's prompt in
 * scheduler.cjs). The investigation log is a stream-json transcript, so a
 * literal newline inside the agent's text lands JSON-escaped as `\n` — unescape
 * common JSON string escapes before matching so a multi-line block extracts
 * cleanly. Returns null if no block is found.
 */
function extractRcaBlock(text) {
  if (!text) return null;
  const unescaped = text.replace(/\\n/g, '\n').replace(/\\"/g, '"');
  const m = unescaped.match(/<RCA>([\s\S]*?)<\/RCA>/);
  return m ? m[1].trim() : null;
}

const ALREADY_SHIPPED_RE = /already (fully )?(satisfied|implemented|committed|done|shipped)|was (already )?(implemented|committed) in|nothing (new )?to commit|no (code )?changes were needed/i;
const SELF_QUEUE_SKILL_RE = /Launching skill: session-manager-dev:(develop|process-feedback)/;
// SELF_QUEUE rules must match an actual INVOCATION, never a bare tool-name
// mention. Incident: sigma `816-prepare-157-copy-citation-extras-patch`, run
// `2026-09-20T18-17-03-476Z` — a 23 KB log (well under the 64 KB `readTail`
// window) whose single `ScheduleWakeup` occurrence was the harness's
// `{"type":"system","subtype":"init",...,"tools":[...]}` tool list — was
// classified `failure-class: self-queue` in its root-cause report. The wakeup
// rule now requires a stream-json tool_use `"name":"ScheduleWakeup"` field, and
// classifyFailure strips init events before any rule runs.
const SELF_QUEUE_WAKEUP_RE = /"name"\s*:\s*"ScheduleWakeup"/;
// Stuck-loop rule: matched only against real Bash tool_use commands (see
// bashCommandsIn), never prose. Incident: starry-night-2
// 856-ios-testflight-public-link (run 2026-11-24T17-02-30-189Z) — the old
// word rule matched 'until ' in skill-catalog text in the log tail; 49 of 114
// reports since 2026-11-17 were prose false positives.
const UNBOUNDED_LOOP_RE = /\b(?:while\s+(?:true\b|:)|until\s)[\s\S]*?(?:;|\n)\s*do\b/;
const TIMEOUT_BOUND_RE = /\btimeout\s+(?:-\S+\s+)*\d/;
const AC_CHECKBOX_RE = /^\s*[-*]\s*\[[xX]\]/;
const SENTINEL_PASS_RE = /SCHEDULER_VERDICT:\s*PASS/;
const STUCK_LOOP_WINDOW = 40; // "final lines" per AC
const POST_AC_OVERRUN_MIN_TAIL_FRACTION = 0.3;

/**
 * True when a log line is a stream-json result event whose `--json-schema`
 * structured_output says schedulerVerdict PASS — judged by runVerify.cjs's
 * scanSentinel (the one SCHEDULER_VERDICT parser). Under --json-schema the
 * result text is the JSON string, so SENTINEL_PASS_RE never sees a PASS line.
 */
function structuredPassLine(line) {
  if (!line.includes('"type":"result"') || !line.includes('"structured_output"')) return false;
  try {
    const obj = JSON.parse(line.trim());
    const so = obj && obj.type === 'result' ? obj.structured_output : null;
    if (!so || typeof so !== 'object' || Array.isArray(so)) return false;
    // Lazy require: runVerify.cjs is large; only result lines pay for it.
    const { scanSentinel } = require('../../runVerify.cjs');
    return scanSentinel({ resultText: '', structuredOutput: so }, []) === 'pass';
  } catch {
    return false;
  }
}

/**
 * Shell commands from stream-json Bash tool_use events in `lines`. Plain-text
 * lines, assistant text blocks, tool_result content and system events yield
 * nothing; malformed JSON lines are skipped. Pure; O(n) in characters.
 */
function bashCommandsIn(lines) {
  const out = [];
  for (const line of lines || []) {
    if (typeof line !== 'string' || !line.includes('"tool_use"') || !line.includes('"Bash"')) continue;
    let obj;
    try {
      obj = JSON.parse(line.trim());
    } catch {
      continue;
    }
    if (!obj || obj.type !== 'assistant' || !Array.isArray(obj.message?.content)) continue;
    for (const c of obj.message.content) {
      if (c && c.type === 'tool_use' && c.name === 'Bash' && typeof c.input?.command === 'string') {
        out.push(c.input.command);
      }
    }
  }
  return out;
}

/**
 * Drop every stream-json harness init event (`"type":"system"` +
 * `"subtype":"init"`) from a log tail. That line names every available tool
 * and would otherwise false-match tool-name/word rules. Other system events
 * are kept. Pure; single pass, O(n) in characters.
 */
function stripHarnessInitEvents(logTail) {
  if (!logTail) return '';
  return logTail
    .split('\n')
    .filter((l) => !(l.includes('"subtype":"init"') && l.includes('"type":"system"') && l.trimStart().startsWith('{')))
    .join('\n');
}

const RCA_TAIL_BYTES = 64 * 1024;

/**
 * Log tail for classifyFailure: 64 KB, or 64 KB plus the last result event's
 * serialized length when that line does not fit the 64 KB tail, so a
 * structured schedulerVerdict PASS on an oversized result line is seen whole.
 */
function readRcaLogTail(logPath) {
  let tail = readTail(logPath, RCA_TAIL_BYTES);
  try {
    const obj = readLastResultObject(logPath);
    if (obj) {
      const len = Buffer.byteLength(JSON.stringify(obj));
      if (len >= RCA_TAIL_BYTES) tail = readTail(logPath, RCA_TAIL_BYTES + len);
    }
  } catch { /* keep the 64 KB tail */ }
  return tail;
}

/**
 * Classify why a job likely landed in needs_review, from the log tail plus
 * the verifier verdict. Pure/deterministic — no LLM, no I/O.
 *
 * Complexity: O(n) over log-tail lines (n bounded — callers pass a tail, not
 * a full log).
 */
function classifyFailure({ verdict, logTail: rawLogTail }) {
  const logTail = stripHarnessInitEvents(rawLogTail);
  const lines = logTail.split('\n');

  // Checked before every other rule: an unambiguous, materially-checked
  // verdict (the scheduler itself validated the executor's claimed paths
  // against the job's disclosed foreign-WIP manifest before ever landing
  // this verdict — see validateForeignWipBlockClaim in scheduler.cjs) needs
  // no log-tail heuristics to classify.
  if (verdict === 'blocked_by_foreign_wip_streak') return FAILURE_CLASSES.BLOCKED_BY_FOREIGN_WIP;

  // Checked first, before SELF_QUEUE/STUCK_LOOP: a correct executor that finds
  // its acceptance criteria already satisfied by a prior commit makes no
  // change and truthfully prints a PASS sentinel, so the run lands
  // `pass_no_commit` (or `no_verdict_sentinel`, e.g. when it exits before the
  // finish-protocol sentinel). Gated tightly on verdict so a tail that merely
  // *mentions* "already implemented" (e.g. quoting a PRD body) while genuinely
  // failing for another reason doesn't get misclassified as this benign case
  // (incident: PRD 812-rca-self-delegation-failure-class re-ran 27 minutes
  // after its own fix landed in 9cf0384 and was misclassified NO_SENTINEL).
  if (
    (verdict === 'pass_no_commit' || verdict === 'no_verdict_sentinel') &&
    ALREADY_SHIPPED_RE.test(logTail || '')
  ) {
    return FAILURE_CLASSES.ALREADY_SHIPPED;
  }

  // Checked before SELF_QUEUE/STUCK_LOOP: the verifier already did the real
  // detection work (scanning for the harness's own auto-background marker
  // text) to produce this verdict — trust it rather than re-deriving from the
  // log tail, which can otherwise false-match SELF_QUEUE_WAKEUP_RE on words
  // like "background" that appear in the harness's own auto-background
  // tool_result.
  if (verdict === 'abandoned_background_task') {
    return FAILURE_CLASSES.ABANDONED_BACKGROUND_TASK;
  }

  // Checked before STUCK_LOOP: a backgrounded command + ScheduleWakeup
  // (variant b) can land words like "sleep"/"poll" in the tail via the PRD's
  // own AC text; self-queue is the truer class for that run (see PRD 771).
  if (SELF_QUEUE_SKILL_RE.test(logTail || '') || SELF_QUEUE_WAKEUP_RE.test(logTail || '')) {
    return FAILURE_CLASSES.SELF_QUEUE;
  }

  // Checked before STUCK_LOOP: the executor ended SCHEDULER_VERDICT: FAIL and
  // stated its own reason — trust that over any log-tail pattern.
  if (verdict === 'sentinel_fail') return FAILURE_CLASSES.EXECUTOR_FAIL;

  // Only a real, unbounded Bash loop command counts — never prose.
  const tailWindow = lines.slice(-STUCK_LOOP_WINDOW);
  if (bashCommandsIn(tailWindow).some((cmd) => UNBOUNDED_LOOP_RE.test(cmd) && !TIMEOUT_BOUND_RE.test(cmd))) {
    return FAILURE_CLASSES.STUCK_LOOP;
  }

  // post-AC overrun: the log shows an AC checkbox line, then keeps going
  // (fails) well after it, with no PASS sentinel in between — i.e. the run
  // did the acceptance work then kept working (and died) past it.
  let lastAcIdx = -1;
  lines.forEach((l, i) => {
    if (AC_CHECKBOX_RE.test(l)) lastAcIdx = i;
  });
  if (lastAcIdx >= 0 && lines.length > 0) {
    const tailAfterAc = lines.slice(lastAcIdx + 1);
    const passSeenAfter = tailAfterAc.some((l) => SENTINEL_PASS_RE.test(l) || structuredPassLine(l));
    const remainingFraction = tailAfterAc.length / lines.length;
    if (!passSeenAfter && remainingFraction > POST_AC_OVERRUN_MIN_TAIL_FRACTION) {
      return FAILURE_CLASSES.POST_AC_OVERRUN;
    }
  }

  if (verdict === 'uncommitted_changes' || verdict === 'silent_no_op') return FAILURE_CLASSES.UNCOMMITTED;
  if (verdict === 'no_verdict_sentinel' || verdict === 'pass_no_commit') return FAILURE_CLASSES.NO_SENTINEL;
  if (verdict === 'transcript_errors' || verdict === 'verify_unavailable') return FAILURE_CLASSES.TRANSCRIPT_ERRORS;
  return FAILURE_CLASSES.UNKNOWN;
}

/**
 * Extract the `# Acceptance criteria` section (any heading level) from a PRD
 * body, up to the next heading or end of body. Returns null if not found.
 */
function extractAcceptanceCriteria(prdBody) {
  if (typeof prdBody !== 'string') return null;
  const lines = prdBody.split('\n');
  const startIdx = lines.findIndex((l) => /^#{1,6}\s*Acceptance criteria\s*$/i.test(l.trim()));
  if (startIdx === -1) return null;
  const rest = lines.slice(startIdx + 1);
  const endOffset = rest.findIndex((l) => /^#{1,6}\s+\S/.test(l));
  const section = endOffset === -1 ? rest : rest.slice(0, endOffset);
  const text = section.join('\n').trim();
  return text || null;
}

/** One-line summary of the parked job — used as the report's title and as the
 *  text the scheduler surfaces back into the Epic that authored the PRD. */
function rcaSummaryLine(job, verdict) {
  return `PRD ${job?.slug ?? 'unknown'} needs review: ${humanVerdict(verdict)}`;
}

function lastNLines(text, n) {
  const lines = (text || '').split('\n');
  return lines.slice(-n).join('\n');
}

function readRunMeta(runDir, slug) {
  if (!runDir) return null;
  try {
    const raw = fs.readFileSync(path.join(runDir, `${slug}.meta.json`), 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Read the parked job's PRD body (frontmatter stripped). Looks where PRDs
 * really live, in order: the job's own Epic prds/, every Epic prds/ of the
 * project, every prds-archived/ twin, then the retired flat dir. Scoped to
 * job.cwd only — never a machine-wide scan. Returns '' when not found; never
 * throws.
 */
function readPrdBody(job) {
  const cwd = job?.cwd;
  const slug = job?.slug;
  if (!cwd || typeof cwd !== 'string' || !slug) return '';
  const candidates = [];
  const add = (dir) => { if (dir && !candidates.includes(dir)) candidates.push(dir); };
  if (isSafeEpicId(job.epicId)) {
    try { add(resolveEpicPrdWriteDir(cwd, job.epicId)); } catch { /* skip */ }
  }
  try { for (const d of listEpicPrdDirs(cwd)) add(d); } catch { /* skip */ }
  try { for (const d of listArchivedPrdDirs(cwd)) add(d); } catch { /* skip */ }
  try { add(resolvePrdWriteDir(cwd)); } catch { /* skip */ }
  for (const dir of candidates) {
    let raw;
    try { raw = fs.readFileSync(path.join(dir, `${slug}.md`), 'utf8'); } catch { continue; }
    try { return splitFrontmatter(raw).body; } catch { return ''; }
  }
  return '';
}

/**
 * Assemble the deterministic RCA markdown body (frontmatter + sections).
 * Pure — no I/O, no LLM.
 */
function buildRcaMarkdown({ job, verdict, meta, logTail, acText, failureClass, investigationText }) {
  const title = `Root cause: ${job.slug} → needs_review (${humanVerdict(verdict)})`;
  const recoveryAction = recoveryActionFor(failureClass);
  const fm = ['---', `title: ${title}`, 'source: scheduler-rca', 'type: rca', 'severity: normal', `prdSlug: ${job.slug}`, `runId: ${job.runId}`, `verdict: ${verdict}`, `failure-class: ${failureClass}`, `recovery-action: ${recoveryAction}`, '---'].join('\n');

  const last60 = lastNLines(logTail, 60);
  const exitCode = meta?.exitCode ?? job.exitCode ?? 'unknown';
  const durationMs = meta?.durationMs != null ? `${meta.durationMs}ms` : 'unknown';
  const prevention = PREVENTION_HINTS[failureClass] ?? PREVENTION_HINTS[FAILURE_CLASSES.UNKNOWN];

  const integrationLine = job.integrationFailureKind
    ? `\n\nIntegration failure subtype: ${job.integrationFailureKind}` +
      (job.integrationFailureKind === 'content_conflict' && Array.isArray(job.integrationConflictPaths)
        ? ` (conflicted paths: ${job.integrationConflictPaths.join(', ') || 'unknown'})`
        : '')
    : '';

  const sections = [
    `# What happened\n\nJob \`${job.slug}\` was parked in \`needs_review\` with verifier verdict ` +
      `\`${verdict}\` (${humanVerdict(verdict)}).${job.error ? `\n\n${job.error}` : ''}${integrationLine}`,
    `# Evidence\n\n- Exit code: ${exitCode}\n- Duration: ${durationMs}\n\nLast 60 log lines:\n\n\`\`\`\n${last60 || '(no log available)'}\n\`\`\``,
    `# The PRD's acceptance criteria\n\n${acText || '(acceptance criteria not found — original PRD may have been archived or removed)'}`,
    `# Likely failure class\n\n**${failureClass}**\n\nPrevention: ${prevention}`,
  ];
  if (investigationText) sections.push(`## Investigation analysis\n\n${investigationText.trim()}`);

  return `${fm}\n\n${sections.join('\n\n')}\n`;
}

/**
 * Write (or refresh) the deterministic RCA report for a needs_review job,
 * as `<runDir>/root-cause-<slug>.md` — next to the run's own log, the same
 * place the definition-of-done gate writes its report (dodDrainHook.cjs).
 * Never throws — logs one line on success/skip/error and always resolves.
 *
 * Idempotency: one report per run directory per slug, and a run dir is
 * per-(runId). A second call for the same run overwrites it in place, which
 * is exactly what the investigation-enrichment pass wants (it re-renders the
 * same body plus an "Investigation analysis" section) — never a duplicate.
 *
 * @param {object} opts
 * @param {{slug: string, cwd?: string, runId: string, exitCode?: number, error?: string, epicId?: string}} opts.job
 * @param {string} [opts.runDir]   Run directory containing <slug>.log / <slug>.meta.json.
 * @param {string} opts.verdict    Verifier verdict string (e.g. 'uncommitted_changes').
 * @param {Array}  [opts.annotations]  Non-blocking verifier annotations (currently unused
 *                                     in the body beyond being accepted for future use).
 * @param {string} [opts.investigationText]  <RCA> block text from an Opus investigation.
 * @returns {Promise<{filed: boolean, path?: string, summary?: string, failureClass?: string, reason?: string}>}
 */
async function writeRcaReport({ job, runDir, verdict, annotations, investigationText } = {}) {
  try {
    if (process.env.SM_RCA_DISABLE === '1') {
      console.log('[rca] skip: SM_RCA_DISABLE=1');
      return { filed: false, reason: 'disabled' };
    }
    if (!job || !job.slug || !job.runId) {
      console.log('[rca] skip: missing job.slug/job.runId');
      return { filed: false, reason: 'missing-job-fields' };
    }
    // Defense-in-depth: job.slug is already constrained by the scheduler's own
    // slug schema (ipcSchemas.cjs SCHEDULE_SLUG_RE) wherever a job is created,
    // but this lib builds filesystem paths straight from it — a second,
    // narrower check here costs nothing and closes off future regex laxity
    // upstream (mirrors scheduler.cjs's safeSlugPath()).
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(job.slug)) {
      console.log(`[rca] skip: unsafe job.slug ${JSON.stringify(job.slug)}`);
      return { filed: false, reason: 'unsafe-slug' };
    }
    if (!verdict) {
      console.log(`[rca] skip: no verdict for ${job.slug}`);
      return { filed: false, reason: 'no-verdict' };
    }

    if (!runDir) {
      console.log(`[rca] skip: no run directory for ${job.slug}`);
      return { filed: false, reason: 'no-run-dir' };
    }

    const meta = readRunMeta(runDir, job.slug);
    const logPath = runDir ? path.join(runDir, `${job.slug}.log`) : null;
    const logTail = logPath ? readRcaLogTail(logPath) : '';
    const acText = extractAcceptanceCriteria(readPrdBody(job));
    const failureClass = classifyFailure({ verdict, logTail });

    const markdown = buildRcaMarkdown({
      job, verdict, meta, logTail, acText, failureClass, investigationText, annotations,
    });

    // atomicFs.cjs (not config.cjs's writeTextAtomic) for the same reason the
    // rest of this lib uses it: the run directory lives under
    // ~/.claude/session-manager/scheduled-plans/runs/, which is Session-Manager
    // runtime state, not an OWNERS namespace under a project's operations root.
    const reportPath = path.join(runDir, `root-cause-${job.slug}.md`);
    atomicFs.writeTextAtomicSync(reportPath, markdown);

    const summary = rcaSummaryLine(job, verdict);
    const recoveryAction = recoveryActionFor(failureClass);
    console.log(`[rca] wrote ${reportPath} (${failureClass} → ${recoveryAction})`);
    return { filed: true, path: reportPath, summary, failureClass, recoveryAction };
  } catch (e) {
    console.error('[rca] error writing RCA report', e?.message ?? String(e));
    return { filed: false, reason: 'error', error: e?.message ?? String(e) };
  }
}

module.exports = {
  writeRcaReport,
  rcaSummaryLine,
  // Pure helpers, exported for unit tests.
  humanVerdict,
  classifyFailure,
  readRcaLogTail,
  structuredPassLine,
  bashCommandsIn,
  stripHarnessInitEvents,
  extractAcceptanceCriteria,
  extractRcaBlock,
  buildRcaMarkdown,
  FAILURE_CLASSES,
  VERDICT_LABELS,
  RECOVERY_ACTIONS,
  recoveryActionFor,
};
