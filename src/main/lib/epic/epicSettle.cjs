'use strict';

/**
 * epicSettle.cjs — pure settle evaluator for one Epic.
 *
 * Given the Epic's event chain and the scheduler queue rows, says whether the
 * Epic has settled (no running PRD, and no pending PRD other than ones held
 * on a preflight precondition or waiting only on such held rows or on another
 * Epic's unfinished rows) and which finished PRDs no
 * validator has checked yet. No fs; only the pure lib/scheduler/cancelledRow
 * predicate, never the scheduler itself.
 */

const { createHash } = require('node:crypto');
const { bareSlug } = require('../prd/depSlugResolve.cjs');
const { isCancelledRow } = require('../scheduler/cancelledRow.cjs');

const DEFAULT_SETTLE_HORIZON_MS = 24 * 60 * 60 * 1000;

const ts = (at) => {
  const t = typeof at === 'string' ? Date.parse(at) : NaN;
  return Number.isFinite(t) ? t : NaN;
};

const REPORT_HANDLER_SLUG_RE = /^report-(?:settled|reviewed|reply)-/;

/** A report-handler job, from its check-in event or its queue row. */
const isReportHandler = (agentType, bare) =>
  agentType === 'report-handler' || (agentType == null && REPORT_HANDLER_SLUG_RE.test(bare));

// Validator, plan-reviewer and report-handler check-ins are reviews, not deliverables: no sweep judges them.
const isReviewerCheckin = (e, bare) =>
  e.agentType === 'validator' ||
  e.agentType === 'plan-reviewer' ||
  isReportHandler(e.agentType, bare) ||
  (e.agentType == null && (bare.startsWith('validate-') || bare.startsWith('plan-review-')));

/** When a row entered its current status (ms), or NaN when no time is readable. */
const enteredStatusAt = (row) => {
  const hist = Array.isArray(row.statusHistory) ? row.statusHistory : [];
  const entry = hist.findLast((h) => h && h.to === row.status);
  return [entry && entry.at, row.cancelledAt, row.finishedAt].map(ts).find(Number.isFinite) ?? NaN;
};

/**
 * @param {{ epicId: string, cwd?: string|null, events?: any[], jobs?: any[], now?: number, horizonMs?: number }} args
 */
function evaluateEpicSettle({ epicId, cwd, events, jobs, now, horizonMs } = {}) {
  const evs = Array.isArray(events) ? events.filter((e) => e && typeof e === 'object') : [];
  const rows = Array.isArray(jobs) ? jobs : [];
  const nowMs = Number.isFinite(now) ? now : Date.now();
  const horizon = Number.isFinite(horizonMs) ? horizonMs : DEFAULT_SETTLE_HORIZON_MS;

  const ownRows = rows.filter(
    (r) => r && (r.epicId === epicId || r.sourcePromptId === epicId) && (r.cwd == null || cwd == null || r.cwd === cwd),
  );
  // Report-handler rows never count here: reportHandlerApply.cjs owns their fallback to the Epic chat.
  const epicRows = ownRows.filter((r) => !isReportHandler(r.agentType, bareSlug(r.slug)));
  // A pending row is held when its preflight parked it, or when every one of its
  // unfinished dependencies is itself held. Held rows run on their own later, so
  // they do not hold back the settle digest; the digest names them instead.
  // A dependency on another Epic's unfinished row (same project) also counts as
  // held: that work runs on another session's schedule, not this Epic's.
  const byBare = new Map();
  const epicRowSet = new Set(epicRows);
  const ownRowSet = new Set(ownRows);
  for (const r of rows) {
    if (!r || r.slug == null || ownRowSet.has(r)) continue;
    if (r.cwd != null && cwd != null && r.cwd !== cwd) continue;
    byBare.set(bareSlug(String(r.slug)), r);
  }
  for (const r of epicRows) if (r && r.slug != null) byBare.set(bareSlug(String(r.slug)), r);
  const isFinished = (r) => r.status === 'completed' || r.status === 'skipped';
  const heldMemo = new Map(); // row -> reason string | null
  /** @returns {string|null} the held reason, or null when the row is not held */
  const heldReasonOf = (row, seen) => {
    if (!row || row.status !== 'pending') return null;
    if (heldMemo.has(row)) return heldMemo.get(row);
    if (row.preflightHold || (typeof row.heldReason === 'string' && row.heldReason.startsWith('held: plan-review'))) {
      const reason = typeof row.heldReason === 'string' && row.heldReason ? row.heldReason : 'waiting on precondition';
      heldMemo.set(row, reason);
      return reason;
    }
    if (seen.has(row)) return null;
    seen.add(row);
    const deps = Array.isArray(row.dependsOn) ? row.dependsOn : [];
    let firstHeld = null;
    let result = null;
    let anyUnfinished = false;
    let allHeld = true;
    for (const d of deps) {
      const dep = byBare.get(bareSlug(String(d)));
      if (!dep || isFinished(dep)) continue;
      anyUnfinished = true;
      if (!epicRowSet.has(dep)) {
        if (firstHeld == null) firstHeld = `${dep.slug} (another session)`;
        continue;
      }
      if (heldReasonOf(dep, seen) == null) { allHeld = false; break; }
      if (firstHeld == null) firstHeld = String(dep.slug);
    }
    if (anyUnfinished && allHeld) result = `waiting on ${firstHeld}`;
    seen.delete(row);
    heldMemo.set(row, result);
    return result;
  };
  const held = epicRows
    .filter((r) => r.status === 'pending')
    .map((r) => ({ slug: String(r.slug), reason: heldReasonOf(r, new Set()) }))
    .filter((h) => h.reason != null)
    .sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  const heldSet = new Set(held.map((h) => h.slug));
  const settled = !epicRows.some(
    (r) => r.status === 'running' || (r.status === 'pending' && !heldSet.has(String(r.slug))),
  );
  // Rows whose preflight nothing has run yet: dispatch checks a row only once it
  // gets a job slot, so until then the row looks runnable, not held.
  const untried = epicRows
    .filter((r) => r.status === 'pending' && !r.preflightHold
      && typeof r.preflight === 'string' && r.preflight.trim()
      && (Array.isArray(r.dependsOn) ? r.dependsOn : []).every((d) => {
        const dep = byBare.get(bareSlug(String(d)));
        return !dep || isFinished(dep);
      }))
    .map((r) => String(r.slug))
    .sort();
  // Rows stopped at their last wait date carry cancelledAt too, but no one cancelled them.
  const stoppedRows = epicRows.filter(isCancelledRow);
  const cancelled = stoppedRows
    .filter((r) => !r.waitExpiredAt)
    .map((r) => String(r.slug))
    .sort();
  const waitExpired = stoppedRows
    .filter((r) => r.waitExpiredAt)
    .map((r) => ({ slug: String(r.slug), reason: typeof r.error === 'string' ? r.error : '' }))
    .sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  const cancelledSet = new Set([...cancelled, ...waitExpired.map((w) => w.slug)].flatMap((s) => [s, bareSlug(s)]));
  const parked = epicRows
    .filter((r) => r.status === 'needs_review' && !isCancelledRow(r))
    .map((r) => String(r.slug))
    .sort();

  let newestDigestAt = -Infinity;
  for (const e of evs) {
    if (e.outcome === 'digest') {
      const t = ts(e.at);
      if (t > newestDigestAt) newestDigestAt = t;
    }
  }
  const windowStart = Math.max(nowMs - horizon, newestDigestAt);

  const checkins = new Map(); // bare -> { event, t }
  const verdicts = new Map();
  for (const e of evs) {
    if (e.kind !== 'response' || typeof e.prdSlug !== 'string') continue;
    const t = ts(e.at);
    if (!(t > windowStart)) continue;
    const bare = bareSlug(e.prdSlug);
    let target = null;
    if (e.validation === 'unvalidated' && (e.outcome === 'completed' || e.outcome === 'failed')) {
      if (isReviewerCheckin(e, bare)) continue;
      target = checkins;
    } else if (e.validation === 'verified' || e.validation === 'refuted') {
      target = verdicts;
    }
    if (!target) continue;
    const prev = target.get(bare);
    if (!prev || t >= prev.t) target.set(bare, { event: e, t });
  }

  const verified = [];
  const refuted = [];
  for (const [bare, { event }] of verdicts) {
    if (event.validation === 'verified') verified.push(bare);
    else {
      const text = typeof event.text === 'string' ? event.text : '';
      const i = text.indexOf(' — ');
      refuted.push({ slug: bare, reason: i >= 0 ? text.slice(i + 3).trim() : '' });
    }
  }
  verified.sort();
  refuted.sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));

  const uncovered = [];
  const failed = [];
  for (const [bare, { event, t }] of checkins) {
    if (event.outcome === 'failed') {
      if (!cancelledSet.has(event.prdSlug) && !cancelledSet.has(bare)) failed.push(event.prdSlug);
      continue;
    }
    const v = verdicts.get(bare);
    if (v && v.t >= t) continue;
    uncovered.push({ slug: event.prdSlug, bareSlug: bare });
  }
  uncovered.sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  failed.sort();

  // waitExpired is left out when empty, so keys stored by older versions still match.
  const digestKey = createHash('sha1')
    .update(JSON.stringify({
      verified, refuted, failed, parked, cancelled, uncovered: uncovered.map((u) => u.slug), held: held.map((h) => h.slug),
      ...(waitExpired.length ? { waitExpired: waitExpired.map((w) => w.slug) } : {}),
    }))
    .digest('hex')
    .slice(0, 16);
  // Parked and cancelled rows stay in the queue after a digest named them, so only
  // one stopped since the newest digest is news. No readable time counts as new.
  const newlyStopped = epicRows.some(
    (r) => (r.status === 'needs_review' || isCancelledRow(r)) && !(enteredStatusAt(r) <= newestDigestAt),
  );
  const hasContent = newlyStopped || [uncovered, verified, refuted, failed].some((l) => l.length > 0);

  return { settled, held, untried, uncovered, verified, refuted, failed, parked, cancelled, waitExpired, digestKey, hasContent };
}

module.exports = { evaluateEpicSettle, isReviewerCheckin, DEFAULT_SETTLE_HORIZON_MS };
