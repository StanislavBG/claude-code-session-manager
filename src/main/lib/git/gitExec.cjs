/**
 * gitExec.cjs — shared `git` exec primitive + worktree-porcelain parser.
 *
 * Consolidates three near-duplicate `execGit` helpers that grew up
 * independently (gitWorktree.cjs, branchSweep.cjs, scheduler.cjs's
 * `execGitAt`) into one implementation. Deliberately has ZERO requires of
 * electron, scheduler.cjs, or gitWorktree.cjs — gitWorktree.cjs's own
 * comment (near its `unquotePorcelainPath`) notes scheduler.cjs requires
 * gitWorktree.cjs, so anything gitWorktree.cjs or scheduler.cjs needs to
 * share must live BELOW both in the require graph, never above. This file
 * is that floor.
 *
 * Always `execFile('git', ...)` with an argv array — never a shell string,
 * never `shell: true`.
 */
'use strict';

const { execFile } = require('node:child_process');

/**
 * execGit(cwd, args, opts?) → Promise<string> (stdout)
 *
 * `opts.timeout` (default 20_000ms), `opts.maxBuffer` (node's own execFile
 * default when omitted), `opts.env` (merged over `process.env`, never
 * replacing it — so PATH/HOME etc. survive). Rejects with the raw execFile
 * error, decorated with `err.stderrText` and `err.stdoutText` — some git
 * subcommands (e.g. `diff --no-index`) exit non-zero to mean "found a
 * difference", not "failed", so callers that need the output back can
 * recover it off the rejected error rather than losing it.
 */
function execGit(cwd, args, opts = {}) {
  const { timeout = 20_000, maxBuffer, env } = opts;
  const execOpts = {
    cwd,
    timeout,
    windowsHide: true,
    encoding: 'utf8',
  };
  if (maxBuffer !== undefined) execOpts.maxBuffer = maxBuffer;
  if (env) execOpts.env = { ...process.env, ...env };
  return new Promise((resolve, reject) => {
    execFile('git', args, execOpts, (err, stdout, stderr) => {
      if (err) {
        err.stderrText = stderr;
        err.stdoutText = stdout;
        reject(err);
        return;
      }
      resolve(stdout || '');
    });
  });
}

/** Parse `git worktree list --porcelain` into `[{ worktree, branch }]`. */
function parseWorktreePorcelain(text) {
  const entries = [];
  let cur = null;
  for (const line of String(text || '').split('\n')) {
    if (line.startsWith('worktree ')) {
      cur = { worktree: line.slice('worktree '.length).trim(), branch: null };
      entries.push(cur);
    } else if (line.startsWith('branch ') && cur) {
      cur.branch = line.slice('branch '.length).trim().replace(/^refs\/heads\//, '');
    }
  }
  return entries;
}

/**
 * Namespace for durable pins on commits a checkout holds but no branch does
 * (a job that left its branch via `git checkout HEAD~0` then committed).
 * Deliberately NOT under refs/heads/sm-job: branchSweep.cjs merges that
 * namespace forward and deletes it, which would silently drop the pin. A
 * ref outside refs/heads, refs/tags and refs/remotes is still a GC root but
 * invisible to branch listings and sweeps.
 */
const STRANDED_REF_PREFIX = 'refs/sm-stranded/';

/**
 * Namespace for snapshot commits of a checkout's UNCOMMITTED work, taken just
 * before the checkout is removed (gitWorktree.snapshotUncommittedWork). Same
 * outside-refs/heads reasoning as STRANDED_REF_PREFIX.
 */
const UNCOMMITTED_REF_PREFIX = 'refs/sm-uncommitted/';

/**
 * Namespace for an Epic's review range: refs/sm-epic-review/<epicId>/<tipSha>/
 * {base,head}, pinned before its sm-epic/<id> branch is deleted so a completed
 * Epic can still be diffed (gitWorktree.pinEpicReviewRange). Outside
 * refs/heads: a GC root that branch listings and branchSweep never touch.
 */
const EPIC_REVIEW_REF_PREFIX = 'refs/sm-epic-review/';

/**
 * Config key marking where a live Epic's kept branch starts again after
 * `epic.merge` landed it (epicWorktreeMerge.cjs): everything up to that commit
 * is on main, so gitWorktree.resolveForkSha counts from there. Branch config,
 * not a ref: `git branch -D` drops it with the branch whoever deletes it, and
 * no `git log --all` credit scan sees it.
 */
const keptLandingKey = (/** @type {string} */ branch) => `branch.${branch}.smKeptLanding`;

module.exports = { execGit, parseWorktreePorcelain, STRANDED_REF_PREFIX, UNCOMMITTED_REF_PREFIX, EPIC_REVIEW_REF_PREFIX, keptLandingKey };
