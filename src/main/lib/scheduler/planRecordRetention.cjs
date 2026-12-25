/**
 * planRecordRetention — retention sweep for `session-manager-operations/plan-records/<epic-id>/`
 * and `session-manager-operations/scheduler/missions/<epic-id>/<slug>/`, on one clock.
 *
 * prunePlanRecords({ projectRoot, epicStatus, isActive, now, days, dryRun, fsImpl, execFile })
 *   → { removed: string[] (epic ids), kept: number, missionsRemoved: string[] ('<epic-id>/<slug>') }.
 *   removed/kept count plan-records only. Synchronous. Never throws.
 *
 * A mission is removed only when its Epic is completed longer than `days` ago and
 * isActive(epicId) returns exactly false; an unknown Epic, a throwing or absent isActive,
 * a symlink in the path or a name missionDir() refuses keeps it. Its
 * refs/sm-mission/<slug>/ pins go first; a git failure keeps the folder for the next pass.
 *
 * A plan-records folder is removed when:
 *   - epicStatus(id) → { status: 'completed', completedAt } with completedAt older than `days`, or
 *   - epicStatus(id) → null (orphan) and its newest file mtime is older than `days`.
 * Never removed: proposed/active (any non-completed) Epics, a completed Epic with no
 * parseable completedAt, README.md / .gitignore (or any non-directory), symlinks, and
 * folder names that fail SAFE_ID_RE. A throwing epicStatus keeps the folder.
 * dryRun reports the exact same list and deletes nothing.
 *
 * Writes go through opsPath(projectRoot, 'plan-records', id) and the opsOwnership write
 * guard as writer 'scheduler' (the namespace owner). epicStatus and fsImpl are injected
 * so the module is pure; defaultEpicStatus(projectRoot) reads prompt-sessions/<id>.json.
 * days defaults to opsRetentionSettings.read().planRecordsDays.
 */
'use strict';

const nodeFs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const opsOwnership = require('../opsOwnership.cjs');
const { readJsonOrSync } = require('../util/atomicFs.cjs');
const { missionDir } = require('./missionStore.cjs');

const WRITER = 'scheduler';
const NS = 'plan-records';
const DAY_MS = 86400000;
const GIT_TIMEOUT_MS = 10_000;
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const RESERVED = new Set(['README.md', '.gitignore']);

function toMs(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v) {
    const ms = Date.parse(v);
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

function isSafeId(name) {
  return typeof name === 'string' && SAFE_ID_RE.test(name) && name !== '.' && name !== '..' && !RESERVED.has(name);
}

/** Newest mtime of any file under dir (recursive, symlinks not followed); dir mtime when empty. */
function newestMtime(fsImpl, dir) {
  let newest = null;
  const walk = (d) => {
    let entries;
    try { entries = fsImpl.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      try {
        const st = fsImpl.lstatSync(p);
        if (newest === null || st.mtimeMs > newest) newest = st.mtimeMs;
      } catch { /* vanished */ }
    }
  };
  walk(dir);
  if (newest === null) {
    try { newest = fsImpl.lstatSync(dir).mtimeMs; } catch { /* vanished */ }
  }
  return newest;
}

function resolveDays(days) {
  if (typeof days === 'number' && Number.isFinite(days) && days > 0) return days;
  try {
    return require('../opsRetentionSettings.cjs').read().planRecordsDays;
  } catch {
    return 14;
  }
}

function isEligible({ id, dir, epicStatus, cutoffMs, fsImpl }) {
  let st;
  try { st = epicStatus(id); } catch { return false; }
  if (st === null || st === undefined) {
    const m = newestMtime(fsImpl, dir);
    return m !== null && m < cutoffMs;
  }
  if (!st || typeof st !== 'object' || st.status !== 'completed') return false;
  const done = toMs(st.completedAt);
  return done !== null && done < cutoffMs;
}

function prunePlanRecordFolders({ o, fsImpl, cutoffMs, result }) {
  const root = opsOwnership.opsPath(o.projectRoot, NS);
  let entries;
  try { entries = fsImpl.readdirSync(root, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (!e.isDirectory() || e.isSymbolicLink() || !isSafeId(e.name)) continue;
    const id = e.name;
    let target;
    try {
      target = opsOwnership.opsPath(o.projectRoot, NS, id);
      if (!isEligible({ id, dir: target, epicStatus: o.epicStatus, cutoffMs, fsImpl })) {
        result.kept += 1;
        continue;
      }
      opsOwnership.assertOpsWrite(target, WRITER);
      if (!o.dryRun) fsImpl.rmSync(target, { recursive: true, force: true });
      result.removed.push(id);
    } catch (err) {
      console.warn(`[planRecordRetention] keep ${id}:`, err && err.message);
      result.kept += 1;
    }
  }
}

/** lstat, or null when the path does not exist. Any other error throws. */
function lstatOrNull(fsImpl, p) {
  try { return fsImpl.lstatSync(p); } catch (e) {
    if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return null;
    throw e;
  }
}

/** Bytes of every file under dir (symlinks not followed). */
function dirBytes(fsImpl, dir) {
  let bytes = 0;
  for (const e of fsImpl.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    bytes += e.isDirectory() ? dirBytes(fsImpl, p) : fsImpl.lstatSync(p).size;
  }
  return bytes;
}

/** True when dir or a parent holds a `.git`; a git error there is a failure, not "no repository". */
function insideGitRepo(fsImpl, dir) {
  for (let d = fsImpl.realpathSync(dir); ; d = path.dirname(d)) {
    if (lstatOrNull(fsImpl, path.join(d, '.git'))) return true;
    if (path.dirname(d) === d) return false;
  }
}

/** Deletes refs/sm-mission/<slug>/*. The slug has passed missionDir(). Throws when git fails. */
function deletePins(execFile, cwd, slug) {
  const git = (args) => execFile('git', args, {
    cwd, encoding: 'utf8', timeout: GIT_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  const refs = String(git(['for-each-ref', '--format=%(refname)', `refs/sm-mission/${slug}/`])).split('\n').filter(Boolean);
  for (const ref of refs) git(['update-ref', '-d', ref]);
}

/** Completed longer ago than the cutoff. Unlike isEligible, an unknown Epic is never eligible. */
function isLongCompleted(st, cutoffMs) {
  if (!st || st.status !== 'completed') return false;
  const done = toMs(st.completedAt);
  return done !== null && done < cutoffMs;
}

function pruneEpicMissions({ o, fsImpl, epicId, epicDir, projectDir, result }) {
  let keepEpicDir = false;
  for (const e of fsImpl.readdirSync(epicDir, { withFileTypes: true })) {
    if (!e.isDirectory() && !e.isSymbolicLink()) continue;
    const slug = e.name;
    try {
      if (e.isSymbolicLink()) throw new Error('symlink refused');
      const dir = missionDir(o.projectRoot, epicId, slug); // throws on an unsafe id or slug
      opsOwnership.assertOpsWrite(dir, WRITER);
      const bytes = dirBytes(fsImpl, dir);
      if (!o.dryRun) {
        if (insideGitRepo(fsImpl, projectDir)) deletePins(o.execFile || execFileSync, projectDir, slug);
        fsImpl.rmSync(dir, { recursive: true, force: true });
        console.log(`[planRecordRetention] removed mission ${epicId}/${slug} (${bytes} bytes) in ${projectDir}`);
      }
      result.missionsRemoved.push(`${epicId}/${slug}`);
    } catch (err) {
      keepEpicDir = true;
      console.warn(`[planRecordRetention] keep mission ${epicId}/${slug}:`, err && err.message);
    }
  }
  if (keepEpicDir || o.dryRun) return;
  opsOwnership.assertOpsWrite(epicDir, WRITER);
  fsImpl.rmSync(epicDir, { recursive: true, force: true });
}

function pruneMissions({ o, fsImpl, cutoffMs, result }) {
  if (typeof o.isActive !== 'function') return;
  const root = opsOwnership.opsPath(o.projectRoot, 'scheduler', 'missions');
  const schedulerDir = path.dirname(root);
  const opsRoot = path.dirname(schedulerDir);
  for (const p of [opsRoot, schedulerDir, root]) {
    const st = lstatOrNull(fsImpl, p);
    if (!st) return;
    if (st.isSymbolicLink()) throw new Error(`symlink refused: ${p}`);
  }
  for (const e of fsImpl.readdirSync(root, { withFileTypes: true })) {
    const epicId = e.name;
    try {
      if (e.isSymbolicLink()) throw new Error('symlink refused');
      if (!e.isDirectory() || !isLongCompleted(o.epicStatus(epicId), cutoffMs)) continue;
      if (o.isActive(epicId) !== false) continue;
      pruneEpicMissions({
        o, fsImpl, epicId, epicDir: path.join(root, epicId), projectDir: path.dirname(opsRoot), result,
      });
    } catch (err) {
      console.warn(`[planRecordRetention] keep missions of ${epicId}:`, err && err.message);
    }
  }
}

function prunePlanRecords(opts) {
  const result = { removed: [], kept: 0, missionsRemoved: [] };
  const o = opts || {};
  if (typeof o.epicStatus !== 'function') return result;
  const now = typeof o.now === 'number' && Number.isFinite(o.now) ? o.now : Date.now();
  const ctx = { o, fsImpl: o.fsImpl || nodeFs, cutoffMs: now - resolveDays(o.days) * DAY_MS, result };
  try {
    prunePlanRecordFolders(ctx);
  } catch (err) {
    console.warn('[planRecordRetention] sweep skipped:', err && err.message);
  }
  try {
    pruneMissions(ctx);
  } catch (err) {
    console.warn('[planRecordRetention] missions sweep skipped:', err && err.message);
  }
  return result;
}

/**
 * defaultEpicStatus(projectRoot) → epicStatus(id) reading prompt-sessions/<id>.json
 * (live mirror is flat; a completed archive nests the record under `session`).
 * Returns null when the file is absent/unreadable or carries no status. Never throws.
 */
function defaultEpicStatus(projectRoot) {
  return (id) => {
    try {
      if (!isSafeId(id)) return null;
      const doc = readJsonOrSync(opsOwnership.opsPath(projectRoot, 'prompt-sessions', `${id}.json`), null);
      if (!doc || typeof doc !== 'object') return null;
      const rec = doc.session && typeof doc.session === 'object' ? doc.session : doc;
      if (typeof rec.status !== 'string') return null;
      return { status: rec.status, completedAt: rec.completedAt ?? null };
    } catch {
      return null;
    }
  };
}

module.exports = { prunePlanRecords, defaultEpicStatus };
