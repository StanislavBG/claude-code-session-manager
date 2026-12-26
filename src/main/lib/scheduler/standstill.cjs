'use strict';

/**
 * standstill.cjs — pure helpers that say when a stopped row is the only thing
 * keeping a session's pending jobs from running. A row is stopped when it is
 * `needs_review`, or `failed` with no automatic reset coming
 * (reviewLadder.cjs's isFailedForGood).
 *
 * Why: a stopped row normally gets a long quiet hold before anyone is told
 * (reviewNotice.cjs), because most parks heal on their own while other work
 * goes on. That is wrong when nothing else CAN go on: on 2026-12-24 one
 * timed-out job froze 14 jobs for two hours in silence. findStandstillStops
 * picks out those rows so the notice can go out much sooner, and
 * pendingBehind names the work that waits.
 *
 * Every pending row is one of three things, decided in this order over its
 * unmet dependencies:
 *   BEHIND   it waits on a stopped row, directly or through pending rows, in
 *            any session of the same project. All dependencies must finish, so
 *            this wins over everything else.
 *   WAITING  its preflight holds it, or it waits (directly or through pending
 *            rows) on a cancelled or skipped row that nothing automatic will
 *            change. It cannot run now, so it does not prevent a standstill.
 *   CAN RUN  everything else, including rows held for plan review and rows
 *            behind a quarantined or running row, or behind a failed row that
 *            automatic reset will still take. When in doubt a row lands here,
 *            which only means the usual longer hold applies.
 *
 * This runs on every scheduler tick over the full queue, so each project's
 * dependency edges are built once and then flooded from the blockers outwards.
 * Every row is visited at most once per flood, so a dependsOn cycle simply
 * ends, with no recursion.
 */

const { epicOf, isSatisfiedDepRow, makeDepResolver } = require('../prd/depSlugResolve.cjs');
const { isCancelledRow } = require('./cancelledRow.cjs');
const reviewLadder = require('../../scheduler/reviewLadder.cjs');

const ACTIVE_STATUSES = new Set(['running', 'investigating']);

/** Rows with no cwd share one group; real rows always have one. */
const cwdKey = (row) => row.cwd || '';

const isStopped = (row) => (row.status === 'needs_review' && !isCancelledRow(row)) || reviewLadder.isFailedForGood(row);

/** An unmet dependency nothing automatic will ever change (auto-resolved skips are already satisfied). */
const isDeadEnd = (row) => row.status === 'skipped' || isCancelledRow(row);

/** Map key -> rows, in input order. */
function groupBy(rows, keyOf) {
  const groups = new Map();
  for (const row of rows) {
    const key = keyOf(row);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return groups;
}

/** Queue rows by project. Report-handler rows are never plan work, so they are dropped here. */
function rowsByCwd(jobs) {
  const rows = Array.isArray(jobs) ? jobs : [];
  return groupBy(rows.filter((r) => r && r.agentType !== 'report-handler'), cwdKey);
}

/**
 * One project's unmet-dependency edges, in both directions, as Maps of row
 * object -> row objects. Only pending rows wait, so only they have `needs`.
 * failOpen: a dependency with no live row counts as satisfied. That errs
 * towards the long hold and needs no archive read.
 */
function buildEdges(projectRows) {
  const { rowsForDep } = makeDepResolver(projectRows, new Set(), { failOpen: true });
  const needs = new Map();
  const neededBy = new Map();
  for (const row of projectRows) {
    if (row.status !== 'pending' || !Array.isArray(row.dependsOn)) continue;
    const unmet = row.dependsOn.flatMap((dep) => rowsForDep(dep, row)).filter((dep) => !isSatisfiedDepRow(dep));
    needs.set(row, unmet);
    for (const dep of unmet) {
      if (!neededBy.has(dep)) neededBy.set(dep, []);
      neededBy.get(dep).push(row);
    }
  }
  return { needs, neededBy };
}

/** Every row reachable from `starts` along `edges`; a start counts only if an edge leads back to it. */
function reach(starts, edges) {
  const seen = new Set();
  const queue = [...starts];
  while (queue.length > 0) {
    for (const next of edges.get(queue.pop()) ?? []) {
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push(next);
    }
  }
  return seen;
}

/**
 * The stopped rows that are the only thing keeping their session's pending
 * jobs from running. Returns row OBJECTS: slugs repeat across projects.
 */
function findStandstillStops(jobs) {
  const out = new Set();
  for (const projectRows of rowsByCwd(jobs).values()) {
    const stopped = projectRows.filter(isStopped);
    if (stopped.length === 0) continue;

    const { needs, neededBy } = buildEdges(projectRows);
    const behind = reach(stopped, neededBy);
    if (behind.size === 0) continue;
    const heldByPreflight = projectRows.filter((r) => r.status === 'pending' && r.preflightHold);
    const waiting = reach([...heldByPreflight, ...projectRows.filter(isDeadEnd)], neededBy);
    for (const row of heldByPreflight) waiting.add(row);

    // A live fix job may belong to any session; it names its row by exact slug.
    const beingFixed = new Set();
    for (const row of projectRows) {
      const live = ACTIVE_STATUSES.has(row.status) || (row.status === 'pending' && !behind.has(row));
      if (row.fixOf && live) beingFixed.add(row.fixOf);
    }

    for (const [epic, sessionRows] of groupBy(projectRows, epicOf)) {
      if (epic == null) continue;
      const moving = sessionRows.some((r) => ACTIVE_STATUSES.has(r.status)
        || (r.status === 'pending' && !behind.has(r) && !waiting.has(r))
        || (isStopped(r) && beingFixed.has(r.slug)));
      if (moving) continue;
      const blockers = reach(sessionRows.filter((r) => behind.has(r)), needs);
      for (const row of sessionRows) {
        if (isStopped(row) && blockers.has(row)) out.add(row);
      }
    }
  }
  return out;
}

/**
 * Sorted, de-duplicated slugs of the pending rows that wait on any of
 * `stoppedRows`, directly or through other pending rows of the same project.
 * `stoppedRows` must be members of `jobs` (the same objects).
 */
function pendingBehind(stoppedRows, jobs) {
  const stoppedByCwd = groupBy([...(stoppedRows ?? [])].filter(Boolean), cwdKey);
  if (stoppedByCwd.size === 0) return [];
  const projects = rowsByCwd(jobs);
  const slugs = new Set();
  for (const [cwd, stopped] of stoppedByCwd) {
    const { neededBy } = buildEdges(projects.get(cwd) ?? []);
    for (const row of reach(stopped, neededBy)) slugs.add(row.slug);
  }
  return [...slugs].sort();
}

module.exports = { findStandstillStops, pendingBehind };
