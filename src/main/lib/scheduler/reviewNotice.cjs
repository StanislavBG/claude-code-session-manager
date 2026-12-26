'use strict';

/**
 * reviewNotice.cjs — pure helpers behind the quiet, grouped needs_review
 * notice (this PRD).
 *
 * Before this module, a park into `needs_review` told the authoring Epic
 * immediately at park time, BEFORE the scheduler's own
 * recovery ladder (mechanical re-integration, resume, quarantine, auto-fix,
 * gate re-run, bounded auto-resolve) ever got a chance to run. Most parks
 * heal on their own, so that immediate message was usually a false alarm.
 *
 * The new rule: record a notice at park time (buildReviewNotice) and send
 * nothing yet. Send ONE message, grouped by (cwd, Epic, cause), only once the
 * ladder gives up on a row (an auto-resolve skip) or the row has sat
 * `needs_review` past a hold window (selectDueReviewNotices + holdMsFromEnv).
 * There are two hold windows. The normal one is long (4 hours by default).
 * A row that is the only thing holding up its session (standstill.cjs), and
 * that the scheduler will not retry by itself, waits STANDSTILL_HOLD_MINUTES:
 * nothing else in that session can go on, so a long silence only costs time.
 * scheduler.cjs's flushDueReviewNotices is the only caller that actually
 * sends — this module stays fs/network-free so it is unit-testable without
 * touching queue.json or the Epic event store.
 *
 * A `failed` row that automatic reset will never take (reviewLadder.cjs's
 * isFailedForGood) is stopped just like a needs_review row, so it follows the
 * same hold rules. A failed row with resets left is never announced.
 *
 * Each park is one episode with one hold clock. scheduler.cjs's
 * resetJobFields deletes `job.reviewNotice` outright, so a human reset always
 * starts the next park's clock fresh — it never inherits a stale
 * `firstParkedAt` from days earlier. A rung-6 ladder requeue goes through
 * `transitionJob` directly, not `resetJobFields`, so that requeue keeps the
 * same clock on purpose (it is still the same unresolved episode).
 *
 * The sent message also says plainly whether the group still blocks other
 * work: formatReviewNotice counts every `pending` row behind a still-
 * stopped row in the group, through the whole dependsOn chain
 * (standstill.cjs's pendingBehind), instead of always claiming nothing is
 * waiting. And a row that is not yet due on its own only joins a due
 * group — "sweeps in" — once it has sat for SWEEP_MIN_AGE_MINUTES, so a row
 * that parked seconds ago is never announced before the ladder's early rungs
 * get a chance to run. The one exception: a short-hold row joins a group that
 * another short-hold row made due at once, since no retry is coming for it.
 */

// Default hold before an un-resolved needs_review park gets its own grouped
// notice, in minutes. Overridable via SM_REVIEW_NOTICE_HOLD_MINUTES.
const DEFAULT_HOLD_MINUTES = 240;

// The short hold, for a row that holds up its whole session and gets no more
// automatic retry. SM_REVIEW_NOTICE_HOLD_MINUTES caps this one too.
const STANDSTILL_HOLD_MINUTES = 20;

// The most held-up jobs named in one message; the count is always the full one.
const MAX_NAMED_BLOCKED = 10;

const { findStandstillStops, pendingBehind } = require('./standstill.cjs');
const budget = require('../../scheduler/budget.cjs');
const reviewLadder = require('../../scheduler/reviewLadder.cjs');

/** Still stopped: parked for review, or failed with no automatic reset coming. */
const isStoppedRow = (j) => j.status === 'needs_review' || reviewLadder.isFailedForGood(j);

const oneLine = (v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');
const clip = (v, max) => (v.length > max ? `${v.slice(0, max - 1)}…` : v);

// First sentence of the PRD's goal, from the stored body preview. Prefers the
// text under a `# Goal` heading; otherwise the first non-heading line.
function goalLineFrom(bodyPreview) {
  if (typeof bodyPreview !== 'string') return null;
  const lines = bodyPreview.split('\n').map((l) => l.trim());
  const at = lines.findIndex((l) => /^#+\s*goal\b/i.test(l));
  const rest = (at >= 0 ? lines.slice(at + 1) : lines).filter((l) => l && !l.startsWith('#') && l !== '---');
  const text = oneLine(rest[0]);
  if (!text) return null;
  const m = text.match(/^.*?[.!?](?=\s|$)/);
  return clip(m ? m[0] : text, 200);
}

function blockingPathsOf(job) {
  const paths = [job?.integrationConflictPaths, job?.uncommittedPaths].find((a) => Array.isArray(a) && a.length);
  return paths ? paths.filter((p) => typeof p === 'string') : [];
}

/**
 * buildReviewNotice({ job, report, epicId, now, prior }) → ReviewNotice
 *
 * A failed row with no verdict and no sandbox stamp gets the cause
 * 'failed_retries_used_up'; the message itself says which reason applies.
 *
 * Stamped onto a job row (`job.reviewNotice`) the moment it parks
 * `needs_review`, in the SAME mutate that classifies the RCA report
 * (scheduler.cjs's park path). `report` is rcaReport.cjs's writeRcaReport()
 * result — `null`, or `{ filed: false, ... }` when the report was skipped
 * (SM_RCA_DISABLE, no verdict, etc.) — in which case a deterministic fallback
 * summary stands in for the one the RCA report would have carried.
 *
 * `firstParkedAt` is the anchor selectDueReviewNotices measures the hold
 * window from. It is carried forward from `prior` (the job's existing
 * reviewNotice, if any) as long as that prior notice is still unsent — a
 * re-park of the SAME unresolved episode (e.g. one more ladder attempt that
 * also fails) must not restart the hold clock. Once a notice has been sent,
 * a later park starts a fresh clock — and so does a later park after a human
 * reset, because resetJobFields deletes the notice outright, so `prior` is
 * `undefined` and this falls to the same `now` default.
 */
function buildReviewNotice({ job, report, epicId, now, prior } = {}) {
  let cause = `${job?.verifierVerdict || 'unknown'}${job?.integrationFailureKind ? `:${job.integrationFailureKind}` : ''}`;
  if (!job?.verifierVerdict) {
    if (job?.environmentLimit?.kind) cause = `environment_limit:${job.environmentLimit.kind}`;
    else if (job?.status === 'failed') cause = 'failed_retries_used_up';
  }
  const filed = Boolean(report && report.filed);
  const summary = filed ? report.summary : `${job?.slug ?? 'unknown job'} stopped (${cause})`;
  const reportPath = filed ? (report.path ?? null) : null;
  const firstParkedAt = prior && !prior.sentAt && prior.firstParkedAt ? prior.firstParkedAt : now;
  const rawReason = job?.verifierVerdict === 'needs_human' && job?.humanQuestion ? job.humanQuestion : job?.error;
  return {
    summary,
    reportPath,
    title: job?.title ?? null,
    goalLine: goalLineFrom(job?.bodyPreview),
    reason: clip(oneLine(rawReason), 300) || null,
    blockingPaths: blockingPathsOf(job),
    cause,
    epicId: epicId ?? null,
    firstParkedAt,
    sentAt: null,
  };
}

// A not-yet-due row only joins a due group ("sweeps in") once it has sat
// `needs_review` for at least this long. Why: the self-heal ladder
// (scheduler-operations.md §4) needs about 30 minutes to work through its
// early rungs, so sweeping in a row seconds after it parked would announce
// it before the ladder ever got a chance to self-heal it. A row that is due
// ON ITS OWN (its own hold expired, or a skipped auto-resolve) is never held
// back by this rule — see isDue below.
const SWEEP_MIN_AGE_MINUTES = 30;

// Milliseconds since reviewNotice.firstParkedAt, or 0 for a missing/
// unparsable timestamp (fail young — never treat a bad timestamp as old
// enough to sweep in early).
function parkedAgeMs(j, now) {
  const firstParkedAt = j.reviewNotice && j.reviewNotice.firstParkedAt;
  if (!firstParkedAt) return 0;
  const parkedMs = Date.parse(firstParkedAt);
  return Number.isFinite(parkedMs) ? now - parkedMs : 0;
}

/**
 * The rows that get the short hold: standstill rows, minus the ones the
 * scheduler will still retry by itself (a rung-6 requeue after 30 minutes, or
 * an auto-fix investigation still waiting for its turn). Asking for a reset
 * that is about to happen anyway would be a false alarm. Slugs repeat across
 * projects, so the ladder's rules see one project's rows at a time. The two
 * auto-fix stubs keep this free of disk reads.
 */
function selectShortHoldRows(jobs) {
  const standstill = findStandstillStops(jobs);
  if (standstill.size === 0) return standstill;
  const requeueOn = !reviewLadder.needsReviewAutoResolveDisabled();
  const autoFixOn = process.env.SM_AUTOFIX_DISABLE !== '1';
  const out = new Set();
  for (const cwd of new Set([...standstill].map((j) => j.cwd))) {
    const projectRows = jobs.filter((j) => j && j.cwd === cwd);
    const autoFix = new Set(autoFixOn
      ? reviewLadder.selectAutoFixTargets(projectRows, { fixSlugExists: () => false, resolveJobRunId: () => null })
      : []);
    for (const row of projectRows) {
      if (!standstill.has(row) || autoFix.has(row)) continue;
      // Only a needs_review row can be requeued; the ladder's own check does not ask for the status.
      const willRequeue = requeueOn
        && row.status === 'needs_review'
        && (row.exhaustedResolveAttempts ?? 0) <= reviewLadder.NEEDS_REVIEW_RESOLVE_CAP
        && reviewLadder.isEligibleForNeedsReviewAutoResolve(row, projectRows);
      if (!willRequeue) out.add(row);
    }
  }
  return out;
}

/**
 * selectDueReviewNotices(jobs, { now, holdMs }) → [{ cwd, epicId, cause, jobs }]
 *
 * A row is a candidate when it carries an unsent `reviewNotice` and is
 * either `skipped` with `needsReviewAutoResolvedSkip` (the ladder gave up),
 * or still stopped (isStoppedRow) with its notice's `firstParkedAt` at least
 * `holdMs` in the past — or STANDSTILL_HOLD_MINUTES, if shorter, for a row in
 * selectShortHoldRows. The clock is always firstParkedAt, so a job that
 * stopped hours ago is due on the first tick after its session comes to a
 * standstill. `jobs` must be the full queue for that check. completed/pending/running rows, and rows whose
 * notice is already sent, are never candidates. Neither is a report-handler
 * job: the orphan sweep already sends its report to the chat.
 *
 * Grouping key is (cwd, reviewNotice.epicId, reviewNotice.cause) — one
 * message per distinct cause per Epic, not one per PRD. Once any row in a
 * key is due, every other unsent candidate sharing that same key is swept
 * into the SAME group even if it individually hasn't reached its own due
 * condition yet, so a cause that affects several PRDs is reported once —
 * except a swept-in stopped row must itself be at least
 * SWEEP_MIN_AGE_MINUTES old (parkedAgeMs). A row due on its own skips that
 * check entirely, and so does a short-hold row when another short-hold row
 * made the group due.
 */
function selectDueReviewNotices(jobs = [], { now = Date.now(), holdMs = DEFAULT_HOLD_MINUTES * 60000 } = {}) {
  const isCandidate = (j) => Boolean(
    j
    && j.agentType !== 'report-handler'
    && j.reviewNotice
    && !j.reviewNotice.sentAt
    && (isStoppedRow(j) || (j.status === 'skipped' && j.needsReviewAutoResolvedSkip)),
  );
  const list = Array.isArray(jobs) ? jobs : [];
  // The standstill scan reads the whole queue, so skip it when no row could need it.
  const shortHold = list.some((j) => isCandidate(j) && isStoppedRow(j) && parkedAgeMs(j, now) < holdMs)
    ? selectShortHoldRows(list)
    : new Set();
  const shortHoldMs = Math.min(holdMs, STANDSTILL_HOLD_MINUTES * 60000);
  const isDue = (j) => {
    if (j.status === 'skipped' && j.needsReviewAutoResolvedSkip) return true;
    if (!isStoppedRow(j)) return false;
    const firstParkedAt = j.reviewNotice.firstParkedAt;
    if (!firstParkedAt) return false;
    const parkedMs = Date.parse(firstParkedAt);
    if (!Number.isFinite(parkedMs)) return false;
    return now - parkedMs >= (shortHold.has(j) ? shortHoldMs : holdMs);
  };
  const keyOf = (j) => `${j.cwd ?? ''}\u0000${j.reviewNotice.epicId ?? ''}\u0000${j.reviewNotice.cause ?? ''}`;

  const dueKeys = new Set();
  const shortHoldDueKeys = new Set();
  for (const j of list) {
    if (!isCandidate(j) || !isDue(j)) continue;
    dueKeys.add(keyOf(j));
    if (shortHold.has(j)) shortHoldDueKeys.add(keyOf(j));
  }
  if (dueKeys.size === 0) return [];

  const sweepMinAgeMs = SWEEP_MIN_AGE_MINUTES * 60000;
  const groupsByKey = new Map();
  for (const j of list) {
    if (!isCandidate(j)) continue;
    const key = keyOf(j);
    if (!dueKeys.has(key)) continue;
    // Not due on its own, and too young to sweep in — leave it for a later
    // pass, once either its own hold expires or it ages past the sweep gate.
    const joinsAtOnce = shortHold.has(j) && shortHoldDueKeys.has(key);
    if (!isDue(j) && !joinsAtOnce && parkedAgeMs(j, now) < sweepMinAgeMs) continue;
    if (!groupsByKey.has(key)) {
      groupsByKey.set(key, { cwd: j.cwd ?? null, epicId: j.reviewNotice.epicId ?? null, cause: j.reviewNotice.cause ?? null, jobs: [] });
    }
    groupsByKey.get(key).jobs.push(j);
  }
  return Array.from(groupsByKey.values());
}

// Plain-language stand-in for the raw verifier/integration cause string.
// Only causes worth explaining in human terms get an entry — formatReviewNotice
// falls back to the raw cause for anything not listed here.
const HUMAN_CAUSE = {
  'worktree_integration_failed:stray_checkout': 'the main checkout was on a different branch, so the work could not be merged',
  transcript_errors: "the run's transcript showed error lines, so its pass could not be trusted",
  no_verdict_sentinel: 'the run finished without leaving a clear pass or fail signal',
  abandoned_background_task: 'the run started a background task and then stopped watching it',
  silent_no_op: 'the run finished clean but made no changes, so there is no evidence it did the work',
  pass_no_commit: 'the run reported success but did not commit anything',
  sentinel_fail: 'the run reported that it could not complete the work',
  needs_human: 'the run needs an answer from a person before it can continue',
  worktree_integration_failed: "the run's finished work could not be merged into the main checkout",
  uncommitted_changes: 'the run left changes in the working tree without committing them',
  reaped_without_integration: 'the run was stopped before its work was merged into the main checkout',
  budget_exceeded: 'the run used up its time or cost budget before finishing',
  mission_no_result: 'the mission ended before any round gave a result that could be used',
  failed_retries_used_up: 'the job failed and the scheduler will not retry it',
  run_commit_not_landed: 'the run committed work that never reached the main branch; the commit is kept under a named ref',
  'environment_limit:sandbox-widen': 'a fix job wants to change the job sandbox, which only this session may decide',
};

function humanCauseFor(cause) {
  if (HUMAN_CAUSE[cause]) return HUMAN_CAUSE[cause];
  if (cause?.startsWith('unknown')) return 'the run stopped and no cause was recorded';
  return cause?.startsWith('environment_limit:') ? 'the job sandbox blocked a step the job needs' : cause;
}

// Keyed by reviewLadder.failedForGoodReason.
const NO_RETRY_TEXT = {
  retries_used_up: 'the automatic retries are used up',
  uncommitted_work: 'it left uncommitted work behind, and a retry could lose that work',
  retry_off: 'automatic retry is turned off',
};

// One phrase per ladder rung, in the fixed order the ladder itself runs
// (scheduler-operations.md §4). Checked across every row in the group — the
// summary is the union of what was tried for ANY of the grouped PRDs, not
// just one.
function ladderSummaryFor(jobs) {
  const some = (pred) => jobs.some(pred);
  const phrases = [];
  if (some((j) => j.mechanicalRecoveryAttempted)) phrases.push('re-merged the branch');
  if (some((j) => j.resumeRecoveryAttempted)) phrases.push('resumed the session');
  if (some((j) => (j.quarantineResolveAttempts ?? 0) > 0)) phrases.push('set aside stray files');
  if (some((j) => j.autoFixAttempted)) phrases.push('ran an auto-fix job');
  if (some((j) => j.gateShadow)) phrases.push('re-ran the gate');
  if (some((j) => (j.exhaustedResolveAttempts ?? 0) > 0)) phrases.push('re-queued the job');
  if (some((j) => (j.failedAutoResetAttempts ?? 0) > 0)) phrases.push('retried the job after it failed');
  if (some((j) => j.needsReviewAutoResolvedSkip)) phrases.push('gave up and skipped the job');
  return phrases.length ? phrases.join(', ') : 'nothing yet';
}

// Where a stopped job's uncommitted work was kept, or null when nothing was saved.
function savedWorkOf(j) {
  return [j.salvagePatch, j.uncommittedSnapshot?.ref].filter(Boolean).join(', ') || null;
}

const MISSION_RESET_NOTE = 'After a reset the maker starts at round 1 and is told where any saved work is.';

// A plain reset of a timed-out job runs into the same time limit again, so
// each case says what has to change first. The limits come from budget.cjs, not
// schedulerConfig.cjs: only budget.cjs applies the SM_JOB_BUDGET_* overrides.
// The run may have had a longer limit than the row's own estimate gives (a
// validator-derived or persona-default estimate), so the limit recorded on the
// row wins. A mission's limit is per round, and a commit of one round does not
// finish it, so the archive advice for a landed commit is not for missions.
function timedOutAnswer(j) {
  if (!j.mission && j.budgetKillPhase === 'finish-review' && j.landedCommit) {
    return `the work landed in commit ${j.landedCommit} and only the review was cut off. Check that commit, then archive ${j.slug} rather than resetting it.`;
  }
  const ceilingMs = budget.JOB_BUDGET_CEILING_MS;
  const ceilingMinutes = ceilingMs / 60000;
  const ownLimitMs = budget.computeJobBudgetMs(j.estimateMinutes);
  const recordedMs = j.budgetWarning?.budgetMs;
  const limitMs = Number.isFinite(recordedMs) && recordedMs > 0 ? recordedMs : ownLimitMs;
  const missionNote = j.mission
    ? ` The time limit is per round, not for the whole mission. ${MISSION_RESET_NOTE}`
    : '';
  if (limitMs >= ceilingMs && j.mission) {
    return `ask for less work per round in the brief of ${j.slug} with scheduler_update_prd, or split the piece into smaller ones. Then reset it. `
      + `The round already had the longest time limit, ${ceilingMinutes} minutes, so a higher estimate does not help. If the work is already done, archive it instead.${missionNote}`;
  }
  if (limitMs >= ceilingMs) {
    return `split the work of ${j.slug} into smaller PRDs. It already had the longest time limit, ${ceilingMinutes} minutes, so a higher estimate does not help. If the work is already done, archive it instead.`;
  }
  const floorMinutes = Math.min(budget.JOB_BUDGET_FLOOR_MS, ceilingMs) / 60000;
  const oneDecimal = (x) => Math.round(x * 10) / 10;
  const limitMinutes = limitMs / 60000;
  const hadLonger = limitMs > ownLimitMs
    ? `This run already had ${oneDecimal(limitMinutes)} minutes, so the new estimate must be above ${oneDecimal(limitMinutes / budget.JOB_BUDGET_FACTOR)}. `
    : '';
  return `raise estimateMinutes for ${j.slug} with scheduler_update_prd first, then reset it. `
    + `The time limit is ${budget.JOB_BUDGET_FACTOR} times the estimate, at least ${floorMinutes} and at most ${ceilingMinutes} minutes. `
    + hadLonger
    + `If the work is already done, archive it instead.${missionNote}`;
}

function missionNoResultAnswer(j) {
  return `change the brief of ${j.slug} with scheduler_update_prd, or remove the cause of the stop, before you reset it. `
    + `A reset with nothing changed is likely to end the same way. ${MISSION_RESET_NOTE}`;
}

// Another run of a job the sandbox stopped is refused at the same step, so
// the step or the PRD has to change before a reset helps.
function sandboxStoppedAnswer(j) {
  return `a plain reset of ${j.slug} hits the same wall. Do the blocked step from this session's chat, `
    + 'or change the PRD with scheduler_update_prd so the job does not need it. '
    + `Then reset ${j.slug}, or archive it if nothing is left to do.`;
}

function answerNeededFor(group, j, n) {
  const cause = group.cause ?? n.cause ?? '';
  if (cause === 'needs_human' || cause.startsWith('needs_human:')) {
    return `${n.reason || 'the executor asked a question'} — reply here; this Epic will update the PRD and reset it.`;
  }
  const paths = Array.isArray(n.blockingPaths) ? n.blockingPaths : [];
  if (cause.startsWith('worktree_integration_failed') && paths.length) {
    return `commit or discard ${paths.join(', ')} in ${group.cwd ?? 'the project'}, then reset ${j.slug}.`;
  }
  if (cause === 'budget_exceeded') return timedOutAnswer(j);
  if (cause === 'mission_no_result') return missionNoResultAnswer(j);
  // Asked of the row, not the group: rows can share a cause for different reasons.
  if (reviewLadder.isRunCutShortBySandbox(j) && j.environmentLimit.kind !== 'sandbox-widen') return sandboxStoppedAnswer(j);
  return `reset ${j.slug} to retry, update its PRD if the spec is wrong, or archive it if the work is already done.`;
}

/**
 * formatReviewNotice(group, { jobs }) → plain-text message body for the
 * authoring Epic's event chain. `group` is one entry from
 * selectDueReviewNotices(). `jobs` is the FULL live job list (every status,
 * every project), holding the same row objects as the group — needed to find
 * every `pending` row this group still holds up;
 * omit it (or pass `[]`) to always get the "nothing is waiting" wording,
 * e.g. from a caller that only has the group itself.
 */
function formatReviewNotice(group, { jobs = [] } = {}) {
  const groupJobs = group.jobs ?? [];
  const slugs = groupJobs.map((j) => j.slug).filter(Boolean);
  const reportPaths = groupJobs.map((j) => j.reviewNotice?.reportPath).filter(Boolean);
  const blocked = pendingBehind(groupJobs.filter(isStoppedRow), jobs);
  const unnamed = blocked.length - MAX_NAMED_BLOCKED;
  const blockedNames = blocked.slice(0, MAX_NAMED_BLOCKED).join(', ') + (unnamed > 0 ? ` and ${unnamed} more` : '');
  const waitingLine = blocked.length
    ? `These PRDs block ${blocked.length} other PRD(s) until they are fixed, reset or archived: ${blockedNames}.`
    : 'The rest of the plan keeps running. Nothing is waiting on you unless you want to act.';
  const lines = [
    `${groupJobs.length} PRD(s) stopped for the same reason: ${humanCauseFor(group.cause)}.`,
    `The scheduler already tried to fix this on its own: ${ladderSummaryFor(groupJobs)}.`,
    waitingLine,
    `PRDs: ${slugs.join(', ')}`,
  ];
  for (const j of groupJobs) {
    const n = j.reviewNotice ?? {};
    lines.push('', n.title ? `${j.slug} — ${n.title}` : `${j.slug}`);
    if (n.goalLine) lines.push(`Goal: ${n.goalLine}`);
    const noRetry = NO_RETRY_TEXT[reviewLadder.failedForGoodReason(j)];
    // A failed row shows its own error, even when its notice recorded something else.
    const reason = (noRetry && clip(oneLine(j.error), 300)) || n.reason;
    if (reason) lines.push(`Why it stopped: ${reason}`);
    if (noRetry) lines.push(`This job failed and will not be retried: ${noRetry}.`);
    const savedWork = savedWorkOf(j);
    if (savedWork) lines.push(`Unfinished work saved at: ${savedWork}`);
    lines.push(`Answer needed: ${answerNeededFor(group, j, n)}`);
  }
  if (reportPaths.length) lines.push(`Reports: ${reportPaths.join(', ')}`);
  return lines.join('\n');
}

/**
 * holdMsFromEnv(env) → milliseconds a needs_review park waits, with no
 * ladder resolution, before it gets a grouped notice on its own (case b in
 * selectDueReviewNotices). SM_REVIEW_NOTICE_HOLD_MINUTES must be a positive
 * number; anything else (unset, zero, negative, NaN) falls back to the
 * DEFAULT_HOLD_MINUTES default.
 */
function holdMsFromEnv(env = process.env) {
  const raw = Number(env.SM_REVIEW_NOTICE_HOLD_MINUTES);
  const minutes = Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_HOLD_MINUTES;
  return minutes * 60000;
}

/**
 * buildPreflightHoldNotice({ slug, failText, preflight, heldSlugs, nextAt })
 * → plain-text body for the ONE informational notice an Epic gets the moment
 * a PRD is held on a failing preflight. It states what is missing (failText,
 * quoted verbatim), the preflight command, which PRDs it holds, when the next
 * re-check runs, and that the hold clears on its own. Pure, no I/O. It never
 * asks a question and never carries SM_NEEDS_INPUT — nothing waits on a reply.
 * (failText is quoted as-is; the builder's own wording has no '?'.)
 */
function buildPreflightHoldNotice({ slug, failText, preflight, heldSlugs, nextAt } = {}) {
  const name = (typeof slug === 'string' && slug.trim()) || 'this PRD';
  const cmd = oneLine(preflight);
  const cmdLabel = cmd ? `\`${cmd}\`` : 'the preflight';
  const missing = typeof failText === 'string' && failText.trim()
    ? `Missing: "${failText}"`
    : `Missing: the preflight exited non-zero with no output.`;
  const held = Array.isArray(heldSlugs) ? heldSlugs.filter((x) => typeof x === 'string' && x) : [];
  const heldList = held.length ? held : [name];
  const when = typeof nextAt === 'string' && nextAt ? nextAt : 'the next scheduler pass';
  return [
    `PRECONDITION HOLD: ${name} is waiting on its preflight.`,
    missing,
    `Preflight: ${cmdLabel}`,
    `Held: ${heldList.join(', ')}`,
    `Next re-check: ${when}.`,
    `The scheduler re-checks on its own and resumes the chain when ${cmdLabel} exits 0. Reset on ${name} re-checks at once.`,
  ].join('\n');
}

/**
 * preflightHoldNoticeKey(slug, since) → dedup key for one preflight hold.
 * Same slug + same hold start = same key, so each hold sends one notice.
 */
function preflightHoldNoticeKey(slug, since) {
  return `preflight-hold\u0000${slug ?? ''}\u0000${since ?? ''}`;
}

module.exports = {
  DEFAULT_HOLD_MINUTES,
  STANDSTILL_HOLD_MINUTES,
  buildReviewNotice,
  selectDueReviewNotices,
  formatReviewNotice,
  holdMsFromEnv,
  buildPreflightHoldNotice,
  preflightHoldNoticeKey,
};
