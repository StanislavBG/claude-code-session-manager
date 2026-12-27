'use strict';

/**
 * epicReopen.cjs — flip a completed Epic back to 'active' IN PLACE (same Epic id, same
 * claudeSessionId, same event chain) so the next turn continues via `claude --resume`.
 * Clears the three disk guards deliberately: the removal tombstone, the archive-shaped
 * `<id>.json` (rewritten as a live status mirror), and the merged-away worktree.
 * Electron-free at load; electron/config/ipcSchemas are required lazily in the register fn,
 * promptSessionEvents in reopenEpicWithReason (the main-side entry: also tells the timeline
 * and the open window, whose in-memory state otherwise wins over disk).
 */

const fs = require('node:fs');
const { activeIndexPath, readActiveIndex, withPathLock } = require('./epicMint.cjs');
const { epicMirrorPath } = require('./epicStatusMirror.cjs');
const { assertOpsWrite } = require('../opsOwnership.cjs');
const atomicFs = require('../util/atomicFs.cjs');
const { hasTranscriptSource, ensureEpicTranscriptReachable } = require('./epicTranscriptRestore.cjs');
const { restoreEpicWorktree, worktreeSpawnDir } = require('./epicSpawnCwd.cjs');
const { isNonClaudeAgentCli } = require('../agent-cli/agentCliEvents.cjs');
const { transitionEpic } = require('./epicTransitions.cjs');

const inFlight = new Map();
const reasonInFlight = new Map();

const fail = (code, message) => ({ ok: false, code, message });

function isDir(dir, deps) {
  try {
    return (deps.statSync || fs.statSync)(dir).isDirectory();
  } catch {
    return false;
  }
}

async function provisionWorktree({ cwd, epicId, archived, deps }) {
  const wt = archived && typeof archived === 'object' ? archived : null;
  const st = wt && wt.status;
  if (!wt || !wt.dir || st === 'merged' || st === 'disabled') {
    const createWorktree = deps.createWorktree || ((c, id) => require('./epicWorktreeMint.cjs').createEpicWorktreeViaIpc(c, id));
    let created = null;
    try {
      created = await createWorktree(cwd, epicId);
    } catch {
      created = null;
    }
    return created ? { worktree: created, created: true } : { worktree: wt, created: false };
  }
  if (st === 'active' || st === 'needs_merge_resolution') {
    if (isDir(wt.dir, deps)) return { worktree: { ...wt, status: 'active' }, created: false };
    const restore = deps.restoreWorktree || restoreEpicWorktree;
    let ok = false;
    try {
      ok = await restore({ dir: wt.dir, branch: wt.branch, baseCwd: cwd });
    } catch {
      ok = false;
    }
    return { worktree: ok ? { ...wt, status: 'active' } : wt, created: false };
  }
  return { worktree: wt, created: false };
}

/** The folder the next turn launches from, so the transcript is placed where the CLI will look. */
function usableDir(worktree, deps) {
  if (!worktree || !worktree.dir || worktree.status !== 'active' || !isDir(worktree.dir, deps)) return null;
  return worktreeSpawnDir(worktree, deps.statSync);
}

/** The parsed file when it is this Epic's completed archive, else null. */
function readReopenable(mirrorFile, cwd, epicId) {
  const archive = atomicFs.readJsonOrSync(mirrorFile, null);
  const arch = archive && archive.session;
  if (
    !arch || typeof arch !== 'object' || arch.id !== epicId ||
    (arch.cwd && arch.cwd !== cwd) ||
    (archive.status || arch.status) !== 'completed'
  ) return null;
  return archive;
}

async function doReopen({ cwd, epicId, deps }) {
  const current = readActiveIndex(cwd);
  const row = Object.prototype.hasOwnProperty.call(current.sessions, epicId) ? current.sessions[epicId] : null;
  if (row && (row.status === 'active' || row.status === 'proposed')) {
    return { ok: true, session: row, events: current.events[epicId] || [], alreadyOpen: true };
  }

  const mirrorFile = epicMirrorPath(cwd, epicId);
  const archive = readReopenable(mirrorFile, cwd, epicId);
  if (!archive) return fail('not_found', `No completed Epic ${epicId} to reopen.`);

  const arch = archive.session;
  const claudeSessionId = arch.claudeSessionId;
  // A non-Claude agent-CLI Epic has no Claude JSONL to restore: its transcript lives in
  // agentCliSessionStore and its CLI resumes from its own native session id.
  const claudeTranscript = !isNonClaudeAgentCli(arch.agentCli);
  const tDeps = deps.homeDir || deps.statSync ? { homeDir: deps.homeDir, statSync: deps.statSync } : {};
  if (claudeTranscript && !hasTranscriptSource({ cwd, epicId, claudeSessionId, deps: tDeps })) {
    // No source anywhere, so this never writes; it only names the failure.
    const r = ensureEpicTranscriptReachable({ cwd, epicId, claudeSessionId, deps: tDeps });
    return r.ok ? fail('transcript_missing', 'No saved transcript.') : r;
  }

  const { worktree, created } = await provisionWorktree({ cwd, epicId, archived: arch.worktree, deps });
  const discardCreated = async () => {
    if (!created || !worktree || !worktree.dir) return;
    try {
      const cleanup = deps.cleanupWorktree || require('../git/gitWorktree.cjs').cleanupEpicWorktree;
      await cleanup({ cwd, dir: worktree.dir, branch: worktree.branch, keepBranch: false });
    } catch { /* best-effort */ }
  };
  const spawnCwd = usableDir(worktree, deps) || cwd;
  const reach = claudeTranscript
    ? ensureEpicTranscriptReachable({ cwd, epicId, claudeSessionId, spawnCwd, deps: tDeps })
    : { ok: true };
  if (!reach.ok) {
    await discardCreated();
    return reach;
  }

  const indexFile = activeIndexPath(cwd);
  let reopened;
  let events;
  try {
    // Lock order: archive, then index. Holding the archive lock over both writes means a late
    // appendArchivedEpicEvent either lands before the re-read below or finds the live mirror.
    await withPathLock(mirrorFile, () => withPathLock(indexFile, () => {
      const fresh = readReopenable(mirrorFile, cwd, epicId);
      if (!fresh) return;
      const index = readActiveIndex(cwd);
      delete index.tombstones[epicId];
      const next = { ...fresh.session, id: epicId, cwd, status: 'completed', completedAt: null };
      if (!transitionEpic(next, 'active', { reason: 'reopen', source: 'epicReopen' })) {
        throw new Error('illegal status transition completed -> active');
      }
      if (worktree) next.worktree = worktree;
      events = Array.isArray(fresh.events) ? fresh.events : [];
      index.sessions[epicId] = next;
      index.events[epicId] = events;
      assertOpsWrite(indexFile, 'epics');
      atomicFs.writeJsonAtomicSync(indexFile, index, { newline: false });
      assertOpsWrite(mirrorFile, 'epics');
      atomicFs.writeJsonAtomicSync(mirrorFile, {
        ...next,
        id: epicId,
        cwd,
        archivedAt: null,
        indexedAt: new Date().toISOString(),
      });
      reopened = next;
    }));
  } catch (err) {
    return fail('write_failed', `Could not reopen Epic ${epicId}: ${err && err.message ? err.message : err}`);
  }
  if (!reopened) {
    await discardCreated();
    return fail('not_found', `No completed Epic ${epicId} to reopen.`);
  }
  return { ok: true, session: reopened, events, alreadyOpen: false };
}

/**
 * @param {{ cwd: string, epicId: string, deps?: object }} opts
 */
function reopenEpic({ cwd, epicId, deps = {} } = {}) {
  const key = `${cwd}\0${epicId}`;
  const existing = inFlight.get(key);
  if (existing) return existing;
  const p = doReopen({ cwd, epicId, deps }).finally(() => inFlight.delete(key));
  inFlight.set(key, p);
  return p;
}

async function doReopenWithReason({ cwd, epicId, reason, by, deps }) {
  const result = await reopenEpic({ cwd, epicId, deps });
  if (!result.ok || result.alreadyOpen) return result;
  const appendEvent = deps.appendEvent || require('../../promptSessionEvents.cjs').appendResponseEventWithReason;
  const broadcastReopened = deps.broadcastReopened || require('../../promptSessionEvents.cjs').broadcastEpicReopened;
  const appended = await appendEvent(cwd, epicId, reason, {
    notice: 'session-reopened',
    reopenedBy: by === 'user' ? 'user' : 'scheduler',
  });
  // The session is open either way, so the window must still hear about it.
  if (!appended || !appended.ok) {
    console.error('[epicReopen] reopen reason not recorded', cwd, epicId, appended && appended.reason);
  }
  const index = readActiveIndex(cwd);
  const session = index.sessions[epicId] || result.session;
  const events = index.events[epicId] || result.events;
  broadcastReopened({ cwd, epicId, session, events });
  return { ok: true, session, events, alreadyOpen: false };
}

/**
 * Reopen a completed Epic from the main process: reopenEpic, one 'session-reopened' event
 * carrying `reason`, then a 'promptSessions:reopened' broadcast of what is on disk. An already
 * open Epic and a failed reopen return reopenEpic's own result, with no event or broadcast.
 * Concurrent calls for one Epic share one run, so the first caller's reason is the one kept.
 *
 * @param {{ cwd: string, epicId: string, reason: string, by?: 'user' | 'scheduler', deps?: object }} opts
 */
function reopenEpicWithReason({ cwd, epicId, reason, by = 'scheduler', deps = {} }) {
  const key = `${cwd}\0${epicId}`;
  const existing = reasonInFlight.get(key);
  if (existing) return existing;
  const p = doReopenWithReason({ cwd, epicId, reason, by, deps }).finally(() => reasonInFlight.delete(key));
  reasonInFlight.set(key, p);
  return p;
}

function registerEpicReopenHandlers() {
  const { ipcMain } = require('electron');
  const { validatePath } = require('../../config.cjs');
  const { schemas: s, validated: v } = require('../../ipcSchemas.cjs');
  ipcMain.handle(
    'promptSessions:reopen',
    v(s.promptSessionsReopen, ({ cwd, epicId }) => {
      validatePath(cwd);
      return reopenEpic({ cwd, epicId });
    }),
  );
}

module.exports = { reopenEpic, reopenEpicWithReason, registerEpicReopenHandlers };
