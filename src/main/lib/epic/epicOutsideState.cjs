'use strict';

/**
 * epicOutsideState.cjs — pure "what state is this Epic in?" for outside apps.
 *
 * An Epic's own `status` stays `active` until a human closes it, so it cannot
 * say when the work is verified. This turns the session row, the Epic's event
 * chain and the scheduler queue rows into one state with a reason. Finished
 * PRDs whose queue rows are gone are still known from their check-ins.
 *
 * Unlike epicSettle (windowed) this reads the whole event chain and keys
 * verdicts by bare slug with the newest winning. A refuted PRD stops blocking
 * once a validator later verifies the same PRD, or once later PRDs repaired it
 * (epicRepairs.cjs); a repaired one stays in `refuted`, with `repairedBy`. A
 * stopped PRD (failed / needs_review) whose queue row is gone clears the same
 * two ways and then counts as completed; one that still has its row blocks.
 * Unlike the renderer's epicDisplayStatus it is not a display rule. No fs, no
 * clock, no mutation.
 */

const { bareSlug } = require('../prd/depSlugResolve.cjs');
const { isCancelledRow } = require('../scheduler/cancelledRow.cjs');
const { phaseOfJob, phaseOfEpic } = require('../phaseProjection.cjs');
const { makeRepairResolver } = require('./epicRepairs.cjs');
const { isReviewerCheckin } = require('./epicSettle.cjs');

const EPIC_OUTSIDE_STATES = Object.freeze([
  'closed',
  'awaiting_approval',
  'needs_input',
  'blocked',
  'working',
  'in_review',
  'verified',
  'open',
]);

const REASON_MAX = 300;

const ts = (at) => {
  const t = typeof at === 'string' ? Date.parse(at) : NaN;
  return Number.isFinite(t) ? t : NaN;
};

const cut = (s) => (typeof s === 'string' ? s.slice(0, REASON_MAX) : '');

const isObj = (v) => v != null && typeof v === 'object';

const isValidatorSlug = (bare) => bare.startsWith('validate-');

const bySlug = (a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0);

// Is `t` (with its array index) newer than `prev`? A dated entry beats an
// undated one; among equals the later array entry wins.
const isNewer = (t, prev) => !prev || (Number.isNaN(t) ? Number.isNaN(prev.t) : Number.isNaN(prev.t) || t >= prev.t);

const isCheckin = (e) => e.kind === 'response' && typeof e.prdSlug === 'string' && e.prdSlug && e.validation === 'unvalidated';

/**
 * The PRDs an Epic is known to have: the union, by bare slug, of its live
 * queue rows and the job check-ins on its chain. The scheduler drops a row
 * soon after its job finishes; the check-in stays on the chain forever.
 *
 * @param {any} session
 * @param {any[]} events  already filtered to objects
 * @param {any[]} allRows already filtered to objects
 * @returns {Map<string, { bare: string, slug: string, row: any, checkin: null | { event: any, t: number }, completedCheckin: null | { event: any, t: number }, status: string, reviewer: boolean, validator: boolean }>}
 */
function buildKnownPrds(session, events, allRows) {
  const sessionId = isObj(session) && typeof session.id === 'string' && session.id ? session.id : null;
  const rows = sessionId
    ? allRows.filter((r) => r.epicId === sessionId || r.sourcePromptId === sessionId)
    : [];
  /** @type {Map<string, any>} */
  const known = new Map();
  const entry = (bare) => {
    let k = known.get(bare);
    if (!k) {
      k = { bare, slug: '', row: null, checkin: null, completedCheckin: null, status: '', reviewer: false, validator: false };
      known.set(bare, k);
    }
    return k;
  };
  for (const r of rows) {
    if (typeof r.slug !== 'string' || !r.slug) continue;
    const k = entry(bareSlug(r.slug));
    k.row = r; // a later row for the same PRD wins
  }
  for (const e of events) {
    if (!isCheckin(e)) continue;
    const k = entry(bareSlug(e.prdSlug));
    const t = ts(e.at);
    if (isNewer(t, k.checkin)) k.checkin = { event: e, t };
    if (e.outcome === 'completed' && isNewer(t, k.completedCheckin)) k.completedCheckin = { event: e, t };
  }
  for (const k of known.values()) {
    k.slug = k.row ? k.row.slug : k.checkin.event.prdSlug;
    k.status = k.row
      ? (typeof k.row.status === 'string' ? k.row.status : '')
      : (typeof k.checkin.event.outcome === 'string' ? k.checkin.event.outcome : '');
    const src = k.row || k.checkin.event;
    k.validator = src.agentType === 'validator' || ((k.row || src.agentType == null) && isValidatorSlug(k.bare));
    // Validators, plan reviewers and report handlers: no validator ever judges them.
    k.reviewer = k.validator || isReviewerCheckin(src, k.bare);
  }
  return known;
}

/**
 * Full slugs (as written in the row or the check-in) of the Epic's known
 * PRDs, sorted, no repeats.
 * @param {{ session?: any, events?: any[], jobs?: any[] }} [args]
 * @returns {string[]}
 */
function knownPrdSlugs(args) {
  const a = isObj(args) ? args : {};
  const events = Array.isArray(a.events) ? a.events.filter(isObj) : [];
  const allRows = Array.isArray(a.jobs) ? a.jobs.filter(isObj) : [];
  const known = buildKnownPrds(isObj(a.session) ? a.session : {}, events, allRows);
  return [...new Set([...known.values()].map((k) => k.slug))].sort();
}

function refutedReason(text) {
  const s = typeof text === 'string' ? text : '';
  const i = s.indexOf(' — ');
  return i >= 0 ? s.slice(i + 3).trim() : '';
}

function reviewReason(row) {
  const n = isObj(row.reviewNotice) ? row.reviewNotice : null;
  if (!n) return '';
  if (typeof n.reason === 'string' && n.reason) return n.reason;
  return typeof n.summary === 'string' ? n.summary : '';
}

// A stopped PRD known only from its check-in: no queue row can move it on.
const isRowlessStop = (k) => !k.row && (k.status === 'failed' || k.status === 'needs_review');

// A stopped plan review or report job whose row is gone: nothing can ever repair or verify it.
const isDeadReviewJob = (k) => isRowlessStop(k) && k.reviewer && !k.validator;

// Without a row, a PRD that never finished (a precondition-hold notice) can never run.
const ROWLESS_KNOWN_STATUSES = new Set(['completed', 'failed', 'needs_review', 'skipped', 'quarantined']);
const phaseOfKnown = (k) => {
  if (k.row) return phaseOfJob(k.row);
  if (isDeadReviewJob(k) || !ROWLESS_KNOWN_STATUSES.has(k.status)) return 'terminated';
  return phaseOfJob({ status: k.status });
};

/**
 * The epicRepairs resolver over this Epic's known PRDs.
 * @param {any[]} known
 * @param {Map<string, { event: any, t: number }>} verdicts newest per bare slug
 * @param {any} links
 * @param {any} refutedBy
 */
function repairResolverFor(known, verdicts, links, refutedBy) {
  const verdictInputs = new Map();
  for (const [bare, { event, t }] of verdicts) {
    const named = [event.validator, isObj(refutedBy) && Object.hasOwn(refutedBy, bare) ? refutedBy[bare] : null]
      .find((v) => typeof v === 'string' && v);
    verdictInputs.set(bare, { verdict: event.validation, t, validator: named ? bareSlug(named) : null });
  }
  const finishedAt = new Map();
  const live = new Set();
  const stopped = new Map();
  for (const k of known) {
    const finishes = [];
    if (k.completedCheckin) finishes.push(k.completedCheckin.t);
    if (k.row && k.status === 'completed') finishes.push(ts(k.row.finishedAt));
    // Stop time = the newest check-in, even a late review notice sent after the real stop (accepted).
    if (isRowlessStop(k)) {
      finishes.push(k.checkin.t);
      stopped.set(k.bare, k.checkin.t);
    }
    const newest = Math.max(...finishes.filter(Number.isFinite));
    if (Number.isFinite(newest)) finishedAt.set(k.bare, newest);
    // A row stopped at failed / needs_review has not passed, so it counts as live.
    if (k.row && !isCancelledRow(k.row) && k.status !== 'completed' && k.status !== 'skipped') live.add(k.bare);
  }
  return makeRepairResolver({ verdicts: verdictInputs, finishedAt, live, stopped, links });
}

/**
 * `links` = readEpicPrdLinks output: which PRD repairs or waits on which.
 * `refutedBy` = bare slug -> validator slug, used when a verdict event does not
 * name its validator.
 *
 * @param {{ session?: any, events?: any[], jobs?: any[], needsInput?: boolean, chatBusy?: boolean, links?: { slug: string, fixes: string[], dependsOn: string[] }[], refutedBy?: Record<string, string> }} [args]
 * @returns {{
 *   state: string,
 *   phase: string,
 *   blocked: null | { kind: 'refuted'|'failed'|'needs_review'|'quarantined', prds: { slug: string, reason: string }[] },
 *   prds: { total: number, pending: number, running: number, completed: number, failed: number, needsReview: number, quarantined: number, skipped: number, cancelled: number },
 *   verified: string[],
 *   refuted: { slug: string, reason: string, repairedBy?: string[] }[],
 *   unvalidated: string[],
 * }}
 */
function computeEpicOutsideState(args) {
  const a = isObj(args) ? args : {};
  const session = isObj(a.session) ? a.session : {};
  const events = Array.isArray(a.events) ? a.events.filter(isObj) : [];
  const allRows = Array.isArray(a.jobs) ? a.jobs.filter(isObj) : [];
  const needsInput = a.needsInput === true;
  const chatBusy = a.chatBusy === true;

  const known = [...buildKnownPrds(session, events, allRows).values()];

  // Newest verdict per bare slug over the whole chain (later array entry wins a tie).
  const verdicts = new Map(); // bare -> { event, t }
  for (const e of events) {
    if (e.kind !== 'response' || typeof e.prdSlug !== 'string') continue;
    if (e.validation !== 'verified' && e.validation !== 'refuted') continue;
    const bare = bareSlug(e.prdSlug);
    const t = ts(e.at);
    if (isNewer(t, verdicts.get(bare))) verdicts.set(bare, { event: e, t });
  }

  const repairs = repairResolverFor(known, verdicts, a.links, a.refutedBy);
  const cleared = new Set(); // bare slugs of row-less stops that no longer count as stopped
  for (const k of known) {
    if (!isRowlessStop(k)) continue;
    const v = verdicts.get(k.bare);
    const verifiedSince = v?.event.validation === 'verified' && v.t > k.checkin.t;
    if (verifiedSince || repairs.repairedBy(k.bare, k.checkin.t).length > 0) cleared.add(k.bare);
  }
  for (const k of known) if (cleared.has(k.bare)) k.status = 'completed';

  const prds = { total: 0, pending: 0, running: 0, completed: 0, failed: 0, needsReview: 0, quarantined: 0, skipped: 0, cancelled: 0 };
  for (const k of known) {
    prds.total++;
    // A cancelled row (failed/needs_review by a cancel) is its own count, never failed or needsReview.
    if (k.row && isCancelledRow(k.row)) { prds.cancelled++; continue; }
    switch (k.status) {
      case 'pending': prds.pending++; break;
      case 'running':
      case 'investigating': prds.running++; break;
      case 'completed': prds.completed++; break;
      case 'failed': prds.failed++; break;
      case 'needs_review': prds.needsReview++; break;
      case 'quarantined': prds.quarantined++; break;
      case 'skipped': prds.skipped++; break;
      default: break;
    }
  }

  const verified = [];
  const refuted = [];
  for (const [bare, { event, t }] of verdicts) {
    if (event.validation === 'verified') { verified.push(bare); continue; }
    const item = { slug: bare, reason: cut(typeof event.reason === 'string' ? event.reason : refutedReason(event.text)) };
    const repairedBy = repairs.repairedBy(bare, t);
    refuted.push(repairedBy.length > 0 ? { ...item, repairedBy } : item);
  }
  verified.sort();
  refuted.sort(bySlug);
  const unrepaired = refuted.filter((p) => !p.repairedBy);

  // A completed work PRD is unvalidated unless a verdict lands at or after its
  // newest completed check-in (or after the row's finishedAt when it has none).
  const unvalidatedSet = new Set();
  let completedWork = 0;
  for (const k of known) {
    if (k.status !== 'completed' || k.reviewer) continue;
    completedWork++;
    if (cleared.has(k.bare)) continue; // its own later verdict or its repair's stands for it
    const v = verdicts.get(k.bare);
    if (!v) { unvalidatedSet.add(k.bare); continue; }
    const finished = k.completedCheckin ? k.completedCheckin.t : ts(k.row ? k.row.finishedAt : undefined);
    if (Number.isFinite(finished) && (!Number.isFinite(v.t) || v.t < finished)) unvalidatedSet.add(k.bare);
  }
  const unvalidated = [...unvalidatedSet].sort();

  const checkinText = (k) => (k.checkin && typeof k.checkin.event.text === 'string' ? k.checkin.event.text : '');
  const errorOf = (k) => (k.row ? (typeof k.row.error === 'string' ? k.row.error : '') : checkinText(k));
  const reviewOf = (k) => (k.row ? reviewReason(k.row) : checkinText(k));
  const knownPrds = (status, reasonOf, skipCancelled = true) => known
    .filter((k) => k.status === status && !isDeadReviewJob(k) && !(skipCancelled && k.row && isCancelledRow(k.row)))
    .map((k) => ({ slug: k.bare, reason: cut(reasonOf(k)) }))
    .sort(bySlug);

  // phaseProjection.cjs: one outside phase across Epics, jobs and Tasks. A
  // row-less PRD (known only from its check-in) is projected from its outcome.
  const phase = phaseOfEpic({
    status: session.status,
    needsInput,
    chatBusy,
    refuted: unrepaired.length,
    jobPhases: known.map(phaseOfKnown),
  });

  const result = (state, blocked = null) => ({ state, phase, blocked, prds, verified, refuted, unvalidated });

  if (session.status === 'completed') return result('closed');
  if (session.status === 'proposed') return result('awaiting_approval');
  if (needsInput && !chatBusy) return result('needs_input');

  if (unrepaired.length > 0) return result('blocked', { kind: 'refuted', prds: unrepaired.map((p) => ({ ...p })) });
  const failed = knownPrds('failed', errorOf);
  if (failed.length > 0) return result('blocked', { kind: 'failed', prds: failed });
  const parked = knownPrds('needs_review', reviewOf);
  if (parked.length > 0) return result('blocked', { kind: 'needs_review', prds: parked });
  const quarantined = knownPrds('quarantined', (k) => reviewOf(k) || errorOf(k), false);
  if (quarantined.length > 0) return result('blocked', { kind: 'quarantined', prds: quarantined });

  if (chatBusy || known.some((k) => k.status === 'pending' || k.status === 'running' || k.status === 'investigating')) {
    return result('working');
  }
  if (completedWork > 0 && unvalidated.length === 0) return result('verified');
  if (unvalidated.length > 0) return result('in_review');
  return result('open');
}

module.exports = { computeEpicOutsideState, knownPrdSlugs, refutedReason, EPIC_OUTSIDE_STATES };
