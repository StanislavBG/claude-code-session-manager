'use strict';

/**
 * epicWorktreeMint.cjs — IPC entry point that creates an Epic's isolated git
 * worktree (gitWorktree.cjs's createEpicWorktree, kind: 'epic') at the
 * `proposed -> active` transition (PRD 1033, second link of the
 * epic-worktree-isolation chain started by PRD 1032).
 *
 * That transition itself lives in the renderer (state/promptSessions.ts's
 * approveProposed) and is synchronous — every caller relies on getting the
 * approved session back immediately to start its chat send in the same tick
 * (see that function's own comment). Worktree creation is real git/fs work
 * that can only run main-process side, so approveProposed fires this IPC
 * call fire-and-forget and patches `worktree` onto the session once it
 * resolves — the transition itself is never blocked or delayed by it, and a
 * failure (not a repo / disabled / cap reached / carry-over of a dirty base
 * tree's WIP failed) simply leaves `worktree` unset, exactly as if this call
 * had never been made. A dirty base tree itself no longer disables
 * isolation — its outstanding diff is carried into the fresh worktree
 * instead (gitWorktree.cjs's createWorktree).
 *
 * A restored Epic (`restoredSession: true`, minted around an existing CLI
 * session) is never isolated, at approve or reopen: its transcript lives under
 * the project checkout's ~/.claude/projects encoding and its history (and any
 * uncommitted work) refers to the main checkout, so planEpicSpawn resumes it
 * from the project cwd — a worktree would sit unused while its queue row
 * falsely showed isolation.
 *
 * Mirrors promptSessionsCreateEpic.cjs's shape: `validatePath(cwd)` closes
 * the same "arbitrary renderer-supplied cwd" gap that handler documents,
 * since this is likewise reachable from the renderer over IPC.
 */

const path = require('node:path');
// Called through the module object (not destructured) so tests can observe
// and substitute createEpicWorktree — gitWorktree.cjs does the same for
// captureAndCarryBaseDiff.
const gitWorktree = require('../git/gitWorktree.cjs');
const { validatePath } = require('../../config.cjs');

/**
 * createEpicWorktreeViaIpc(cwd, epicId) → Promise<EpicWorktree | null>
 *
 * Returns the `worktree` field shape (`{ dir, branch, baseCwd, status,
 * carriedPaths, subdir }`) ready to persist onto the Epic record on success
 * (`subdir` only when the project is a subfolder of its repo), or `null` for a
 * restored Epic, a project folder not committed in its repo, or any failure — createEpicWorktree/
 * createWorktree never throw, and neither does isRestoredEpic, so this
 * never does either.
 */
/** In-flight mints, keyed by resolved cwd + epicId (turn 1 awaits these — awaitPendingEpicWorktree). */
const pendingMints = new Map();
const mintKey = (cwd, epicId) => `${path.resolve(String(cwd))}\0${epicId}`;

function createEpicWorktreeViaIpc(cwd, epicId) {
  try { validatePath(cwd); } catch (err) { return Promise.reject(err); }
  const key = mintKey(cwd, epicId);
  const p = mintEpicWorktree(cwd, epicId);
  pendingMints.set(key, p);
  p.finally(() => { if (pendingMints.get(key) === p) pendingMints.delete(key); }).catch(() => {});
  return p;
}

/**
 * awaitPendingEpicWorktree(cwd, epicId, { timeoutMs }) → Promise<EpicWorktree | null>
 * Resolves the in-flight mint's result, null when nothing is pending or after timeoutMs. Never rejects.
 */
async function awaitPendingEpicWorktree(cwd, epicId, { timeoutMs = 90000 } = {}) {
  let p;
  try { p = pendingMints.get(mintKey(cwd, epicId)); } catch { return null; }
  if (!p) return null;
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => {
      console.log(`[epicWorktreeMint] ${epicId}: pending mint timed out after ${timeoutMs}ms`);
      resolve(null);
    }, timeoutMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  try {
    return await Promise.race([p.catch(() => null), timeout]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** True exactly when a mint is in flight for this Epic. Synchronous, never throws. */
function hasPendingEpicWorktree(cwd, epicId) {
  try { return pendingMints.has(mintKey(cwd, epicId)); } catch { return false; }
}

function __resetPendingForTests() {
  pendingMints.clear();
}

const isFlaggedRestored = (record) => !!record && typeof record === 'object' && record.restoredSession === true;

/**
 * isRestoredEpic(cwd, epicId) → boolean. Reads the Epic's row from
 * active-index.json (approve: the proposed row is there). When the index has
 * no row, reads the Epic's own prompt-sessions/<epicId>.json instead
 * (reopen: completion tombstones the Epic out of the index, and epicReopen's
 * provisionWorktree mints before writing the row back — the archive holds
 * the record under `session`, a live mirror holds it flat). Never throws —
 * an unreadable record proceeds as today (not restored).
 */
function isRestoredEpic(cwd, epicId) {
  try {
    // Lazy: requiring epicMint.cjs at load would risk a require cycle.
    const { readActiveIndex } = require('./epicMint.cjs');
    const { sessions } = readActiveIndex(cwd);
    if (Object.prototype.hasOwnProperty.call(sessions, epicId)) return isFlaggedRestored(sessions[epicId]);
    const { epicMirrorPath } = require('./epicStatusMirror.cjs');
    const { readJsonOrSync } = require('../util/atomicFs.cjs');
    const mirror = readJsonOrSync(epicMirrorPath(cwd, epicId), null);
    return isFlaggedRestored(mirror) || isFlaggedRestored(mirror && mirror.session);
  } catch {
    return false;
  }
}

async function mintEpicWorktree(cwd, epicId) {
  if (isRestoredEpic(cwd, epicId)) {
    console.log(`[epicWorktreeMint] ${epicId}: not isolated (restored-session)`);
    return null;
  }
  // A worktree holds HEAD's content, so a project folder HEAD lacks would be
  // missing from it: run in the project folder instead. A non-repo or an unborn
  // HEAD falls through — createEpicWorktree reports those itself.
  const folder = await gitWorktree.projectFolderInRepo(cwd);
  if (folder.hasCommit && !folder.committed) {
    console.log(`[epicWorktreeMint] ${epicId}: not isolated (project folder is not committed in its repo)`);
    return null;
  }
  const result = await gitWorktree.createEpicWorktree({ cwd, epicId });
  if (!result.ok) {
    console.log(`[epicWorktreeMint] ${epicId}: not isolated (${result.reason})`);
    return null;
  }
  // carriedPaths (base-tree WIP carried into this worktree — PRD 1094) MUST
  // survive onto the persisted record: it's the only way integrateEpicBranch
  // (via epicWorktreeMerge.cjs) can later apply the carried-wip-only skip
  // instead of attempting a doomed merge against the base tree's still-dirty
  // paths. Dropping it here silently (as this used to) meant that skip never
  // fired for Epics, only for scheduler jobs.
  return {
    dir: result.dir,
    branch: result.branch,
    baseCwd: result.baseCwd,
    status: 'active',
    // dir stays the worktree top; subdir is the project's folder inside it.
    ...(folder.prefix ? { subdir: folder.prefix } : {}),
    ...(Array.isArray(result.carriedPaths) && result.carriedPaths.length ? { carriedPaths: result.carriedPaths } : {}),
  };
}

function registerEpicWorktreeMintHandlers() {
  const { ipcMain } = require('electron');
  const { schemas: s, validated: v } = require('../../ipcSchemas.cjs');
  ipcMain.handle(
    'promptSessions:create-worktree',
    v(s.promptSessionsCreateWorktree, ({ cwd, epicId }) => createEpicWorktreeViaIpc(cwd, epicId)),
  );
}

module.exports = { createEpicWorktreeViaIpc, awaitPendingEpicWorktree, hasPendingEpicWorktree, __resetPendingForTests, registerEpicWorktreeMintHandlers };
