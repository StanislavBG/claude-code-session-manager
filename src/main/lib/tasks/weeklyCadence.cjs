'use strict';

/**
 * weeklyCadence.cjs — when is a weekly review due, and what does it read?
 *
 * Pure: Task ledger rows in, a decision out. Only an attempt that finished ok
 * moves the window start, so a week whose review failed is still read later.
 *
 * One attempt = every row stamped with the same attempt time in caller.step:
 * `weekly@<ms>` for the final row, `weekly@<ms>:part-2-of-4` for a part.
 * Rows from before the stamp ('weekly', 'over_budget') are attempts of their own.
 */

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
const RETRY_GAP_MS = DAY_MS;
const MAX_QUICK_RETRIES = 3;
const INCOMPLETE = 'incomplete';
const STEP_RE = /^(weekly|over_budget)(?:@(\d+)(?::part-(\d+)-of-(\d+))?)?$/;

/** @param {{ reason: string, attemptMs: number, part?: number|null, parts?: number|null }} o */
function formatStep({ reason, attemptMs, part = null, parts = null }) {
  const head = `${reason}@${attemptMs}`;
  return part == null ? head : `${head}:part-${part}-of-${parts}`;
}

/** Inverse of formatStep; null for whatever the step does not carry. */
function parseStep(step) {
  const m = STEP_RE.exec(typeof step === 'string' ? step : '');
  const num = (/** @type {string|undefined} */ s) => (s === undefined ? null : Number(s));
  if (!m) return { reason: null, attemptMs: null, part: null, parts: null };
  return { reason: m[1], attemptMs: num(m[2]), part: num(m[3]), parts: num(m[4]) };
}

function newestFirst(a, b) {
  return (b.startedMs ?? 0) - (a.startedMs ?? 0);
}

function summarize(attemptMs, entries) {
  const starts = entries.map((e) => e.startedMs).filter((ms) => ms != null);
  const sorted = [...entries].sort(newestFirst);
  const finals = sorted.filter((e) => e.part == null).map((e) => e.row);
  const finalTask = finals.find((r) => r.status === 'ok') || finals[0] || null;

  let state = 'failed';
  if (entries.some((e) => e.row.status === 'running')) state = 'running';
  else if (finalTask && finalTask.status === 'ok') state = 'ok';

  let failedStatus = null;
  if (state === 'failed') {
    const badPart = sorted.find((e) => e.row.status !== 'ok');
    failedStatus = (finalTask || (badPart && badPart.row) || { status: INCOMPLETE }).status;
  }
  return {
    attemptMs,
    startedMs: starts.length ? Math.min(...starts) : attemptMs,
    state,
    finalTask,
    failedStatus,
    rows: entries.map((e) => e.row),
  };
}

/**
 * Attempts, newest first. Rows that never ran, and unstamped rows with an
 * unreadable startedAt (they cannot be placed in time), are left out.
 */
function groupAttempts(rows, { notRunStatuses = [] } = {}) {
  const stamped = new Map();
  const groups = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || notRunStatuses.includes(row.status)) continue;
    const { attemptMs, part } = parseStep(row.caller && row.caller.step);
    const parsed = Date.parse(row.startedAt);
    const startedMs = Number.isFinite(parsed) ? parsed : null;
    const entry = { row, part, startedMs };
    if (attemptMs == null) {
      if (startedMs != null) groups.push({ attemptMs: startedMs, entries: [entry] });
      continue;
    }
    let group = stamped.get(attemptMs);
    if (!group) {
      group = { attemptMs, entries: [] };
      stamped.set(attemptMs, group);
      groups.push(group);
    }
    group.entries.push(entry);
  }
  return groups
    .map((g) => summarize(g.attemptMs, g.entries))
    .sort((a, b) => b.attemptMs - a.attemptMs);
}

/**
 * @returns {{ due: boolean, reason: 'weekly'|'over_budget'|'not_due', sinceMs: number|null, failures: number, nextTryMs: number|null }}
 *   sinceMs = window start (last ok attempt); nextTryMs = retry time, set only
 *   when the newest attempt failed.
 */
function decideWeeklyRun({ rows, nowMs, overBudget = false, notRunStatuses = [] }) {
  const attempts = groupAttempts(rows, { notRunStatuses });
  const okIndex = attempts.findIndex((a) => a.state === 'ok');
  const sinceMs = okIndex === -1 ? null : attempts[okIndex].attemptMs;
  const sinceOk = okIndex === -1 ? attempts : attempts.slice(0, okIndex);
  // Incomplete = the app stopped between parts, not a review that cannot finish.
  const failures = sinceOk.filter((a) => a.state === 'failed' && a.failedStatus !== INCOMPLETE).length;
  const recentOk = sinceMs != null && nowMs - sinceMs < WEEK_MS;

  const newest = attempts[0];
  let nextTryMs = null;
  let due;
  if (newest && newest.state === 'failed') {
    const backOff = newest.failedStatus !== INCOMPLETE && failures >= MAX_QUICK_RETRIES;
    nextTryMs = newest.attemptMs + (backOff ? WEEK_MS : RETRY_GAP_MS);
    due = nowMs >= nextTryMs;
  } else {
    const gapPassed = !newest || nowMs - newest.attemptMs >= DAY_MS;
    due = gapPassed && (!recentOk || overBudget);
  }

  // Within a week of an ok run, only an over-budget run can be what is retried.
  const dueReason = overBudget || recentOk ? 'over_budget' : 'weekly';
  return { due, reason: due ? dueReason : 'not_due', sinceMs, failures, nextTryMs };
}

module.exports = { formatStep, parseStep, groupAttempts, decideWeeklyRun };
