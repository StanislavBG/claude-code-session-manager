/**
 * epicSpawnCwd.test.cjs — unit tests for resolveEpicSpawnCwd, the shared
 * spawn-cwd resolver both pty.cjs's Terminal spawn and chatRunner.cjs's
 * headless spawn use to point an Epic's actual child process at its
 * isolated git worktree (PRD 1033), while every other cwd usage stays the
 * real project cwd (see the module's own "ops-root hazard" header comment).
 *
 * Run: timeout 120 npx vitest run src/main/lib/epic/__tests__/epicSpawnCwd.test.cjs
 */

'use strict';

import { test, expect, vi } from 'vitest';
const { resolveEpicSpawnCwd, worktreeSpawnDir } = require('../epicSpawnCwd.cjs');

function stubReadActiveIndex(sessions) {
  return () => ({ sessions });
}

// resolveEpicSpawnCwd stats worktree.dir before returning it (a persisted
// path outlives its checkout across a reboot/tmp sweep, a clone onto another
// machine, or a manual prune). These fixtures name paths that don't exist on
// the test host, so inject a stat stub saying they do; the "vanished dir"
// tests at the bottom exercise the real fallback.
const statOk = () => ({ isDirectory: () => true });
const statGone = () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); };

test('returns worktree.dir when the matching Epic (by claudeSessionId) has one', () => {
  const result = resolveEpicSpawnCwd({
    cwd: '/projects/foo',
    claudeSessionId: 'sess-1',
    deps: {
      readActiveIndex: stubReadActiveIndex({
        'epic-1': {
          id: 'epic-1',
          claudeSessionId: 'sess-1',
          worktree: { dir: '/tmp/sm-epic-worktrees/abc/epic-1', branch: 'sm-epic/epic-1', baseCwd: '/projects/foo', status: 'active' },
        },
      }),
      statSync: statOk,
    },
  });
  expect(result).toBe('/tmp/sm-epic-worktrees/abc/epic-1');
});

test('falls back to cwd unchanged when the matching Epic has no worktree field', () => {
  const result = resolveEpicSpawnCwd({
    cwd: '/projects/foo',
    claudeSessionId: 'sess-1',
    deps: {
      readActiveIndex: stubReadActiveIndex({
        'epic-1': { id: 'epic-1', claudeSessionId: 'sess-1' },
      }),
    },
  });
  expect(result).toBe('/projects/foo');
});

test('falls back to cwd unchanged when no session matches claudeSessionId (non-Epic tab)', () => {
  const result = resolveEpicSpawnCwd({
    cwd: '/projects/foo',
    claudeSessionId: 'some-other-session',
    deps: {
      readActiveIndex: stubReadActiveIndex({
        'epic-1': {
          id: 'epic-1',
          claudeSessionId: 'sess-1',
          worktree: { dir: '/tmp/sm-epic-worktrees/abc/epic-1', branch: 'sm-epic/epic-1', baseCwd: '/projects/foo', status: 'active' },
        },
      }),
      statSync: statOk,
    },
  });
  expect(result).toBe('/projects/foo');
});

test('falls back to cwd unchanged when cwd or claudeSessionId is missing', () => {
  expect(resolveEpicSpawnCwd({ cwd: '/projects/foo', claudeSessionId: '' })).toBe('/projects/foo');
  expect(resolveEpicSpawnCwd({ cwd: '', claudeSessionId: 'sess-1' })).toBe('');
  expect(resolveEpicSpawnCwd({})).toBeUndefined();
});

test('returns worktree.dir for a conflicted (needs_merge_resolution) Epic too — same PTY-into-worktree path a human uses to resolve it manually (PRD 1034)', () => {
  const result = resolveEpicSpawnCwd({
    cwd: '/projects/foo',
    claudeSessionId: 'sess-1',
    deps: {
      readActiveIndex: stubReadActiveIndex({
        'epic-1': {
          id: 'epic-1',
          claudeSessionId: 'sess-1',
          worktree: {
            dir: '/tmp/sm-epic-worktrees/abc/epic-1',
            branch: 'sm-epic/epic-1',
            baseCwd: '/projects/foo',
            status: 'needs_merge_resolution',
          },
        },
      }),
      statSync: statOk,
    },
  });
  expect(result).toBe('/tmp/sm-epic-worktrees/abc/epic-1');
});

test('never throws when the active-index read itself throws — falls back to cwd', () => {
  const result = resolveEpicSpawnCwd({
    cwd: '/projects/foo',
    claudeSessionId: 'sess-1',
    deps: {
      readActiveIndex: () => { throw new Error('disk read failed'); },
    },
  });
  expect(result).toBe('/projects/foo');
});

// ─── persisted worktree.dir outliving its checkout (2026-08-13) ─────────────
//
// worktree.dir is an absolute os.tmpdir() path persisted onto the Epic record
// in active-index.json — a git-TRACKED file. It therefore routinely names a
// directory that no longer exists: /tmp is cleared on boot on most Linux
// distros and macOS (this host: `D /tmp 1777 root root 30d`), Epics are
// deliberately long-lived, and a clone on another machine carries a path built
// from the ORIGINAL machine's tmpdir and a sha1 of its project cwd. Handing
// that to node-pty/child_process as a spawn cwd fails the spawn outright, so
// the resolver falls back to the shared project tree instead.

const WORKTREE_SESSIONS = {
  'epic-1': {
    id: 'epic-1',
    claudeSessionId: 'sess-1',
    worktree: {
      dir: '/tmp/session-manager-epic-worktrees/deadbeef/epic-1',
      branch: 'sm-epic/epic-1',
      baseCwd: '/projects/foo',
      status: 'active',
    },
  },
};

test('falls back to the project cwd when the persisted worktree dir no longer exists (reboot / tmp sweep)', () => {
  const result = resolveEpicSpawnCwd({
    cwd: '/projects/foo',
    claudeSessionId: 'sess-1',
    deps: { readActiveIndex: stubReadActiveIndex(WORKTREE_SESSIONS), statSync: statGone },
  });
  expect(result).toBe('/projects/foo');
});

test('falls back when worktree.dir exists but is a FILE, not a directory', () => {
  const result = resolveEpicSpawnCwd({
    cwd: '/projects/foo',
    claudeSessionId: 'sess-1',
    deps: {
      readActiveIndex: stubReadActiveIndex(WORKTREE_SESSIONS),
      statSync: () => ({ isDirectory: () => false }),
    },
  });
  expect(result).toBe('/projects/foo');
});

test('a stat that throws something other than ENOENT still falls back rather than propagating', () => {
  const result = resolveEpicSpawnCwd({
    cwd: '/projects/foo',
    claudeSessionId: 'sess-1',
    deps: {
      readActiveIndex: stubReadActiveIndex(WORKTREE_SESSIONS),
      statSync: () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); },
    },
  });
  expect(result).toBe('/projects/foo');
});

test('a real, existing directory IS returned — the check gates on disk state, not on the field being set', () => {
  const os = require('node:os');
  const fs = require('node:fs');
  const realDir = fs.mkdtempSync(require('node:path').join(os.tmpdir(), 'sm-epicspawn-real-'));
  try {
    const result = resolveEpicSpawnCwd({
      cwd: '/projects/foo',
      claudeSessionId: 'sess-1',
      deps: {
        readActiveIndex: stubReadActiveIndex({
          'epic-1': { id: 'epic-1', claudeSessionId: 'sess-1', worktree: { dir: realDir, branch: 'b', baseCwd: '/projects/foo', status: 'active' } },
        }),
        // no statSync stub — exercises the real fs.statSync default
      },
    });
    expect(result).toBe(realDir);
  } finally {
    fs.rmSync(realDir, { recursive: true, force: true });
  }
});

// ─── spawn-side: a vanished worktree is restored at the SAME path, never swapped for cwd ───

test('restore:true re-attaches the worktree and returns the recorded dir (transcript encoding unchanged)', () => {
  const calls = [];
  const result = resolveEpicSpawnCwd({
    cwd: '/projects/foo',
    claudeSessionId: 'sess-1',
    deps: {
      readActiveIndex: stubReadActiveIndex(WORKTREE_SESSIONS),
      statSync: statGone,
      restore: true,
      restoreWorktree: (a) => { calls.push(a); return true; },
    },
  });
  expect(result).toBe('/tmp/session-manager-epic-worktrees/deadbeef/epic-1');
  expect(calls).toEqual([{ dir: '/tmp/session-manager-epic-worktrees/deadbeef/epic-1', branch: 'sm-epic/epic-1', baseCwd: '/projects/foo' }]);
});

test('restore:true with a failed restore returns the project cwd — never a dead recorded dir', () => {
  const result = resolveEpicSpawnCwd({
    cwd: '/projects/foo',
    claudeSessionId: 'sess-1',
    deps: { readActiveIndex: stubReadActiveIndex(WORKTREE_SESSIONS), statSync: statGone, restore: true, restoreWorktree: () => false },
  });
  expect(result).toBe('/projects/foo');
});

test('a merged Epic with a missing dir returns the project cwd and never attempts a restore', () => {
  const spy = vi.fn(() => true);
  for (const status of ['merged', 'disabled']) {
    const result = resolveEpicSpawnCwd({
      cwd: '/projects/foo',
      claudeSessionId: 'sess-1',
      deps: {
        readActiveIndex: stubReadActiveIndex({
          'epic-1': { id: 'epic-1', claudeSessionId: 'sess-1', worktree: { dir: '/tmp/session-manager-epic-worktrees/deadbeef/epic-1', branch: 'sm-epic/epic-1', status } },
        }),
        statSync: statGone,
        restore: true,
        restoreWorktree: spy,
      },
    });
    expect(result).toBe('/projects/foo');
  }
  expect(spy).not.toHaveBeenCalled();
});

test('an active Epic with a missing dir attempts a restore and returns the project cwd when it fails', () => {
  const spy = vi.fn(() => false);
  const result = resolveEpicSpawnCwd({
    cwd: '/projects/foo',
    claudeSessionId: 'sess-1',
    deps: {
      readActiveIndex: stubReadActiveIndex({
        'epic-1': { id: 'epic-1', claudeSessionId: 'sess-1', worktree: { dir: '/tmp/session-manager-epic-worktrees/deadbeef/epic-1', branch: 'sm-epic/epic-1', status: 'active' } },
      }),
      statSync: statGone,
      restore: true,
      restoreWorktree: spy,
    },
  });
  expect(spy).toHaveBeenCalledTimes(1);
  expect(result).toBe('/projects/foo');
});

test('a worktree record with no status key is restore-eligible and does not throw', () => {
  const spy = vi.fn(() => true);
  const result = resolveEpicSpawnCwd({
    cwd: '/projects/foo',
    claudeSessionId: 'sess-1',
    deps: {
      readActiveIndex: stubReadActiveIndex({
        'epic-1': { id: 'epic-1', claudeSessionId: 'sess-1', worktree: { dir: '/tmp/session-manager-epic-worktrees/deadbeef/epic-1', branch: 'sm-epic/epic-1' } },
      }),
      statSync: statGone,
      restore: true,
      restoreWorktree: spy,
    },
  });
  expect(spy).toHaveBeenCalledTimes(1);
  expect(result).toBe('/tmp/session-manager-epic-worktrees/deadbeef/epic-1');
});

test('restoreEpicWorktree refuses dirs outside an epic-worktrees segment and non sm-epic branches', () => {
  const { restoreEpicWorktree } = require('../epicSpawnCwd.cjs');
  expect(restoreEpicWorktree({ dir: '/etc/evil', branch: 'sm-epic/x', baseCwd: '/projects/foo' })).toBe(false);
  expect(restoreEpicWorktree({ dir: '/tmp/session-manager-epic-worktrees/a/b', branch: 'main; rm -rf', baseCwd: '/projects/foo' })).toBe(false);
  expect(restoreEpicWorktree({ dir: 'relative/session-manager-epic-worktrees/a', branch: 'sm-epic/x', baseCwd: '/projects/foo' })).toBe(false);
});

test('restoreEpicWorktree copies the external-include approval onto the restored dir', () => {
  const { restoreEpicWorktree } = require('../epicSpawnCwd.cjs');
  const fsx = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { execFileSync } = require('node:child_process');
  const saved = process.env.CLAUDE_CONFIG_DIR;
  const tmp = fsx.realpathSync(fsx.mkdtempSync(path.join(os.tmpdir(), 'sm-restore-incl-')));
  try {
    const repo = path.join(tmp, 'repo');
    fsx.mkdirSync(repo);
    const git = (args) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
    git(['init', '-q']);
    git(['-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-q', '--allow-empty', '-m', 'init']);
    git(['branch', 'sm-epic/r1']);
    const cfgDir = path.join(tmp, 'cfg');
    fsx.mkdirSync(cfgDir);
    const cfgFile = path.join(cfgDir, '.claude.json');
    fsx.writeFileSync(cfgFile, JSON.stringify({ projects: { [repo]: { hasClaudeMdExternalIncludesApproved: true } } }));
    process.env.CLAUDE_CONFIG_DIR = cfgDir;
    const dir = path.join(tmp, 'session-manager-epic-worktrees', 'r1');
    expect(restoreEpicWorktree({ dir, branch: 'sm-epic/r1', baseCwd: repo })).toBe(true);
    const entry = JSON.parse(fsx.readFileSync(cfgFile, 'utf8')).projects[dir];
    expect(entry.hasClaudeMdExternalIncludesApproved).toBe(true);
    expect(entry.hasClaudeMdExternalIncludesWarningShown).toBe(true);
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = saved;
    fsx.rmSync(tmp, { recursive: true, force: true });
  }
});

test('restoreEpicWorktree re-attaches a locked worktree whose dir was rm -rf\'d, and re-locks it', () => {
  const { restoreEpicWorktree } = require('../epicSpawnCwd.cjs');
  const fsx = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { execFileSync } = require('node:child_process');
  const tmp = fsx.realpathSync(fsx.mkdtempSync(path.join(os.tmpdir(), 'sm-restore-lock-')));
  try {
    const repo = path.join(tmp, 'repo');
    fsx.mkdirSync(repo);
    const git = (args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
    git(['init', '-q']);
    git(['-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-q', '--allow-empty', '-m', 'init']);
    git(['branch', 'sm-epic/l1']);
    const dir = path.join(tmp, 'session-manager-epic-worktrees', 'l1');
    git(['worktree', 'add', '-q', dir, 'sm-epic/l1']);
    git(['worktree', 'lock', dir]);
    fsx.rmSync(dir, { recursive: true, force: true });
    expect(restoreEpicWorktree({ dir, branch: 'sm-epic/l1', baseCwd: repo })).toBe(true);
    expect(fsx.statSync(dir).isDirectory()).toBe(true);
    const list = git(['worktree', 'list', '--porcelain']);
    const block = list.split('\n\n').find((b) => b.includes(`worktree ${dir}`));
    expect(block).toMatch(/^locked/m);
  } finally {
    fsx.rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── branch deleted too: rebuilt from the refs/sm-epic-review/ pin a merge leaves ───

function withPinRepo(fn) {
  const { restoreEpicWorktree } = require('../epicSpawnCwd.cjs');
  const fsx = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { execFileSync } = require('node:child_process');
  const tmp = fsx.realpathSync(fsx.mkdtempSync(path.join(os.tmpdir(), 'sm-restore-pin-')));
  try {
    const repo = path.join(tmp, 'repo');
    fsx.mkdirSync(repo);
    const git = (args, env = {}) => execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=T', ...args], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, ...env } }).trim();
    const commit = (file, date) => {
      fsx.writeFileSync(path.join(repo, file), `${file}\n`);
      git(['add', file]);
      git(['commit', '-q', '-m', file], date ? { GIT_COMMITTER_DATE: date } : {});
      return git(['rev-parse', 'HEAD']);
    };
    git(['init', '-q', '-b', 'main']);
    const base = commit('init.txt');
    /** One commit on a throwaway detached HEAD, pinned the way pinEpicReviewRange does. */
    const pin = (file, date) => {
      git(['checkout', '-q', '--detach', base]);
      const head = commit(file, date);
      git(['update-ref', `refs/sm-epic-review/p1/${head}/base`, base]);
      git(['update-ref', `refs/sm-epic-review/p1/${head}/head`, head]);
      git(['checkout', '-q', 'main']);
      return head;
    };
    const dir = path.join(tmp, 'session-manager-epic-worktrees', 'p1');
    const branchSha = () => { try { return git(['rev-parse', '--verify', '--quiet', 'refs/heads/sm-epic/p1']); } catch { return null; } };
    fn({ repo, git, commit, pin, dir, base, branchSha, fsx, restore: () => restoreEpicWorktree({ dir, branch: 'sm-epic/p1', baseCwd: repo }) });
  } finally {
    fsx.rmSync(tmp, { recursive: true, force: true });
  }
}

test('branch missing, pin landed by replay: branch is rebuilt at the project HEAD, checked out and locked', () => withPinRepo(({ git, commit, pin, dir, branchSha, restore }) => {
  const head = pin('work.txt');
  commit('other.txt');
  git(['cherry-pick', head]);
  const projectHead = git(['rev-parse', 'HEAD']);
  expect(projectHead).not.toBe(head);
  expect(restore()).toBe(true);
  expect(branchSha()).toBe(projectHead);
  const block = git(['worktree', 'list', '--porcelain']).split('\n\n').find((b) => b.includes(`worktree ${dir}`));
  expect(block).toContain('branch refs/heads/sm-epic/p1');
  expect(block).toMatch(/^locked/m);
}));

test('branch missing, pin already an ancestor of HEAD: branch is rebuilt at the project HEAD', () => withPinRepo(({ git, commit, pin, branchSha, restore }) => {
  git(['merge', '-q', '--ff-only', pin('work.txt')]);
  const projectHead = commit('later.txt');
  expect(restore()).toBe(true);
  expect(branchSha()).toBe(projectHead);
}));

test('branch missing, pin not landed: branch is rebuilt at the pinned head', () => withPinRepo(({ git, base, commit, pin, dir, branchSha, restore, fsx }) => {
  const head = pin('work.txt');
  commit('other.txt');
  expect(restore()).toBe(true);
  expect(branchSha()).toBe(head);
  expect(fsx.existsSync(`${dir}/work.txt`)).toBe(true);
  // The oldest reflog entry is what gitWorktree.cjs's resolveForkSha takes as the fork point.
  expect(git(['reflog', 'show', '--format=%H', 'refs/heads/sm-epic/p1', '--']).split('\n').pop()).toBe(base);
}));

test('branch missing, two pins: the newest by commit date is used', () => {
  // Both creation orders, so neither ref-name nor creation order can pass by luck.
  const dates = ['2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z'];
  for (const order of [dates, [...dates].reverse()]) {
    withPinRepo(({ pin, branchSha, restore }) => {
      const heads = order.map((d, i) => pin(`work${i}.txt`, d));
      expect(restore()).toBe(true);
      expect(branchSha()).toBe(heads[order.indexOf(dates[1])]);
    });
  }
});

test('branch missing, no pin for this Epic: false, and no branch is created', () => withPinRepo(({ git, base, branchSha, restore }) => {
  git(['update-ref', `refs/sm-epic-review/p10/${base}/head`, base]); // another Epic's pin
  expect(restore()).toBe(false);
  expect(branchSha()).toBe(null);
}));

test('an existing branch is re-attached where it is, even with a pin', () => withPinRepo(({ git, pin, base, branchSha, restore }) => {
  pin('work.txt');
  git(['branch', 'sm-epic/p1', base]);
  expect(restore()).toBe(true);
  expect(branchSha()).toBe(base);
}));

test('worktree add fails: the branch this call created is removed, an existing one is kept', () => withPinRepo(({ git, pin, dir, base, branchSha, restore, fsx }) => {
  pin('work.txt');
  fsx.mkdirSync(dir, { recursive: true });
  fsx.writeFileSync(`${dir}/in-the-way`, 'x'); // non-empty target → `worktree add` refuses
  expect(restore()).toBe(false);
  expect(branchSha()).toBe(null);
  git(['branch', 'sm-epic/p1', base]);
  expect(restore()).toBe(false);
  expect(branchSha()).toBe(base);
}));

// ─── pinned head is a snapshot of uncommitted work, or the range holds a merge commit ───

/** Pins base..head for Epic p1, the way pinEpicReviewRange does. */
function pinRange(git, base, head) {
  git(['update-ref', `refs/sm-epic-review/p1/${head}/base`, base]);
  git(['update-ref', `refs/sm-epic-review/p1/${head}/head`, head]);
}

/** A snapshot commit on `parent` (tracked edit of init.txt + new.txt), pinned as snapshotUncommittedWork leaves it. */
function pinSnapshot({ git, repo, base, fsx }, parent) {
  git(['checkout', '-q', '--detach', parent]);
  fsx.writeFileSync(`${repo}/init.txt`, 'edited\n');
  fsx.writeFileSync(`${repo}/new.txt`, 'new\n');
  git(['add', 'init.txt', 'new.txt']);
  git(['commit', '-q', '-m', 'sm: uncommitted work left in p1 worktree']);
  const sha = git(['rev-parse', 'HEAD']);
  const ref = `refs/sm-uncommitted/p1/${sha}`;
  git(['update-ref', ref, sha]);
  pinRange(git, base, sha);
  git(['checkout', '-q', 'main']);
  return { sha, ref };
}

/** Untrimmed porcelain lines: ' M' = unstaged edit, '??' = untracked. */
const statusOf = (dir) => require('node:child_process')
  .execFileSync('git', ['status', '--porcelain'], { cwd: dir, encoding: 'utf8' }).split('\n').filter(Boolean);

test('snapshot on landed work: branch at the project HEAD, edits come back uncommitted and unstaged', () => withPinRepo((r) => {
  const { git, commit, pin, dir, branchSha, restore, fsx } = r;
  const work = pin('work.txt', '2026-01-01T00:00:00Z');
  pinSnapshot(r, work);
  commit('other.txt');
  git(['cherry-pick', work]);
  const projectHead = git(['rev-parse', 'HEAD']);
  expect(restore()).toBe(true);
  expect(branchSha()).toBe(projectHead);
  expect(statusOf(dir)).toEqual([' M init.txt', '?? new.txt']);
  expect(fsx.readFileSync(`${dir}/init.txt`, 'utf8')).toBe('edited\n');
  expect(fsx.readFileSync(`${dir}/new.txt`, 'utf8')).toBe('new\n');
}));

test('snapshot with no committed work: branch at the project HEAD, edits uncommitted', () => withPinRepo((r) => {
  pinSnapshot(r, r.base);
  const projectHead = r.commit('other.txt');
  expect(r.restore()).toBe(true);
  expect(r.branchSha()).toBe(projectHead);
  expect(statusOf(r.dir)).toEqual([' M init.txt', '?? new.txt']);
}));

test('snapshot on unlanded work: branch at the snapshot\'s parent, edits uncommitted', () => withPinRepo((r) => {
  const work = r.pin('work.txt', '2026-01-01T00:00:00Z');
  pinSnapshot(r, work);
  r.commit('other.txt');
  expect(r.restore()).toBe(true);
  expect(r.branchSha()).toBe(work);
  expect(statusOf(r.dir)).toEqual([' M init.txt', '?? new.txt']);
  expect(r.git(['reflog', 'show', '--format=%H', 'refs/heads/sm-epic/p1', '--']).split('\n').pop()).toBe(r.base);
}));

test('snapshot that conflicts with HEAD: clean checkout, still true, and the log names the ref', () => withPinRepo((r) => {
  const { ref } = pinSnapshot(r, r.base);
  r.fsx.writeFileSync(`${r.repo}/init.txt`, 'main moved on\n');
  r.git(['commit', '-q', '-am', 'moved']);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    expect(r.restore()).toBe(true);
    expect(log.mock.calls.filter(([l]) => l.includes(ref))).toHaveLength(1);
  } finally { log.mockRestore(); }
  expect(r.branchSha()).toBe(r.git(['rev-parse', 'main']));
  expect(statusOf(r.dir)).toEqual([]);
  expect(r.fsx.readFileSync(`${r.dir}/init.txt`, 'utf8')).toBe('main moved on\n');
}));

test('snapshot is not applied when the branch still existed', () => withPinRepo((r) => {
  pinSnapshot(r, r.base);
  r.git(['branch', 'sm-epic/p1', r.base]);
  expect(r.restore()).toBe(true);
  expect(statusOf(r.dir)).toEqual([]);
}));

/** Epic work + a merge of main's side commit, whose merge commit alone adds merge-only.txt. */
function pinMerge({ git, repo, base, commit, fsx }) {
  const side = commit('side.txt');
  git(['checkout', '-q', '--detach', base]);
  const work = commit('work.txt');
  git(['merge', '-q', '--no-ff', '--no-commit', side]);
  fsx.writeFileSync(`${repo}/merge-only.txt`, 'only here\n');
  git(['add', 'merge-only.txt']);
  git(['commit', '-q', '-m', 'merge']);
  const head = git(['rev-parse', 'HEAD']);
  pinRange(git, base, head);
  git(['checkout', '-q', 'main']);
  git(['cherry-pick', work]);
  return head;
}

test('merge commit whose own content never landed: branch at the pinned head', () => withPinRepo((r) => {
  const head = pinMerge(r);
  expect(r.restore()).toBe(true);
  expect(r.branchSha()).toBe(head);
  expect(r.fsx.existsSync(`${r.dir}/merge-only.txt`)).toBe(true);
}));

test('merge commit whose content is all on HEAD: branch at the project HEAD', () => withPinRepo((r) => {
  pinMerge(r);
  r.fsx.writeFileSync(`${r.repo}/merge-only.txt`, 'only here\n');
  r.git(['add', 'merge-only.txt']);
  r.git(['commit', '-q', '-m', 'landed by hand']);
  const projectHead = r.commit('later.txt');
  expect(r.restore()).toBe(true);
  expect(r.branchSha()).toBe(projectHead);
}));

// ─── project in a subfolder of its repo: launch in <dir>/<subdir> ───

const WT_DIR = '/tmp/session-manager-epic-worktrees/deadbeef/epic-1';
const resolveSub = (subdir, deps) => resolveEpicSpawnCwd({
  cwd: '/projects/foo',
  claudeSessionId: 'sess-1',
  deps: {
    readActiveIndex: stubReadActiveIndex({
      'epic-1': { id: 'epic-1', claudeSessionId: 'sess-1', worktree: { ...WORKTREE_SESSIONS['epic-1'].worktree, ...(subdir === undefined ? {} : { subdir }) } },
    }),
    ...deps,
  },
});

test('subdir present: returns the project folder inside the worktree', () => {
  expect(resolveSub('packages/app', { statSync: statOk })).toBe(`${WT_DIR}/packages/app`);
});

test('subdir absent, or missing on disk: returns the worktree top', () => {
  expect(resolveSub(undefined, { statSync: statOk })).toBe(WT_DIR);
  expect(resolveSub('packages/app', { statSync: (p) => (p === WT_DIR ? statOk() : statGone()) })).toBe(WT_DIR);
});

test('worktreeSpawnDir: a subdir that is empty, absolute, contains .. or is not a string falls back to dir', () => {
  for (const subdir of ['', '/etc', '..', '../x', 'a/../../x', 'a/..', 'a\\..\\b', 7, null]) {
    expect(worktreeSpawnDir({ dir: WT_DIR, subdir }, statOk)).toBe(WT_DIR);
  }
  // '..' only counts as a whole segment.
  expect(worktreeSpawnDir({ dir: WT_DIR, subdir: 'a..b' }, statOk)).toBe(`${WT_DIR}/a..b`);
});

test('restore: re-attaches at worktree.dir and launches in the subdir', () => {
  const live = new Set();
  const calls = [];
  const result = resolveSub('packages/app', {
    statSync: (p) => (live.has(p) ? statOk() : statGone()),
    restore: true,
    restoreWorktree: (a) => { calls.push(a.dir); live.add(WT_DIR); live.add(`${WT_DIR}/packages/app`); return true; },
  });
  expect(calls).toEqual([WT_DIR]);
  expect(result).toBe(`${WT_DIR}/packages/app`);
});
