'use strict';

/**
 * epicTranscriptPath.cjs — answers "where does this Epic session's JSONL
 * transcript actually live?".
 *
 * The CLI writes `~/.claude/projects/<encodeCwd(spawn cwd)>/<id>.jsonl`, and an
 * Epic's spawn cwd is normally its isolated worktree dir (chatRunner.cjs and
 * pty.cjs via epicSpawnPlan.cjs), falling back to the project cwd when the
 * worktree is merged/gone. Turn 1 can still land under the
 * project encoding (the worktree mint is fire-and-forget), and the worktree dir
 * itself is routinely swept from /tmp while its transcript survives under
 * ~/.claude/projects. So candidates are built from the recorded `worktree.dir`
 * (and its `subdir`, for a project in a subfolder of its repo) even when that
 * directory no longer exists.
 *
 * Bounded: never enumerates ~/.claude/projects, only stats its candidate list.
 * The active-index.json read and the archive scan are memoised per cwd on
 * restorableSessions.cjs's keyOf (dev:ino:ctimeMs:mtimeMs:size; mtimeMs:size
 * alone misses a same-size, same-mtime rewrite — see keyOf) because
 * usageFor() can call this for up to 500 ids in one IPC.
 *
 * Ops-root hazard (see epicSpawnCwd.cjs): `cwd` here is the PROJECT cwd used
 * for ops-root reads; this returns transcript paths only, never a spawn cwd.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { encodeCwd } = require('../util/encodeCwd.cjs');
const { readActiveIndex } = require('./epicMint.cjs');
const { resolveEpicSpawnCwd, worktreeProjectPath } = require('./epicSpawnCwd.cjs');

/** Map<cwd, { key, sessions }> — active-index.json parse, keyed on keyOf(stat). */
const indexCache = new Map();
/** Map<cwd, { dirKey, files: Map<name,{key,sid,dirs}>, byId: Map<sid,string[]> }> */
const archiveCache = new Map();

function __resetCacheForTests() {
  indexCache.clear();
  archiveCache.clear();
}

function emptyResult() {
  return { path: null, candidates: [], existsAnywhere: false, existingPaths: [] };
}

function statKey(statSync, p) {
  try {
    // Lazy: restorableSessions.cjs is heavier than this module needs at load.
    return require('./restorableSessions.cjs').keyOf(statSync(p));
  } catch {
    return 'missing';
  }
}

function opsFile(cwd, ...segments) {
  const { opsPath } = require('../opsOwnership.cjs');
  return opsPath(cwd, 'prompt-sessions', ...segments);
}

/** Sessions map from active-index.json; O(1) stat when unchanged. */
function cachedSessions(cwd, deps, statSync) {
  const key = statKey(statSync, opsFile(cwd, 'active-index.json'));
  const hit = indexCache.get(cwd);
  if (hit && hit.key === key) return hit.sessions;
  let sessions = {};
  try {
    sessions = (deps.readActiveIndex || readActiveIndex)(cwd).sessions || {};
  } catch {
    sessions = {};
  }
  indexCache.set(cwd, { key, sessions });
  return sessions;
}

/**
 * Every folder a session of this worktree record may have launched from: the project's subfolder
 * and the checkout top. Lexical, because a transcript outlives its checkout.
 */
function launchDirsOf(worktree) {
  if (typeof worktree?.dir !== 'string' || !worktree.dir) return [];
  return [...new Set([worktreeProjectPath(worktree), worktree.dir])];
}

/** Launch folders recorded for `sid` across archived per-Epic JSON files. */
function archivedWorktreeDirs(cwd, sid, statSync) {
  let dirPath;
  try {
    dirPath = opsFile(cwd);
  } catch {
    return [];
  }
  const dirKey = statKey(statSync, dirPath);
  let entry = archiveCache.get(cwd);
  if (entry && entry.dirKey === dirKey) return entry.byId.get(sid) || [];
  const prevFiles = entry ? entry.files : new Map();
  const files = new Map();
  let names = [];
  try {
    names = fs.readdirSync(dirPath);
  } catch {
    names = [];
  }
  for (const name of names) {
    if (!name.endsWith('.json') || name === 'active-index.json') continue;
    const file = path.join(dirPath, name);
    const key = statKey(statSync, file);
    const prev = prevFiles.get(name);
    if (prev && prev.key === key) {
      files.set(name, prev);
      continue;
    }
    let rec = { key, sid: null, dirs: [] };
    try {
      const s = JSON.parse(fs.readFileSync(file, 'utf8'))?.session;
      if (s && typeof s.claudeSessionId === 'string') {
        rec = { key, sid: s.claudeSessionId, dirs: launchDirsOf(s.worktree) };
      }
    } catch {
      // malformed archive → no hint
    }
    files.set(name, rec);
  }
  const byId = new Map();
  for (const rec of files.values()) {
    if (!rec.sid || !rec.dirs.length) continue;
    const list = byId.get(rec.sid) || [];
    list.push(...rec.dirs);
    byId.set(rec.sid, list);
  }
  entry = { dirKey, files, byId };
  archiveCache.set(cwd, entry);
  return byId.get(sid) || [];
}

/**
 * `session` is the Epic's own record, for a caller that already holds it: its `cwd` and `worktree`
 * are used as they are, and neither active-index.json nor the archive folder is read or cached.
 * Its `claudeSessionId` must be the one asked for.
 *
 * @param {{ cwd: string, claudeSessionId: string, session?: object|null, deps?: object }} opts
 * @returns {{ path: string|null, candidates: string[], existsAnywhere: boolean, existingPaths: string[] }}
 */
function resolveEpicTranscriptPath({ cwd, claudeSessionId, session = null, deps = {} } = {}) {
  if (!cwd || typeof cwd !== 'string' || !claudeSessionId || typeof claudeSessionId !== 'string') {
    return emptyResult();
  }
  // The id becomes a filename — refuse anything that could escape the project dir.
  if (/[\\/\0]/.test(claudeSessionId) || claudeSessionId === '.' || claudeSessionId === '..') {
    return emptyResult();
  }
  const statSync = deps.statSync || fs.statSync;
  const projectsDir = path.join(deps.homeDir || os.homedir(), '.claude', 'projects');
  const file = (dir) => path.join(projectsDir, encodeCwd(dir), `${claudeSessionId}.jsonl`);

  const given = session && typeof session === 'object' ? { given: session } : null;
  const loadSessions = () => given || cachedSessions(cwd, deps, statSync);

  const worktreeDirs = [];
  // Project cwd recorded on the Epic — the caller's `cwd` may itself be the vanished worktree
  // path, whose encoding is not where a merged/swept Epic's transcript lives.
  const recordedCwds = [];
  try {
    const sessions = loadSessions();
    let inIndex = false;
    for (const s of Object.values(sessions)) {
      if (s && s.claudeSessionId === claudeSessionId) {
        inIndex = true;
        if (typeof s.cwd === 'string' && s.cwd) recordedCwds.push(s.cwd);
        worktreeDirs.push(...launchDirsOf(s.worktree));
      }
    }
    if (!inIndex && !given) worktreeDirs.push(...archivedWorktreeDirs(cwd, claudeSessionId, statSync));
  } catch {
    // unreadable ops state → fall through to whatever candidates we have
  }

  let spawnCwd = cwd;
  try {
    spawnCwd = resolveEpicSpawnCwd({ cwd, claudeSessionId, deps: { ...deps, readActiveIndex: () => ({ sessions: loadSessions() }) } }) || cwd;
  } catch {
    spawnCwd = cwd;
  }

  const candidates = [...new Set([file(spawnCwd), ...worktreeDirs.map(file), file(cwd), ...recordedCwds.map(file)])];

  const existing = [];
  for (const p of candidates) {
    try {
      const st = statSync(p);
      if (st.isFile()) existing.push({ p, mtimeMs: st.mtimeMs, size: st.size });
    } catch {
      // absent
    }
  }
  const existingPaths = existing.map((e) => e.p);
  const newest = (list) => list.reduce((a, b) => (b.mtimeMs > a.mtimeMs ? b : a));
  const nonEmpty = existing.filter((e) => e.size > 0);
  let chosen = candidates[0];
  if (nonEmpty.length) chosen = newest(nonEmpty).p;
  else if (existing.length) chosen = existing[0].p;

  return { path: chosen, candidates, existsAnywhere: existing.length > 0, existingPaths };
}

module.exports = { resolveEpicTranscriptPath, __resetCacheForTests };
