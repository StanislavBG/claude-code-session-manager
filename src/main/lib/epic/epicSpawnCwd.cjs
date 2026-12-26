'use strict';

/**
 * epicSpawnCwd.cjs — resolves the cwd a child process spawned FOR an Epic's
 * session should actually launch in: the Epic's isolated `git worktree`
 * checkout (`worktree.dir`, or the project's `worktree.subdir` inside it)
 * when one was created for it, else the Epic's
 * real project cwd unchanged (PRD 1033, wiring the primitives PRD 1032
 * built).
 *
 * Mirrors agentModelResolve.cjs's `findAgentTypeByClaudeSessionId` shape and
 * reuses the same join: an Epic-backed pty.cjs tab / chatRunner.cjs run is
 * keyed by `claudeSessionId` (Tab ID = claudeSessionId, CLAUDE.md), so the
 * matching PromptSession record — and its `worktree` field, when present —
 * is found by scanning `cwd`'s own active-index.json for that id. Plain sync
 * fs (via epicMint.cjs's readActiveIndex), no Electron deps, so callers can
 * use it from a synchronous spawn path without restructuring into async.
 *
 * ---------- the ops-root hazard (read before touching cwd plumbing) --------
 *
 * This resolves ONLY the value a caller hands to a child process's own `cwd`
 * spawn option. `cwd` itself — used for every ops-root read/write
 * (active-index.json, prompt-sessions, scheduler state, opsErrorLog, model
 * resolution) — must keep flowing unchanged everywhere else; see
 * gitWorktree.cjs's own header comment for the full incident history this
 * invariant guards against. Never substitute this function's return value
 * for `cwd` outside a literal spawn-cwd argument.
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { readActiveIndex } = require('./epicMint.cjs');
const { EPIC_REVIEW_REF_PREFIX, UNCOMMITTED_REF_PREFIX } = require('../git/gitExec.cjs');

/**
 * True when `dir` is a directory that exists RIGHT NOW.
 *
 * `worktree.dir` is an absolute path under os.tmpdir() that gets PERSISTED
 * onto the Epic record in active-index.json — a file this project tracks in
 * git. It therefore outlives the checkout it names, in three ordinary ways:
 *
 *   1. Reboot / tmp sweep. Most Linux distros and macOS clear /tmp on boot
 *      (this host: `D /tmp 1777 root root 30d` in tmpfiles.d — `D` clears at
 *      boot AND ages entries out at 30d). Epics are deliberately long-lived
 *      (that is exactly why the epic kind has no short-lived cap and why boot
 *      reconciliation spares still-active Epics), so an active Epic routinely
 *      outlives its own checkout.
 *   2. Another machine. active-index.json is committed, so a clone carries a
 *      worktree.dir naming a path built from the ORIGINAL machine's tmpdir and
 *      a sha1 of the ORIGINAL machine's project cwd. It cannot exist here.
 *   3. Manual cleanup — `git worktree prune`, an rm -rf, a disk-space sweep.
 *
 * Without this check the spawn path handed a vanished directory straight to
 * node-pty / child_process as its cwd, which fails the spawn outright: the
 * Epic's Terminal and Chat both break with an opaque ENOENT instead of simply
 * falling back to the project's shared tree the way every other failure mode
 * in this chain does.
 */
function isUsableDir(dir, statImpl) {
  try {
    return statImpl(dir).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The project's folder inside a worktree record, built lexically (no disk access): `<dir>/<subdir>`
 * for a project that is a subfolder of its repo, else `dir`. A subdir that is not a plain relative
 * path is ignored — the record is a git-tracked file, so it must not be able to name a folder
 * outside the checkout.
 */
function worktreeProjectPath(worktree) {
  const { dir, subdir } = worktree;
  if (typeof subdir !== 'string' || !subdir || path.isAbsolute(subdir)) return dir;
  if (subdir.split(/[\\/]/).includes('..')) return dir;
  return path.join(dir, subdir);
}

/**
 * The folder a session launches from inside its worktree: worktreeProjectPath when it exists on
 * disk, else the worktree top. `worktree.dir` itself stays the folder git commands use.
 * @param {{ dir: string, subdir?: string }} worktree
 * @returns {string}
 */
function worktreeSpawnDir(worktree, statSync = fs.statSync) {
  const target = worktreeProjectPath(worktree);
  return target !== worktree.dir && isUsableDir(target, statSync) ? target : worktree.dir;
}

/**
 * Is everything in base..head already on HEAD under other commits? `git cherry` answers per commit
 * but skips merge commits, so a range that holds one is judged by content: merging it into HEAD
 * must change nothing. A conflict, or a git without `merge-tree --write-tree`, means not landed.
 */
function contentLanded(git, base, head) {
  if (git(['rev-list', '--merges', '--max-count=1', head, `^${base || 'HEAD'}`])) {
    try {
      return git(['merge-tree', '--write-tree', 'HEAD', head]) === git(['rev-parse', 'HEAD^{tree}']);
    } catch { return false; }
  }
  return !git(['cherry', 'HEAD', head, ...(base ? [base] : [])]).split('\n').some((l) => l.startsWith('+'));
}

/**
 * Put a snapshot's edits into `dir`, a checkout this restore has just made, as unstaged changes. If
 * they do not apply, the checkout goes back to its branch tip and the log names the ref that still
 * holds them. Never throws.
 */
function applySnapshot({ dir, snapshot }) {
  const run = (args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore', timeout: 15_000 });
  try {
    run(['cherry-pick', '--no-commit', snapshot.sha]);
    run(['reset', '-q']);
  } catch {
    try { run(['reset', '-q', '--hard']); } catch { /* best-effort */ }
    console.log(`[epicSpawnCwd] uncommitted edits did not apply to the restored worktree (${dir}); they are kept at ${snapshot.ref}`);
  }
}

/**
 * Make sure refs/heads/<branch> exists, rebuilding a deleted one from the Epic's newest review pin
 * (gitWorktree.cjs's pinEpicReviewRange leaves one at every merge). The branch starts at the
 * project's HEAD when the pinned work is already there, else at the pinned head so nothing that did
 * not land is lost. When the pinned head is a snapshot of uncommitted edits, the pinned work is its
 * parent and the snapshot is handed back for the caller to apply: as a commit on the branch, the
 * next merge would land it. An existing branch is never moved. Sync + bounded; never throws.
 * @returns {{ state: 'exists'|'created', snapshot: { sha: string, ref: string }|null }|null}
 *   null = no branch: no pin, or git gave no clear answer.
 */
function ensureEpicBranch({ branch, baseCwd }) {
  const git = (args) => execFileSync('git', args, { cwd: baseCwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000 }).trim();
  /** Exit 0 → true, exit 1 → false; anything else (timeout, no repo, bad object) throws. */
  const ask = (args) => {
    try { git(args); return true; } catch (e) {
      if (/** @type {any} */ (e)?.status === 1) return false;
      throw e;
    }
  };
  let created = false;
  try {
    const ref = `refs/heads/${branch}`;
    if (ask(['rev-parse', '--verify', '--quiet', ref])) return { state: 'exists', snapshot: null };
    const prefix = `${EPIC_REVIEW_REF_PREFIX}${branch.slice('sm-epic/'.length)}/`;
    const pins = git(['for-each-ref', '--sort=-committerdate', '--format=%(refname) %(objectname)', prefix])
      .split('\n').filter(Boolean).map((l) => l.split(' '));
    const newest = pins.find(([name]) => name.endsWith('/head'));
    if (!newest) return null;
    const [headRef, pinned] = newest;
    const base = pins.find(([name]) => name === headRef.replace(/head$/, 'base'))?.[1];
    const snapshotRef = git(['for-each-ref', '--points-at', pinned, '--format=%(refname)', UNCOMMITTED_REF_PREFIX]).split('\n')[0];
    const snapshot = snapshotRef ? { sha: pinned, ref: snapshotRef } : null;
    const head = snapshot ? git(['rev-parse', '--verify', `${pinned}^`]) : pinned;
    const landed = head === base // only uncommitted edits, no commits
      || ask(['merge-base', '--is-ancestor', head, 'HEAD'])
      || contentLanded(git, base, head);
    const start = landed ? git(['rev-parse', '--verify', 'HEAD^{commit}']) : (base || head);
    git(['branch', branch, start]);
    created = true;
    // resolveForkSha (gitWorktree.cjs) reads a branch's oldest reflog entry as its fork point, so
    // unlanded work is created at its base and then advanced; else it would look already forked-from.
    if (!landed && start !== head) git(['update-ref', '-m', 'restored from Epic review pin', ref, head, start]);
    return { state: 'created', snapshot };
  } catch {
    if (created) { try { git(['branch', '-D', branch]); } catch { /* best-effort */ } }
    return null;
  }
}

/**
 * Re-attach `branch` at `dir` (`git worktree add`), rebuilding the branch first when it was deleted
 * (ensureEpicBranch). Sync + bounded; never throws. `dir` comes from
 * a git-tracked file, so it is only honoured when it sits in a `session-manager-epic-worktrees`
 * segment and the branch is an `sm-epic/` one — nothing else may be materialised from that record.
 * @returns {boolean} true when `dir` now exists as a checkout.
 */
function restoreEpicWorktree({ dir, branch, baseCwd }) {
  try {
    if (!path.isAbsolute(dir) || !path.isAbsolute(baseCwd)) return false;
    if (!path.resolve(dir).split(path.sep).includes('session-manager-epic-worktrees')) return false;
    if (typeof branch !== 'string' || !/^sm-epic\/[A-Za-z0-9._-]+$/.test(branch)) return false;
    const run = (args) => execFileSync('git', args, { cwd: baseCwd, stdio: 'ignore', timeout: 15_000 });
    run(['worktree', 'prune']);
    // A locked admin entry survives prune even when its dir is gone and blocks `worktree add`.
    try { run(['worktree', 'unlock', dir]); } catch { /* not locked / no entry */ }
    run(['worktree', 'prune']); // now the unlocked stale entry goes too
    const ensured = ensureEpicBranch({ branch, baseCwd });
    if (!ensured) return false;
    try {
      run(['worktree', 'add', dir, branch]);
    } catch {
      // Remove only a branch this call made. (`-D` refuses one a checkout already holds.)
      if (ensured.state === 'created') run(['branch', '-D', branch]);
      return false;
    }
    if (ensured.snapshot) applySnapshot({ dir, snapshot: ensured.snapshot });
    require('../claude/claudeJsonApproval.cjs').copyExternalIncludeApprovalSync({ fromPath: baseCwd, toPath: dir });
    try { run(['worktree', 'lock', '--reason', 'Session Manager Epic is live; Session Manager unlocks it on merge/teardown', dir]); } catch { /* best-effort */ }
    return isUsableDir(dir, fs.statSync);
  } catch {
    return false;
  }
}

/**
 * @param {{ cwd: string, claudeSessionId: string, deps?: object }} opts
 * @returns {string} worktreeSpawnDir() when `worktree.dir` exists (or was just restored), else `cwd`.
 *   Never a nonexistent path. The transcript-split hazard is guarded by
 *   epicSpawnPlan.cjs's reachability check, not by returning a dead path.
 */
function resolveEpicSpawnCwd({ cwd, claudeSessionId, deps = {} } = {}) {
  if (!cwd || !claudeSessionId) return cwd;
  try {
    const load = deps.readActiveIndex || readActiveIndex;
    const statSync = deps.statSync || fs.statSync;
    const { sessions } = load(cwd);
    for (const session of Object.values(sessions)) {
      if (session && session.claudeSessionId === claudeSessionId) {
        const dir = session.worktree?.dir;
        if (!dir) return cwd;
        if (!isUsableDir(dir, statSync)) {
          // The checkout is gone. A merged/disabled Epic's checkout was removed on purpose
          // (epicWorktreeMerge.cjs cleans up with keepBranch:false), so it is not brought
          // back. Otherwise (spawn side only) re-attach the Epic's branch — rebuilt from
          // its review pin if it was deleted — at the SAME recorded path so the transcript
          // encoding is unchanged. Read-side callers (no `restore`) never mutate git state.
          const st = session.worktree?.status;
          const restorable = st !== 'merged' && st !== 'disabled';
          if (deps.restore && restorable) {
            const restored = (deps.restoreWorktree || restoreEpicWorktree)({ dir, branch: session.worktree?.branch, baseCwd: cwd });
            if (restored) {
              console.log(`[epicSpawnCwd] worktree dir gone (${dir}) — restored at same path`);
              return worktreeSpawnDir(session.worktree, statSync);
            }
            console.log(`[epicSpawnCwd] worktree dir gone (${dir}) — restore failed; falling back to ${cwd}`);
          } else if (deps.restore) {
            console.log(`[epicSpawnCwd] worktree dir gone (${dir}) — checkout was removed on ${st}; restore correctly skipped, falling back to ${cwd}`);
          } else {
            console.log(`[epicSpawnCwd] worktree dir gone (${dir}) — read-side falls back to ${cwd}`);
          }
          // Always a REAL directory; epicSpawnPlan.cjs refuses when the transcript is not
          // visible from this cwd, so this cannot silently fork a transcript.
          return cwd;
        }
        return worktreeSpawnDir(session.worktree, statSync);
      }
    }
  } catch {
    return cwd;
  }
  return cwd;
}

module.exports = { resolveEpicSpawnCwd, restoreEpicWorktree, worktreeProjectPath, worktreeSpawnDir };
