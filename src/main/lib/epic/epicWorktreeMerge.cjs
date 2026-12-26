'use strict';

/**
 * epicWorktreeMerge.cjs — entry point that folds an Epic's isolated git
 * worktree branch (gitWorktree.cjs's `integrateEpicBranch`, kind: 'epic')
 * back into its owning project's main tree (PRD 1034, third link of the
 * epic-worktree-isolation chain started by PRD 1032/1033).
 *
 * This is the ONLY point where that per-Epic isolation resolves back into
 * the shared tree (see gitWorktree.cjs's `integrateBranch` for the ff-only ->
 * linear replay -> merge-commit fallback -> abort-and-flag algorithm this
 * reuses verbatim, and scheduler-operations.md §5a for every case that still
 * writes a merge commit). It has two callers:
 *   - `markCompleted`'s merge-before-archive checkpoint (via
 *     `attemptMergeToMainInternal` in `src/renderer/state/promptSessions.ts`
 *     and the IPC handler below). The session is over, so on success the
 *     checkout and branch are torn down (cleanupEpicWorktree).
 *   - the `epic.merge` agent op (lib/agentOps/ops/epic.cjs), which can run in
 *     the middle of a session. For a live Epic it passes `keepCheckout`: the
 *     work lands, but the checkout and branch stay, because the session runs in
 *     that folder and its next turn cannot resume without it. After a replay
 *     the kept branch is moved to the landed commit (moveKeptCheckout), and
 *     every landing is marked (markKeptLanding) so the Changes view and the
 *     next review pin count only what the session does after it.
 *
 * On a real conflict, whichever caller, the
 * branch and worktree directory are left intact — never silently discarded
 * — so a human can still open a Terminal into `worktree.dir` (the spawn
 * resolution in epicSpawnCwd.cjs is status-aware: `needs_merge_resolution`
 * with an existing dir still lands there, while `merged`/`disabled` skip the
 * re-attach and fall back to the project cwd) and resolve it manually — the
 * branch and worktree dir are deliberately left intact so the human can merge
 * them from the command line.
 *
 * Before integrating, the Epic's dev-server preview (app-preview/) is stopped
 * — a backstop for any caller, since the renderer's markCompleted already
 * stops it — so no preview process outlives the worktree it runs in. A
 * failing stop is logged and never fails the merge.
 *
 * Also before integrating — whatever the outcome — the Epic's fork point and
 * tip (or a snapshot of its uncommitted edits) are pinned under
 * refs/sm-epic-review/ (pinEpicReviewRange), so the Changes view can still diff
 * the Epic after cleanupEpicWorktree or the boot reaper deletes its branch. A
 * pin failure is logged and never changes the merge result.
 */

const { integrateEpicBranch, cleanupEpicWorktree, reconcileWorktreeHead, pinEpicReviewRange } = require('../git/gitWorktree.cjs');
const { execGit, keptLandingKey } = require('../git/gitExec.cjs');
const { validatePath } = require('../../config.cjs');

// Lazy require: keeps app-preview (and electron) out of this module's load path.
async function defaultStopPreview(epicId) {
  const { getAppPreviewManager } = require('../app-preview/appPreviewIpc.cjs');
  await getAppPreviewManager().stop(epicId);
}

/** Commit sha of `ref` in `cwd`, or null. Never throws. */
async function readCommit(cwd, ref) {
  try {
    return (await execGit(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).trim() || null;
  } catch {
    return null;
  }
}

/**
 * Moves a kept checkout and its branch to the commit that landed on main, so
 * the session's next commits start from there. `landedTip` is the branch tip
 * read before the landing: if the live session has committed since, that commit
 * is not on main and a reset would drop it, so nothing moves. `--keep` makes
 * git refuse when an uncommitted edit would be overwritten. Never throws; the
 * work has already landed, so a refusal is only logged. Resolves true when the
 * branch is at `sha` afterwards.
 */
async function moveKeptCheckout({ dir, branch, epicId, landedTip, sha }) {
  const ref = `refs/heads/${branch}`;
  try {
    const tip = await readCommit(dir, ref);
    if (tip === sha) return true;
    if (!tip || tip !== landedTip) throw new Error(`${branch} moved during the merge`);
    const head = (await execGit(dir, ['symbolic-ref', '--quiet', 'HEAD'])).trim();
    if (head !== ref) throw new Error(`HEAD is on ${head}, not ${ref}`);
    await execGit(dir, ['reset', '--keep', sha]);
    return true;
  } catch (err) {
    const why = (err && (err.stderrText || err.message)) || String(err);
    console.log(`[epicWorktreeMerge] ${epicId}: kept checkout not moved to ${sha} (${why.trim()})`);
    return false;
  }
}

/** Marks where a kept branch starts again: its work up to `at` is on main. Never throws. */
async function markKeptLanding({ cwd, branch, epicId, at }) {
  if (!at) return;
  try {
    await execGit(cwd, ['config', '--local', keptLandingKey(branch), at]);
  } catch (err) {
    console.log(`[epicWorktreeMerge] ${epicId}: landing not marked (${(err && (err.stderrText || err.message)) || err})`);
  }
}

/**
 * mergeEpicToMainViaIpc(cwd, epicId, branch, dir, carriedPaths?, deps?) → Promise<MergeOutcome>
 *
 * `deps.stopPreview(epicId)` is injectable for tests; defaults to the app
 * preview manager's stop. `deps.keepCheckout` lands the work without removing
 * `dir` or `branch` (see the header).
 *
 * `MergeOutcome` is `{ ok: true, status: 'merged', integrated: boolean }` on
 * a clean merge (or a legitimate no-new-commits no-op — either way nothing
 * is left to resolve, so the worktree is cleaned up unless kept), or
 * `{ ok: false, status: 'needs_merge_resolution', reason: string }` on a
 * real conflict — never throws (integrateEpicBranch/cleanupEpicWorktree
 * never do either).
 */
async function mergeEpicToMainViaIpc(cwd, epicId, branch, dir, carriedPaths, deps = {}) {
  validatePath(cwd);
  const stopPreview = deps.stopPreview || defaultStopPreview;
  try {
    await stopPreview(epicId);
  } catch (err) {
    console.log(`[epicWorktreeMerge] ${epicId}: preview stop failed, merging anyway (${err && err.message ? err.message : err})`);
  }
  let rec = null;
  let pinned = false;
  if (dir) rec = await reconcileWorktreeHead({ cwd, dir, branch, key: epicId });
  try {
    const pin = await pinEpicReviewRange({ cwd, branch, dir });
    pinned = pin.ok;
    if (!pin.ok && pin.reason !== 'no changes') {
      console.log(`[epicWorktreeMerge] ${epicId}: review range not pinned (${pin.reason})`);
    }
  } catch (err) {
    console.log(`[epicWorktreeMerge] ${epicId}: review range not pinned (${err && err.message ? err.message : err})`);
  }
  if (dir) {
    if (rec && rec.action === 'diverged') {
      const reason = `worktree HEAD ${rec.finalHead} is not on ${branch}; commit pinned at ${rec.pinnedRef || 'no ref'} — resolve manually`;
      console.log(`[epicWorktreeMerge] ${epicId}: needs manual resolution (${reason})`);
      return { ok: false, status: 'needs_merge_resolution', reason };
    }
  }
  const keepCheckout = Boolean(deps.keepCheckout && dir);
  const landedTip = keepCheckout ? await readCommit(cwd, `refs/heads/${branch}`) : null;
  const outcome = await integrateEpicBranch({ cwd, branch, epicId, carriedPaths });
  if (!outcome.ok) {
    console.log(`[epicWorktreeMerge] ${epicId}: needs manual resolution (${outcome.reason})`);
    return { ok: false, status: 'needs_merge_resolution', reason: outcome.reason };
  }
  if (keepCheckout) {
    if (outcome.integrated && outcome.sha) {
      const moved = await moveKeptCheckout({ dir, branch, epicId, landedTip, sha: outcome.sha });
      // Without a review pin the old fork point is the only record of what just landed: keep it.
      if (pinned) await markKeptLanding({ cwd, branch, epicId, at: moved ? outcome.sha : landedTip });
    }
    return { ok: true, status: 'merged', integrated: outcome.integrated };
  }
  // Clean landing (ff-only, linear replay, or the merge-commit fallback),
  // or a legitimate no-new-commits no-op — either way the branch's content
  // is safely reflected (or was never ahead), so the checkout has nothing
  // left to guard.
  await cleanupEpicWorktree({ cwd, dir, branch, keepBranch: false });
  return { ok: true, status: 'merged', integrated: outcome.integrated };
}

function registerEpicWorktreeMergeHandlers() {
  const { ipcMain } = require('electron');
  const { schemas: s, validated: v } = require('../../ipcSchemas.cjs');
  ipcMain.handle(
    'promptSessions:merge-to-main',
    v(s.promptSessionsMergeToMain, ({ cwd, epicId, branch, dir, carriedPaths }) => mergeEpicToMainViaIpc(cwd, epicId, branch, dir, carriedPaths)),
  );
}

module.exports = { mergeEpicToMainViaIpc, registerEpicWorktreeMergeHandlers };
