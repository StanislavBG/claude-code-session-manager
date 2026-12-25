'use strict';

/**
 * planReviewHold.cjs — pure rule deciding which plans need an independent plan
 * review, which pending rows are held 'held: plan-review' until it lands, and
 * which holds have timed out. Shaped like computePreflightHolds so the tick can
 * merge `held` into heldSlugs. No fs: the caller passes queue rows and the
 * stored review records (keyed by validate slug, full or bare).
 *
 * Record fields read (all optional): `release` (non-null object, as planReviewStore.recordPlanRelease writes it = released),
 * `reviews[]` (`round`, `at`), `rereviewRequested` (true = a round 2 review is expected and not yet saved).
 * Hold start (holdStartMs), first match wins:
 *   1. a review landed and no reviewer row has a higher round: the latest review's `at`,
 *      or `planReviewClockAt` when that is later and `rereviewRequested` is true (the round 2
 *      row can be dropped before its review is saved);
 *   2. the reviewer's queue row: `pending` = no timeout (blocked = fallback clock),
 *      `running` = its `startedAt`, else `finishedAt`, `startedAt`, fallback clock;
 *   3. the fallback clock on the validator row: `planReviewClockAt` (when the
 *      reviewer was last seen able to run), else `planReviewHeldAt` (first held tick).
 * The validator row's `queuedAt`/`createdAt` never start the clock: they would
 * count the reviewer's own wait in the queue.
 */

const { bareSlug } = require('../lib/prd/depSlugResolve.cjs');
const { isCancelledRow } = require('../lib/scheduler/cancelledRow.cjs');

const DEFAULT_HOLD_MINUTES = 240;
const REVIEWER_AGENT = 'plan-reviewer';

function holdMsFromEnv(env = process.env) {
  const n = Number(env.SM_PLAN_REVIEW_HOLD_MINUTES);
  const minutes = Number.isFinite(n) && n > 0 ? n : DEFAULT_HOLD_MINUTES;
  return minutes * 60 * 1000;
}

function planReviewEnabled(env = process.env) {
  return String(env.SM_PLAN_REVIEW ?? '') !== '0';
}

/**
 * Transitive dependsOn walk from a validator row. Same-cwd only (a row with no
 * cwd is kept), bare-slug matching. Excludes the validator and reviewer rows.
 * @param {any} validateRow
 * @param {any[]} rows
 * @returns {any[]}
 */
function planMembers(validateRow, rows) {
  if (!validateRow || !Array.isArray(rows)) return [];
  const scoped = rows.filter((r) => r && (!validateRow.cwd || r.cwd == null || r.cwd === validateRow.cwd));
  const byBare = new Map();
  for (const r of scoped) {
    const b = bareSlug(r.slug);
    if (!byBare.has(b)) byBare.set(b, []);
    byBare.get(b).push(r);
  }
  const members = [];
  const seen = new Set();
  const visited = new Set();
  const queue = Array.isArray(validateRow.dependsOn) ? [...validateRow.dependsOn] : [];
  while (queue.length) {
    const dep = bareSlug(queue.shift());
    if (visited.has(dep)) continue;
    visited.add(dep);
    for (const row of byBare.get(dep) ?? []) {
      if (row === validateRow || row.slug === validateRow.slug) continue;
      if (row.agentType === REVIEWER_AGENT || row.agentType === 'validator') continue;
      if (!seen.has(row.slug)) {
        seen.add(row.slug);
        members.push(row);
      }
      for (const d of row.dependsOn ?? []) if (!visited.has(bareSlug(d))) queue.push(d);
    }
  }
  return members;
}

/** True when >= 3 members, or any member depends on another member. */
function qualifiesForReview(members) {
  if (!Array.isArray(members)) return false;
  if (members.length >= 3) return true;
  const bares = new Set(members.map((m) => bareSlug(m.slug)));
  return members.some((m) => (m.dependsOn ?? []).some(
    (d) => bares.has(bareSlug(d)) && bareSlug(d) !== bareSlug(m.slug),
  ));
}

function isReleased(record) {
  return !!record && record.release != null && typeof record.release === 'object';
}

function firstMs(...values) {
  for (const value of values) {
    const t = Date.parse(value ?? '');
    if (Number.isFinite(t)) return t;
  }
  return null;
}

/**
 * Every queue row reviewing this validator's plan, highest round first: bare slug
 * `plan-review-<bare validate slug>[-r<n>]`, same cwd, and the same
 * sourcePromptId when both rows carry one.
 * @param {any} validateRow
 * @param {any[]} rows
 * @returns {{ row: any, round: number }[]}
 */
function reviewerRowsFor(validateRow, rows) {
  const base = `plan-review-${bareSlug(validateRow.slug)}`;
  const out = [];
  for (const row of rows || []) {
    if (!row || (row.cwd ?? null) !== (validateRow.cwd ?? null)) continue;
    if (row.sourcePromptId && validateRow.sourcePromptId && row.sourcePromptId !== validateRow.sourcePromptId) continue;
    const bare = bareSlug(row.slug);
    if (!bare.startsWith(base)) continue;
    const m = /^(?:-r(\d+))?$/.exec(bare.slice(base.length));
    if (m) out.push({ row, round: m[1] ? Number(m[1]) : 1 });
  }
  return out.sort((a, b) => b.round - a.round);
}

/** @returns {{ row: any, round: number } | null} the highest-round reviewer row. */
function reviewerRowFor(validateRow, rows) {
  return reviewerRowsFor(validateRow, rows)[0] ?? null;
}

/** The latest review, unless a queued reviewer row has a higher round; else null. */
function landedReview(record, reviewer) {
  const reviews = Array.isArray(record?.reviews) ? record.reviews : [];
  const latest = reviews[reviews.length - 1];
  if (!latest) return null;
  const round = Number.isFinite(latest.round) ? latest.round : reviews.length;
  return reviewer && reviewer.round > round ? null : latest;
}

/**
 * When the hold clock started (see the header), or null = not expired.
 * @param {any} validateRow
 * @param {any} record
 * @param {{ row: any, round: number } | null} reviewer
 * @param {{ blocked?: boolean }} [opts] blocked: the pending reviewer cannot start
 * @returns {number | null}
 */
function holdStartMs(validateRow, record, reviewer, { blocked = false } = {}) {
  const reviewMs = firstMs(landedReview(record, reviewer)?.at);
  if (reviewMs != null) {
    if (record.rereviewRequested !== true) return reviewMs;
    return Math.max(reviewMs, firstMs(validateRow.planReviewClockAt) ?? reviewMs);
  }
  const row = reviewer?.row;
  if (row?.status === 'pending' && !blocked) return null;
  if (row?.status === 'running') return firstMs(row.startedAt);
  const fallback = [validateRow.planReviewClockAt, validateRow.planReviewHeldAt];
  if (row && row.status !== 'pending') return firstMs(row.finishedAt, row.startedAt, ...fallback);
  return firstMs(...fallback);
}

const CLOCK_REWRITE_MS = 5 * 60 * 1000;

/**
 * The `planReviewClockAt` to write on the validator row this tick, or null for
 * no write: the reviewer's startedAt while it runs, now while it is pending and
 * able to start (rewritten only when the stored value is older than 5 minutes).
 * @returns {string | null}
 */
function planReviewClockUpdate(validateRow, reviewer, { now, blocked = false }) {
  const row = reviewer?.row;
  const stored = validateRow.planReviewClockAt;
  if (row?.status === 'running') {
    return firstMs(row.startedAt) != null && row.startedAt !== stored ? row.startedAt : null;
  }
  if (row?.status !== 'pending' || blocked) return null;
  const storedMs = firstMs(stored);
  return storedMs == null || now - storedMs > CLOCK_REWRITE_MS ? new Date(now).toISOString() : null;
}

/**
 * @param {any[]} rows
 * @param {Record<string, any>} reviewsByValidateSlug keyed by validate slug, full (wins) or bare
 * @param {{ now?: number, holdMs?: number, blockedSlugs?: { has(slug: string): boolean } }} [opts]
 *   blockedSlugs: Set or Map of slugs that cannot start now (launch / interrupt holds)
 * @returns {{ held: Map<string, string>, needsReview: string[], expired: string[] }}
 */
function computePlanReviewHolds(rows, reviewsByValidateSlug, opts = {}) {
  const now = opts.now ?? Date.now();
  const holdMs = opts.holdMs ?? holdMsFromEnv();
  const held = new Map();
  const needsReview = [];
  const expired = [];
  const reviews = reviewsByValidateSlug || {};
  const recordOf = (v) => reviews[v.slug] ?? reviews[bareSlug(v.slug)];
  // A later plan that depends on a released plan must not hold that plan's PRDs again.
  const releasedMembers = new Set();
  for (const v of rows || []) {
    if (v?.agentType !== 'validator' || !isReleased(recordOf(v))) continue;
    for (const m of planMembers(v, rows)) releasedMembers.add(m);
  }
  for (const v of rows || []) {
    if (!v || v.status !== 'pending' || v.agentType !== 'validator' || v.planReview !== 'required') continue;
    const members = planMembers(v, rows);
    if (!qualifiesForReview(members)) continue;
    const record = recordOf(v);
    if (isReleased(record)) continue;
    const hasReview = Array.isArray(record?.reviews) && record.reviews.length > 0;
    if (!hasReview) needsReview.push(v.slug);
    const reviewer = reviewerRowFor(v, rows);
    const blocked = !!reviewer && !!opts.blockedSlugs?.has(reviewer.row.slug);
    const start = holdStartMs(v, record, reviewer, { blocked });
    if (start != null && now - start > holdMs) expired.push(v.slug);
    const reason = `held: plan-review — waiting on independent review of plan ${bareSlug(v.slug)}`;
    for (const m of members) {
      if (m.status === 'pending' && !releasedMembers.has(m)) held.set(m.slug, reason);
    }
  }
  return { held, needsReview, expired };
}

/** The queue row with exactly this slug in this project (a row with no cwd matches), or null. */
function liveRowFor(slug, rows, cwd) {
  return (rows || []).find((r) => r && r.slug === slug && (!r.cwd || !cwd || r.cwd === cwd)) ?? null;
}

/** A PRD landed when it ran and completed: a manual archive marks the row `completed` with no runId. */
function isLandedRow(row) {
  return !!row && row.status === 'completed' && !!row.runId;
}

const CLOSED_STATUSES = new Set(['completed', 'skipped']);

/**
 * The plan members a review must still cover: every member that is not closed.
 * `nothingPending` = none of them can still start (all closed or running).
 * @param {any[]} members
 * @returns {{ expected: string[], running: string[], nothingPending: boolean }}
 */
function openMembers(members) {
  const open = (members || []).filter((m) => !CLOSED_STATUSES.has(m.status) && !isCancelledRow(m));
  const running = open.filter((m) => m.status === 'running').map((m) => m.slug);
  return { expected: open.map((m) => m.slug), running, nothingPending: running.length === open.length };
}

/**
 * Split the review entries that are no longer open plan members: `landed` (ran
 * and completed) or `removed`. A live row decides; `landedSlugs` answers for
 * slugs with no row.
 * @param {any[]} droppedPrds
 * @param {{ rows: any[], cwd?: string, landedSlugs: { has(slug: string): boolean } }} opts
 * @returns {{ landed: any[], removed: any[] }}
 */
function splitDroppedPrds(droppedPrds, { rows, cwd, landedSlugs }) {
  const landed = [];
  const removed = [];
  for (const p of droppedPrds) {
    const row = liveRowFor(p.prd, rows, cwd);
    const didLand = row ? isLandedRow(row) : landedSlugs.has(p.prd);
    (didLand ? landed : removed).push(p);
  }
  return { landed, removed };
}

const MODEL_FAMILIES = ['opus', 'sonnet', 'haiku', 'fable'];
function familyOf(model) {
  const m = String(model ?? '').toLowerCase();
  return MODEL_FAMILIES.find((f) => m.includes(f)) || null;
}

/**
 * The reviewer must not share the planner's model family: personaModel is kept
 * unless it matches plannerModel's family, then 'opus' (persona sonnet) else 'sonnet'.
 */
function reviewerModelFor(personaModel, plannerModel) {
  const persona = String(personaModel ?? '').trim();
  const pf = familyOf(persona);
  const lf = familyOf(plannerModel);
  if (persona && !(pf && lf && pf === lf)) return persona;
  return pf === 'sonnet' ? 'opus' : 'sonnet';
}

module.exports = {
  reviewerModelFor,
  planMembers, qualifiesForReview, computePlanReviewHolds, holdMsFromEnv, planReviewEnabled,
  reviewerRowsFor, reviewerRowFor, landedReview, planReviewClockUpdate,
  liveRowFor, isLandedRow, openMembers, splitDroppedPrds,
};
