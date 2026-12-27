'use strict';

/**
 * outsideWaits.cjs — pure rule for which pending rows wait only on an outside
 * event: their own preflight is red (`preflightHold`), or every unmet
 * dependency is itself such a row.
 *
 * Why not epicSettle.cjs's `held`: that list answers "may the digest go out?",
 * so it also counts plan-review holds and any row waiting on another session's
 * unfinished row. Neither is an outside event: a review is about to land and
 * the other session's job is ordinary work. Here a dependency on another
 * session's row counts only when that row is an outside wait too.
 *
 * Dependencies resolve within one project, by the scheduler's own rule
 * (makeDepResolver, isSatisfiedDepRow). failOpen: a dependency with no row
 * finished and was pruned, so it is met. A dependency that will never finish by
 * itself (cancelled, skipped by hand) is unmet and not an outside wait.
 *
 * No fs, no clock, never the scheduler itself.
 */

const { isSatisfiedDepRow, makeDepResolver } = require('../prd/depSlugResolve.cjs');
const { isCancelledRow } = require('../scheduler/cancelledRow.cjs');

const PLAN_REVIEW_HELD_PREFIX = 'held: plan-review';

const sessionOf = (row) => row.epicId || row.sourcePromptId || null;
/** Rows with no cwd share one group; real rows always have one. */
const cwdKey = (row) => row.cwd || '';

const isPlanReviewHeld = (row) =>
  typeof row.heldReason === 'string' && row.heldReason.startsWith(PLAN_REVIEW_HELD_PREFIX);

/** Queue rows of one session (null = all) in one project (null = all). */
function rowsOf(jobs, epicId, cwd) {
  return (Array.isArray(jobs) ? jobs : []).filter(
    (r) => r && (epicId == null || sessionOf(r) === epicId) && (cwd == null || r.cwd == null || r.cwd === cwd),
  );
}

/** Build rootOf(row): the preflight-held row it waits on, or null when it is not an outside wait. */
function makeRootFinder(jobs) {
  const byCwd = new Map();
  for (const r of jobs) {
    if (!r) continue;
    const key = cwdKey(r);
    if (!byCwd.has(key)) byCwd.set(key, []);
    byCwd.get(key).push(r);
  }
  const resolvers = new Map();
  const resolverFor = (row) => {
    const key = cwdKey(row);
    if (!resolvers.has(key)) resolvers.set(key, makeDepResolver(byCwd.get(key) ?? [], new Set(), { failOpen: true }));
    return resolvers.get(key);
  };

  const memo = new Map(); // row -> root row | null
  const rootOf = (row) => {
    if (memo.has(row)) return memo.get(row);
    // Stays null while the row is being worked out, so a cycle ends as "not a
    // wait". That is final, not provisional: one such dependency rules a row out.
    memo.set(row, null);
    if (row.status !== 'pending' || isPlanReviewHeld(row)) return null;
    let root = null;
    if (row.preflightHold && typeof row.preflightHold === 'object') {
      root = row;
    } else {
      const deps = Array.isArray(row.dependsOn) ? row.dependsOn : [];
      const unmet = deps.flatMap((d) => resolverFor(row).rowsForDep(d, row)).filter((r) => !isSatisfiedDepRow(r));
      for (const dep of unmet) {
        const depRoot = rootOf(dep);
        if (!depRoot) return null;
        root = root ?? depRoot;
      }
    }
    memo.set(row, root);
    return root;
  };
  return rootOf;
}

/**
 * The outside waits of one session, sorted by slug. `epicId` null = every
 * session; `cwd` null = every project.
 * @param {{ jobs?: any[], epicId?: string|null, cwd?: string|null }} args
 * @returns {{ slug: string, epicId: string|null, cwd: string|null, rootSlug: string, row: any, rootRow: any }[]}
 */
function selectOutsideWaits({ jobs, epicId = null, cwd = null } = {}) {
  const rootOf = makeRootFinder(Array.isArray(jobs) ? jobs : []);
  return rowsOf(jobs, epicId, cwd)
    .map((row) => ({ row, rootRow: rootOf(row) }))
    .filter((w) => w.rootRow)
    .map(({ row, rootRow }) => ({
      slug: String(row.slug),
      epicId: sessionOf(row),
      cwd: row.cwd ?? null,
      rootSlug: String(rootRow.slug),
      row,
      rootRow,
    }))
    .sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
}

/** Is this one row (or a copy of it: matched by project and slug) an outside wait in `jobs`? */
function isOutsideWaitRow(row, jobs) {
  if (!row) return false;
  return selectOutsideWaits({ jobs }).some(
    (w) => w.row === row || (w.slug === String(row.slug) && cwdKey(w.row) === cwdKey(row)),
  );
}

/**
 * True when a session has at least one outside wait and every other row of it
 * is over (completed, skipped or cancelled). Any status not known to be over
 * counts as work left, and so does a missing epicId: callers close sessions on
 * a true answer.
 * @param {{ jobs?: any[], epicId?: string|null, cwd?: string|null }} args
 */
function onlyOutsideWaitsLeft({ jobs, epicId, cwd = null } = {}) {
  if (!epicId) return false;
  const waits = new Set(selectOutsideWaits({ jobs, epicId, cwd }).map((w) => w.row));
  return waits.size > 0 && rowsOf(jobs, epicId, cwd).every(
    (r) => waits.has(r) || r.status === 'completed' || r.status === 'skipped' || isCancelledRow(r),
  );
}

module.exports = { isOutsideWaitRow, selectOutsideWaits, onlyOutsideWaitsLeft };
