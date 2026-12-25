'use strict';

/**
 * scriptedEntries.cjs — which video entries a script started, and which one of
 * several entries for the same video is the one to build. Read-only: this
 * module writes no file.
 *
 * An entry is script-started when the run record (videoScriptPress.cjs) lists
 * it (recorded: true), or, since that record is written only when the launch
 * answers in time, when its Demo Video dispatch names an Epic whose saved
 * source says POST /admin/project-home/videos/run started it (recorded:
 * false). Anything else, a missing or unreadable Epic file included, is a
 * person's entry and is never returned.
 *
 *   listScriptedEntries(cwd, deps?)          -> entry[]
 *   scriptedEntryOf(cwd, entryId, deps?)     -> entry | null
 *   winnerOf(cwd, entry, deps?)              -> entry | null (nothing in the group can be built)
 *   findScriptedByRef(cwd, externalRef, deps?) -> { entry } | { pendingEpicId } | null
 *   sameRefless(a, b)                        -> boolean, two entries without an externalRef are one video
 *
 * entry: { entryId, epicId, slug, externalRef?, caller?, kind, target, status,
 *   savedAt, recorded, dispatch }. status is videoReview's; a recorded run with
 *   no review records has null status, savedAt and dispatch.
 * deps (tests): { videoScriptPress, videoReview, readActiveIndex, now }.
 */

const fs = require('node:fs');
const path = require('node:path');
const { opsPath } = require('../opsOwnership.cjs');
const { epicMirrorPath } = require('../epic/epicStatusMirror.cjs');
const { readJsonOrSync } = require('../util/atomicFs.cjs');
const { ENTRY_ID_RE } = require('../../ipcSchemas.cjs');

const MACRO_ID = 'builtin-demo-video';
const RUN_ROUTE = '/admin/project-home/videos/run';
const PENDING_MS = 15 * 60 * 1000;
const EPIC_ID_RE = /^[A-Za-z0-9._-]{1,200}$/;

const text = (v) => (typeof v === 'string' && v ? v : null);
const ms = (iso) => {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : -Infinity;
};

function isScriptSource(source) {
  const by = source?.startedBy;
  return source?.macroId === MACRO_ID && by?.kind === 'script' && by?.route === RUN_ROUTE;
}

function activeSessions(cwd, deps) {
  const read = deps.readActiveIndex || require('../epic/epicMint.cjs').readActiveIndex;
  return read(cwd)?.sessions || {};
}

/** epicId -> the Epic's saved source or null: active index first, then its own file (open or completed shape). */
function epicSourceReader(cwd, deps) {
  const sessions = activeSessions(cwd, deps);
  const cache = new Map();
  return (epicId) => {
    if (typeof epicId !== 'string' || !EPIC_ID_RE.test(epicId)) return null;
    if (!cache.has(epicId)) {
      let source = Object.hasOwn(sessions, epicId) ? sessions[epicId]?.source : null;
      if (!source) {
        const file = readJsonOrSync(epicMirrorPath(cwd, epicId), null);
        source = file?.source || file?.session?.source || null;
      }
      cache.set(epicId, source);
    }
    return cache.get(epicId);
  };
}

function promptLine(dispatch, label) {
  const m = new RegExp(`^${label}:[ \\t]*(.+)$`, 'm').exec(text(dispatch?.extraInstructions) || '');
  return m ? text(m[1].trim()) : null;
}

/** What the folder holds: { hasFolder, saved } (saved = index.html and meta.json). */
function folderState(cwd, entryId) {
  if (!ENTRY_ID_RE.test(entryId)) return { hasFolder: false, saved: false };
  const dir = opsPath(cwd, 'project-pages', 'videos', entryId);
  return {
    hasFolder: fs.existsSync(dir),
    saved: fs.existsSync(path.join(dir, 'index.html')) && fs.existsSync(path.join(dir, 'meta.json')),
  };
}

/** One row: the public entry plus what grouping needs and callers do not. */
function makeRow(cwd, { entryId, run, review, source }) {
  const dispatch = review?.dispatch ?? null;
  const externalRef = text(run ? run.externalRef : source?.externalRef);
  const caller = run ? run.caller : source?.startedBy?.caller;
  const entry = {
    entryId,
    epicId: run ? run.epicId : dispatch.epicId,
    slug: text(run?.slug) || text(dispatch?.slug),
    ...(externalRef ? { externalRef } : {}),
    ...(caller ? { caller } : {}),
    kind: promptLine(dispatch, 'Video kind') || text(run?.kind),
    target: promptLine(dispatch, 'Video target'),
    status: review?.status ?? null,
    savedAt: review?.material?.savedAt ?? null,
    recorded: !!run,
    dispatch,
  };
  return {
    entry,
    ...folderState(cwd, entryId),
    supersededBy: text(review?.decision?.supersededBy),
    stamp: ms(entry.savedAt ?? dispatch?.dispatchedAt ?? run?.at),
  };
}

async function listRows(cwd, deps = {}) {
  const press = deps.videoScriptPress || require('./videoScriptPress.cjs');
  const videoReview = deps.videoReview || require('./videoReview.cjs');
  const runs = new Map((press.listScriptRuns()[path.resolve(cwd)] || []).map((r) => [r.entryId, r]));
  const sourceOf = epicSourceReader(cwd, deps);
  const rows = [];
  for (const review of await videoReview.listReviews(cwd)) {
    const { entryId, dispatch } = review;
    const run = runs.get(entryId);
    runs.delete(entryId);
    if (run) {
      rows.push(makeRow(cwd, { entryId, run, review }));
    } else if (dispatch?.macroId === MACRO_ID) {
      const source = sourceOf(dispatch.epicId);
      if (isScriptSource(source)) rows.push(makeRow(cwd, { entryId, review, source }));
    }
  }
  for (const run of runs.values()) rows.push(makeRow(cwd, { entryId: run.entryId, run }));
  return rows;
}

const newestFirst = (a, b) => (a.stamp === b.stamp ? 0 : b.stamp - a.stamp);
const isWaiting = (row) => row.entry.status === 'waiting' && !row.saved;

/** The press lines of a dispatch, without the two an approval adds: an approved entry must still match its duplicates. */
function pressLines(dispatch) {
  return (text(dispatch?.extraInstructions) || '').split(/\r?\n/).map((l) => l.trim())
    .filter((l) => l && !/^(replace entry|approved script):/i.test(l))
    .join('\n');
}

/** Whether two entries without an externalRef are the same video: kind, target and every press line match. Pure. */
function sameRefless(a, b) {
  return !!a.kind && a.kind === b.kind && a.target === b.target && pressLines(a.dispatch) === pressLines(b.dispatch);
}

/** The rows for the same video as `row`, itself included. */
function groupOf(rows, row) {
  const { externalRef, kind } = row.entry;
  if (externalRef) return rows.filter((r) => r.entry.externalRef === externalRef);
  if (!isWaiting(row) || !kind) return [row];
  return rows.filter((r) => !r.entry.externalRef && isWaiting(r) && sameRefless(r.entry, row.entry));
}

/** The row to build, or null. A superseded row has already lost and never wins. */
function pickWinner(group) {
  const live = group.filter((r) => r.entry.status !== 'superseded');
  const done = live.filter((r) => r.saved || r.entry.status === 'approved').sort(newestFirst);
  if (done.length) return done[0];
  return live.filter(isWaiting)
    .sort((a, b) => (Number(b.entry.recorded) - Number(a.entry.recorded)) || newestFirst(a, b))[0] || null;
}

/** Follows supersededBy to an entry that still stands; null on a loop or a missing entry. */
function resolveSuperseded(rows, start) {
  const seen = new Set();
  let row = start;
  while (row && row.entry.status === 'superseded') {
    if (seen.has(row)) return null;
    seen.add(row);
    const next = row.supersededBy;
    row = rows.find((r) => r.entry.entryId === next);
  }
  return row || null;
}

/** Every script-started entry of the project. */
async function listScriptedEntries(cwd, deps = {}) {
  return (await listRows(cwd, deps)).map((r) => r.entry);
}

/** The script-started entry with this id, or null (a person's entry, or no such entry). */
async function scriptedEntryOf(cwd, entryId, deps = {}) {
  return (await listScriptedEntries(cwd, deps)).find((e) => e.entryId === entryId) || null;
}

/** The entry to build among `entry` and its duplicates; null when none of them can be built. */
async function winnerOf(cwd, entry, deps = {}) {
  const rows = await listRows(cwd, deps);
  const row = rows.find((r) => r.entry.entryId === entry?.entryId);
  return row ? pickWinner(groupOf(rows, row))?.entry ?? null : null;
}

/** An active script-started Epic for this ref, too young to have an entry yet. */
function pendingEpicId(cwd, externalRef, rows, deps) {
  const now = (deps.now || Date.now)();
  const hit = Object.entries(activeSessions(cwd, deps)).find(([id, s]) => s?.status === 'active'
    && s.source?.externalRef === externalRef && isScriptSource(s.source)
    && now - ms(s.createdAt) < PENDING_MS
    && !rows.some((r) => r.entry.epicId === id));
  return hit ? hit[0] : null;
}

/** What already exists for this externalRef: its entry, else the Epic about to make one, else null. */
async function findScriptedByRef(cwd, externalRef, deps = {}) {
  if (!text(externalRef)) return null;
  const rows = await listRows(cwd, deps);
  const group = rows.filter((r) => r.entry.externalRef === externalRef);
  const hit = pickWinner(group)
    || group.filter((r) => r.entry.status !== 'superseded')
      .sort((a, b) => (Number(b.hasFolder) - Number(a.hasFolder)) || newestFirst(a, b))[0]
    || group.sort(newestFirst).map((r) => resolveSuperseded(rows, r)).find(Boolean);
  if (hit) return { entry: hit.entry };
  const epicId = pendingEpicId(cwd, externalRef, rows, deps);
  return epicId ? { pendingEpicId: epicId } : null;
}

module.exports = { listScriptedEntries, scriptedEntryOf, winnerOf, findScriptedByRef, sameRefless };
