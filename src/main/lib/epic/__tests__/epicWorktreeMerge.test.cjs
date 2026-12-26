/**
 * epicWorktreeMerge.test.cjs — unit tests for the
 * 'promptSessions:merge-to-main' IPC handler (lib/epic/epicWorktreeMerge.cjs),
 * PRD 1034: where an Epic's isolated git worktree branch
 * (PRD 1032/1033) resolves back into its owning project's main tree.
 *
 * Exercises the handler the same way index.cjs wires it — schema validation
 * (ipcSchemas.cjs's `validated` wrapper) in front of the business logic,
 * mirroring epicWorktreeMint.test.cjs's pattern.
 *
 * Run: timeout 120 npx vitest run src/main/lib/epic/__tests__/epicWorktreeMerge.test.cjs
 */

'use strict';

import { test, expect, afterEach, vi } from 'vitest';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { schemas, validated } = require('../../../ipcSchemas.cjs');
const { mergeEpicToMainViaIpc } = require('../epicWorktreeMerge.cjs');
const { restoreEpicWorktree } = require('../epicSpawnCwd.cjs');
const { getEpicChanges } = require('../epicChanges.cjs');
const gitWorktree = require('../../git/gitWorktree.cjs');
const config = require('../../../config.cjs');

const handler = validated(schemas.promptSessionsMergeToMain, ({ cwd, epicId, branch, dir }) =>
  mergeEpicToMainViaIpc(cwd, epicId, branch, dir),
);

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(['init', '-q'], dir);
  git(['config', 'user.email', 'test@example.com'], dir);
  git(['config', 'user.name', 'Test'], dir);
  fs.writeFileSync(path.join(dir, 'README.md'), 'hello\n', 'utf8');
  git(['add', '-A'], dir);
  git(['commit', '-q', '-m', 'initial'], dir);
}

const tmpDirs = [];
afterEach(async () => {
  gitWorktree._resetActiveWorktreeCountForTests('epic', 0);
  while (tmpDirs.length) {
    const d = tmpDirs.pop();
    try { await gitWorktree.reconcileWorktreesOnBoot([d], { kind: 'epic' }); } catch { /* ignore */ }
    await fsp.rm(d, { recursive: true, force: true });
  }
});

async function mkRepoCwd() {
  const cwd = await fsp.mkdtemp(path.join(os.tmpdir(), 'sm-epicworktreemerge-'));
  initRepo(cwd);
  config.addAllowedRoot(cwd);
  tmpDirs.push(cwd);
  return cwd;
}

test('a clean ff-only merge succeeds and cleans up the worktree checkout', async () => {
  const cwd = await mkRepoCwd();
  const created = await gitWorktree.createEpicWorktree({ cwd, epicId: 'epic-merge-clean' });
  expect(created.ok).toBe(true);

  fs.writeFileSync(path.join(created.dir, 'epic-note.txt'), 'epic work\n', 'utf8');
  git(['add', '-A'], created.dir);
  git(['commit', '-q', '-m', 'epic edits'], created.dir);

  const result = await handler(null, { cwd, epicId: 'epic-merge-clean', branch: created.branch, dir: created.dir });

  expect(result).toEqual({ ok: true, status: 'merged', integrated: true });
  // Checkout removed, content landed on the main tree.
  expect(fs.existsSync(created.dir)).toBe(false);
  expect(fs.existsSync(path.join(cwd, 'epic-note.txt'))).toBe(true);
  const branches = git(['branch', '--list', created.branch], cwd);
  expect(branches.trim()).toBe('');
});

test('a real conflicting change leaves branch + worktree dir intact and returns needs_merge_resolution', async () => {
  const cwd = await mkRepoCwd();
  const created = await gitWorktree.createEpicWorktree({ cwd, epicId: 'epic-merge-conflict' });
  expect(created.ok).toBe(true);

  // Same line, two divergent edits — a genuine content conflict.
  fs.writeFileSync(path.join(created.dir, 'README.md'), 'epic changed this line\n', 'utf8');
  git(['add', '-A'], created.dir);
  git(['commit', '-q', '-m', 'epic edits README'], created.dir);

  fs.writeFileSync(path.join(cwd, 'README.md'), 'main tree changed this line\n', 'utf8');
  git(['add', '-A'], cwd);
  git(['commit', '-q', '-m', 'main tree edits README'], cwd);

  const result = await handler(null, { cwd, epicId: 'epic-merge-conflict', branch: created.branch, dir: created.dir });

  expect(result.ok).toBe(false);
  expect(result.status).toBe('needs_merge_resolution');
  expect(result.reason).toMatch(/conflict|merge failed/i);

  // Never silently discarded: the checkout and its branch both survive.
  expect(fs.existsSync(created.dir)).toBe(true);
  const branches = git(['branch', '--list', created.branch], cwd);
  expect(branches.trim()).not.toBe('');
  // The main tree itself is left clean (no half-applied merge).
  const status = git(['status', '--porcelain'], cwd);
  expect(status.trim()).toBe('');
});

test('a cwd outside every allowed root is rejected before anything is merged', async () => {
  const unregistered = await fsp.mkdtemp(path.join(os.tmpdir(), 'sm-epicworktreemerge-unregistered-'));
  initRepo(unregistered);
  tmpDirs.push(unregistered);

  await expect(
    handler(null, { cwd: unregistered, epicId: 'epic-merge-x', branch: 'sm-epic/epic-merge-x', dir: '/tmp/whatever' }),
  ).rejects.toThrow(/outside allowed boundaries/);
});

test('a request with a malformed branch name is rejected by ipcSchemas validation', async () => {
  const cwd = await mkRepoCwd();
  // `validated()` parses BEFORE calling the handler, so a schema rejection is
  // a synchronous throw, not a rejected promise (ipcSchemas.cjs:851-856 —
  // Electron's IPC harness is what turns it into a rejection at the boundary).
  // Same assertion style as promptSessionsCreateEpicHandler.test.cjs:86-106.
  expect(
    () => handler(null, { cwd, epicId: 'epic-merge-y', branch: 'not-an-epic-branch', dir: '/tmp/whatever' }),
  ).toThrow();
});

test('a commit made on a detached worktree HEAD is reconciled into the Epic branch and lands', async () => {
  const cwd = await mkRepoCwd();
  const created = await gitWorktree.createEpicWorktree({ cwd, epicId: 'epic-merge-detached' });
  expect(created.ok).toBe(true);
  git(['checkout', '-q', '--detach'], created.dir);
  fs.writeFileSync(path.join(created.dir, 'detached.txt'), 'detached work\n', 'utf8');
  git(['add', '-A'], created.dir);
  git(['commit', '-q', '-m', 'detached commit'], created.dir);

  const result = await handler(null, { cwd, epicId: 'epic-merge-detached', branch: created.branch, dir: created.dir });

  expect(result).toEqual({ ok: true, status: 'merged', integrated: true });
  expect(fs.existsSync(path.join(cwd, 'detached.txt'))).toBe(true);
});

test('a diverged worktree HEAD is refused with the checkout and branch intact', async () => {
  const cwd = await mkRepoCwd();
  const created = await gitWorktree.createEpicWorktree({ cwd, epicId: 'epic-merge-diverged' });
  expect(created.ok).toBe(true);
  fs.writeFileSync(path.join(created.dir, 'on-branch.txt'), 'x\n', 'utf8');
  git(['add', '-A'], created.dir);
  git(['commit', '-q', '-m', 'on branch'], created.dir);
  git(['checkout', '-q', '--detach', 'HEAD~1'], created.dir);
  fs.writeFileSync(path.join(created.dir, 'off-branch.txt'), 'y\n', 'utf8');
  git(['add', '-A'], created.dir);
  git(['commit', '-q', '-m', 'off branch'], created.dir);
  const finalHead = git(['rev-parse', 'HEAD'], created.dir).trim();

  const result = await handler(null, { cwd, epicId: 'epic-merge-diverged', branch: created.branch, dir: created.dir });

  expect(result.ok).toBe(false);
  expect(result.status).toBe('needs_merge_resolution');
  expect(result.reason).toContain(finalHead);
  expect(result.reason).toMatch(/refs\//);
  expect(fs.existsSync(created.dir)).toBe(true);
  expect(git(['branch', '--list', created.branch], cwd).trim()).not.toBe('');
  expect(fs.existsSync(path.join(cwd, 'on-branch.txt'))).toBe(false);
});

test('the injected stopPreview runs before integration, with the worktree still in place', async () => {
  const cwd = await mkRepoCwd();
  const created = await gitWorktree.createEpicWorktree({ cwd, epicId: 'epic-merge-preview' });
  expect(created.ok).toBe(true);
  fs.writeFileSync(path.join(created.dir, 'epic-note.txt'), 'epic work\n', 'utf8');
  git(['add', '-A'], created.dir);
  git(['commit', '-q', '-m', 'epic edits'], created.dir);

  const seen = [];
  const stopPreview = async (epicId) => {
    seen.push({
      epicId,
      worktreeExists: fs.existsSync(created.dir),
      landedOnMain: fs.existsSync(path.join(cwd, 'epic-note.txt')),
    });
  };
  const result = await mergeEpicToMainViaIpc(cwd, 'epic-merge-preview', created.branch, created.dir, undefined, { stopPreview });

  expect(seen).toEqual([{ epicId: 'epic-merge-preview', worktreeExists: true, landedOnMain: false }]);
  expect(result).toEqual({ ok: true, status: 'merged', integrated: true });
  expect(fs.existsSync(path.join(cwd, 'epic-note.txt'))).toBe(true);
});

test('a throwing or rejecting stopPreview never fails the merge', async () => {
  for (const [epicId, stopPreview] of [
    ['epic-merge-stop-throws', () => { throw new Error('boom'); }],
    ['epic-merge-stop-rejects', async () => { throw new Error('boom'); }],
  ]) {
    const cwd = await mkRepoCwd();
    const created = await gitWorktree.createEpicWorktree({ cwd, epicId });
    expect(created.ok).toBe(true);
    fs.writeFileSync(path.join(created.dir, 'note.txt'), 'x\n', 'utf8');
    git(['add', '-A'], created.dir);
    git(['commit', '-q', '-m', 'epic edits'], created.dir);

    const result = await mergeEpicToMainViaIpc(cwd, epicId, created.branch, created.dir, undefined, { stopPreview });

    expect(result).toEqual({ ok: true, status: 'merged', integrated: true });
    expect(fs.existsSync(path.join(cwd, 'note.txt'))).toBe(true);
  }
});

// ── Review-range pins (refs/sm-epic-review/): a completed Epic stays diffable.

test('completing a 2-commit Epic pins a review range that survives branch deletion and gc', async () => {
  const cwd = await mkRepoCwd();
  const epicId = 'epic-review-two';
  const created = await gitWorktree.createEpicWorktree({ cwd, epicId });
  expect(created.ok).toBe(true);
  fs.writeFileSync(path.join(created.dir, 'one.txt'), '1\n', 'utf8');
  git(['add', '-A'], created.dir);
  git(['commit', '-q', '-m', 'one'], created.dir);
  fs.writeFileSync(path.join(created.dir, 'two.txt'), '2\n', 'utf8');
  git(['add', '-A'], created.dir);
  git(['commit', '-q', '-m', 'two'], created.dir);
  const tip = git(['rev-parse', 'HEAD'], created.dir).trim();
  const branchDiff = git(['diff', `HEAD...${created.branch}`], cwd);

  const result = await mergeEpicToMainViaIpc(cwd, epicId, created.branch, created.dir, undefined, { stopPreview: async () => {} });
  expect(result.ok).toBe(true);
  expect(git(['branch', '--list', created.branch], cwd).trim()).toBe('');
  git(['reflog', 'expire', '--expire=now', '--all'], cwd);
  git(['gc', '-q', '--prune=now'], cwd);

  const ranges = await gitWorktree.listEpicReviewRanges({ cwd, epicId });
  expect(ranges).toHaveLength(1);
  expect(ranges[0].head).toBe(tip);
  expect(git(['diff', ranges[0].base, ranges[0].head], cwd)).toBe(branchDiff);
});

test('an uncommitted-only Epic is pinned with a range whose diff shows its edits', async () => {
  const cwd = await mkRepoCwd();
  const epicId = 'epic-review-dirty';
  const created = await gitWorktree.createEpicWorktree({ cwd, epicId });
  expect(created.ok).toBe(true);
  fs.writeFileSync(path.join(created.dir, 'wip.txt'), 'uncommitted work\n', 'utf8');

  await mergeEpicToMainViaIpc(cwd, epicId, created.branch, created.dir, undefined, { stopPreview: async () => {} });

  const ranges = await gitWorktree.listEpicReviewRanges({ cwd, epicId });
  expect(ranges).toHaveLength(1);
  expect(git(['diff', ranges[0].base, ranges[0].head], cwd)).toContain('+uncommitted work');
});

test('a 0-change Epic pins nothing', async () => {
  const cwd = await mkRepoCwd();
  const epicId = 'epic-review-empty';
  const created = await gitWorktree.createEpicWorktree({ cwd, epicId });
  expect(created.ok).toBe(true);

  const result = await mergeEpicToMainViaIpc(cwd, epicId, created.branch, created.dir, undefined, { stopPreview: async () => {} });
  expect(result.ok).toBe(true);
  expect(await gitWorktree.listEpicReviewRanges({ cwd, epicId })).toEqual([]);
});

test('a needs_merge_resolution completion is still pinned', async () => {
  const cwd = await mkRepoCwd();
  const epicId = 'epic-review-conflict';
  const created = await gitWorktree.createEpicWorktree({ cwd, epicId });
  expect(created.ok).toBe(true);
  fs.writeFileSync(path.join(created.dir, 'README.md'), 'epic line\n', 'utf8');
  git(['add', '-A'], created.dir);
  git(['commit', '-q', '-m', 'epic edits README'], created.dir);
  const tip = git(['rev-parse', 'HEAD'], created.dir).trim();
  fs.writeFileSync(path.join(cwd, 'README.md'), 'main line\n', 'utf8');
  git(['add', '-A'], cwd);
  git(['commit', '-q', '-m', 'main edits README'], cwd);

  const result = await mergeEpicToMainViaIpc(cwd, epicId, created.branch, created.dir, undefined, { stopPreview: async () => {} });
  expect(result.status).toBe('needs_merge_resolution');
  const ranges = await gitWorktree.listEpicReviewRanges({ cwd, epicId });
  expect(ranges.map((r) => r.head)).toEqual([tip]);
  expect(git(['diff', ranges[0].base, ranges[0].head], cwd)).toContain('+epic line');
});

// ── keepCheckout (epic.merge on a live Epic): land the work, keep the session's folder.

const KEEP = { stopPreview: async () => {}, keepCheckout: true };

function commitFile(dir, name, text) {
  fs.writeFileSync(path.join(dir, name), text, 'utf8');
  git(['add', '--', name], dir);
  git(['commit', '-q', '-m', `edit ${name}`], dir);
}

function tipOf(cwd, ref) {
  return git(['rev-parse', ref], cwd).trim();
}

async function mkKeepEpic(epicId) {
  const cwd = await mkRepoCwd();
  const created = await gitWorktree.createEpicWorktree({ cwd, epicId });
  expect(created.ok).toBe(true);
  const merge = (deps = KEEP) => mergeEpicToMainViaIpc(cwd, epicId, created.branch, created.dir, undefined, deps);
  return { cwd, dir: created.dir, branch: created.branch, merge };
}

test('keepCheckout: a fast-forward landing keeps the dir and the branch', async () => {
  const { cwd, dir, branch, merge } = await mkKeepEpic('epic-keep-ff');
  commitFile(dir, 'one.txt', '1\n');
  const tip = tipOf(dir, 'HEAD');

  expect(await merge()).toEqual({ ok: true, status: 'merged', integrated: true });
  expect(fs.existsSync(dir)).toBe(true);
  expect(tipOf(cwd, 'HEAD')).toBe(tip);
  expect(tipOf(cwd, `refs/heads/${branch}`)).toBe(tip);
});

test('keepCheckout: a replay landing moves the branch to the main tip, and an uncommitted edit survives', async () => {
  const { cwd, dir, branch, merge } = await mkKeepEpic('epic-keep-replay');
  commitFile(dir, 'one.txt', '1\n');
  commitFile(cwd, 'main.txt', 'main\n');
  const oldTip = tipOf(dir, 'HEAD');
  fs.writeFileSync(path.join(dir, 'README.md'), 'uncommitted\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'new.txt'), 'untracked\n', 'utf8');

  expect(await merge()).toEqual({ ok: true, status: 'merged', integrated: true });
  expect(tipOf(cwd, 'HEAD')).not.toBe(oldTip);
  expect(tipOf(cwd, `refs/heads/${branch}`)).toBe(tipOf(cwd, 'HEAD'));
  expect(git(['symbolic-ref', 'HEAD'], dir).trim()).toBe(`refs/heads/${branch}`);
  expect(fs.existsSync(path.join(dir, 'main.txt'))).toBe(true);
  expect(fs.readFileSync(path.join(dir, 'README.md'), 'utf8')).toBe('uncommitted\n');
  expect(fs.readFileSync(path.join(dir, 'new.txt'), 'utf8')).toBe('untracked\n');
});

test('keepCheckout: when git refuses the reset, the checkout is untouched, the merge reports merged, and it is logged', async () => {
  const { cwd, dir, branch, merge } = await mkKeepEpic('epic-keep-refused');
  commitFile(dir, 'one.txt', '1\n');
  commitFile(cwd, 'README.md', 'main changed this\n');
  const oldTip = tipOf(dir, 'HEAD');
  fs.writeFileSync(path.join(dir, 'README.md'), 'uncommitted\n', 'utf8');
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  let lines;
  try {
    expect(await merge()).toEqual({ ok: true, status: 'merged', integrated: true });
    lines = log.mock.calls.map((c) => c.join(' '));
  } finally {
    log.mockRestore();
  }
  expect(lines.some((l) => /epic-keep-refused: kept checkout not moved/.test(l))).toBe(true);
  expect(fs.existsSync(path.join(cwd, 'one.txt'))).toBe(true);
  expect(tipOf(cwd, `refs/heads/${branch}`)).toBe(oldTip);
  expect(fs.readFileSync(path.join(dir, 'README.md'), 'utf8')).toBe('uncommitted\n');
});

test('keepCheckout: later commits land with a second merge, and a completion merge then removes dir and branch', async () => {
  const { cwd, dir, branch, merge } = await mkKeepEpic('epic-keep-twice');
  commitFile(dir, 'one.txt', '1\n');
  commitFile(cwd, 'main.txt', 'main\n');
  expect((await merge()).integrated).toBe(true);

  commitFile(dir, 'one.txt', '2\n');
  commitFile(cwd, 'main.txt', 'main 2\n');
  expect(await merge()).toEqual({ ok: true, status: 'merged', integrated: true });
  expect(fs.readFileSync(path.join(cwd, 'one.txt'), 'utf8')).toBe('2\n');
  expect(tipOf(cwd, `refs/heads/${branch}`)).toBe(tipOf(cwd, 'HEAD'));
  expect(fs.existsSync(dir)).toBe(true);

  const done = await merge({ stopPreview: async () => {} });
  expect(done).toEqual({ ok: true, status: 'merged', integrated: false });
  expect(fs.existsSync(dir)).toBe(false);
  expect(git(['branch', '--list', branch], cwd).trim()).toBe('');
});

test('restoreEpicWorktree brings back a merged Epic, uncommitted edits included, from the refs the merge itself wrote', async () => {
  const { cwd, dir, branch, merge } = await mkKeepEpic('epic-merge-restore');
  // The restore copies an approval entry in the Claude config; keep it off the real home folder.
  const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
  const configDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sm-epicworktreemerge-cfg-'));
  process.env.CLAUDE_CONFIG_DIR = configDir;
  try {
    commitFile(dir, 'one.txt', '1\n');
    fs.writeFileSync(path.join(dir, 'README.md'), 'uncommitted\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'new.txt'), 'untracked\n', 'utf8');

    expect(await merge({ stopPreview: async () => {} })).toEqual({ ok: true, status: 'merged', integrated: true });
    expect(fs.existsSync(dir)).toBe(false);
    expect(git(['branch', '--list', branch], cwd).trim()).toBe('');
    commitFile(cwd, 'main.txt', 'main\n'); // so the project's HEAD is not the Epic's old tip

    expect(restoreEpicWorktree({ dir, branch, baseCwd: cwd })).toBe(true);
    expect(git(['symbolic-ref', 'HEAD'], dir).trim()).toBe(`refs/heads/${branch}`);
    expect(tipOf(cwd, `refs/heads/${branch}`)).toBe(tipOf(cwd, 'HEAD'));
    expect(git(['status', '--porcelain'], dir)).toBe(' M README.md\n?? new.txt\n');
    expect(fs.readFileSync(path.join(dir, 'README.md'), 'utf8')).toBe('uncommitted\n');
    expect(fs.readFileSync(path.join(dir, 'new.txt'), 'utf8')).toBe('untracked\n');
  } finally {
    if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
    // The restored worktree is locked, so one --force is not enough.
    try { git(['worktree', 'remove', '--force', '--force', dir], cwd); } catch { /* never restored */ }
    await fsp.rm(configDir, { recursive: true, force: true });
  }
});

test('keepCheckout: after a replay landing the review range holds only the session\'s later edits, not other work on main', async () => {
  const { cwd, dir, branch, merge } = await mkKeepEpic('epic-keep-range');
  commitFile(dir, 'one.txt', '1\n');
  commitFile(cwd, 'foreign.txt', 'other work\n');
  expect((await merge()).integrated).toBe(true);
  const landed = tipOf(cwd, 'HEAD');
  expect(await gitWorktree.resolveForkSha({ cwd, branch })).toBe(landed);

  commitFile(dir, 'two.txt', '2\n');
  const tip = tipOf(dir, 'HEAD');
  expect(await gitWorktree.resolveForkSha({ cwd, branch })).toBe(landed);
  expect((await merge({ stopPreview: async () => {} })).integrated).toBe(true);

  const ranges = await gitWorktree.listEpicReviewRanges({ cwd, epicId: 'epic-keep-range' });
  expect(ranges).toHaveLength(2);
  const later = ranges.find((r) => r.head === tip);
  expect(git(['diff', '--name-only', later.base, later.head], cwd).trim()).toBe('two.txt');
});

test('keepCheckout: after a fast-forward landing the session range holds only later edits', async () => {
  const { cwd, dir, branch, merge } = await mkKeepEpic('epic-keep-ff-range');
  commitFile(dir, 'one.txt', '1\n');
  await merge();
  commitFile(dir, 'two.txt', '2\n');
  const fork = await gitWorktree.resolveForkSha({ cwd, branch });
  expect(git(['diff', '--name-only', fork, branch], cwd).trim()).toBe('two.txt');
});

test('keepCheckout: after a refused reset the session range holds only later edits', async () => {
  const { cwd, dir, branch, merge } = await mkKeepEpic('epic-keep-refused-range');
  commitFile(dir, 'one.txt', '1\n');
  commitFile(cwd, 'README.md', 'main changed this\n');
  fs.writeFileSync(path.join(dir, 'README.md'), 'uncommitted\n', 'utf8');
  const landedTip = tipOf(dir, 'HEAD');
  await merge();
  expect(tipOf(dir, 'HEAD')).toBe(landedTip); // the reset really was refused
  commitFile(dir, 'two.txt', '2\n');
  const fork = await gitWorktree.resolveForkSha({ cwd, branch });
  expect(git(['diff', '--name-only', fork, branch], cwd).trim()).toBe('two.txt');
});

test('keepCheckout: a branch made again under the same name ignores the mark of the old one', async () => {
  const { cwd, dir, branch, merge } = await mkKeepEpic('epic-keep-again');
  const key = `branch.${branch}.smKeptLanding`;
  const marks = () => git(['config', '--local', '--default', '', '--get', key], cwd).trim();
  commitFile(dir, 'one.txt', '1\n');
  await merge();
  const mark = marks();
  expect(mark).toBe(tipOf(cwd, 'HEAD'));
  await merge({ stopPreview: async () => {} });
  expect(marks()).toBe(''); // deleting the branch dropped it

  commitFile(cwd, 'main.txt', 'main\n');
  const again = await gitWorktree.createEpicWorktree({ cwd, epicId: 'epic-keep-again' });
  expect(again.branch).toBe(branch);
  const created = tipOf(cwd, 'HEAD');
  expect(await gitWorktree.resolveForkSha({ cwd, branch })).toBe(created);
  // Even a mark that outlived its branch loses to the new creation point.
  git(['config', '--local', key, mark], cwd);
  expect(await gitWorktree.resolveForkSha({ cwd, branch })).toBe(created);
});

/** Paths the Changes view lists as "Session edits (not yet merged)", from the real git state. */
async function liveChangePaths({ cwd, dir, branch }, epicId) {
  const res = await getEpicChanges({ cwd, epicId }, {
    loadEpic: () => ({ id: epicId, status: 'active', worktree: { dir, branch, baseCwd: cwd, status: 'active' } }),
    listEpicPrds: () => [],
    landedCommitFor: () => new Map(),
  });
  expect(res.ok).toBe(true);
  const live = res.sections.find((s) => s.key === 'session:live');
  expect(live).toBeDefined();
  expect(live.error).toBeUndefined();
  return live.files.map((f) => f.path);
}

/** Runs `fn` with console.log captured; resolves to its result and the logged lines. */
async function withLoggedLines(fn) {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const result = await fn();
    return { result, lines: log.mock.calls.map((c) => c.join(' ')) };
  } finally {
    log.mockRestore();
  }
}

test('keepCheckout: after a replay landing the Changes view lists no unmerged edits, then only the next commit', async () => {
  const epic = await mkKeepEpic('epic-keep-view');
  commitFile(epic.dir, 'one.txt', '1\n');
  commitFile(epic.cwd, 'foreign.txt', 'other work\n');
  expect(await liveChangePaths(epic, 'epic-keep-view')).toEqual(['one.txt']);
  expect((await epic.merge()).integrated).toBe(true);
  expect(await liveChangePaths(epic, 'epic-keep-view')).toEqual([]);

  commitFile(epic.dir, 'two.txt', '2\n');
  expect(await liveChangePaths(epic, 'epic-keep-view')).toEqual(['two.txt']);
});

test('keepCheckout: after a fast-forward landing the Changes view lists no unmerged edits', async () => {
  const epic = await mkKeepEpic('epic-keep-ff-view');
  commitFile(epic.dir, 'one.txt', '1\n');
  expect(await liveChangePaths(epic, 'epic-keep-ff-view')).toEqual(['one.txt']);
  expect((await epic.merge()).integrated).toBe(true);
  expect(await liveChangePaths(epic, 'epic-keep-ff-view')).toEqual([]);
});

test('keepCheckout: a commit made while the merge runs is kept, not reset away, and the skip is logged', async () => {
  const epic = await mkKeepEpic('epic-keep-moved');
  const { cwd, dir, branch } = epic;
  commitFile(dir, 'one.txt', '1\n');
  commitFile(cwd, 'main.txt', 'main\n');

  // The module binds integrateEpicBranch at load, so load a fresh copy around a
  // wrapper that commits in the checkout right after the real landing.
  const modulePath = require.resolve('../epicWorktreeMerge.cjs');
  const cached = require.cache[modulePath];
  const realIntegrate = gitWorktree.integrateEpicBranch;
  let lateTip = null;
  let fresh;
  try {
    gitWorktree.integrateEpicBranch = async (opts) => {
      const outcome = await realIntegrate(opts);
      commitFile(dir, 'late.txt', 'late\n');
      lateTip = tipOf(dir, 'HEAD');
      return outcome;
    };
    delete require.cache[modulePath];
    fresh = require('../epicWorktreeMerge.cjs');
  } finally {
    gitWorktree.integrateEpicBranch = realIntegrate;
    require.cache[modulePath] = cached;
  }
  const { result, lines } = await withLoggedLines(() =>
    fresh.mergeEpicToMainViaIpc(cwd, 'epic-keep-moved', branch, dir, undefined, KEEP));

  expect(result).toEqual({ ok: true, status: 'merged', integrated: true });
  expect(lines.some((l) => /epic-keep-moved: kept checkout not moved .*moved during the merge/.test(l))).toBe(true);
  expect(lateTip).not.toBe(null);
  expect(tipOf(cwd, `refs/heads/${branch}`)).toBe(lateTip);
  expect(tipOf(dir, 'HEAD')).toBe(lateTip);
  expect(git(['status', '--porcelain'], dir).trim()).toBe('');
  expect(fs.existsSync(path.join(dir, 'main.txt'))).toBe(false);
  expect(fs.existsSync(path.join(cwd, 'one.txt'))).toBe(true);
  expect(await liveChangePaths(epic, 'epic-keep-moved')).toEqual(['late.txt']);
});

test('keepCheckout: a checkout switched to another branch is left alone, and the skip is logged', async () => {
  const { cwd, dir, branch, merge } = await mkKeepEpic('epic-keep-other');
  commitFile(dir, 'one.txt', '1\n');
  commitFile(cwd, 'main.txt', 'main\n');
  const oldTip = tipOf(dir, 'HEAD');
  git(['checkout', '-q', '-b', 'other'], dir);

  const { result, lines } = await withLoggedLines(() => merge());
  expect(result).toEqual({ ok: true, status: 'merged', integrated: true });
  expect(lines.some((l) => /epic-keep-other: kept checkout not moved .*HEAD is on refs\/heads\/other/.test(l))).toBe(true);
  expect(git(['symbolic-ref', 'HEAD'], dir).trim()).toBe('refs/heads/other');
  expect(tipOf(cwd, 'refs/heads/other')).toBe(oldTip);
  expect(tipOf(cwd, `refs/heads/${branch}`)).toBe(oldTip);
  expect(git(['status', '--porcelain'], dir).trim()).toBe('');
  expect(fs.existsSync(path.join(dir, 'main.txt'))).toBe(false);
});
