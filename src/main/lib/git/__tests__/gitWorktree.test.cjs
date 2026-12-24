/**
 * gitWorktree.test.cjs — PRD 1032: generalized `git worktree` isolation
 * primitives, backing both the job kind (unchanged behavior, mirrored from
 * jobWorktree.test.cjs) and the new epic kind.
 *
 * Exercises the real `git worktree` plumbing against throwaway repos under
 * os.tmpdir() (fast — no network, no Electron).
 *
 * Run: timeout 120 npx vitest run src/main/lib/git/__tests__/gitWorktree.test.cjs
 */

'use strict';

import { test, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const gitWorktree = require('../gitWorktree.cjs');

let tmpRoot;
let repoCwd;
let originalJobDisable;
let originalJobMax;
let originalEpicDisable;
let originalEpicMax;
let originalWorktreeRoot;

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

// One template repo built once; each case gets a cheap recursive copy instead
// of paying git init + 2 config + add + commit (5 git spawns) per case.
let templateRoot;
let templateRepo;
beforeAll(() => {
  templateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-gitworktree-tpl-'));
  templateRepo = path.join(templateRoot, 'repo');
  initRepo(templateRepo);
});
afterAll(() => {
  if (templateRoot) fs.rmSync(templateRoot, { recursive: true, force: true });
});

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-gitworktree-'));
  repoCwd = path.join(tmpRoot, 'repo');
  fs.cpSync(templateRepo, repoCwd, { recursive: true });
  // Every sweep below runs against THIS throwaway root, never the live job-worktree root.
  originalWorktreeRoot = process.env.SM_WORKTREE_ROOT;
  process.env.SM_WORKTREE_ROOT = path.join(tmpRoot, 'worktrees');
  originalJobDisable = process.env.SM_JOB_WORKTREE_DISABLE;
  originalJobMax = process.env.SM_JOB_WORKTREE_MAX;
  originalEpicDisable = process.env.SM_EPIC_WORKTREE_DISABLE;
  originalEpicMax = process.env.SM_EPIC_WORKTREE_MAX;
  delete process.env.SM_LINEAR_LANDING_DISABLE;
  delete process.env.SM_JOB_WORKTREE_DISABLE;
  delete process.env.SM_JOB_WORKTREE_MAX;
  delete process.env.SM_EPIC_WORKTREE_DISABLE;
  delete process.env.SM_EPIC_WORKTREE_MAX;
  gitWorktree._resetActiveWorktreeCountForTests('job', 0);
  gitWorktree._resetActiveWorktreeCountForTests('epic', 0);
  gitWorktree._resetObservedWorktreeCountCacheForTests();
});

afterEach(async () => {
  const restore = (name, val) => { if (val === undefined) delete process.env[name]; else process.env[name] = val; };
  delete process.env.SM_LINEAR_LANDING_DISABLE;
  restore('SM_JOB_WORKTREE_DISABLE', originalJobDisable);
  restore('SM_JOB_WORKTREE_MAX', originalJobMax);
  restore('SM_EPIC_WORKTREE_DISABLE', originalEpicDisable);
  restore('SM_EPIC_WORKTREE_MAX', originalEpicMax);
  // Best-effort: prune any worktree either kind's tests created before removing the repo.
  // Every worktree lives under tmpRoot/worktrees and tmpRoot is removed below, so the sweeps
  // are only needed when a case actually created worktrees.
  if (fs.existsSync(process.env.SM_WORKTREE_ROOT)) {
    try { await gitWorktree.reconcileWorktreesOnBoot([repoCwd], { kind: 'job' }); } catch { /* ignore */ }
    try { await gitWorktree.reconcileWorktreesOnBoot([repoCwd], { kind: 'epic' }); } catch { /* ignore */ }
  }
  restore('SM_WORKTREE_ROOT', originalWorktreeRoot);
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// ──────────────────────────────────────────── job kind (mirrors jobWorktree.test.cjs)

test('[job] createJobWorktree creates a linked worktree on a fresh branch from HEAD', async () => {
  const slug = 'test-slug-create';
  const result = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  expect(result.ok).toBe(true);
  expect(fs.existsSync(result.dir)).toBe(true);
  expect(fs.existsSync(path.join(result.dir, 'README.md'))).toBe(true);
  expect(result.branch).toBe(`sm-job/${slug}`);

  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: result.dir, branch: result.branch });
  expect(fs.existsSync(result.dir)).toBe(false);
});

test('[job] a commit made inside the worktree becomes visible on the main tree HEAD after integrateJobBranch', async () => {
  const slug = 'test-slug-integrate';
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  expect(worktree.ok).toBe(true);

  fs.writeFileSync(path.join(worktree.dir, 'new-file.txt'), 'job output\n', 'utf8');
  git(['add', '-A'], worktree.dir);
  git(['commit', '-q', '-m', 'job commit'], worktree.dir);
  const jobCommitSha = git(['rev-parse', 'HEAD'], worktree.dir).trim();

  const headBefore = git(['rev-parse', 'HEAD'], repoCwd).trim();
  const outcome = await gitWorktree.integrateJobBranch({ cwd: repoCwd, branch: worktree.branch, slug });
  expect(outcome.ok).toBe(true);
  expect(outcome.integrated).toBe(true);

  const headAfter = git(['rev-parse', 'HEAD'], repoCwd).trim();
  expect(headAfter).not.toBe(headBefore);
  expect(headAfter).toBe(jobCommitSha);
  expect(fs.existsSync(path.join(repoCwd, 'new-file.txt'))).toBe(true);

  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch });
  expect(fs.existsSync(worktree.dir)).toBe(false);
});

test('[job] integrateJobBranch is a no-op (integrated:false) when the branch has no new commits', async () => {
  const slug = 'test-slug-noop';
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  const outcome = await gitWorktree.integrateJobBranch({ cwd: repoCwd, branch: worktree.branch, slug });
  expect(outcome.ok).toBe(true);
  expect(outcome.integrated).toBe(false);
  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch });
});

test('[job] a real merge conflict surfaces as an explicit integration failure and preserves the branch', async () => {
  const slug = 'test-slug-conflict';
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });

  fs.writeFileSync(path.join(worktree.dir, 'README.md'), 'job edit\n', 'utf8');
  git(['add', '-A'], worktree.dir);
  git(['commit', '-q', '-m', 'job edits README'], worktree.dir);

  fs.writeFileSync(path.join(repoCwd, 'README.md'), 'main tree edit\n', 'utf8');
  git(['add', '-A'], repoCwd);
  git(['commit', '-q', '-m', 'main tree edits README'], repoCwd);

  const outcome = await gitWorktree.integrateJobBranch({ cwd: repoCwd, branch: worktree.branch, slug });
  expect(outcome.ok).toBe(false);
  expect(outcome.reason).toMatch(/conflict|merge failed/i);

  const status = git(['status', '--porcelain'], repoCwd);
  expect(status.trim()).toBe('');

  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch, keepBranch: true });
  const branches = git(['branch', '--list', worktree.branch], repoCwd);
  expect(branches).toContain(worktree.branch.replace('sm-job/', ''));
});

test('[job] merge-commit message text is byte-for-byte unchanged from the pre-generalization jobWorktree.cjs', async () => {
  const slug = 'test-slug-merge-message';
  process.env.SM_LINEAR_LANDING_DISABLE = '1';
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });

  fs.writeFileSync(path.join(worktree.dir, 'README.md'), 'job edit\n', 'utf8');
  git(['add', '-A'], worktree.dir);
  git(['commit', '-q', '-m', 'job edits README'], worktree.dir);

  fs.writeFileSync(path.join(repoCwd, 'other.txt'), 'main tree edit\n', 'utf8');
  git(['add', '-A'], repoCwd);
  git(['commit', '-q', '-m', 'main tree adds other.txt'], repoCwd);

  const outcome = await gitWorktree.integrateJobBranch({ cwd: repoCwd, branch: worktree.branch, slug });
  expect(outcome.ok).toBe(true);
  expect(outcome.mergeCommit).toBe(true);

  const lastMessage = git(['log', '-1', '--format=%s'], repoCwd).trim();
  expect(lastMessage).toBe(`merge scheduler job ${slug}`);
  expect(outcome.linearFallback).toBe('disabled');

  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch });
});

test('[linear] diverged job branch lands as linear commits with no merge commit', async () => {
  const slug = 'test-slug-linear';
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  fs.writeFileSync(path.join(worktree.dir, 'job.txt'), 'job\n', 'utf8');
  git(['add', '-A'], worktree.dir);
  git(['commit', '-q', '-m', 'job linear commit'], worktree.dir);
  fs.writeFileSync(path.join(repoCwd, 'other.txt'), 'main\n', 'utf8');
  git(['add', '-A'], repoCwd);
  git(['commit', '-q', '-m', 'main moves'], repoCwd);
  const oldHead = git(['rev-parse', 'HEAD'], repoCwd).trim();

  const outcome = await gitWorktree.integrateJobBranch({ cwd: repoCwd, branch: worktree.branch, slug });
  expect(outcome.ok).toBe(true);
  expect(outcome.integrated).toBe(true);
  expect(outcome.linear).toBe(true);
  expect('mergeCommit' in outcome).toBe(false);
  expect(git(['rev-parse', 'HEAD'], repoCwd).trim()).toBe(outcome.sha);
  expect(git(['rev-list', '--merges', `${oldHead}..HEAD`], repoCwd).trim()).toBe('');
  expect(git(['log', '--first-parent', '--format=%s'], repoCwd)).toContain('job linear commit');
  expect(fs.existsSync(path.join(repoCwd, 'job.txt'))).toBe(true);
  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch });
});

test('[linear] diverged epic branch lands linearly too', async () => {
  const epicId = 'linear-epic-1';
  const worktree = await gitWorktree.createEpicWorktree({ cwd: repoCwd, epicId });
  fs.writeFileSync(path.join(worktree.dir, 'epic.txt'), 'epic\n', 'utf8');
  git(['add', '-A'], worktree.dir);
  git(['commit', '-q', '-m', 'epic linear commit'], worktree.dir);
  fs.writeFileSync(path.join(repoCwd, 'other.txt'), 'main\n', 'utf8');
  git(['add', '-A'], repoCwd);
  git(['commit', '-q', '-m', 'main moves'], repoCwd);
  const oldHead = git(['rev-parse', 'HEAD'], repoCwd).trim();
  const outcome = await gitWorktree.integrateEpicBranch({ cwd: repoCwd, branch: worktree.branch, epicId });
  expect(outcome.ok).toBe(true);
  expect(outcome.linear).toBe(true);
  expect(git(['rev-list', '--merges', `${oldHead}..HEAD`], repoCwd).trim()).toBe('');
  expect(git(['log', '--first-parent', '--format=%s'], repoCwd)).toContain('epic linear commit');
  await gitWorktree.cleanupEpicWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch });
});

test('[linear] two sequential diverged siblings both land linearly (replay recomputed onto the new HEAD)', async () => {
  const a = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug: 'lin-a' });
  const b = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug: 'lin-b' });
  for (const [w, f] of [[a, 'a.txt'], [b, 'b.txt']]) {
    fs.writeFileSync(path.join(w.dir, f), f, 'utf8');
    git(['add', '-A'], w.dir);
    git(['commit', '-q', '-m', `add ${f}`], w.dir);
  }
  const oldHead = git(['rev-parse', 'HEAD'], repoCwd).trim();
  const ra = await gitWorktree.integrateJobBranch({ cwd: repoCwd, branch: a.branch, slug: 'lin-a' });
  const rb = await gitWorktree.integrateJobBranch({ cwd: repoCwd, branch: b.branch, slug: 'lin-b' });
  expect(ra.linear || ra.fastForward).toBe(true);
  expect(rb.linear).toBe(true);
  expect(git(['rev-list', '--merges', `${oldHead}..HEAD`], repoCwd).trim()).toBe('');
  expect(git(['rev-list', '--count', `${oldHead}..HEAD`], repoCwd).trim()).toBe('2');
  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: a.dir, branch: a.branch });
  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: b.dir, branch: b.branch });
});

test('[linear] a content conflict falls back to the merge path and reports the conflict', async () => {
  const slug = 'lin-conflict';
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  fs.writeFileSync(path.join(worktree.dir, 'README.md'), 'job edit\n', 'utf8');
  git(['add', '-A'], worktree.dir);
  git(['commit', '-q', '-m', 'job edits README'], worktree.dir);
  fs.writeFileSync(path.join(repoCwd, 'README.md'), 'main edit\n', 'utf8');
  git(['add', '-A'], repoCwd);
  git(['commit', '-q', '-m', 'main edits README'], repoCwd);
  const outcome = await gitWorktree.integrateJobBranch({ cwd: repoCwd, branch: worktree.branch, slug });
  expect(outcome.ok).toBe(false);
  expect(outcome.failureKind).toBe('content_conflict');
  expect(git(['status', '--porcelain'], repoCwd).trim()).toBe('');
  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch, keepBranch: true });
});

test('[linear] SM_LINEAR_LANDING_DISABLE=1 keeps the merge-commit path with linearFallback', async () => {
  process.env.SM_LINEAR_LANDING_DISABLE = '1';
  const slug = 'lin-disabled';
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  fs.writeFileSync(path.join(worktree.dir, 'j.txt'), 'j\n', 'utf8');
  git(['add', '-A'], worktree.dir);
  git(['commit', '-q', '-m', 'j'], worktree.dir);
  fs.writeFileSync(path.join(repoCwd, 'other.txt'), 'm\n', 'utf8');
  git(['add', '-A'], repoCwd);
  git(['commit', '-q', '-m', 'm'], repoCwd);
  const outcome = await gitWorktree.integrateJobBranch({ cwd: repoCwd, branch: worktree.branch, slug });
  expect(outcome.mergeCommit).toBe(true);
  expect(outcome.linearFallback).toBe('disabled');
  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch });
});

test('[linear] a fast-forward blocked by an identical untracked file is auto-resolved; an ignored one refuses', async () => {
  const slug = 'lin-blocked';
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  fs.writeFileSync(path.join(worktree.dir, 'dup.txt'), 'same\n', 'utf8');
  git(['add', '-A'], worktree.dir);
  git(['commit', '-q', '-m', 'adds dup'], worktree.dir);
  fs.writeFileSync(path.join(repoCwd, 'other.txt'), 'm\n', 'utf8');
  git(['add', '-A'], repoCwd);
  git(['commit', '-q', '-m', 'm'], repoCwd);
  fs.writeFileSync(path.join(repoCwd, 'dup.txt'), 'same\n', 'utf8'); // untracked duplicate
  const outcome = await gitWorktree.integrateJobBranch({ cwd: repoCwd, branch: worktree.branch, slug });
  expect(outcome.ok).toBe(true);
  expect(outcome.linear).toBe(true);
  expect(outcome.autoResolved).toBe('identical_working_tree_duplicates');
  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch });
});

test('[job] integration is skipped (carried-wip-only) when the branch only commits the carried base WIP, and the base tree stays untouched', async () => {
  const slug = 'test-slug-carried-wip-only';
  fs.writeFileSync(path.join(repoCwd, 'README.md'), 'uncommitted tracked edit\n', 'utf8');
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  expect(worktree.ok).toBe(true);
  expect(worktree.carriedPaths).toEqual(['README.md']);

  // The job commits exactly the carried content, doing no other work.
  git(['add', '-A'], worktree.dir);
  git(['commit', '-q', '-m', 'commit carried README'], worktree.dir);

  const headBefore = git(['rev-parse', 'HEAD'], repoCwd).trim();
  const outcome = await gitWorktree.integrateJobBranch({ cwd: repoCwd, branch: worktree.branch, slug, carriedPaths: worktree.carriedPaths });
  expect(outcome.ok).toBe(true);
  expect(outcome.integrated).toBe(false);
  expect(outcome.reason).toBe('carried-wip-only');

  const headAfter = git(['rev-parse', 'HEAD'], repoCwd).trim();
  expect(headAfter).toBe(headBefore);
  // The base tree's own uncommitted README edit is untouched — never
  // discarded, never re-applied.
  expect(git(['status', '--porcelain'], repoCwd)).toContain('README.md');

  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch, keepBranch: !outcome.ok });
});

test('[job] a branch that commits carried paths ALONGSIDE its own work auto-resolves the merge (PRD 1125: carried path is byte-identical duplicate, real work still lands)', async () => {
  const slug = 'test-slug-carried-plus-own-work';
  fs.writeFileSync(path.join(repoCwd, 'README.md'), 'uncommitted tracked edit\n', 'utf8');
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  expect(worktree.ok).toBe(true);
  expect(worktree.carriedPaths).toEqual(['README.md']);

  fs.writeFileSync(path.join(worktree.dir, 'new-file.txt'), 'job output\n', 'utf8');
  git(['add', '-A'], worktree.dir);
  git(['commit', '-q', '-m', 'job commit touching carried path + own work'], worktree.dir);

  const outcome = await gitWorktree.integrateJobBranch({ cwd: repoCwd, branch: worktree.branch, slug, carriedPaths: worktree.carriedPaths });
  // The base tree still holds README.md dirty, but its content is BYTE
  // IDENTICAL to the branch's committed copy (the branch never edited it,
  // only carried it through) — this is exactly the shape PRD 1125 teaches
  // integrateBranch to auto-resolve: discard the duplicate, retry once, land
  // the job's real new-file.txt commit too. Not the carried-wip-only
  // shortcut (that only fires when the branch's ONLY changes are carried
  // paths) — here the merge itself is what resolves.
  expect(outcome.ok).toBe(true);
  expect(outcome.integrated).toBe(true);
  expect(outcome.autoResolved).toBe('identical_working_tree_duplicates');
  expect(outcome.resolvedPaths).toEqual(['README.md']);
  expect(fs.existsSync(path.join(repoCwd, 'new-file.txt'))).toBe(true);

  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch, keepBranch: !outcome.ok });
});

test('[job] a branch that ADDS its own edit on top of the carried content on the SAME path is never classified carried-wip-only (content-verify, not path-only)', async () => {
  const slug = 'test-slug-carried-same-path-plus-edit';
  fs.writeFileSync(path.join(repoCwd, 'README.md'), 'uncommitted tracked edit\n', 'utf8');
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  expect(worktree.ok).toBe(true);
  expect(worktree.carriedPaths).toEqual(['README.md']);

  // The job's real work lands on the SAME path the base tree had WIP on —
  // committing MORE than just the carried content. A path-only check would
  // wrongly see "only README.md changed, and README.md was carried" and
  // classify this as carried-wip-only, causing the caller to delete this
  // branch (and the job's real commit with it) instead of attempting a
  // normal merge.
  fs.writeFileSync(path.join(worktree.dir, 'README.md'), 'uncommitted tracked edit\njob added this line\n', 'utf8');
  git(['add', '-A'], worktree.dir);
  git(['commit', '-q', '-m', 'job extends the carried README further'], worktree.dir);

  const headBefore = git(['rev-parse', 'HEAD'], repoCwd).trim();
  const outcome = await gitWorktree.integrateJobBranch({ cwd: repoCwd, branch: worktree.branch, slug, carriedPaths: worktree.carriedPaths });
  // The base tree still holds README.md dirty, so a real merge attempt here
  // is expected to fail exactly like the existing worktreeIntegrationFailure
  // path — branch preserved, not merged, not silently discarded.
  expect(outcome.ok).toBe(false);
  expect(outcome.reason).toBeTruthy();
  expect(outcome.reason).not.toBe('carried-wip-only');

  const headAfter = git(['rev-parse', 'HEAD'], repoCwd).trim();
  expect(headAfter).toBe(headBefore);
  const branches = git(['branch', '--list', worktree.branch], repoCwd);
  expect(branches).toContain(worktree.branch.replace('sm-job/', ''));

  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch, keepBranch: true });
});

test('[job] falls back with a reason for a non-git cwd', async () => {
  const nonGitDir = path.join(tmpRoot, 'not-a-repo');
  fs.mkdirSync(nonGitDir, { recursive: true });
  const result = await gitWorktree.createJobWorktree({ cwd: nonGitDir, slug: 'x' });
  expect(result.ok).toBe(false);
  expect(result.reason).toMatch(/not a git repository/);
});

test('[job] a dirty tracked base file is carried into the worktree with identical content, and the base tree is never written to', async () => {
  fs.writeFileSync(path.join(repoCwd, 'README.md'), 'uncommitted tracked edit\n', 'utf8');
  const statusBefore = git(['status', '--porcelain'], repoCwd);
  const stashBefore = git(['stash', 'list'], repoCwd);

  const result = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug: 'x' });
  expect(result.ok).toBe(true);
  expect(result.carriedPaths).toEqual(['README.md']);
  expect(fs.readFileSync(path.join(result.dir, 'README.md'), 'utf8')).toBe('uncommitted tracked edit\n');

  const statusAfter = git(['status', '--porcelain'], repoCwd);
  const stashAfter = git(['stash', 'list'], repoCwd);
  expect(statusAfter).toBe(statusBefore);
  expect(stashAfter).toBe(stashBefore);

  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: result.dir, branch: result.branch });
});

test('[job] an untracked-only dirty base file is NOT carried and stays on the existing clean-create path', async () => {
  fs.writeFileSync(path.join(repoCwd, 'scratch.txt'), 'stray scratch file\n', 'utf8');
  const result = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug: 'x' });
  expect(result.ok).toBe(true);
  expect(result.carriedPaths).toEqual([]);
  expect(fs.existsSync(path.join(result.dir, 'scratch.txt'))).toBe(false);
  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: result.dir, branch: result.branch });
});

test('[job] carry-over failure (git apply cannot apply) degrades cleanly: worktree torn down, ok:false, active count released', async () => {
  fs.writeFileSync(path.join(repoCwd, 'README.md'), 'uncommitted tracked edit\n', 'utf8');
  const spy = vi.spyOn(gitWorktree, 'captureAndCarryBaseDiff').mockResolvedValue({ ok: false, reason: 'simulated git apply failure' });
  try {
    const before = gitWorktree._getActiveWorktreeCountForTests('job');
    const result = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug: 'x' });
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/carry-over of base WIP failed/);
    expect(gitWorktree._getActiveWorktreeCountForTests('job')).toBe(before);
    const list = git(['worktree', 'list', '--porcelain'], repoCwd);
    expect(list).not.toContain('sm-job/x');
  } finally {
    spy.mockRestore();
  }
});

// ──────────────────────────────────────────── PRD: stream the base-WIP diff capture (job 1192)

test('[job] a wide dirty tree (300+ changed paths incl. a multi-MB file) captures and carries over without a maxBuffer overflow', async () => {
  const files = [];
  for (let i = 0; i < 300; i++) {
    const rel = `wide-${i}.txt`;
    fs.writeFileSync(path.join(repoCwd, rel), `initial ${i}\n`, 'utf8');
    files.push(rel);
  }
  const bigRel = 'big-file.bin';
  fs.writeFileSync(path.join(repoCwd, bigRel), Buffer.alloc(1024, 1));
  git(['add', '-A'], repoCwd);
  git(['commit', '-q', '-m', 'wide baseline'], repoCwd);

  // Dirty every tracked file (uncommitted tracked edits) and grow the binary
  // file well past Node's execFile default maxBuffer (1MB) — the exact shape
  // that overflowed the old buffered capture (job 1192: ~240 dirty paths).
  for (const rel of files) fs.appendFileSync(path.join(repoCwd, rel), 'dirtied\n', 'utf8');
  const bigBuf = Buffer.alloc(3 * 1024 * 1024); // 3MB of NUL bytes — git detects this as binary
  fs.writeFileSync(path.join(repoCwd, bigRel), bigBuf);

  const result = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug: 'wide-tree' });
  expect(result.ok).toBe(true);
  expect(result.carriedPaths.length).toBe(files.length + 1);
  expect(fs.readFileSync(path.join(result.dir, files[0]), 'utf8')).toContain('dirtied');
  expect(Buffer.compare(fs.readFileSync(path.join(result.dir, bigRel)), bigBuf)).toBe(0);

  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: result.dir, branch: result.branch });
}, 30_000);

test('[job] a renamed file and a mutated binary file survive the capture/apply round trip using the same flags as production', async () => {
  const binRel = 'asset.bin';
  const binInitial = Buffer.from([0, 1, 2, 3, 4, 0, 255, 254]);
  fs.writeFileSync(path.join(repoCwd, binRel), binInitial);
  fs.writeFileSync(path.join(repoCwd, 'to-rename.txt'), 'original name content\n', 'utf8');
  git(['add', '-A'], repoCwd);
  git(['commit', '-q', '-m', 'binary + rename baseline'], repoCwd);

  // Dirty tree: a tracked rename plus a mutated binary file, both uncommitted.
  git(['mv', 'to-rename.txt', 'renamed.txt'], repoCwd);
  const binChanged = Buffer.from([9, 8, 7, 0, 6, 5, 0, 4]);
  fs.writeFileSync(path.join(repoCwd, binRel), binChanged);

  const result = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug: 'rename-binary' });
  expect(result.ok).toBe(true);
  expect(fs.existsSync(path.join(result.dir, 'to-rename.txt'))).toBe(false);
  expect(fs.readFileSync(path.join(result.dir, 'renamed.txt'), 'utf8')).toBe('original name content\n');
  expect(Buffer.compare(fs.readFileSync(path.join(result.dir, binRel)), binChanged)).toBe(0);

  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: result.dir, branch: result.branch });
});

test('[job] a capture that cannot write its diff file (target dir missing) falls back with a specific reason, never the old generic maxBuffer message', async () => {
  fs.writeFileSync(path.join(repoCwd, 'README.md'), 'uncommitted tracked edit\n', 'utf8');
  const bogusDir = path.join(tmpRoot, 'does-not-exist');
  const result = await gitWorktree.captureAndCarryBaseDiff({ cwd: repoCwd, dir: bogusDir });
  expect(result.ok).toBe(false);
  expect(result.reason).toMatch(/capturing base diff failed/);
  expect(result.reason).not.toMatch(/maxBuffer/i);
  expect(fs.existsSync(bogusDir)).toBe(false); // nothing leaked into a directory that never existed
});

test('[job] the temp diff file is removed after carry-over on both the success and the git-apply-failure paths', async () => {
  fs.writeFileSync(path.join(repoCwd, 'README.md'), 'uncommitted tracked edit\n', 'utf8');
  const success = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug: 'cleanup-ok' });
  expect(success.ok).toBe(true);
  expect(fs.readdirSync(success.dir).filter((f) => f.startsWith('.sm-worktree-carry-'))).toEqual([]);
  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: success.dir, branch: success.branch });

  // Force a git-apply failure on a genuine clean-base worktree by making the
  // target file read-only before the capture/apply call, so the patch writes
  // fine but applying it fails — the finally block must still remove the temp
  // patch file even though apply itself errored.
  const clean = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug: 'cleanup-fail' });
  expect(clean.ok).toBe(true);
  fs.writeFileSync(path.join(repoCwd, 'README.md'), 'another uncommitted tracked edit\n', 'utf8');
  const targetFile = path.join(clean.dir, 'README.md');
  fs.chmodSync(targetFile, 0o444);
  try {
    const fail = await gitWorktree.captureAndCarryBaseDiff({ cwd: repoCwd, dir: clean.dir });
    expect(fail.ok).toBe(false);
    expect(fail.reason).toMatch(/git apply failed/);
  } finally {
    fs.chmodSync(targetFile, 0o644);
  }
  expect(fs.readdirSync(clean.dir).filter((f) => f.startsWith('.sm-worktree-carry-'))).toEqual([]);
  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: clean.dir, branch: clean.branch });
}, 30_000);

test('[job] falls back once the concurrency cap is reached, and recovers after cleanup', async () => {
  process.env.SM_JOB_WORKTREE_MAX = '1';
  const first = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug: 'cap-1' });
  expect(first.ok).toBe(true);

  const second = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug: 'cap-2' });
  expect(second.ok).toBe(false);
  expect(second.reason).toMatch(/cap reached/);

  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: first.dir, branch: first.branch });

  const third = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug: 'cap-3' });
  expect(third.ok).toBe(true);
  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: third.dir, branch: third.branch });
});

test('[job] a leaked cap count (checkout removed from disk without cleanupWorktree) self-heals on the next createWorktree', async () => {
  process.env.SM_JOB_WORKTREE_MAX = '1';
  const first = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug: 'leak-1' });
  expect(first.ok).toBe(true);

  // Simulate the crash/reap path: the checkout is torn off disk directly
  // (not via cleanupJobWorktree), exactly like a job that got SIGTERM'd or
  // reaped before its own teardown ran — activeWorktreeCount never gets
  // decremented, so the in-memory counter is now permanently stuck at the
  // cap even though nothing real is holding it.
  await execFileSync('git', ['worktree', 'remove', '--force', first.dir], { cwd: repoCwd, encoding: 'utf8' });
  fs.rmSync(first.dir, { recursive: true, force: true });
  expect(gitWorktree._getActiveWorktreeCountForTests('job')).toBe(1);

  // Against unpatched main this next call stays wedged forever: the counter
  // never reflects that nothing is actually checked out anymore.
  const second = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug: 'leak-2' });
  expect(second.ok).toBe(true);
  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: second.dir, branch: second.branch });
});

test('[job] reclaimTerminalJobOrphans removes a completed row\'s clean-of-real-work orphan checkout', async () => {
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug: 'orphan-clean' });
  expect(worktree.ok).toBe(true);
  // Zero commits ahead of main and nothing dirty at all in the checkout —
  // the simplest "safe to reclaim" shape.
  const reclaimed = await gitWorktree.reclaimTerminalJobOrphans({
    cwd: repoCwd,
    terminalSlugs: new Set(['orphan-clean']),
  });
  expect(reclaimed).toEqual(['orphan-clean']);
  expect(fs.existsSync(worktree.dir)).toBe(false);
});

test('[job] reclaimTerminalJobOrphans reclaims a checkout carrying only ops-folder dirty noise', async () => {
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug: 'orphan-ops-noise' });
  expect(worktree.ok).toBe(true);
  fs.mkdirSync(path.join(worktree.dir, 'session-manager-operations'), { recursive: true });
  fs.writeFileSync(path.join(worktree.dir, 'session-manager-operations', 'queue.json'), '{}\n', 'utf8');

  const reclaimed = await gitWorktree.reclaimTerminalJobOrphans({
    cwd: repoCwd,
    terminalSlugs: new Set(['orphan-ops-noise']),
  });
  expect(reclaimed).toEqual(['orphan-ops-noise']);
  expect(fs.existsSync(worktree.dir)).toBe(false);
});

test('[job] reclaimTerminalJobOrphans leaves a checkout with real (non-ops) dirty content alone', async () => {
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug: 'orphan-real-work' });
  expect(worktree.ok).toBe(true);
  fs.writeFileSync(path.join(worktree.dir, 'real-output.txt'), 'not ops noise\n', 'utf8');

  const reclaimed = await gitWorktree.reclaimTerminalJobOrphans({
    cwd: repoCwd,
    terminalSlugs: new Set(['orphan-real-work']),
  });
  expect(reclaimed).toEqual([]);
  expect(fs.existsSync(worktree.dir)).toBe(true);
  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch });
});

test('[job] reclaimTerminalJobOrphans leaves a checkout with unmerged commits alone', async () => {
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug: 'orphan-unmerged' });
  expect(worktree.ok).toBe(true);
  fs.writeFileSync(path.join(worktree.dir, 'new-file.txt'), 'real committed work\n', 'utf8');
  git(['add', '-A'], worktree.dir);
  git(['commit', '-q', '-m', 'unmerged job commit'], worktree.dir);

  const reclaimed = await gitWorktree.reclaimTerminalJobOrphans({
    cwd: repoCwd,
    terminalSlugs: new Set(['orphan-unmerged']),
  });
  expect(reclaimed).toEqual([]);
  expect(fs.existsSync(worktree.dir)).toBe(true);
  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch });
});

test('[job] reclaimTerminalJobOrphans ignores a worktree whose slug is not in terminalSlugs', async () => {
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug: 'not-terminal' });
  expect(worktree.ok).toBe(true);

  const reclaimed = await gitWorktree.reclaimTerminalJobOrphans({
    cwd: repoCwd,
    terminalSlugs: new Set(['some-other-slug']),
  });
  expect(reclaimed).toEqual([]);
  expect(fs.existsSync(worktree.dir)).toBe(true);
  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch });
});

// ──────────────────────────────────────────── PRD 1163: liveness gate in front of reclaimTerminalJobOrphans

test('[job] reclaimTerminalJobOrphans does NOT remove a checkout when an injected isLive predicate reports it live', async () => {
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug: 'terminal-but-live' });
  expect(worktree.ok).toBe(true);
  // Clean-of-real-work shape (zero commits ahead, nothing dirty) — would be
  // reclaimed by the existing two proofs alone. The liveness gate must be
  // checked BEFORE those proofs and override them.
  const isLive = vi.fn(async () => true);

  const reclaimed = await gitWorktree.reclaimTerminalJobOrphans({
    cwd: repoCwd,
    terminalSlugs: new Set(['terminal-but-live']),
    isLive,
  });

  expect(reclaimed).toEqual([]);
  expect(fs.existsSync(worktree.dir)).toBe(true);
  expect(isLive).toHaveBeenCalledWith('terminal-but-live', expect.objectContaining({ worktree: worktree.dir }));
  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch });
});

test('[job] reclaimTerminalJobOrphans still removes a terminal, dead, merged, ops-only-dirty checkout when isLive reports it not live', async () => {
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug: 'terminal-and-dead' });
  expect(worktree.ok).toBe(true);
  const isLive = vi.fn(async () => false);

  const reclaimed = await gitWorktree.reclaimTerminalJobOrphans({
    cwd: repoCwd,
    terminalSlugs: new Set(['terminal-and-dead']),
    isLive,
  });

  expect(reclaimed).toEqual(['terminal-and-dead']);
  expect(fs.existsSync(worktree.dir)).toBe(false);
  expect(isLive).toHaveBeenCalled();
});

test('[job] reclaimTerminalJobOrphans treats an isLive that throws as fail-safe (assume live, do not delete)', async () => {
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug: 'isLive-throws' });
  expect(worktree.ok).toBe(true);
  const isLive = vi.fn(async () => { throw new Error('boom'); });

  const reclaimed = await gitWorktree.reclaimTerminalJobOrphans({
    cwd: repoCwd,
    terminalSlugs: new Set(['isLive-throws']),
    isLive,
  });

  expect(reclaimed).toEqual([]);
  expect(fs.existsSync(worktree.dir)).toBe(true);
  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch });
});

test('[job] jobWorktreeTerminalOrphanLive.buildTerminalOrphanIsLive skips on a live cwd holder BEFORE checking pid, and reports the reason via onLive', async () => {
  const { buildTerminalOrphanIsLive } = require('../jobWorktreeTerminalOrphanLive.cjs');
  const claudePidAlive = vi.fn(() => false); // pid check must never even matter here
  const hasLiveHolder = vi.fn(() => true);
  const onLive = vi.fn();
  const isLive = buildTerminalOrphanIsLive({
    terminalJobs: [{ slug: 'held-slug', runtime: { pid: 4242 } }],
    claudePidAlive,
    hasLiveHolder,
    cwdHolders: new Set(['/tmp/fake']),
    onLive,
  });

  const result = await isLive('held-slug', { worktree: '/tmp/fake/checkout' });

  expect(result).toBe(true);
  expect(hasLiveHolder).toHaveBeenCalledWith('/tmp/fake/checkout', expect.any(Set));
  expect(onLive).toHaveBeenCalledWith('held-slug', expect.stringContaining('live cwd holder'));
});

test('[job] jobWorktreeTerminalOrphanLive.buildTerminalOrphanIsLive falls back to the recorded pid when there is no live holder', async () => {
  const { buildTerminalOrphanIsLive } = require('../jobWorktreeTerminalOrphanLive.cjs');
  const claudePidAlive = vi.fn((pid) => pid === 4242);
  const hasLiveHolder = vi.fn(() => false);
  const onLive = vi.fn();
  const isLive = buildTerminalOrphanIsLive({
    terminalJobs: [{ slug: 'pid-slug', runtime: { pid: 4242 } }],
    claudePidAlive,
    hasLiveHolder,
    onLive,
  });

  expect(await isLive('pid-slug', { worktree: '/tmp/whatever' })).toBe(true);
  expect(onLive).toHaveBeenCalledWith('pid-slug', expect.stringContaining('pid=4242'));

  expect(await isLive('unknown-slug', { worktree: '/tmp/whatever' })).toBe(false);
});

test('[job] getMaxConcurrentWorktrees floors the job cap at the sessionSlots pool size (PRD 1112)', () => {
  const originalSlots = process.env.SM_SESSION_SLOTS;
  try {
    process.env.SM_SESSION_SLOTS = '10';
    expect(gitWorktree.getMaxConcurrentWorktrees('job')).toBe(10);

    // The floor never drops BELOW the existing default (4) even when the
    // slot pool is smaller — this cap only ever widens for isolation, never
    // narrows it below what already shipped.
    process.env.SM_SESSION_SLOTS = '3';
    expect(gitWorktree.getMaxConcurrentWorktrees('job')).toBe(4);
  } finally {
    if (originalSlots === undefined) delete process.env.SM_SESSION_SLOTS;
    else process.env.SM_SESSION_SLOTS = originalSlots;
  }
});

test('[job] an explicit SM_JOB_WORKTREE_MAX wins verbatim over the sessionSlots floor', () => {
  const originalSlots = process.env.SM_SESSION_SLOTS;
  try {
    process.env.SM_SESSION_SLOTS = '10';
    process.env.SM_JOB_WORKTREE_MAX = '2';
    expect(gitWorktree.getMaxConcurrentWorktrees('job')).toBe(2);
  } finally {
    if (originalSlots === undefined) delete process.env.SM_SESSION_SLOTS;
    else process.env.SM_SESSION_SLOTS = originalSlots;
  }
});

test('[epic] getMaxConcurrentWorktrees is unaffected by the sessionSlots pool size', () => {
  const originalSlots = process.env.SM_SESSION_SLOTS;
  try {
    process.env.SM_SESSION_SLOTS = '10';
    expect(gitWorktree.getMaxConcurrentWorktrees('epic')).toBe(50);
  } finally {
    if (originalSlots === undefined) delete process.env.SM_SESSION_SLOTS;
    else process.env.SM_SESSION_SLOTS = originalSlots;
  }
});

test('[job] SM_JOB_WORKTREE_DISABLE=1 restores in-place behaviour', async () => {
  process.env.SM_JOB_WORKTREE_DISABLE = '1';
  const result = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug: 'x' });
  expect(result.ok).toBe(false);
  expect(result.reason).toMatch(/SM_JOB_WORKTREE_DISABLE/);
});

test('[job] reconcileWorktreesOnBoot removes a leaked worktree (simulated crash) and its branch', async () => {
  const slug = 'test-slug-leak';
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  expect(fs.existsSync(worktree.dir)).toBe(true);
  gitWorktree._resetActiveWorktreeCountForTests('job', 0);

  await gitWorktree.reconcileWorktreesOnBoot([repoCwd], { kind: 'job' });

  expect(fs.existsSync(worktree.dir)).toBe(false);
  const branches = git(['branch', '--list', worktree.branch], repoCwd);
  expect(branches.trim()).toBe('');
});

test('[job] reconcileWorktreesOnBoot defaults to kind:job when no opts are given', async () => {
  const slug = 'test-slug-default-kind';
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  await gitWorktree.reconcileWorktreesOnBoot([repoCwd]);
  expect(fs.existsSync(worktree.dir)).toBe(false);
});

test('[job] reconcileWorktreesOnBoot never touches a worktree outside WORKTREE_ROOT', async () => {
  const humanWorktreeDir = path.join(tmpRoot, 'human-made-worktree');
  git(['worktree', 'add', '-b', 'human-branch', humanWorktreeDir, 'HEAD'], repoCwd);
  await gitWorktree.reconcileWorktreesOnBoot([repoCwd], { kind: 'job' });
  expect(fs.existsSync(humanWorktreeDir)).toBe(true);
  git(['worktree', 'remove', '--force', humanWorktreeDir], repoCwd);
});

// ──────────────────────────────────────────── PRD 1162: job-kind isLive gate
// (a job survives an app restart via detached:true, so a worktree found at
// boot is not by itself proof its run already died — see scheduler.cjs's
// boot sweep + jobWorktreeBootLive.cjs, exercised here at the
// reconcileWorktreesOnBoot layer with a fully injected isLive predicate).

test('[job] reconcileWorktreesOnBoot removes a job worktree with no live holder and no running row', async () => {
  const slug = 'test-slug-dead';
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  gitWorktree._resetActiveWorktreeCountForTests('job', 0);

  const isLive = vi.fn(() => false);
  await gitWorktree.reconcileWorktreesOnBoot([repoCwd], { kind: 'job', isLive });

  expect(fs.existsSync(worktree.dir)).toBe(false);
  expect(isLive).toHaveBeenCalledWith(slug, expect.objectContaining({ worktree: worktree.dir }));
});

test('[job] reconcileWorktreesOnBoot SKIPS a worktree whose row is running with a live pid', async () => {
  const slug = 'test-slug-running-live';
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  gitWorktree._resetActiveWorktreeCountForTests('job', 0);

  const isLive = (key) => key === slug;
  const result = await gitWorktree.reconcileWorktreesOnBoot([repoCwd], { kind: 'job', isLive });

  expect(fs.existsSync(worktree.dir)).toBe(true);
  expect(result.checkoutsRemoved).toBe(0);
  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch });
});

test('[job] reconcileWorktreesOnBoot SKIPS a worktree whose row is absent/terminal but a live cwd holder is reported', async () => {
  const slug = 'test-slug-terminal-holder';
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  gitWorktree._resetActiveWorktreeCountForTests('job', 0);

  // Row is absent from the caller's bookkeeping entirely (as if the queue row
  // already went terminal) — only the injected cwd-holder signal says live.
  const isLive = (key, entry) => entry.worktree === worktree.dir;
  const result = await gitWorktree.reconcileWorktreesOnBoot([repoCwd], { kind: 'job', isLive });

  expect(fs.existsSync(worktree.dir)).toBe(true);
  expect(result.checkoutsRemoved).toBe(0);
  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch });
});

// ──────────────────────────────────────────── PRD 1162: hasLiveHolder / listCwdHolders

test('hasLiveHolder returns true for the current process own cwd', () => {
  if (process.platform !== 'linux') return; // darwin has no /proc — covered by the pid-based gate instead
  expect(gitWorktree.hasLiveHolder(process.cwd())).toBe(true);
});

test('hasLiveHolder returns false for a freshly-created empty temp dir nothing holds as cwd', () => {
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-hasLiveHolder-empty-'));
  try {
    expect(gitWorktree.hasLiveHolder(emptyDir)).toBe(false);
  } finally {
    fs.rmSync(emptyDir, { recursive: true, force: true });
  }
});

test('hasLiveHolder never throws for a non-existent path', () => {
  expect(() => gitWorktree.hasLiveHolder('/definitely/does/not/exist/anywhere')).not.toThrow();
  expect(gitWorktree.hasLiveHolder('/definitely/does/not/exist/anywhere')).toBe(false);
});

test('hasLiveHolder still matches a checkout dir whose /proc readlink shows the "(deleted)" suffix (unlinked while a process still held it as cwd)', async () => {
  if (process.platform !== 'linux') return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-hasLiveHolder-deleted-'));
  const child = spawn('sleep', ['5'], { cwd: dir, stdio: 'ignore' });
  try {
    // Give the child a moment to actually chdir before the dir is unlinked.
    await new Promise((resolve) => setTimeout(resolve, 150));
    fs.rmSync(dir, { recursive: true, force: true });
    expect(gitWorktree.hasLiveHolder(dir)).toBe(true);
  } finally {
    child.kill();
  }
});

test('hasLiveHolder accepts a precomputed holders Set from listCwdHolders() and matches a path nested under a holder', () => {
  if (process.platform !== 'linux') return; // darwin: hasLiveHolder always false, per its own contract
  const holders = new Set(['/tmp/some-worktree-checkout']);
  expect(gitWorktree.hasLiveHolder('/tmp/some-worktree-checkout/nested/deep', holders)).toBe(false);
  expect(gitWorktree.hasLiveHolder('/tmp/some-worktree-checkout', holders)).toBe(true);
});

test('listCwdHolders returns a Set and includes the current process own cwd on linux', () => {
  const holders = gitWorktree.listCwdHolders();
  expect(holders).toBeInstanceOf(Set);
  if (process.platform === 'linux') {
    expect(holders.has(path.resolve(process.cwd()))).toBe(true);
  } else {
    expect(holders.size).toBe(0);
  }
});

// ──────────────────────────────────────────── epic kind (new)

test('[epic] createEpicWorktree names the branch sm-epic/<id>, distinct from the job root', async () => {
  const epicId = 'my-epic-abc123';
  const result = await gitWorktree.createEpicWorktree({ cwd: repoCwd, epicId });
  expect(result.ok).toBe(true);
  expect(result.branch).toBe(`sm-epic/${epicId}`);
  expect(result.dir.startsWith(gitWorktree.worktreeRootFor('epic'))).toBe(true);
  expect(result.dir.startsWith(gitWorktree.worktreeRootFor('job'))).toBe(false);
  expect(fs.existsSync(path.join(result.dir, 'README.md'))).toBe(true);

  await gitWorktree.cleanupEpicWorktree({ cwd: repoCwd, dir: result.dir, branch: result.branch });
  expect(fs.existsSync(result.dir)).toBe(false);
});

test('[epic] a commit made inside an epic worktree integrates onto the main tree HEAD', async () => {
  const epicId = 'epic-integrate';
  const worktree = await gitWorktree.createEpicWorktree({ cwd: repoCwd, epicId });
  expect(worktree.ok).toBe(true);

  fs.writeFileSync(path.join(worktree.dir, 'epic-file.txt'), 'epic output\n', 'utf8');
  git(['add', '-A'], worktree.dir);
  git(['commit', '-q', '-m', 'epic commit'], worktree.dir);

  const outcome = await gitWorktree.integrateEpicBranch({ cwd: repoCwd, branch: worktree.branch, epicId });
  expect(outcome.ok).toBe(true);
  expect(outcome.integrated).toBe(true);
  expect(fs.existsSync(path.join(repoCwd, 'epic-file.txt'))).toBe(true);

  await gitWorktree.cleanupEpicWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch });
});

test('[epic] a second createEpicWorktree for the same epic reuses the live worktree untouched', async () => {
  const epicId = 'epic-reuse';
  const first = await gitWorktree.createEpicWorktree({ cwd: repoCwd, epicId });
  expect(first.ok).toBe(true);
  const countAfterFirst = gitWorktree._getActiveWorktreeCountForTests('epic');
  const tip = git(['rev-parse', first.branch], repoCwd).toString().trim();
  const file = path.join(first.dir, 'untracked-live.txt');
  fs.writeFileSync(file, 'live session output\n', 'utf8');

  const second = await gitWorktree.createEpicWorktree({ cwd: repoCwd, epicId });
  expect(second.ok).toBe(true);
  expect(second.reused).toBe(true);
  expect(second.dir).toBe(first.dir);
  expect(second.branch).toBe(first.branch);
  expect(fs.readFileSync(file, 'utf8')).toBe('live session output\n');
  expect(git(['rev-parse', second.branch], repoCwd).toString().trim()).toBe(tip);
  expect(gitWorktree._getActiveWorktreeCountForTests('epic')).toBe(countAfterFirst);

  await gitWorktree.cleanupEpicWorktree({ cwd: repoCwd, dir: first.dir, branch: first.branch });
});

test('[epic] reuse refreshes node_modules links once and still reuses when the sync throws', async () => {
  const deps = require('../worktreeDeps.cjs');
  const epicId = 'epic-reuse-sync';
  const first = await gitWorktree.createEpicWorktree({ cwd: repoCwd, epicId });
  expect(first.ok).toBe(true);
  const spy = vi.spyOn(deps, 'syncNodeModulesLinks').mockResolvedValue({ added: 1, removed: 0 });
  try {
    const second = await gitWorktree.createEpicWorktree({ cwd: repoCwd, epicId });
    expect(second.reused).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith({ mainCwd: repoCwd, worktreeCwd: first.dir });
    spy.mockImplementation(() => { throw new Error('boom'); });
    const third = await gitWorktree.createEpicWorktree({ cwd: repoCwd, epicId });
    expect(third.ok).toBe(true);
    expect(third.reused).toBe(true);
    expect(third.dir).toBe(first.dir);
    expect(spy).toHaveBeenCalledTimes(2);
  } finally {
    spy.mockRestore();
    await gitWorktree.cleanupEpicWorktree({ cwd: repoCwd, dir: first.dir, branch: first.branch });
  }
});

test('[epic] a leftover dir that is not a registered worktree is still replaced', async () => {
  const epicId = 'epic-leftover';
  const probe = await gitWorktree.createEpicWorktree({ cwd: repoCwd, epicId });
  expect(probe.ok).toBe(true);
  await gitWorktree.cleanupEpicWorktree({ cwd: repoCwd, dir: probe.dir, branch: probe.branch });
  fs.mkdirSync(probe.dir, { recursive: true });
  fs.writeFileSync(path.join(probe.dir, 'stale.txt'), 'stale\n', 'utf8');

  const result = await gitWorktree.createEpicWorktree({ cwd: repoCwd, epicId });
  expect(result.ok).toBe(true);
  expect(result.reused).toBeUndefined();
  expect(fs.existsSync(path.join(result.dir, 'README.md'))).toBe(true);
  expect(fs.existsSync(path.join(result.dir, 'stale.txt'))).toBe(false);

  await gitWorktree.cleanupEpicWorktree({ cwd: repoCwd, dir: result.dir, branch: result.branch });
});

test('[epic] no premature cap eviction — many concurrent epic worktrees stay under the default epic cap', async () => {
  const created = [];
  // The job kind's default cap is 4; prove the epic kind doesn't inherit that
  // ceiling by creating more than 4 concurrent epic worktrees successfully.
  for (let i = 0; i < 6; i++) {
    const result = await gitWorktree.createEpicWorktree({ cwd: repoCwd, epicId: `epic-cap-${i}` });
    expect(result.ok).toBe(true);
    created.push(result);
  }
  expect(gitWorktree._getActiveWorktreeCountForTests('epic')).toBe(6);
  // The job counter must be completely unaffected by epic-kind activity.
  expect(gitWorktree._getActiveWorktreeCountForTests('job')).toBe(0);

  for (const worktree of created) {
    await gitWorktree.cleanupEpicWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch });
  }
});

test('[epic] SM_EPIC_WORKTREE_MAX raises/lowers the epic cap independently of the job cap', async () => {
  process.env.SM_EPIC_WORKTREE_MAX = '1';
  const first = await gitWorktree.createEpicWorktree({ cwd: repoCwd, epicId: 'epic-max-1' });
  expect(first.ok).toBe(true);

  const second = await gitWorktree.createEpicWorktree({ cwd: repoCwd, epicId: 'epic-max-2' });
  expect(second.ok).toBe(false);
  expect(second.reason).toMatch(/cap reached/);

  // The job cap (default 4) is untouched by SM_EPIC_WORKTREE_MAX=1.
  const job1 = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug: 'job-max-1' });
  expect(job1.ok).toBe(true);

  await gitWorktree.cleanupEpicWorktree({ cwd: repoCwd, dir: first.dir, branch: first.branch });
  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: job1.dir, branch: job1.branch });
});

test('[epic] isEpicWorktreeCapReached agrees with the reservation but writes neither count', async () => {
  process.env.SM_EPIC_WORKTREE_MAX = '1';
  // A leaked counter: at the cap in memory, nothing on disk. A create would go ahead.
  gitWorktree._resetActiveWorktreeCountForTests('epic', 3);
  expect(await gitWorktree.isEpicWorktreeCapReached()).toBe(false);
  expect(gitWorktree._getActiveWorktreeCountForTests('epic')).toBe(3);

  gitWorktree._resetActiveWorktreeCountForTests('epic', 0);
  const first = await gitWorktree.createEpicWorktree({ cwd: repoCwd, epicId: 'epic-cap-read' });
  expect(first.ok).toBe(true);
  // The check above cached no on-disk count, so a long TTL still observes the new checkout.
  expect(await gitWorktree.getObservedWorktreeCount('epic', 60_000)).toBe(1);
  expect(await gitWorktree.isEpicWorktreeCapReached()).toBe(true);
  expect(gitWorktree._getActiveWorktreeCountForTests('epic')).toBe(1);

  process.env.SM_EPIC_WORKTREE_MAX = '2';
  expect(await gitWorktree.isEpicWorktreeCapReached()).toBe(false);
  expect(gitWorktree._getActiveWorktreeCountForTests('epic')).toBe(1);
  await gitWorktree.cleanupEpicWorktree({ cwd: repoCwd, dir: first.dir, branch: first.branch });
});

test('[epic] SM_EPIC_WORKTREE_DISABLE=1 restores in-place behaviour independently of the job kill-switch', async () => {
  process.env.SM_EPIC_WORKTREE_DISABLE = '1';
  const epicResult = await gitWorktree.createEpicWorktree({ cwd: repoCwd, epicId: 'x' });
  expect(epicResult.ok).toBe(false);
  expect(epicResult.reason).toMatch(/SM_EPIC_WORKTREE_DISABLE/);

  // The job kind must still work — the two kill-switches are independent.
  const jobResult = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug: 'x' });
  expect(jobResult.ok).toBe(true);
  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: jobResult.dir, branch: jobResult.branch });
});

test('[epic] the per-project UI toggle (epicWorktreeProjectConfig.cjs) disables isolation for just that cwd', async () => {
  const projectConfig = require('../../epic/epicWorktreeProjectConfig.cjs');
  projectConfig.setEpicWorktreeDisabledForProject(repoCwd, true);
  expect(projectConfig.isEpicWorktreeDisabledForProject(repoCwd)).toBe(true);

  const result = await gitWorktree.createEpicWorktree({ cwd: repoCwd, epicId: 'toggle-x' });
  expect(result.ok).toBe(false);
  expect(result.reason).toMatch(/isolation toggle/);

  // A different, untouched project cwd is unaffected — the toggle is
  // per-project (its own <cwd>/session-manager-operations/prompt-sessions/
  // epic-worktree-config.json), not machine-wide like the env var.
  const otherCwd = path.join(tmpRoot, 'other-repo');
  initRepo(otherCwd);
  const otherResult = await gitWorktree.createEpicWorktree({ cwd: otherCwd, epicId: 'toggle-y' });
  expect(otherResult.ok).toBe(true);
  await gitWorktree.cleanupEpicWorktree({ cwd: otherCwd, dir: otherResult.dir, branch: otherResult.branch });

  // Turning it back off restores isolation for the original project.
  projectConfig.setEpicWorktreeDisabledForProject(repoCwd, false);
  expect(projectConfig.isEpicWorktreeDisabledForProject(repoCwd)).toBe(false);
  const restored = await gitWorktree.createEpicWorktree({ cwd: repoCwd, epicId: 'toggle-z' });
  expect(restored.ok).toBe(true);
  await gitWorktree.cleanupEpicWorktree({ cwd: repoCwd, dir: restored.dir, branch: restored.branch });
});

test('[epic] reconcileWorktreesOnBoot removes a leaked epic worktree with no liveness predicate given', async () => {
  const epicId = 'epic-leak';
  const worktree = await gitWorktree.createEpicWorktree({ cwd: repoCwd, epicId });
  expect(fs.existsSync(worktree.dir)).toBe(true);
  gitWorktree._resetActiveWorktreeCountForTests('epic', 0);

  await gitWorktree.reconcileWorktreesOnBoot([repoCwd], { kind: 'epic' });

  expect(fs.existsSync(worktree.dir)).toBe(false);
  const branches = git(['branch', '--list', worktree.branch], repoCwd);
  expect(branches.trim()).toBe('');
});

test('[epic] reconcileWorktreesOnBoot does NOT remove a worktree whose owning Epic is still active, per the isLive predicate', async () => {
  const liveEpicId = 'epic-still-active';
  const deadEpicId = 'epic-orphaned';
  const liveWorktree = await gitWorktree.createEpicWorktree({ cwd: repoCwd, epicId: liveEpicId });
  const deadWorktree = await gitWorktree.createEpicWorktree({ cwd: repoCwd, epicId: deadEpicId });
  gitWorktree._resetActiveWorktreeCountForTests('epic', 0);

  // Stub for a real active-index.json read (wired in the next PRD in this
  // chain) — this only needs to prove reconcileWorktreesOnBoot accepts and
  // respects a liveness predicate.
  const activeIndexStub = new Set([liveEpicId]);
  const isLive = async (epicId) => activeIndexStub.has(epicId);

  await gitWorktree.reconcileWorktreesOnBoot([repoCwd], { kind: 'epic', isLive });

  expect(fs.existsSync(liveWorktree.dir)).toBe(true);
  expect(fs.existsSync(deadWorktree.dir)).toBe(false);
  const liveBranches = git(['branch', '--list', liveWorktree.branch], repoCwd);
  expect(liveBranches).toContain(liveEpicId);
  const deadBranches = git(['branch', '--list', deadWorktree.branch], repoCwd);
  expect(deadBranches.trim()).toBe('');

  // Cleanup: the live one is left registered by design; tear it down manually
  // so afterEach's rm doesn't leave a dangling worktree registration.
  await gitWorktree.cleanupEpicWorktree({ cwd: repoCwd, dir: liveWorktree.dir, branch: liveWorktree.branch });
});

test('[epic] reconcileWorktreesOnBoot for kind:epic never touches a job-kind worktree, and vice versa', async () => {
  const jobWorktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug: 'cross-kind-job' });
  const epicWorktree = await gitWorktree.createEpicWorktree({ cwd: repoCwd, epicId: 'cross-kind-epic' });

  await gitWorktree.reconcileWorktreesOnBoot([repoCwd], { kind: 'epic' });
  expect(fs.existsSync(jobWorktree.dir)).toBe(true);
  expect(fs.existsSync(epicWorktree.dir)).toBe(false);

  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: jobWorktree.dir, branch: jobWorktree.branch });
});

test('keyFromBranch strips the kind-specific prefix and returns null for a foreign branch', () => {
  expect(gitWorktree.keyFromBranch('epic', 'sm-epic/abc-123')).toBe('abc-123');
  expect(gitWorktree.keyFromBranch('job', 'sm-job/my-slug')).toBe('my-slug');
  expect(gitWorktree.keyFromBranch('epic', 'sm-job/my-slug')).toBe(null);
  expect(gitWorktree.keyFromBranch('job', 'main')).toBe(null);
});

test('createWorktree throws on an unknown kind', async () => {
  await expect(gitWorktree.createWorktree({ kind: 'bogus', cwd: repoCwd, key: 'x' })).rejects.toThrow(/unknown kind/);
});

// ──────────────────────────────────────────── isBaseTreeClean (PRD 1064)

test('isBaseTreeClean ignores untracked files — a single stray untracked file must not disable isolation', async () => {
  fs.writeFileSync(path.join(repoCwd, 'scratch_untracked.txt'), 'not tracked\n', 'utf8');
  expect(await gitWorktree.isBaseTreeClean(repoCwd)).toBe(true);
});

test('isBaseTreeClean still reports dirty for a modified TRACKED file', async () => {
  fs.writeFileSync(path.join(repoCwd, 'README.md'), 'modified tracked content\n', 'utf8');
  expect(await gitWorktree.isBaseTreeClean(repoCwd)).toBe(false);
});

// ──────────────────────────────────────────── orphaned on-disk checkouts (PRD 1108)

test('[job] cleanupWorktree rmdirs the now-empty parent hash dir, but a sibling checkout in the same hash dir survives', async () => {
  const first = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug: 'sibling-a' });
  const second = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug: 'sibling-b' });
  expect(first.ok).toBe(true);
  expect(second.ok).toBe(true);
  const hashDir = path.dirname(first.dir);
  expect(path.dirname(second.dir)).toBe(hashDir);

  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: first.dir, branch: first.branch });
  expect(fs.existsSync(first.dir)).toBe(false);
  // The hash dir must survive — the sibling checkout still lives under it.
  expect(fs.existsSync(hashDir)).toBe(true);
  expect(fs.existsSync(second.dir)).toBe(true);

  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: second.dir, branch: second.branch });
  expect(fs.existsSync(second.dir)).toBe(false);
  // Now that the last sibling is gone, the empty hash dir is reclaimed too.
  expect(fs.existsSync(hashDir)).toBe(false);
});

test('[job] reconcileWorktreesOnBoot reclaims an orphaned on-disk checkout for a project cwd it was never handed', async () => {
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug: 'orphan-old' });
  expect(worktree.ok).toBe(true);
  gitWorktree._resetActiveWorktreeCountForTests('job', 0);
  // Simulate age: back-date the checkout dir's mtime well past the 1s
  // threshold used below, without touching anything about its content.
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(worktree.dir, old, old);

  // No cwd handed in at all — this is the "project no longer tracked" case
  // the per-cwd loop can never reach on its own.
  await gitWorktree.reconcileWorktreesOnBoot([], { kind: 'job', staleAgeMs: 1_000 });

  expect(fs.existsSync(worktree.dir)).toBe(false);
  // The hash dir it lived under is empty now and must be reclaimed too.
  expect(fs.existsSync(path.dirname(worktree.dir))).toBe(false);
  // The main tree's own worktree registration must not be left dangling.
  const list = git(['worktree', 'list', '--porcelain'], repoCwd);
  expect(list).not.toContain(worktree.dir);
});

test('[job] reconcileWorktreesOnBoot never reclaims a fresh, in-use checkout younger than the age threshold', async () => {
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug: 'fresh-in-use' });
  expect(worktree.ok).toBe(true);
  gitWorktree._resetActiveWorktreeCountForTests('job', 0);

  await gitWorktree.reconcileWorktreesOnBoot([], { kind: 'job', staleAgeMs: 24 * 60 * 60 * 1000 });

  expect(fs.existsSync(worktree.dir)).toBe(true);
  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch });
});

test('[epic] the orphan sweep age threshold defaults much higher (7 days) than the job kind (24h)', () => {
  expect(gitWorktree.getStaleSweepAgeMs('job')).toBe(24 * 60 * 60 * 1000);
  expect(gitWorktree.getStaleSweepAgeMs('epic')).toBe(7 * 24 * 60 * 60 * 1000);
});

test('[epic] SM_EPIC_WORKTREE_STALE_MS overrides the epic orphan-sweep age threshold independently of the job env var', () => {
  const original = process.env.SM_EPIC_WORKTREE_STALE_MS;
  try {
    process.env.SM_EPIC_WORKTREE_STALE_MS = '12345';
    expect(gitWorktree.getStaleSweepAgeMs('epic')).toBe(12345);
    expect(gitWorktree.getStaleSweepAgeMs('job')).toBe(24 * 60 * 60 * 1000);
  } finally {
    if (original === undefined) delete process.env.SM_EPIC_WORKTREE_STALE_MS;
    else process.env.SM_EPIC_WORKTREE_STALE_MS = original;
  }
});

test('[job] sweepStaleWorktreeCheckouts treats staleAgeMs: 0 as "reclaim immediately", not as "unset — use the default"', async () => {
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug: 'zero-age' });
  expect(worktree.ok).toBe(true);
  gitWorktree._resetActiveWorktreeCountForTests('job', 0);

  const result = await gitWorktree.sweepStaleWorktreeCheckouts('job', { staleAgeMs: 0 });

  expect(result.checkoutsRemoved).toBe(1);
  expect(fs.existsSync(worktree.dir)).toBe(false);
});

test('[job] sweepStaleWorktreeCheckouts does NOT remove an old-mtime checkout with a live holder, regardless of age', async () => {
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug: 'stale-but-live' });
  expect(worktree.ok).toBe(true);
  const holders = new Set([path.resolve(worktree.dir)]);

  const result = await gitWorktree.sweepStaleWorktreeCheckouts('job', { staleAgeMs: 0, holders });

  expect(result.checkoutsRemoved).toBe(0);
  expect(fs.existsSync(worktree.dir)).toBe(true);
  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch });
});

test('[job] sweepStaleWorktreeCheckouts removes an old-mtime checkout when there is no live holder', async () => {
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug: 'stale-and-dead' });
  expect(worktree.ok).toBe(true);
  // A populated holders set (some unrelated live cwd) that does not cover this checkout —
  // exercises the liveness gate for real instead of defeating it with an empty set.
  const holders = new Set([path.resolve(tmpRoot, 'unrelated-live-holder')]);

  const result = await gitWorktree.sweepStaleWorktreeCheckouts('job', { staleAgeMs: 0, holders });

  expect(result.checkoutsRemoved).toBe(1);
  expect(fs.existsSync(worktree.dir)).toBe(false);
});

test('[job] sweepStaleWorktreeCheckouts never deletes anything outside its own kind root, even via a symlink shaped like a traversal', async () => {
  const outsideDir = path.join(tmpRoot, 'outside-root');
  fs.mkdirSync(outsideDir, { recursive: true });
  const markerFile = path.join(outsideDir, 'do-not-delete.txt');
  fs.writeFileSync(markerFile, 'still here\n', 'utf8');

  const root = gitWorktree.worktreeRootFor('job');
  const hashDir = path.join(root, 'traversal-hash-dir');
  fs.mkdirSync(hashDir, { recursive: true });
  const escapePath = path.join(hashDir, 'escape');
  fs.symlinkSync(outsideDir, escapePath, 'dir');

  const result = await gitWorktree.sweepStaleWorktreeCheckouts('job', { staleAgeMs: 0 });

  expect(fs.existsSync(markerFile)).toBe(true);
  expect(fs.existsSync(outsideDir)).toBe(true);
  expect(result.checkoutsRemoved).toBe(0);

  fs.rmSync(hashDir, { recursive: true, force: true });
});

test('[job] reconcileWorktreesOnBoot logs a one-shot report line with reclaimed counts', async () => {
  const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    await gitWorktree.reconcileWorktreesOnBoot([repoCwd], { kind: 'job' });
    expect(logSpy).toHaveBeenCalledWith(expect.stringMatching(/boot sweep \(kind:job\): reclaimed \d+ checkout\(s\), \d+ empty root dir\(s\)/));
  } finally {
    logSpy.mockRestore();
  }
});

// ──────────────────────────────────────────── PRD 1125: auto-resolve identical-duplicate merge blocks

test('[job] integrateBranch auto-resolves when every blocking path (tracked + untracked) is byte-identical to the branch', async () => {
  process.env.SM_LINEAR_LANDING_DISABLE = '1'; // exercises the --no-ff fallback path
  const slug = 'test-slug-identical-duplicates';
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  expect(worktree.ok).toBe(true);

  // The job's own real work, committed on its branch.
  fs.writeFileSync(path.join(worktree.dir, 'fileA'), 'shared-value\n', 'utf8');
  fs.mkdirSync(path.join(worktree.dir, 'newdir'), { recursive: true });
  fs.writeFileSync(path.join(worktree.dir, 'newdir', 'fileU'), 'untracked-shared-value\n', 'utf8');
  git(['add', '-A'], worktree.dir);
  git(['commit', '-q', '-m', 'job commit'], worktree.dir);

  // The shared main tree independently ends up with the SAME bytes on both
  // a tracked path (dirty, uncommitted) and an untracked path — exactly the
  // 2026-09-06 starry-night-ships incident shape: a prior in-place run left
  // these duplicates behind uncommitted.
  fs.writeFileSync(path.join(repoCwd, 'fileA'), 'shared-value\n', 'utf8');
  fs.mkdirSync(path.join(repoCwd, 'newdir'), { recursive: true });
  fs.writeFileSync(path.join(repoCwd, 'newdir', 'fileU'), 'untracked-shared-value\n', 'utf8');

  const outcome = await gitWorktree.integrateJobBranch({ cwd: repoCwd, branch: worktree.branch, slug });
  expect(outcome.ok).toBe(true);
  expect(outcome.integrated).toBe(true);
  expect(outcome.mergeCommit ?? outcome.fastForward).toBeTruthy();
  expect(outcome.autoResolved).toBe('identical_working_tree_duplicates');
  expect(outcome.resolvedPaths.sort()).toEqual(['fileA', 'newdir/fileU'].sort());

  expect(fs.readFileSync(path.join(repoCwd, 'fileA'), 'utf8')).toBe('shared-value\n');
  expect(fs.readFileSync(path.join(repoCwd, 'newdir', 'fileU'), 'utf8')).toBe('untracked-shared-value\n');
  expect(git(['status', '--porcelain'], repoCwd).trim()).toBe('');

  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch, keepBranch: !outcome.ok });
});

test('[job] integrateBranch does NOT auto-resolve when one blocking path differs from the branch — same reason as today', async () => {
  process.env.SM_LINEAR_LANDING_DISABLE = '1'; // exercises the --no-ff fallback path
  const slug = 'test-slug-one-differing-path';
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  expect(worktree.ok).toBe(true);

  fs.writeFileSync(path.join(worktree.dir, 'fileA'), 'branch-value\n', 'utf8');
  git(['add', '-A'], worktree.dir);
  git(['commit', '-q', '-m', 'job commit'], worktree.dir);

  // Main tree's dirty copy diverges from the branch's committed content —
  // real information is at risk, so this must NOT be discarded.
  fs.writeFileSync(path.join(repoCwd, 'fileA'), 'different-local-value\n', 'utf8');

  const outcome = await gitWorktree.integrateJobBranch({ cwd: repoCwd, branch: worktree.branch, slug });
  expect(outcome.ok).toBe(false);
  expect(outcome.reason).toMatch(/merge failed \(likely a real content conflict\)/);
  expect(fs.readFileSync(path.join(repoCwd, 'fileA'), 'utf8')).toBe('different-local-value\n');
  expect(git(['status', '--porcelain'], repoCwd).trim()).not.toBe('');

  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch, keepBranch: true });
});

test('[job] integrateBranch falls through to today\'s failure when stderr has no parseable blocking-path block (a genuine content conflict)', async () => {
  const slug = 'test-slug-unparseable-stderr';
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  expect(worktree.ok).toBe(true);

  fs.writeFileSync(path.join(worktree.dir, 'README.md'), 'job edit\n', 'utf8');
  git(['add', '-A'], worktree.dir);
  git(['commit', '-q', '-m', 'job edits README'], worktree.dir);

  // A committed (not dirty) diverging edit on the main tree produces git's
  // ordinary "CONFLICT (content)" stderr shape, not the "would be
  // overwritten" block parseBlockingMergePaths looks for.
  fs.writeFileSync(path.join(repoCwd, 'README.md'), 'main tree edit\n', 'utf8');
  git(['add', '-A'], repoCwd);
  git(['commit', '-q', '-m', 'main tree edits README'], repoCwd);

  const outcome = await gitWorktree.integrateJobBranch({ cwd: repoCwd, branch: worktree.branch, slug });
  expect(outcome.ok).toBe(false);
  expect(outcome.reason).toMatch(/merge failed \(likely a real content conflict\)/);
  expect(git(['status', '--porcelain'], repoCwd).trim()).toBe('');

  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch, keepBranch: true });
});

test('[job] integrateBranch aborts cleanly when the single retry also fails on a genuine conflict elsewhere', async () => {
  const slug = 'test-slug-retry-fails';
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  expect(worktree.ok).toBe(true);

  // The branch's own real work: extends fileA (existing, tracked since
  // initRepo's README.md commit doesn't cover it — add it fresh here) and
  // ADDS a brand-new fileB.txt.
  fs.writeFileSync(path.join(worktree.dir, 'fileA'), 'shared-value\n', 'utf8');
  fs.writeFileSync(path.join(worktree.dir, 'fileB.txt'), 'branch B change\n', 'utf8');
  git(['add', '-A'], worktree.dir);
  git(['commit', '-q', '-m', 'job commit: fileA + fileB'], worktree.dir);

  // Main tree independently ADDS the SAME path with DIFFERENT content — a
  // genuine "both added, diverging content" conflict on fileB.txt.
  fs.writeFileSync(path.join(repoCwd, 'fileB.txt'), 'base B change\n', 'utf8');
  git(['add', '-A'], repoCwd);
  git(['commit', '-q', '-m', 'main tree diverges fileB'], repoCwd);
  // ...and ALSO leaves fileA dirty with content byte-identical to the branch
  // — the one blocking path the initial merge attempt refuses on, and the
  // one the auto-resolve retry successfully discards.
  fs.writeFileSync(path.join(repoCwd, 'fileA'), 'shared-value\n', 'utf8');

  const outcome = await gitWorktree.integrateJobBranch({ cwd: repoCwd, branch: worktree.branch, slug });
  expect(outcome.ok).toBe(false);
  expect(outcome.reason).toMatch(/merge failed \(likely a real content conflict\)/);
  // The retry's half-applied merge must be aborted, not left mid-merge.
  expect(git(['status', '--porcelain'], repoCwd).trim()).toBe('');
  expect(fs.existsSync(path.join(repoCwd, '.git', 'MERGE_HEAD'))).toBe(false);

  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch, keepBranch: true });
});

// ──────────────────────────────────────────── default-branch integration guard (PRD: starry-night-ships wrong-base merges)

test('[guard] integrateBranch proceeds normally when HEAD is on the repo default branch', async () => {
  const slug = 'test-slug-guard-default-ok';
  const defaultBranch = git(['symbolic-ref', '--short', 'HEAD'], repoCwd).trim();
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  expect(worktree.ok).toBe(true);

  fs.writeFileSync(path.join(worktree.dir, 'guard-ok.txt'), 'job output\n', 'utf8');
  git(['add', '-A'], worktree.dir);
  git(['commit', '-q', '-m', 'job commit'], worktree.dir);

  expect(await gitWorktree.getCurrentBranch(repoCwd)).toBe(defaultBranch);
  const outcome = await gitWorktree.integrateJobBranch({ cwd: repoCwd, branch: worktree.branch, slug });
  expect(outcome.ok).toBe(true);
  expect(outcome.integrated).toBe(true);

  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch });
});

test('[guard] integrateBranch refuses when HEAD is on a stray sm-job/* branch, naming both branches in the reason, and mutates nothing', async () => {
  const defaultBranch = git(['symbolic-ref', '--short', 'HEAD'], repoCwd).trim();
  const slugB = 'test-slug-guard-stray-b';
  const strayBranch = 'sm-job/leftover-from-a-prior-run';
  const worktreeB = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug: slugB });
  fs.writeFileSync(path.join(worktreeB.dir, 'guard-stray.txt'), 'branch b output\n', 'utf8');
  git(['add', '-A'], worktreeB.dir);
  git(['commit', '-q', '-m', 'job commit b'], worktreeB.dir);

  // Simulate the live incident: the SHARED tree's own HEAD got checked out
  // onto a leftover job branch instead of staying on the default branch.
  git(['checkout', '-b', strayBranch], repoCwd);
  const headBefore = git(['rev-parse', 'HEAD'], repoCwd).trim();
  const statusBefore = git(['status', '--porcelain'], repoCwd);

  const outcome = await gitWorktree.integrateJobBranch({ cwd: repoCwd, branch: worktreeB.branch, slug: slugB });
  expect(outcome.ok).toBe(false);
  expect(outcome.reason).toContain(defaultBranch);
  expect(outcome.reason).toContain(strayBranch);

  // Refusing must not touch git state: no checkout/reset/switch performed.
  expect(git(['rev-parse', 'HEAD'], repoCwd).trim()).toBe(headBefore);
  expect(git(['status', '--porcelain'], repoCwd)).toBe(statusBefore);

  git(['checkout', defaultBranch], repoCwd);
  git(['branch', '-D', strayBranch], repoCwd);
  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktreeB.dir, branch: worktreeB.branch, keepBranch: true });
  try { git(['branch', '-D', worktreeB.branch], repoCwd); } catch { /* best-effort */ }
});

test('[guard] integrateBranch refuses on a detached HEAD, reporting "detached HEAD" rather than treating it as a branch', async () => {
  const defaultBranch = git(['symbolic-ref', '--short', 'HEAD'], repoCwd).trim();
  const slug = 'test-slug-guard-detached';
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  fs.writeFileSync(path.join(worktree.dir, 'guard-detached.txt'), 'output\n', 'utf8');
  git(['add', '-A'], worktree.dir);
  git(['commit', '-q', '-m', 'job commit'], worktree.dir);

  const headSha = git(['rev-parse', 'HEAD'], repoCwd).trim();
  git(['checkout', '--detach', headSha], repoCwd);
  expect(await gitWorktree.getCurrentBranch(repoCwd)).toBeNull();

  const outcome = await gitWorktree.integrateJobBranch({ cwd: repoCwd, branch: worktree.branch, slug });
  expect(outcome.ok).toBe(false);
  expect(outcome.reason).toContain('detached HEAD');
  expect(outcome.reason).toContain(defaultBranch);

  git(['checkout', defaultBranch], repoCwd);
  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch, keepBranch: true });
  try { git(['branch', '-D', worktree.branch], repoCwd); } catch { /* best-effort */ }
});

test('[guard] resolveDefaultBranch resolves a sensible default (the sole local branch) for a repo with no remote, and integration still proceeds', async () => {
  const remoteOut = execFileSync('git', ['remote'], { cwd: repoCwd, encoding: 'utf8' }).trim();
  expect(remoteOut).toBe('');
  const defaultBranch = git(['symbolic-ref', '--short', 'HEAD'], repoCwd).trim();
  expect(await gitWorktree.resolveDefaultBranch(repoCwd)).toBe(defaultBranch);

  const slug = 'test-slug-guard-no-remote';
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  fs.writeFileSync(path.join(worktree.dir, 'guard-no-remote.txt'), 'output\n', 'utf8');
  git(['add', '-A'], worktree.dir);
  git(['commit', '-q', '-m', 'job commit'], worktree.dir);

  const outcome = await gitWorktree.integrateJobBranch({ cwd: repoCwd, branch: worktree.branch, slug });
  expect(outcome.ok).toBe(true);
  expect(outcome.integrated).toBe(true);

  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch });
});

// ──────────────────────────────────────────── recorded base-branch integration (PRD: integrate-onto-recorded-base-branch)

test('[base-branch] integrates onto recorded feature base branch when the checkout legitimately sits on a non-default branch', async () => {
  const defaultBranch = git(['symbolic-ref', '--short', 'HEAD'], repoCwd).trim();
  git(['checkout', '-b', 'feat/json-display'], repoCwd);

  const slug = 'test-slug-base-feature';
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  expect(worktree.ok).toBe(true);
  expect(worktree.baseBranch).toBe('feat/json-display');

  fs.writeFileSync(path.join(worktree.dir, 'feature-output.txt'), 'job output\n', 'utf8');
  git(['add', '-A'], worktree.dir);
  git(['commit', '-q', '-m', 'job commit on feature checkout'], worktree.dir);

  // The checkout stays on the feature branch the whole time — never the repo default.
  expect(await gitWorktree.getCurrentBranch(repoCwd)).toBe('feat/json-display');
  const outcome = await gitWorktree.integrateJobBranch({ cwd: repoCwd, branch: worktree.branch, slug, baseBranch: worktree.baseBranch });
  expect(outcome.ok).toBe(true);
  expect(outcome.integrated).toBe(true);
  expect(fs.existsSync(path.join(repoCwd, 'feature-output.txt'))).toBe(true);

  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch });
  git(['checkout', defaultBranch], repoCwd);
  git(['branch', '-D', 'feat/json-display'], repoCwd);
});

test('[base-branch] refuses with stray_checkout when HEAD moved off the recorded base branch', async () => {
  const defaultBranch = git(['symbolic-ref', '--short', 'HEAD'], repoCwd).trim();
  git(['checkout', '-b', 'feat/json-display'], repoCwd);

  const slug = 'test-slug-base-moved';
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  expect(worktree.ok).toBe(true);
  expect(worktree.baseBranch).toBe('feat/json-display');

  fs.writeFileSync(path.join(worktree.dir, 'feature-output-2.txt'), 'job output\n', 'utf8');
  git(['add', '-A'], worktree.dir);
  git(['commit', '-q', '-m', 'job commit on feature checkout'], worktree.dir);

  // The checkout moves off the recorded base branch before integration runs.
  git(['checkout', defaultBranch], repoCwd);
  const headBefore = git(['rev-parse', 'HEAD'], repoCwd).trim();
  const statusBefore = git(['status', '--porcelain'], repoCwd);

  const outcome = await gitWorktree.integrateJobBranch({ cwd: repoCwd, branch: worktree.branch, slug, baseBranch: worktree.baseBranch });
  expect(outcome.ok).toBe(false);
  expect(outcome.failureKind).toBe('stray_checkout');
  expect(outcome.expectedBranch).toBe('feat/json-display');
  expect(outcome.actualBranch).toBe(defaultBranch);
  expect(outcome.reason).toMatch(/^refusing to integrate: HEAD is on "/);
  expect(outcome.reason).toContain('feat/json-display');

  // Refusing must not touch git state: no checkout/reset/switch performed.
  expect(git(['rev-parse', 'HEAD'], repoCwd).trim()).toBe(headBefore);
  expect(git(['status', '--porcelain'], repoCwd)).toBe(statusBefore);

  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch, keepBranch: true });
  try { git(['branch', '-D', worktree.branch], repoCwd); } catch { /* best-effort */ }
  git(['branch', '-D', 'feat/json-display'], repoCwd);
});

test('[base-branch] ignores an sm-job/ recorded base and falls back to the repo default branch', async () => {
  const defaultBranch = git(['symbolic-ref', '--short', 'HEAD'], repoCwd).trim();
  const slug = 'test-slug-base-sm-job-ignored';
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  expect(worktree.ok).toBe(true);

  fs.writeFileSync(path.join(worktree.dir, 'sm-job-base-ignored.txt'), 'job output\n', 'utf8');
  git(['add', '-A'], worktree.dir);
  git(['commit', '-q', '-m', 'job commit'], worktree.dir);

  // repoCwd sits on the real default branch — an sm-job/* baseBranch value
  // (e.g. read back off a stale job row) must be treated the same as no
  // baseBranch at all, falling back to resolveDefaultBranch(cwd).
  const outcome = await gitWorktree.integrateJobBranch({
    cwd: repoCwd, branch: worktree.branch, slug, baseBranch: 'sm-job/leftover-from-a-prior-run',
  });
  expect(outcome.ok).toBe(true);
  expect(outcome.integrated).toBe(true);
  expect(await gitWorktree.getCurrentBranch(repoCwd)).toBe(defaultBranch);

  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch });
});

test('[guard][epic] integrateEpicBranch inherits the same guard and still merges cleanly when HEAD is on the default branch', async () => {
  const epicId = 'test-epic-guard-ok';
  const worktree = await gitWorktree.createEpicWorktree({ cwd: repoCwd, epicId });
  expect(worktree.ok).toBe(true);

  fs.writeFileSync(path.join(worktree.dir, 'epic-guard.txt'), 'epic output\n', 'utf8');
  git(['add', '-A'], worktree.dir);
  git(['commit', '-q', '-m', 'epic commit'], worktree.dir);

  const outcome = await gitWorktree.integrateEpicBranch({ cwd: repoCwd, branch: worktree.branch, epicId });
  expect(outcome.ok).toBe(true);
  expect(outcome.integrated).toBe(true);

  await gitWorktree.cleanupEpicWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch });
});

// ── integrateBranch failure subtype classification (mc-01) ──

test('[job] integrateBranch classifies a dirty different tracked file as failureKind blocking_paths', async () => {
  process.env.SM_LINEAR_LANDING_DISABLE = '1'; // exercises the --no-ff fallback path
  const slug = 'test-slug-kind-blocking';
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  expect(worktree.ok).toBe(true);

  fs.writeFileSync(path.join(worktree.dir, 'README.md'), 'job edit\n', 'utf8');
  git(['add', '-A'], worktree.dir);
  git(['commit', '-q', '-m', 'job edits README'], worktree.dir);
  // Dirty (uncommitted), byte-DIFFERENT edit in the main tree blocks the merge.
  fs.writeFileSync(path.join(repoCwd, 'README.md'), 'different local edit\n', 'utf8');

  const outcome = await gitWorktree.integrateJobBranch({ cwd: repoCwd, branch: worktree.branch, slug });
  expect(outcome.ok).toBe(false);
  expect(outcome.reason).toMatch(/merge failed \(likely a real content conflict\)/);
  expect(outcome.failureKind).toBe('blocking_paths');
  expect(outcome.blockingPaths.tracked).toEqual(['README.md']);
  expect(outcome.blockingPaths.untracked).toEqual([]);

  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch, keepBranch: true });
});

test('[job] integrateBranch classifies diverging same-line commits as content_conflict with the conflicted path', async () => {
  const slug = 'test-slug-kind-content';
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  expect(worktree.ok).toBe(true);

  fs.writeFileSync(path.join(worktree.dir, 'README.md'), 'job edit\n', 'utf8');
  git(['add', '-A'], worktree.dir);
  git(['commit', '-q', '-m', 'job edits README'], worktree.dir);
  fs.writeFileSync(path.join(repoCwd, 'README.md'), 'main tree edit\n', 'utf8');
  git(['add', '-A'], repoCwd);
  git(['commit', '-q', '-m', 'main tree edits README'], repoCwd);

  const outcome = await gitWorktree.integrateJobBranch({ cwd: repoCwd, branch: worktree.branch, slug });
  expect(outcome.ok).toBe(false);
  expect(outcome.failureKind).toBe('content_conflict');
  expect(outcome.conflictedPaths).toEqual(['README.md']);
  // The abort still ran.
  expect(fs.existsSync(path.join(repoCwd, '.git', 'MERGE_HEAD'))).toBe(false);
  expect(git(['status', '--porcelain'], repoCwd).trim()).toBe('');

  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch, keepBranch: true });
});

test('[job] integrateBranch classifies disjoint appends to the END of one file as content_conflict when the path is not allowlisted (.js)', async () => {
  const slug = 'test-slug-kind-append';
  fs.writeFileSync(path.join(repoCwd, 'src.js'), '// intro\n', 'utf8');
  git(['add', '-A'], repoCwd);
  git(['commit', '-q', '-m', 'add src.js'], repoCwd);
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  expect(worktree.ok).toBe(true);

  fs.appendFileSync(path.join(worktree.dir, 'src.js'), '\n// Section Six\nsix body\n', 'utf8');
  git(['add', '-A'], worktree.dir);
  git(['commit', '-q', '-m', 'job appends section six'], worktree.dir);
  fs.appendFileSync(path.join(repoCwd, 'src.js'), '\n## Section Seven\nseven body\n\n## Section Ten\nten body\n', 'utf8');
  git(['add', '-A'], repoCwd);
  git(['commit', '-q', '-m', 'main appends sections seven and ten'], repoCwd);

  const outcome = await gitWorktree.integrateJobBranch({ cwd: repoCwd, branch: worktree.branch, slug });
  expect(outcome.ok).toBe(false);
  expect(outcome.failureKind).toBe('content_conflict');
  expect(outcome.conflictedPaths).toEqual(['src.js']);

  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch, keepBranch: true });
});

// ── pure-addition merge-conflict auto-resolve (mc-02) ──

async function conflictScenario(slug, { base, side, main }) {
  for (const [f, c] of Object.entries(base)) {
    fs.mkdirSync(path.dirname(path.join(repoCwd, f)), { recursive: true });
    fs.writeFileSync(path.join(repoCwd, f), c, 'utf8');
  }
  git(['add', '-A'], repoCwd);
  git(['commit', '-q', '-m', 'base files'], repoCwd);
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  expect(worktree.ok).toBe(true);
  for (const [f, c] of Object.entries(side)) {
    fs.mkdirSync(path.dirname(path.join(worktree.dir, f)), { recursive: true });
    fs.writeFileSync(path.join(worktree.dir, f), c, 'utf8');
  }
  git(['add', '-A'], worktree.dir);
  git(['commit', '-q', '-m', 'job side'], worktree.dir);
  for (const [f, c] of Object.entries(main)) {
    fs.mkdirSync(path.dirname(path.join(repoCwd, f)), { recursive: true });
    fs.writeFileSync(path.join(repoCwd, f), c, 'utf8');
  }
  git(['add', '-A'], repoCwd);
  git(['commit', '-q', '-m', 'main side'], repoCwd);
  return worktree;
}

const MARKER_RE = /^(<<<<<<<|\|\|\|\|\|\|\||=======|>>>>>>>)/m;

test('[job] integrateBranch auto-resolves a pure-addition .md conflict by concatenating ours then theirs', async () => {
  process.env.SM_LINEAR_LANDING_DISABLE = '1'; // exercises the --no-ff fallback path
  const slug = 'test-slug-pure-add';
  const worktree = await conflictScenario(slug, {
    base: { 'd.md': '# Doc\n\nintro\n' },
    side: { 'd.md': '# Doc\n\nintro\n\n## Section A\na body\n' },
    main: { 'd.md': '# Doc\n\nintro\n\n## Section B\nb body\n\n## Section C\nc body\n' },
  });
  const outcome = await gitWorktree.integrateJobBranch({ cwd: repoCwd, branch: worktree.branch, slug });
  expect(outcome.ok).toBe(true);
  expect(outcome.autoResolved).toBe('pure_addition_concat');
  expect(outcome.resolvedPaths).toEqual(['d.md']);
  const merged = fs.readFileSync(path.join(repoCwd, 'd.md'), 'utf8');
  expect(merged).toBe('# Doc\n\nintro\n\n## Section B\nb body\n\n## Section C\nc body\n\n## Section A\na body\n');
  expect(merged).not.toMatch(MARKER_RE);
  expect(git(['status', '--porcelain'], repoCwd).trim()).toBe('');
  expect(git(['log', '-1', '--format=%s'], repoCwd).trim()).toBe(`merge scheduler job ${slug}`);
  expect(git(['rev-list', '--parents', '-n', '1', 'HEAD'], repoCwd).trim().split(' ').length).toBe(3);

  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch });
});

test('[job] integrateBranch reports hook_rejected when a commit-msg hook rejects the auto-resolve commit', async () => {
  process.env.SM_LINEAR_LANDING_DISABLE = '1'; // exercises the --no-ff fallback path
  const slug = 'test-slug-pure-add-hook';
  const worktree = await conflictScenario(slug, {
    base: { 'd.md': '# Doc\n\nintro\n' },
    side: { 'd.md': '# Doc\n\nintro\n\n## Section A\na body\n' },
    main: { 'd.md': '# Doc\n\nintro\n\n## Section B\nb body\n' },
  });
  const hookPath = path.join(repoCwd, '.git', 'hooks', 'commit-msg');
  fs.mkdirSync(path.dirname(hookPath), { recursive: true });
  fs.writeFileSync(hookPath, "#!/bin/sh\necho 'identity-guard: commit blocked.' >&2\nexit 1\n", { mode: 0o755 });
  try {
    const outcome = await gitWorktree.integrateJobBranch({ cwd: repoCwd, branch: worktree.branch, slug });
    expect(outcome.ok).toBe(false);
    expect(outcome.failureKind).toBe('hook_rejected');
    expect(outcome.reason).toContain('merge blocked by a git hook: ');
    expect(fs.existsSync(path.join(repoCwd, '.git', 'MERGE_HEAD'))).toBe(false);
  } finally {
    fs.rmSync(hookPath, { force: true });
  }
  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch, keepBranch: true });
});

test('[job] integrateBranch does NOT auto-resolve a same-line .md edit and leaves the tree clean', async () => {
  const slug = 'test-slug-pure-add-neg-sameline';
  const worktree = await conflictScenario(slug, {
    base: { 'd.md': 'intro\nORIGINAL LINE\n' },
    side: { 'd.md': 'intro\nSIDE EDIT\n' },
    main: { 'd.md': 'intro\nMAIN EDIT\n' },
  });
  const outcome = await gitWorktree.integrateJobBranch({ cwd: repoCwd, branch: worktree.branch, slug });
  expect(outcome.ok).toBe(false);
  expect(outcome.autoResolved).toBeUndefined();
  expect(outcome.failureKind).toBe('content_conflict');
  expect(outcome.conflictedPaths).toEqual(['d.md']);
  expect(fs.readFileSync(path.join(repoCwd, 'd.md'), 'utf8')).toBe('intro\nMAIN EDIT\n');
  expect(git(['status', '--porcelain'], repoCwd).trim()).toBe('');

  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch, keepBranch: true });
});

test('[job] integrateBranch does NOT auto-resolve a pure-addition conflict on a non-allowlisted path', async () => {
  const slug = 'test-slug-pure-add-neg-js';
  const worktree = await conflictScenario(slug, {
    base: { 'src/thing.js': '// intro\n' },
    side: { 'src/thing.js': '// intro\n// A\n' },
    main: { 'src/thing.js': '// intro\n// B\n// C\n' },
  });
  const outcome = await gitWorktree.integrateJobBranch({ cwd: repoCwd, branch: worktree.branch, slug });
  expect(outcome.ok).toBe(false);
  expect(outcome.autoResolved).toBeUndefined();
  expect(outcome.failureKind).toBe('content_conflict');
  expect(fs.readFileSync(path.join(repoCwd, 'src/thing.js'), 'utf8')).toBe('// intro\n// B\n// C\n');
  expect(git(['status', '--porcelain'], repoCwd).trim()).toBe('');

  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch, keepBranch: true });
});

test('[job] integrateBranch bails the whole merge when only some conflicted paths are provable (mixed .md + .js)', async () => {
  const slug = 'test-slug-pure-add-neg-mixed';
  const worktree = await conflictScenario(slug, {
    base: { 'd.md': 'intro\n', 'src/thing.js': 'ORIGINAL\n' },
    side: { 'd.md': 'intro\n## A\n', 'src/thing.js': 'SIDE\n' },
    main: { 'd.md': 'intro\n## B\n', 'src/thing.js': 'MAIN\n' },
  });
  const outcome = await gitWorktree.integrateJobBranch({ cwd: repoCwd, branch: worktree.branch, slug });
  expect(outcome.ok).toBe(false);
  expect(outcome.autoResolved).toBeUndefined();
  expect(outcome.conflictedPaths).toEqual(['d.md', 'src/thing.js']);
  expect(fs.readFileSync(path.join(repoCwd, 'd.md'), 'utf8')).toBe('intro\n## B\n');
  expect(fs.readFileSync(path.join(repoCwd, 'src/thing.js'), 'utf8')).toBe('MAIN\n');
  expect(git(['status', '--porcelain'], repoCwd).trim()).toBe('');
  expect(fs.existsSync(path.join(repoCwd, '.git', 'MERGE_HEAD'))).toBe(false);

  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch, keepBranch: true });
});

// ──────────────────────────────────────────── integrateOntoRef / ensureLandBranch (checkout-free integration)

/**
 * Advances `branchName` (an already-existing, NOT checked-out branch) by one
 * commit writing `files`, via a throwaway worktree that is removed again
 * immediately — leaving `branchName` advanced but still unattached to any
 * worktree, so a later test can target it as an `integrateOntoRef` ref
 * without it ever being "checked out" at assertion time.
 */
function advanceDetachedBranch(branchName, files, message) {
  try { git(['rev-parse', '--verify', '--quiet', branchName], repoCwd); } catch { git(['branch', branchName], repoCwd); }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-land-setup-'));
  git(['worktree', 'add', dir, branchName], repoCwd);
  for (const [f, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), c, 'utf8');
  }
  git(['add', '-A'], dir);
  git(['commit', '-q', '-m', message || 'advance'], dir);
  const sha = git(['rev-parse', 'HEAD'], dir).trim();
  git(['worktree', 'remove', '--force', dir], repoCwd);
  return sha;
}

test('[integrateOntoRef] fast-forwards targetRef when it is an ancestor of branch', async () => {
  const baseSha = git(['rev-parse', 'HEAD'], repoCwd).trim();
  git(['branch', 'sm-land/ff-test', baseSha], repoCwd);

  const slug = 'test-integrate-ff';
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  fs.writeFileSync(path.join(worktree.dir, 'job-only.txt'), 'job output\n', 'utf8');
  git(['add', 'job-only.txt'], worktree.dir);
  git(['commit', '-q', '-m', 'job commit'], worktree.dir);
  const branchSha = git(['rev-parse', 'HEAD'], worktree.dir).trim();

  const outcome = await gitWorktree.integrateOntoRef({
    cwd: repoCwd, targetRef: 'refs/heads/sm-land/ff-test', branch: worktree.branch, message: 'ff test',
  });
  expect(outcome).toEqual({ ok: true, integrated: true, fastForward: true, sha: branchSha });
  expect(git(['rev-parse', 'refs/heads/sm-land/ff-test'], repoCwd).trim()).toBe(branchSha);

  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch, keepBranch: true });
});

/** `git patch-id --stable` of one commit's own diff — equal ids mean the same change. */
function patchIdOf(sha) {
  return execFileSync('git', ['patch-id', '--stable'], { input: git(['show', sha], repoCwd), encoding: 'utf8' }).split(' ')[0];
}

/** Parent SHAs of one commit, in order (empty for a root commit). */
function parentsOf(sha) {
  return git(['log', '-1', '--format=%P', sha], repoCwd).trim().split(' ').filter(Boolean);
}

/** Runs `fn` with console.warn captured (and silenced); returns its result plus every warning line. */
async function withWarnSpy(fn) {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const result = await fn();
    return { result, warnings: warn.mock.calls.map((args) => args.map(String).join(' ')) };
  } finally {
    warn.mockRestore();
  }
}

test('[integrateOntoRef] replays a two-commit branch linearly onto a diverged target: no merge commit, subjects/authors/patches kept', async () => {
  const baseSha = git(['rev-parse', 'HEAD'], repoCwd).trim();
  const targetTip = advanceDetachedBranch('sm-land/linear-test', { 'target-only.txt': 'target content\n' }, 'target advances');

  const slug = 'test-integrate-linear';
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  // An author distinct from the repo's configured committer, so "author kept"
  // cannot pass by accident through the identity a replay would default to.
  const author = 'Job Author <job-author@example.com>';
  fs.writeFileSync(path.join(worktree.dir, 'job-one.txt'), 'job one\n', 'utf8');
  git(['add', 'job-one.txt'], worktree.dir);
  git(['commit', '-q', '--author', author, '-m', 'job first commit'], worktree.dir);
  fs.writeFileSync(path.join(worktree.dir, 'job-two.txt'), 'job two\n', 'utf8');
  git(['add', 'job-two.txt'], worktree.dir);
  git(['commit', '-q', '--author', author, '-m', 'job second commit'], worktree.dir);
  const originals = git(['rev-list', '--reverse', `${baseSha}..HEAD`], worktree.dir).trim().split('\n');
  expect(originals).toHaveLength(2);

  const outcome = await gitWorktree.integrateOntoRef({
    cwd: repoCwd, targetRef: 'refs/heads/sm-land/linear-test', branch: worktree.branch, message: 'linear test',
  });
  expect(outcome.ok).toBe(true);
  expect(outcome.integrated).toBe(true);
  expect(outcome.linear).toBe(true);
  expect(outcome.replayedCommits).toBe(2);
  expect('mergeCommit' in outcome).toBe(false);
  expect('linearFallback' in outcome).toBe(false);
  expect(git(['rev-parse', 'refs/heads/sm-land/linear-test'], repoCwd).trim()).toBe(outcome.sha);

  expect(git(['rev-list', '--merges', `${targetTip}..${outcome.sha}`], repoCwd).trim()).toBe('');
  const replayed = git(['rev-list', '--reverse', `${targetTip}..${outcome.sha}`], repoCwd).trim().split('\n');
  expect(replayed).toHaveLength(2);
  for (const sha of replayed) expect(parentsOf(sha)).toHaveLength(1);
  expect(parentsOf(replayed[0])).toEqual([targetTip]);
  const meta = (sha) => git(['log', '-1', '--format=%s%n%an%n%ae', sha], repoCwd);
  replayed.forEach((sha, i) => {
    expect(sha).not.toBe(originals[i]);
    expect(meta(sha)).toBe(meta(originals[i]));
    expect(patchIdOf(sha)).toBe(patchIdOf(originals[i]));
  });
  expect(meta(replayed[0])).toBe('job first commit\nJob Author\njob-author@example.com\n');
  expect(git(['show', `${outcome.sha}:target-only.txt`], repoCwd)).toBe('target content\n');
  expect(git(['show', `${outcome.sha}:job-one.txt`], repoCwd)).toBe('job one\n');
  expect(git(['show', `${outcome.sha}:job-two.txt`], repoCwd)).toBe('job two\n');

  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch, keepBranch: true });
});

test('[integrateOntoRef] SM_LINEAR_LANDING_DISABLE=1 still builds the two-parent merge [targetTip, branchTip] with linearFallback disabled', async () => {
  process.env.SM_LINEAR_LANDING_DISABLE = '1';
  const targetTip = advanceDetachedBranch('sm-land/merge-test', { 'target-only.txt': 'target content\n' }, 'target advances');

  const slug = 'test-integrate-merge';
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  fs.writeFileSync(path.join(worktree.dir, 'job-only.txt'), 'job content\n', 'utf8');
  git(['add', 'job-only.txt'], worktree.dir);
  git(['commit', '-q', '-m', 'job advances'], worktree.dir);
  const branchTip = git(['rev-parse', 'HEAD'], worktree.dir).trim();

  const { result: outcome, warnings } = await withWarnSpy(() => gitWorktree.integrateOntoRef({
    cwd: repoCwd, targetRef: 'refs/heads/sm-land/merge-test', branch: worktree.branch, message: 'merge test',
  }));
  expect(outcome.ok).toBe(true);
  expect(outcome.integrated).toBe(true);
  expect(outcome.mergeCommit).toBe(true);
  expect(outcome.linearFallback).toBe('disabled');
  expect('linear' in outcome).toBe(false);
  expect(warnings.some((w) => w.includes(worktree.branch) && w.includes('refs/heads/sm-land/merge-test') && w.includes('disabled'))).toBe(true);

  expect(git(['rev-parse', 'refs/heads/sm-land/merge-test'], repoCwd).trim()).toBe(outcome.sha);
  expect(parentsOf(outcome.sha)).toEqual([targetTip, branchTip]);
  expect(git(['log', '-1', '--format=%s', outcome.sha], repoCwd).trim()).toBe('merge test');
  expect(git(['show', `${outcome.sha}:target-only.txt`], repoCwd)).toBe('target content\n');
  expect(git(['show', `${outcome.sha}:job-only.txt`], repoCwd)).toBe('job content\n');

  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch, keepBranch: true });
});

test('[integrateOntoRef] a replay conflict whose net change merges cleanly falls back to a merge commit with linearFallback content_conflict', async () => {
  const targetTip = advanceDetachedBranch('sm-land/replay-conflict-test', { 'README.md': 'target edit\n' }, 'target edits README');

  const slug = 'test-integrate-replay-conflict';
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  // Commit 1 rewrites README.md — replayed alone onto the target it conflicts
  // with the target's own README edit. Commit 2 restores README.md and adds a
  // new file, so the branch's NET change never touches README.md and a
  // two-parent merge of the tips is clean.
  fs.writeFileSync(path.join(worktree.dir, 'README.md'), 'job rewrite\n', 'utf8');
  git(['add', 'README.md'], worktree.dir);
  git(['commit', '-q', '-m', 'job rewrites README'], worktree.dir);
  fs.writeFileSync(path.join(worktree.dir, 'README.md'), 'hello\n', 'utf8');
  fs.writeFileSync(path.join(worktree.dir, 'job-new.txt'), 'job new\n', 'utf8');
  git(['add', 'README.md', 'job-new.txt'], worktree.dir);
  git(['commit', '-q', '-m', 'job restores README and adds job-new.txt'], worktree.dir);
  const branchTip = git(['rev-parse', 'HEAD'], worktree.dir).trim();

  const { result: outcome, warnings } = await withWarnSpy(() => gitWorktree.integrateOntoRef({
    cwd: repoCwd, targetRef: 'refs/heads/sm-land/replay-conflict-test', branch: worktree.branch, message: 'replay conflict test',
  }));
  expect(outcome.ok).toBe(true);
  expect(outcome.integrated).toBe(true);
  expect(outcome.mergeCommit).toBe(true);
  expect(outcome.linearFallback).toBe('content_conflict');
  expect('linear' in outcome).toBe(false);
  expect(warnings.some((w) => w.includes(worktree.branch) && w.includes('refs/heads/sm-land/replay-conflict-test') && w.includes('content_conflict'))).toBe(true);

  expect(git(['rev-parse', 'refs/heads/sm-land/replay-conflict-test'], repoCwd).trim()).toBe(outcome.sha);
  expect(parentsOf(outcome.sha)).toEqual([targetTip, branchTip]);
  expect(git(['show', `${outcome.sha}:README.md`], repoCwd)).toBe('target edit\n');
  expect(git(['show', `${outcome.sha}:job-new.txt`], repoCwd)).toBe('job new\n');

  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch, keepBranch: true });
});

test('[integrateOntoRef] a content conflict returns conflictedPaths and leaves targetRef unchanged', async () => {
  const targetTip = advanceDetachedBranch('sm-land/conflict-test', { 'README.md': 'target edit\n' }, 'target edits README');

  const slug = 'test-integrate-conflict';
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  fs.writeFileSync(path.join(worktree.dir, 'README.md'), 'job edit\n', 'utf8');
  git(['add', 'README.md'], worktree.dir);
  git(['commit', '-q', '-m', 'job edits README'], worktree.dir);

  const outcome = await gitWorktree.integrateOntoRef({
    cwd: repoCwd, targetRef: 'refs/heads/sm-land/conflict-test', branch: worktree.branch, message: 'conflict test',
  });
  expect(outcome.ok).toBe(false);
  expect(outcome.failureKind).toBe('content_conflict');
  expect(outcome.conflictedPaths).toEqual(['README.md']);
  expect(git(['rev-parse', 'refs/heads/sm-land/conflict-test'], repoCwd).trim()).toBe(targetTip);

  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch, keepBranch: true });
});

test('[integrateOntoRef] refuses when targetRef is checked out in a worktree, leaving it untouched', async () => {
  const defaultBranch = git(['symbolic-ref', '--short', 'HEAD'], repoCwd).trim();
  const headBefore = git(['rev-parse', 'HEAD'], repoCwd).trim();

  const slug = 'test-integrate-checked-out';
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  fs.writeFileSync(path.join(worktree.dir, 'job-only.txt'), 'job content\n', 'utf8');
  git(['add', 'job-only.txt'], worktree.dir);
  git(['commit', '-q', '-m', 'job commit'], worktree.dir);

  const outcome = await gitWorktree.integrateOntoRef({
    cwd: repoCwd, targetRef: `refs/heads/${defaultBranch}`, branch: worktree.branch, message: 'refuse test',
  });
  expect(outcome.ok).toBe(false);
  expect(outcome.failureKind).toBe('target_checked_out');
  expect(git(['rev-parse', 'HEAD'], repoCwd).trim()).toBe(headBefore);

  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch, keepBranch: true });
});

test('[integrateOntoRef] a short targetRef (no refs/heads/ prefix) is normalized before the checked-out guard runs, refusing target_checked_out on the currently checked-out branch', async () => {
  const defaultBranch = git(['symbolic-ref', '--short', 'HEAD'], repoCwd).trim();
  const headBefore = git(['rev-parse', 'HEAD'], repoCwd).trim();

  const slug = 'test-integrate-short-checked-out';
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  fs.writeFileSync(path.join(worktree.dir, 'job-only.txt'), 'job content\n', 'utf8');
  git(['add', 'job-only.txt'], worktree.dir);
  git(['commit', '-q', '-m', 'job commit'], worktree.dir);

  // Short name, exactly what a caller holding just an epicId/branch name
  // (not the full refs/heads/... form) would pass.
  const outcome = await gitWorktree.integrateOntoRef({
    cwd: repoCwd, targetRef: defaultBranch, branch: worktree.branch, message: 'short ref test',
  });
  expect(outcome.ok).toBe(false);
  expect(outcome.failureKind).toBe('target_checked_out');
  expect(git(['rev-parse', 'HEAD'], repoCwd).trim()).toBe(headBefore);

  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch, keepBranch: true });
});

test('[integrateOntoRef] a short targetRef fast-forwards correctly once normalized to refs/heads/...', async () => {
  const baseSha = git(['rev-parse', 'HEAD'], repoCwd).trim();
  git(['branch', 'sm-land/short-ff-test', baseSha], repoCwd);

  const slug = 'test-integrate-short-ff';
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  fs.writeFileSync(path.join(worktree.dir, 'job-only.txt'), 'job output\n', 'utf8');
  git(['add', 'job-only.txt'], worktree.dir);
  git(['commit', '-q', '-m', 'job commit'], worktree.dir);
  const branchSha = git(['rev-parse', 'HEAD'], worktree.dir).trim();

  const outcome = await gitWorktree.integrateOntoRef({
    cwd: repoCwd, targetRef: 'sm-land/short-ff-test', branch: worktree.branch, message: 'short ff test',
  });
  expect(outcome).toEqual({ ok: true, integrated: true, fastForward: true, sha: branchSha });
  expect(git(['rev-parse', 'refs/heads/sm-land/short-ff-test'], repoCwd).trim()).toBe(branchSha);

  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch, keepBranch: true });
});

test('[integrateOntoRef] rejects a targetRef outside refs/heads/ (e.g. a tag ref) rather than silently prefixing it', async () => {
  const slug = 'test-integrate-non-heads-ref';
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });

  const outcome = await gitWorktree.integrateOntoRef({
    cwd: repoCwd, targetRef: 'refs/tags/v1', branch: worktree.branch, message: 'bad ref test',
  });
  expect(outcome.ok).toBe(false);
  expect(outcome.reason).toMatch(/refs\/heads/);

  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch, keepBranch: true });
});

test('[integrateOntoRef] a non-race update-ref failure (the ref never moved) is reported once as update_ref_failed, not retried 3x into ref_race', async () => {
  const slug = 'test-integrate-update-ref-fails';
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  fs.writeFileSync(path.join(worktree.dir, 'job-only.txt'), 'job content\n', 'utf8');
  git(['add', 'job-only.txt'], worktree.dir);
  git(['commit', '-q', '-m', 'job commit'], worktree.dir);

  // targetRef doesn't exist yet, so this hits the create-only CAS. Make the
  // refs/heads directory itself read-only (not just its .git/refs parent —
  // the file being created lives directly inside refs/heads, so that's the
  // directory whose write permission actually gates the create) so the real
  // `git update-ref` invocation fails for a reason that has NOTHING to do
  // with a concurrent ref update — the ref genuinely never moves (stays
  // nonexistent) across the failure, which is exactly the case the fix must
  // classify as a real, explicit failure instead of burning all 3 retries
  // and reporting the (misleading) ref_race. A flat (non-nested) branch name
  // is used so no intermediate directory needs to already exist.
  const refsHeadsDir = path.join(repoCwd, '.git', 'refs', 'heads');
  fs.chmodSync(refsHeadsDir, 0o555);
  try {
    const outcome = await gitWorktree.integrateOntoRef({
      cwd: repoCwd, targetRef: 'refs/heads/perm-denied-test', branch: worktree.branch, message: 'perm test',
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.failureKind).toBe('update_ref_failed');
    expect(outcome.reason).toBeTruthy();
  } finally {
    fs.chmodSync(refsHeadsDir, 0o755);
  }

  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch, keepBranch: true });
});

test('[integrateOntoRef] a targetRef that exists but does not resolve to a commit is an explicit failure, not a create-only attempt', async () => {
  // Point sm-land/blob-ref at a blob (not a commit) — a ref that legitimately
  // exists but isn't a commit. Modern `git update-ref` refuses to write a
  // non-commit object to a branch ref outright, so the loose ref file is
  // written directly on disk instead, bypassing that validation the same
  // way a corrupted/hand-edited ref would.
  const blobOid = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: repoCwd, input: 'not a commit\n', encoding: 'utf8' }).trim();
  const blobRefPath = path.join(repoCwd, '.git', 'refs', 'heads', 'sm-land', 'blob-ref');
  fs.mkdirSync(path.dirname(blobRefPath), { recursive: true });
  fs.writeFileSync(blobRefPath, `${blobOid}\n`, 'utf8');

  const slug = 'test-integrate-non-commit-ref';
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  fs.writeFileSync(path.join(worktree.dir, 'job-only.txt'), 'job content\n', 'utf8');
  git(['add', 'job-only.txt'], worktree.dir);
  git(['commit', '-q', '-m', 'job commit'], worktree.dir);

  const outcome = await gitWorktree.integrateOntoRef({
    cwd: repoCwd, targetRef: 'refs/heads/sm-land/blob-ref', branch: worktree.branch, message: 'non-commit ref test',
  });
  expect(outcome.ok).toBe(false);
  expect(outcome.reason).toMatch(/does not resolve to a commit/);
  // Untouched — still pointing at the original blob.
  expect(git(['cat-file', '-t', 'refs/heads/sm-land/blob-ref'], repoCwd).trim()).toBe('blob');

  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch, keepBranch: true });
});

test('[integrateOntoRef] is a no-op (integrated:false) when branch has no new commits', async () => {
  const baseSha = git(['rev-parse', 'HEAD'], repoCwd).trim();
  git(['branch', 'sm-land/noop-test', baseSha], repoCwd);

  const slug = 'test-integrate-noop';
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });

  const outcome = await gitWorktree.integrateOntoRef({
    cwd: repoCwd, targetRef: 'refs/heads/sm-land/noop-test', branch: worktree.branch, message: 'noop test',
  });
  expect(outcome).toEqual({ ok: true, integrated: false, reason: 'branch has no new commits' });
  expect(git(['rev-parse', 'refs/heads/sm-land/noop-test'], repoCwd).trim()).toBe(baseSha);

  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch, keepBranch: true });
});

test('[integrateOntoRef] the human checkout working tree, index, and HEAD are byte-for-byte unchanged', async () => {
  const targetTip = advanceDetachedBranch('sm-land/unchanged-test', { 'target-only.txt': 'target content\n' }, 'target advances');

  const slug = 'test-integrate-unchanged';
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  fs.writeFileSync(path.join(worktree.dir, 'job-only.txt'), 'job content\n', 'utf8');
  git(['add', 'job-only.txt'], worktree.dir);
  git(['commit', '-q', '-m', 'job advances'], worktree.dir);

  // The human's own checkout is left mid-edit (uncommitted, untracked) —
  // integrateOntoRef must not touch any of it, since it operates entirely on
  // refs/objects, never the working tree/index.
  fs.writeFileSync(path.join(repoCwd, 'README.md'), 'human is mid-edit\n', 'utf8');
  fs.writeFileSync(path.join(repoCwd, 'scratch.txt'), 'untracked scratch\n', 'utf8');

  const statusBefore = git(['status', '--porcelain'], repoCwd);
  const headBefore = git(['rev-parse', 'HEAD'], repoCwd).trim();

  const outcome = await gitWorktree.integrateOntoRef({
    cwd: repoCwd, targetRef: 'refs/heads/sm-land/unchanged-test', branch: worktree.branch, message: 'unchanged test',
  });
  expect(outcome.ok).toBe(true);
  expect(outcome.integrated).toBe(true);
  expect(outcome.linear).toBe(true);

  const statusAfter = git(['status', '--porcelain'], repoCwd);
  const headAfter = git(['rev-parse', 'HEAD'], repoCwd).trim();
  expect(statusAfter).toBe(statusBefore);
  expect(headAfter).toBe(headBefore);
  expect(fs.readFileSync(path.join(repoCwd, 'README.md'), 'utf8')).toBe('human is mid-edit\n');
  expect(git(['rev-parse', 'refs/heads/sm-land/unchanged-test'], repoCwd).trim()).toBe(outcome.sha);
  expect(outcome.sha).not.toBe(targetTip);

  fs.rmSync(path.join(repoCwd, 'scratch.txt'), { force: true });
  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch, keepBranch: true });
});

test('[ensureLandBranch] creates sm-land/<epicId> at the default branch tip, and a second call is idempotent', async () => {
  const headSha = git(['rev-parse', 'HEAD'], repoCwd).trim();

  const first = await gitWorktree.ensureLandBranch({ cwd: repoCwd, epicId: 'epic-abc' });
  expect(first).toEqual({ ok: true, ref: 'refs/heads/sm-land/epic-abc', branch: 'sm-land/epic-abc', created: true });
  expect(git(['rev-parse', 'refs/heads/sm-land/epic-abc'], repoCwd).trim()).toBe(headSha);

  const second = await gitWorktree.ensureLandBranch({ cwd: repoCwd, epicId: 'epic-abc' });
  expect(second).toEqual({ ok: true, ref: 'refs/heads/sm-land/epic-abc', branch: 'sm-land/epic-abc', created: false });
  expect(git(['rev-parse', 'refs/heads/sm-land/epic-abc'], repoCwd).trim()).toBe(headSha);
});

test('[ensureLandBranch] rejects an epicId whose sanitized form would differ from the input — no silent stripping', async () => {
  // 'epic/1 two!' would previously have been silently stripped down to
  // 'epic1two' — two DIFFERENT epicIds (e.g. 'epic/1 two!' and 'epic1two')
  // must never be allowed to collide on the same land branch.
  const result = await gitWorktree.ensureLandBranch({ cwd: repoCwd, epicId: 'epic/1 two!' });
  expect(result.ok).toBe(false);
  expect(result.reason).toMatch(/not a safe branch-name component/);

  const empty = await gitWorktree.ensureLandBranch({ cwd: repoCwd, epicId: '!!!' });
  expect(empty).toEqual({ ok: false, reason: expect.any(String) });
});

test('[ensureLandBranch] rejects epicIds shaped like ".." / ".lock" suffix / leading "." / leading "-"', async () => {
  const cases = ['a..b', 'epic.lock', '.hidden', '-flag-shaped'];
  for (const epicId of cases) {
    const result = await gitWorktree.ensureLandBranch({ cwd: repoCwd, epicId });
    expect(result.ok).toBe(false);
  }
});

test('[ensureLandBranch] accepts an epicId that is already a safe branch-name component, unchanged', async () => {
  const result = await gitWorktree.ensureLandBranch({ cwd: repoCwd, epicId: 'epic_1.two-3' });
  expect(result.ok).toBe(true);
  expect(result.branch).toBe('sm-land/epic_1.two-3');
});

test('landBranchNameFor returns null (never a mangled name) for an unsafe epicId, and the sm-land/ prefix + epicId verbatim for a safe one', () => {
  expect(gitWorktree.landBranchNameFor('safe-epic.123')).toBe('sm-land/safe-epic.123');
  expect(gitWorktree.landBranchNameFor('bad id!')).toBe(null);
  expect(gitWorktree.landBranchNameFor('')).toBe(null);
  expect(gitWorktree.landBranchNameFor(null)).toBe(null);
});

test('[createWorktree fromRef] forks the worktree from fromRef instead of HEAD, and skips WIP carry-over', async () => {
  const featureTip = advanceDetachedBranch('feature-fromref', { 'feature-file.txt': 'feature content\n' }, 'feature commit');
  const defaultBranch = git(['symbolic-ref', '--short', 'HEAD'], repoCwd).trim();

  // Dirty the human's own checkout so a normal (no-fromRef) create would carry it over.
  fs.writeFileSync(path.join(repoCwd, 'README.md'), 'human dirty edit\n', 'utf8');

  const result = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug: 'fromref-test', fromRef: 'feature-fromref' });
  expect(result.ok).toBe(true);
  expect(result.forkedFrom).toBe('feature-fromref');
  expect(result.baseBranch).toBe(defaultBranch);
  expect(result.carriedPaths).toEqual([]);
  expect(fs.existsSync(path.join(result.dir, 'feature-file.txt'))).toBe(true);
  expect(fs.readFileSync(path.join(result.dir, 'feature-file.txt'), 'utf8')).toBe('feature content\n');
  // The human's dirty README edit must NOT have been carried into the fork.
  expect(fs.readFileSync(path.join(result.dir, 'README.md'), 'utf8')).toBe('hello\n');
  expect(git(['rev-parse', 'HEAD'], result.dir).trim()).toBe(featureTip);

  fs.writeFileSync(path.join(repoCwd, 'README.md'), 'hello\n', 'utf8'); // restore for afterEach's clean teardown
  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: result.dir, branch: result.branch });
});

// ──────────────────────────────────────────── worktree setup outcome on the result

function commitSetupConfig(dir, marker) {
  const cmd = `timeout 30 node -e "require('fs').writeFileSync('${marker}','x')"`;
  fs.writeFileSync(path.join(dir, '.session-manager.json'), JSON.stringify({ worktreeSetup: [cmd] }), 'utf8');
  git(['add', '-A'], dir);
  git(['commit', '-q', '-m', 'add setup config'], dir);
}

test('[job] createJobWorktree result carries a passed setup outcome and the marker exists', async () => {
  commitSetupConfig(repoCwd, 'setup-marker.txt');
  const result = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug: 'setup-pass' });
  expect(result.ok).toBe(true);
  expect(result.setup.ran).toBe(true);
  expect(result.setup.ok).toBe(true);
  expect(result.setup.reason).toBe('passed');
  expect(result.setup.commands[0].code).toBe(0);
  expect(fs.existsSync(path.join(result.dir, 'setup-marker.txt'))).toBe(true);
  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: result.dir, branch: result.branch });
});

test('[job] SM_WORKTREE_DEP_LINK_DISABLE=1 gives setup reason dep-link-disabled and no marker', async () => {
  commitSetupConfig(repoCwd, 'setup-marker.txt');
  const prev = process.env.SM_WORKTREE_DEP_LINK_DISABLE;
  process.env.SM_WORKTREE_DEP_LINK_DISABLE = '1';
  try {
    const result = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug: 'setup-disabled' });
    expect(result.ok).toBe(true);
    expect(result.setup).toEqual({ ran: false, ok: false, reason: 'dep-link-disabled', waitedMs: 0, ms: 0, commands: [] });
    expect(fs.existsSync(path.join(result.dir, 'setup-marker.txt'))).toBe(false);
    await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: result.dir, branch: result.branch });
  } finally {
    if (prev === undefined) delete process.env.SM_WORKTREE_DEP_LINK_DISABLE; else process.env.SM_WORKTREE_DEP_LINK_DISABLE = prev;
  }
});

test('[job] a config only in the main checkout gives setup reason not-in-worktree', async () => {
  fs.appendFileSync(path.join(repoCwd, '.git', 'info', 'exclude'), '\n.session-manager.json\n');
  const cmd = `timeout 30 node -e "require('fs').writeFileSync('setup-marker.txt','x')"`;
  fs.writeFileSync(path.join(repoCwd, '.session-manager.json'), JSON.stringify({ worktreeSetup: [cmd] }), 'utf8');
  const result = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug: 'setup-not-in-wt' });
  expect(result.ok).toBe(true);
  expect(result.setup.reason).toBe('not-in-worktree');
  expect(fs.existsSync(path.join(result.dir, 'setup-marker.txt'))).toBe(false);
  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: result.dir, branch: result.branch });
});

test('[epic] createEpicWorktree result also carries setup', async () => {
  commitSetupConfig(repoCwd, 'setup-marker.txt');
  const result = await gitWorktree.createEpicWorktree({ cwd: repoCwd, epicId: 'setup-epic' });
  expect(result.ok).toBe(true);
  expect(result.setup).toBeTruthy();
  expect(result.setup.reason).toBe('passed');
  await gitWorktree.cleanupEpicWorktree({ cwd: repoCwd, dir: result.dir, branch: result.branch });
});

// ──────────────────────────────────────────── stranded HEAD reconciliation

function commitFile(dir, name, msg) {
  fs.writeFileSync(path.join(dir, name), `${msg}\n`, 'utf8');
  git(['add', '-A'], dir);
  git(['commit', '-q', '-m', msg], dir);
  return git(['rev-parse', 'HEAD'], dir).trim();
}

test('[stranded] detached-HEAD commit fast-forwards the branch and integrateJobBranch lands it', async () => {
  const slug = 'stranded-ff';
  const wt = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  git(['checkout', '-q', 'HEAD~0'], wt.dir);
  const sha = commitFile(wt.dir, 'detached.txt', 'detached work');
  const r = await gitWorktree.reconcileWorktreeHead({ cwd: repoCwd, dir: wt.dir, branch: wt.branch, key: slug });
  expect(r.action).toBe('fast-forwarded');
  expect(r.finalHead).toBe(sha);
  expect(git(['rev-parse', `refs/heads/${wt.branch}`], repoCwd).trim()).toBe(sha);
  const out = await gitWorktree.integrateJobBranch({ cwd: repoCwd, branch: wt.branch, slug });
  expect(out.integrated).toBe(true);
  expect(fs.existsSync(path.join(repoCwd, 'detached.txt'))).toBe(true);
  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: wt.dir, branch: wt.branch });
});

test('[stranded] a master-default repo behaves the same', async () => {
  git(['branch', '-m', 'master'], repoCwd);
  const slug = 'stranded-master';
  const wt = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  expect(wt.ok).toBe(true);
  git(['checkout', '-q', 'HEAD~0'], wt.dir);
  const sha = commitFile(wt.dir, 'm.txt', 'master detached');
  const r = await gitWorktree.reconcileWorktreeHead({ cwd: repoCwd, dir: wt.dir, branch: wt.branch, key: slug });
  expect(r.action).toBe('fast-forwarded');
  const out = await gitWorktree.integrateJobBranch({ cwd: repoCwd, branch: wt.branch, slug });
  expect(out.integrated).toBe(true);
  expect(git(['rev-parse', 'HEAD'], repoCwd).trim()).toBe(sha);
  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: wt.dir, branch: wt.branch });
});

test('[stranded] HEAD behind the branch is aligned; unresolvable ref is unknown', async () => {
  const slug = 'stranded-aligned';
  const wt = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  commitFile(wt.dir, 'a.txt', 'on branch');
  git(['checkout', '-q', '--detach', 'HEAD~1'], wt.dir);
  const tip = git(['rev-parse', `refs/heads/${wt.branch}`], repoCwd).trim();
  const r = await gitWorktree.reconcileWorktreeHead({ cwd: repoCwd, dir: wt.dir, branch: wt.branch, key: slug });
  expect(r.action).toBe('aligned');
  expect(git(['rev-parse', `refs/heads/${wt.branch}`], repoCwd).trim()).toBe(tip);
  const u = await gitWorktree.reconcileWorktreeHead({ cwd: repoCwd, dir: wt.dir, branch: 'nope', key: slug });
  expect(u.action).toBe('unknown');
});

test('[stranded] a diverged HEAD is pinned and the branch is unmoved', async () => {
  const slug = 'stranded-diverged';
  const wt = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  commitFile(wt.dir, 'a.txt', 'on branch');
  const tip = git(['rev-parse', `refs/heads/${wt.branch}`], repoCwd).trim();
  git(['checkout', '-q', '--detach', 'HEAD~1'], wt.dir);
  const sha = commitFile(wt.dir, 'b.txt', 'other line');
  const r = await gitWorktree.reconcileWorktreeHead({ cwd: repoCwd, dir: wt.dir, branch: wt.branch, key: slug });
  expect(r.action).toBe('diverged');
  expect(r.pinnedRef).toBe(`refs/sm-stranded/${slug}/${sha}`);
  expect(git(['rev-parse', r.pinnedRef], repoCwd).trim()).toBe(sha);
  expect(git(['rev-parse', `refs/heads/${wt.branch}`], repoCwd).trim()).toBe(tip);
});

test('[stranded] pinUnlandedWorktreeCommits reports a detached commit after returning to the branch; skips amended-away', async () => {
  const slug = 'stranded-reflog';
  const wt = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  git(['checkout', '-q', '--detach'], wt.dir);
  const old = commitFile(wt.dir, 'x.txt', 'first try');
  git(['commit', '-q', '--amend', '-m', 'amended'], wt.dir);
  const kept = git(['rev-parse', 'HEAD'], wt.dir).trim();
  git(['checkout', '-q', wt.branch], wt.dir);
  const pinned = await gitWorktree.pinUnlandedWorktreeCommits({ cwd: repoCwd, dir: wt.dir, branch: wt.branch, key: slug });
  const shas = pinned.map((p) => p.sha);
  expect(shas).toContain(kept);
  expect(shas).not.toContain(old);
  expect(git(['rev-parse', pinned[0].ref], repoCwd).trim()).toBe(pinned[0].sha);
});

test('[stranded] reconcileWorktreesOnBoot deleting a stranded checkout leaves the commit under the prefix', async () => {
  const slug = 'stranded-boot';
  const wt = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  git(['checkout', '-q', '--detach'], wt.dir);
  const sha = commitFile(wt.dir, 's.txt', 'stranded');
  gitWorktree._resetActiveWorktreeCountForTests('job', 0);
  await gitWorktree.reconcileWorktreesOnBoot([repoCwd], { kind: 'job' });
  expect(fs.existsSync(wt.dir)).toBe(false);
  const refs = git(['for-each-ref', '--format=%(objectname)', 'refs/sm-stranded/'], repoCwd);
  expect(refs.split('\n')).toContain(sha);
});

test('[stranded] a reachable HEAD adds no pin ref', async () => {
  const slug = 'stranded-clean';
  const wt = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  gitWorktree._resetActiveWorktreeCountForTests('job', 0);
  await gitWorktree.reconcileWorktreesOnBoot([repoCwd], { kind: 'job' });
  expect(git(['for-each-ref', 'refs/sm-stranded/'], repoCwd).trim()).toBe('');
});

test('[stranded] a worktree ending on a PR branch descending from the job branch is on-other-ref and lands nothing', async () => {
  const slug = 'stranded-pr-branch';
  const wt = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  const tip = git(['rev-parse', `refs/heads/${wt.branch}`], repoCwd).trim();
  const baseBefore = git(['rev-parse', 'HEAD'], repoCwd).trim();
  git(['checkout', '-q', '-b', 'pr/merge-main-a'], wt.dir);
  const prSha = commitFile(wt.dir, 'pr-a.txt', 'pr work');
  const r = await gitWorktree.reconcileWorktreeHead({ cwd: repoCwd, dir: wt.dir, branch: wt.branch, key: slug });
  expect(r.action).toBe('on-other-ref');
  expect(git(['rev-parse', `refs/heads/${wt.branch}`], repoCwd).trim()).toBe(tip);
  expect(git(['for-each-ref', 'refs/sm-stranded/'], repoCwd).trim()).toBe('');
  await gitWorktree.integrateJobBranch({ cwd: repoCwd, branch: wt.branch, slug });
  expect(git(['rev-parse', 'HEAD'], repoCwd).trim()).toBe(baseBefore);
  expect(() => git(['merge-base', '--is-ancestor', prSha, 'HEAD'], repoCwd)).toThrow();
});

test('[stranded] detached HEAD at a PR tip is on-other-ref; a new commit on top diverges, branch and base untouched', async () => {
  const slug = 'stranded-pr-detached';
  const wt = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  const tip = git(['rev-parse', `refs/heads/${wt.branch}`], repoCwd).trim();
  const baseBefore = git(['rev-parse', 'HEAD'], repoCwd).trim();
  git(['checkout', '-q', '-b', 'pr/merge-main-b'], wt.dir);
  const prSha = commitFile(wt.dir, 'pr-b.txt', 'pr work');
  git(['checkout', '-q', '--detach'], wt.dir);
  const r1 = await gitWorktree.reconcileWorktreeHead({ cwd: repoCwd, dir: wt.dir, branch: wt.branch, key: slug });
  expect(r1.action).toBe('on-other-ref');
  const newSha = commitFile(wt.dir, 'pr-b2.txt', 'detached on top');
  const r2 = await gitWorktree.reconcileWorktreeHead({ cwd: repoCwd, dir: wt.dir, branch: wt.branch, key: slug });
  expect(r2.action).toBe('diverged');
  expect(r2.pinnedRef).toBe(`refs/sm-stranded/${slug}/${newSha}`);
  expect(git(['rev-parse', `refs/heads/${wt.branch}`], repoCwd).trim()).toBe(tip);
  expect(git(['rev-parse', 'HEAD'], repoCwd).trim()).toBe(baseBefore);
  expect(prSha).not.toBe(newSha);
});

test('[stranded] a merge commit made on a PR branch in the worktree is not reported by pinUnlandedWorktreeCommits', async () => {
  const slug = 'stranded-pr-merge';
  const wt = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  git(['checkout', '-q', '-b', 'pr/merge-main-c'], wt.dir);
  commitFile(wt.dir, 'pr-c.txt', 'pr work');
  git(['checkout', '-q', '-b', 'side', 'HEAD~1'], wt.dir);
  commitFile(wt.dir, 'side.txt', 'side work');
  git(['checkout', '-q', 'pr/merge-main-c'], wt.dir);
  git(['merge', '-q', '--no-ff', '-m', 'merge side', 'side'], wt.dir);
  git(['branch', '-q', '-D', 'side'], wt.dir);
  const pinned = await gitWorktree.pinUnlandedWorktreeCommits({ cwd: repoCwd, dir: wt.dir, branch: wt.branch, key: slug });
  expect(pinned).toEqual([]);
});

test('[job] unchangedCarriedPaths: untouched carried path returned, further-edited excluded, carried deletion returned, empty/missing paths -> []', async () => {
  fs.writeFileSync(path.join(repoCwd, 'a.txt'), 'a\n', 'utf8');
  fs.writeFileSync(path.join(repoCwd, 'b.txt'), 'b\n', 'utf8');
  git(['add', '-A'], repoCwd);
  git(['commit', '-q', '-m', 'add a b'], repoCwd);
  fs.writeFileSync(path.join(repoCwd, 'README.md'), 'dirty readme\n', 'utf8');
  fs.writeFileSync(path.join(repoCwd, 'a.txt'), 'dirty a\n', 'utf8');
  fs.rmSync(path.join(repoCwd, 'b.txt'));
  const wt = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug: 'unchanged-carried' });
  expect(wt.ok).toBe(true);
  fs.writeFileSync(path.join(wt.dir, 'a.txt'), 'job edited further\n', 'utf8');
  const got = await gitWorktree.unchangedCarriedPaths({
    cwd: repoCwd, dir: wt.dir, paths: ['README.md', 'a.txt', 'b.txt', '../escape.txt'],
  });
  expect(got.sort()).toEqual(['README.md', 'b.txt']);
  expect(await gitWorktree.unchangedCarriedPaths({ cwd: repoCwd, dir: wt.dir, paths: [] })).toEqual([]);
  expect(await gitWorktree.unchangedCarriedPaths({ cwd: repoCwd, dir: wt.dir })).toEqual([]);
  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: wt.dir, branch: wt.branch });
});

// ──────────────────────────────────────────── PRD 2435: sweeps keep unique branch commits

function commitIn(dir, file, msg) {
  fs.writeFileSync(path.join(dir, file), `${msg}\n`, 'utf8');
  git(['add', '-A'], dir);
  git(['commit', '-q', '-m', msg], dir);
  return git(['rev-parse', 'HEAD'], dir).trim();
}

test('[job] boot sweep of a dead job branch holding a unique commit leaves it pinned', async () => {
  const wt = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug: 'pin-boot' });
  const sha = commitIn(wt.dir, 'a.txt', 'unique work');
  gitWorktree._resetActiveWorktreeCountForTests('job', 0);
  await gitWorktree.reconcileWorktreesOnBoot([repoCwd], { kind: 'job' });
  expect(git(['branch', '--list', wt.branch], repoCwd).trim()).toBe('');
  expect(git(['rev-parse', `refs/sm-stranded/pin-boot/${sha}`], repoCwd).trim()).toBe(sha);
});

test('[job] a re-created same-slug worktree pins the old tip', async () => {
  const wt = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug: 'pin-recreate' });
  const sha = commitIn(wt.dir, 'b.txt', 'old tip');
  gitWorktree._resetActiveWorktreeCountForTests('job', 0);
  const again = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug: 'pin-recreate' });
  expect(again.ok).toBe(true);
  expect(git(['rev-parse', `refs/sm-stranded/pin-recreate/${sha}`], repoCwd).trim()).toBe(sha);
});

test('[job] a detached checkout with isLive true survives the boot sweep', async () => {
  const wt = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug: 'detached-live' });
  git(['checkout', '-q', '--detach'], wt.dir);
  gitWorktree._resetActiveWorktreeCountForTests('job', 0);
  const isLive = vi.fn((key) => key === 'detached-live');
  await gitWorktree.reconcileWorktreesOnBoot([repoCwd], { kind: 'job', isLive });
  expect(isLive).toHaveBeenCalledWith('detached-live', expect.anything());
  expect(fs.existsSync(wt.dir)).toBe(true);
});

test('[job] a stray branch checked out in a job worktree survives the boot sweep', async () => {
  const wt = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug: 'stray-host' });
  git(['checkout', '-q', '-b', 'pr/feature'], wt.dir);
  gitWorktree._resetActiveWorktreeCountForTests('job', 0);
  await gitWorktree.reconcileWorktreesOnBoot([repoCwd], { kind: 'job' });
  expect(fs.existsSync(wt.dir)).toBe(false);
  expect(git(['branch', '--list', 'pr/feature'], repoCwd).trim()).not.toBe('');
});

test('listStrandedPins applies its date and already-landed filters', async () => {
  const mk = (file, msg) => {
    const sha = commitIn(repoCwd, file, msg);
    git(['reset', '-q', '--hard', 'HEAD~1'], repoCwd);
    return sha;
  };
  const kept = mk('k.txt', 'kept');
  const landed = mk('l.txt', 'landed');
  git(['update-ref', `refs/sm-stranded/lp/${kept}`, kept], repoCwd);
  git(['update-ref', `refs/sm-stranded/lp/${landed}`, landed], repoCwd);
  git(['branch', 'landed-branch', landed], repoCwd);

  const all = await gitWorktree.listStrandedPins({ cwd: repoCwd, key: 'lp', sinceMs: 0 });
  expect(all).toEqual([{ sha: kept, ref: `refs/sm-stranded/lp/${kept}` }]);
  const future = await gitWorktree.listStrandedPins({ cwd: repoCwd, key: 'lp', sinceMs: Date.now() + 3_600_000 });
  expect(future).toEqual([]);
  expect(await gitWorktree.listStrandedPins({ cwd: '/nonexistent-dir-xyz', key: 'lp', sinceMs: 0 })).toEqual([]);
});

// ──────────────────────────────────────────── replayBranchOnto

function rpCommit(cwd, file, content, msg, env = {}) {
  fs.writeFileSync(path.join(cwd, file), content, 'utf8');
  git(['add', '-A'], cwd);
  execFileSync('git', ['commit', '-q', '-m', msg], { cwd, encoding: 'utf8', env: { ...process.env, ...env } });
  return git(['rev-parse', 'HEAD'], cwd).trim();
}
const rpMain = (cwd) => git(['rev-parse', '--abbrev-ref', 'HEAD'], cwd).trim();
const rpSnap = (cwd) => ({
  status: git(['status', '--porcelain'], cwd),
  head: git(['rev-parse', 'HEAD'], cwd),
  refs: git(['for-each-ref', 'refs/heads'], cwd),
});

test('[replay] ancestor onto -> fast-forward result, no objects created', async () => {
  const base = git(['rev-parse', 'HEAD'], repoCwd).trim();
  git(['checkout', '-q', '-b', 'feat'], repoCwd);
  const tip = rpCommit(repoCwd, 'a.txt', 'a\n', 'feat a');
  const before = git(['count-objects', '-v'], repoCwd);
  const r = await gitWorktree.replayBranchOnto({ cwd: repoCwd, ontoSha: base, branch: 'feat' });
  expect(r).toEqual({ ok: true, tipSha: tip, replayed: [], skipped: [], fastForward: true });
  expect(git(['count-objects', '-v'], repoCwd)).toBe(before);
});

test('[replay] diverged branch is replayed linearly, preserving author, date and full message', async () => {
  const main = rpMain(repoCwd);
  git(['checkout', '-q', '-b', 'feat'], repoCwd);
  const env = { GIT_AUTHOR_NAME: 'Alice A', GIT_AUTHOR_EMAIL: 'alice@example.com', GIT_AUTHOR_DATE: '2020-01-02T03:04:05+00:00' };
  const c1 = rpCommit(repoCwd, 'a.txt', 'a\n', 'feat a\n\nbody line\n\nCo-Authored-By: Bob <bob@example.com>', env);
  const c2 = rpCommit(repoCwd, 'b.txt', 'b\n', 'feat b', env);
  git(['checkout', '-q', main], repoCwd);
  const onto = rpCommit(repoCwd, 'm.txt', 'm\n', 'main work');
  const snap = rpSnap(repoCwd);

  const r = await gitWorktree.replayBranchOnto({ cwd: repoCwd, ontoSha: onto, branch: 'feat' });
  expect(r.ok).toBe(true);
  expect(r.replayed.map((x) => x.from)).toEqual([c1, c2]);
  expect(r.skipped).toEqual([]);
  expect(git(['rev-list', '--merges', `${onto}..${r.tipSha}`], repoCwd)).toBe('');
  expect(git(['rev-list', '--first-parent', r.tipSha], repoCwd).split('\n')).toContain(onto);
  for (const { from, to } of r.replayed) {
    const fmt = (s) => git(['log', '-1', '--format=%an|%ae|%aI', s], repoCwd);
    expect(fmt(to)).toBe(fmt(from));
    expect(git(['log', '-1', '--format=%B', to], repoCwd)).toBe(git(['log', '-1', '--format=%B', from], repoCwd));
  }
  expect(git(['show', `${r.tipSha}:m.txt`], repoCwd)).toBe('m\n');
  expect(git(['show', `${r.tipSha}:b.txt`], repoCwd)).toBe('b\n');
  expect(rpSnap(repoCwd)).toEqual(snap);
});

test('[replay] already-applied and emptied commits are skipped; merges are never replayed; >200 refused', async () => {
  const main = rpMain(repoCwd);
  git(['checkout', '-q', '-b', 'feat'], repoCwd);
  const dup = rpCommit(repoCwd, 'a.txt', 'a\n', 'add a');
  const real = rpCommit(repoCwd, 'b.txt', 'b\n', 'add b');
  git(['checkout', '-q', '-b', 'side', main], repoCwd);
  rpCommit(repoCwd, 's.txt', 's\n', 'side');
  git(['checkout', '-q', 'feat'], repoCwd);
  git(['merge', '-q', '--no-ff', '-m', 'merge side', 'side'], repoCwd);
  git(['checkout', '-q', main], repoCwd);
  rpCommit(repoCwd, 'm.txt', 'm\n', 'main work');
  git(['cherry-pick', dup], repoCwd);
  const onto = git(['rev-parse', 'HEAD'], repoCwd).trim();

  const r = await gitWorktree.replayBranchOnto({ cwd: repoCwd, ontoSha: onto, branch: 'feat' });
  expect(r.ok).toBe(true);
  expect(r.skipped).toContain(dup);
  expect(r.replayed.map((x) => x.from)).toContain(real);
  expect(git(['rev-list', '--merges', `${onto}..${r.tipSha}`], repoCwd)).toBe('');

  // Over the limit: fast-import 201 commits on a branch forked from the first commit.
  const root = git(['rev-list', '--max-parents=0', 'HEAD'], repoCwd).trim();
  let stream = '';
  for (let i = 0; i < 201; i++) {
    stream += `commit refs/heads/many\ncommitter T <t@e.com> ${1600000000 + i} +0000\ndata 1\nx\n${i === 0 ? `from ${root}\n` : ''}M 100644 inline f${i}.txt\ndata 1\n${i % 10}\n\n`;
  }
  execFileSync('git', ['fast-import', '--quiet'], { cwd: repoCwd, input: stream });
  const big = await gitWorktree.replayBranchOnto({ cwd: repoCwd, ontoSha: onto, branch: 'many' });
  expect(big.ok).toBe(false);
  expect(big.failureKind).toBe('other');
});

test('[replay] a conflicting commit reports content_conflict and leaves status, HEAD and refs untouched', async () => {
  const main = rpMain(repoCwd);
  git(['checkout', '-q', '-b', 'feat'], repoCwd);
  rpCommit(repoCwd, 'README.md', 'feature\n', 'feat readme');
  git(['checkout', '-q', main], repoCwd);
  const onto = rpCommit(repoCwd, 'README.md', 'mainline\n', 'main readme');
  const snap = rpSnap(repoCwd);
  const r = await gitWorktree.replayBranchOnto({ cwd: repoCwd, ontoSha: onto, branch: 'feat' });
  expect(r.ok).toBe(false);
  expect(r.failureKind).toBe('content_conflict');
  expect(r.conflictedPaths).toEqual(['README.md']);
  expect(rpSnap(repoCwd)).toEqual(snap);
});

async function rpAppendConflict(file, baseText, oursAdd, theirsAdd) {
  const main = rpMain(repoCwd);
  rpCommit(repoCwd, file, baseText, 'base doc');
  git(['checkout', '-q', '-b', 'feat'], repoCwd);
  rpCommit(repoCwd, file, baseText + theirsAdd, 'feat append');
  git(['checkout', '-q', main], repoCwd);
  return rpCommit(repoCwd, file, baseText + oursAdd, 'main append');
}
const rpIdxDirs = () => require('node:fs').readdirSync(require('node:os').tmpdir()).filter((n) => n.startsWith('sm-replay-idx-') || n.startsWith('sm-mergefile-')).sort();

// The live app mkdtemps sm-mergefile-* dirs in the machine-wide os.tmpdir()
// whenever it lands a job, so rpIdxDirs() must never list that shared folder.
// Point TMPDIR/TMP/TEMP at a private per-test folder (os.tmpdir() re-reads
// TMPDIR on every call on POSIX) so only the code under test writes there.
const RP_TMP_ENV_KEYS = ['TMPDIR', 'TMP', 'TEMP'];
async function withPrivateTmpdir(fn) {
  const saved = {};
  for (const k of RP_TMP_ENV_KEYS) saved[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined;
  const originalTmp = os.tmpdir();
  const priv = fs.mkdtempSync(path.join(originalTmp, 'sm-test-private-tmp-'));
  try {
    for (const k of RP_TMP_ENV_KEYS) process.env[k] = priv;
    return await fn({ privateTmp: priv, originalTmp });
  } finally {
    for (const k of RP_TMP_ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    fs.rmSync(priv, { recursive: true, force: true });
  }
}

test('[replay] pure-addition .md conflict resolves by concatenation (ours then theirs), main checkout untouched, temp files cleaned', async () => {
  const onto = await rpAppendConflict('notes.md', 'one\n', 'from main\n', 'from feat\n');
  const snap = rpSnap(repoCwd);
  await withPrivateTmpdir(async () => {
    const tmpBefore = rpIdxDirs();
    const r = await gitWorktree.replayBranchOnto({ cwd: repoCwd, ontoSha: onto, branch: 'feat' });
    expect(r.ok).toBe(true);
    expect(r.autoResolved).toBe('pure_addition_concat');
    expect(r.resolvedPaths).toEqual(['notes.md']);
    expect(git(['show', `${r.tipSha}:notes.md`], repoCwd)).toBe('one\nfrom main\nfrom feat\n');
    expect(git(['rev-parse', `${r.tipSha}^`], repoCwd).trim()).toBe(onto);
    expect(rpSnap(repoCwd)).toEqual(snap);
    expect(rpIdxDirs()).toEqual(tmpBefore);
  });
});

test('[replay] pure-addition temp-dir check ignores foreign sm-mergefile-* dirs in the machine-wide tmpdir', async () => {
  const onto = await rpAppendConflict('notes.md', 'one\n', 'from main\n', 'from feat\n');
  let decoy;
  try {
    await withPrivateTmpdir(async ({ privateTmp, originalTmp }) => {
      expect(os.tmpdir()).toBe(privateTmp);
      const tmpBefore = rpIdxDirs();
      // A concurrent landing in the live app writes here, mid-replay.
      decoy = fs.mkdtempSync(path.join(originalTmp, 'sm-mergefile-'));
      const r = await gitWorktree.replayBranchOnto({ cwd: repoCwd, ontoSha: onto, branch: 'feat' });
      expect(r.ok).toBe(true);
      expect(r.autoResolved).toBe('pure_addition_concat');
      expect(fs.existsSync(decoy)).toBe(true);
      expect(rpIdxDirs()).toEqual(tmpBefore);
    });
  } finally {
    if (decoy) fs.rmSync(decoy, { recursive: true, force: true });
  }
});

test('[replay] pure-addition: non-addition .md conflict and non-allowlisted extension still content_conflict', async () => {
  const main = rpMain(repoCwd);
  rpCommit(repoCwd, 'doc.md', 'line\n', 'base');
  git(['checkout', '-q', '-b', 'feat'], repoCwd);
  rpCommit(repoCwd, 'doc.md', 'theirs edit\n', 'feat edit');
  git(['checkout', '-q', main], repoCwd);
  const onto = rpCommit(repoCwd, 'doc.md', 'ours edit\n', 'main edit');
  await withPrivateTmpdir(async () => {
    const r = await gitWorktree.replayBranchOnto({ cwd: repoCwd, ontoSha: onto, branch: 'feat' });
    expect(r.ok).toBe(false);
    expect(r.failureKind).toBe('content_conflict');
    expect(rpIdxDirs().filter((n) => n.startsWith('sm-replay-idx-'))).toEqual([]);
  });
});

test('[replay] pure-addition: pure appends to a .js path are not auto-resolved', async () => {
  const onto = await rpAppendConflict('code.js', 'a;\n', 'ours;\n', 'theirs;\n');
  const r = await gitWorktree.replayBranchOnto({ cwd: repoCwd, ontoSha: onto, branch: 'feat' });
  expect(r.ok).toBe(false);
  expect(r.failureKind).toBe('content_conflict');
});

test('[replay] pure-addition: SM_PURE_ADDITION_MERGE_DISABLE=1 yields content_conflict', async () => {
  const onto = await rpAppendConflict('notes.md', 'one\n', 'from main\n', 'from feat\n');
  const prev = process.env.SM_PURE_ADDITION_MERGE_DISABLE;
  process.env.SM_PURE_ADDITION_MERGE_DISABLE = '1';
  try {
    const r = await gitWorktree.replayBranchOnto({ cwd: repoCwd, ontoSha: onto, branch: 'feat' });
    expect(r.ok).toBe(false);
    expect(r.failureKind).toBe('content_conflict');
  } finally {
    if (prev === undefined) delete process.env.SM_PURE_ADDITION_MERGE_DISABLE; else process.env.SM_PURE_ADDITION_MERGE_DISABLE = prev;
  }
});

test('[replay] never throws on bad input', async () => {
  const r = await gitWorktree.replayBranchOnto({ cwd: repoCwd, ontoSha: 'nope', branch: 'nope' });
  expect(r.ok).toBe(false);
  const r2 = await gitWorktree.replayBranchOnto({ cwd: '/nonexistent-dir-xyz', ontoSha: 'a', branch: 'b' });
  expect(r2.ok).toBe(false);
});

test('[replay] a branch whose name starts with "-" is treated as a name, not an option', async () => {
  const main = rpMain(repoCwd);
  git(['checkout', '-q', '-b', 'seed'], repoCwd);
  const c = rpCommit(repoCwd, 'd.txt', 'd\n', 'dash work');
  git(['update-ref', 'refs/heads/-dash-branch', 'seed'], repoCwd);
  git(['checkout', '-q', main], repoCwd);
  const onto = rpCommit(repoCwd, 'm.txt', 'm\n', 'main work');
  const r = await gitWorktree.replayBranchOnto({ cwd: repoCwd, ontoSha: onto, branch: '-dash-branch' });
  expect(r.ok).toBe(true);
  expect(r.replayed.map((x) => x.from)).toEqual([c]);
  expect(git(['rev-list', '--merges', `${onto}..${r.tipSha}`], repoCwd)).toBe('');
});

// ──────────────────────────────────────────── a merge commit inside the branch (validator finding I-1)

/**
 * Validator finding I-1's shape on a fresh job branch: commit b1 on the branch,
 * the base advances (m1) and is merged into the branch, then the base advances
 * again (m2) so the landing cannot fast-forward. With `evil` the merge's
 * resolution also adds file `g` and hand-edits README.md's line — content no
 * non-merge commit carries, so a replay of the branch's non-merge commits
 * cannot reproduce it; without it the merge is a plain clean one.
 * `advanceBase(file, content, message)` commits onto the base and returns its
 * new tip; `baseRef` names the base for the merge.
 */
async function jobBranchWithBaseMerge({ slug, baseRef, advanceBase, evil }) {
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  rpCommit(worktree.dir, 'b1.txt', 'b1\n', 'b1');
  advanceBase('m1.txt', 'm1\n', 'base m1');
  git(['merge', '-q', '--no-ff', '--no-commit', baseRef], worktree.dir);
  if (evil) {
    fs.writeFileSync(path.join(worktree.dir, 'g'), 'g\n', 'utf8');
    fs.writeFileSync(path.join(worktree.dir, 'README.md'), 'hello, hand-edited in the merge\n', 'utf8');
    git(['add', '-A'], worktree.dir);
  }
  git(['commit', '-q', '--no-edit'], worktree.dir);
  const branchTip = git(['rev-parse', 'HEAD'], worktree.dir).trim();
  expect(parentsOf(branchTip)).toHaveLength(2);
  const baseTip = advanceBase('m2.txt', 'm2\n', 'base m2');
  return { worktree, branchTip, baseTip };
}

/** The same shape with the checked-out branch of `repoCwd` as the base (the in-checkout landing). */
function inCheckoutBaseMerge(slug, evil) {
  return jobBranchWithBaseMerge({
    slug, evil, baseRef: rpMain(repoCwd), advanceBase: (f, c, m) => rpCommit(repoCwd, f, c, m),
  });
}

test('[replay] I-1: a branch merge whose resolution added content refuses with branch_has_merges, nothing touched', async () => {
  const { worktree, baseTip } = await inCheckoutBaseMerge('i1-replay', true);
  const snap = rpSnap(repoCwd);
  const r = await gitWorktree.replayBranchOnto({ cwd: repoCwd, ontoSha: baseTip, branch: worktree.branch });
  expect(r.ok).toBe(false);
  expect(r.failureKind).toBe('branch_has_merges');
  expect(r.reason).toMatch(/\b1 merge commit\b/);
  expect(rpSnap(repoCwd)).toEqual(snap);
});

test('[replay] a clean merge of the base inside the branch still returns the normal linear result', async () => {
  const { worktree, baseTip } = await inCheckoutBaseMerge('i1-replay-clean', false);
  const r = await gitWorktree.replayBranchOnto({ cwd: repoCwd, ontoSha: baseTip, branch: worktree.branch });
  expect(r.ok).toBe(true);
  expect(r.replayed).toHaveLength(1);
  expect(git(['log', '-1', '--format=%s', r.tipSha], repoCwd).trim()).toBe('b1');
  expect(parentsOf(r.tipSha)).toEqual([baseTip]);
  expect(git(['ls-tree', '--name-only', r.tipSha], repoCwd).split('\n').filter(Boolean).sort())
    .toEqual(['README.md', 'b1.txt', 'm1.txt', 'm2.txt']);
});

test('[linear] I-1: integrateJobBranch falls back to a merge commit (branch_has_merges) and lands g and the hand edit', async () => {
  const slug = 'i1-in-checkout';
  const { worktree, branchTip, baseTip } = await inCheckoutBaseMerge(slug, true);
  const { result: outcome, warnings } = await withWarnSpy(() => gitWorktree.integrateJobBranch({ cwd: repoCwd, branch: worktree.branch, slug }));
  expect(outcome.ok).toBe(true);
  expect(outcome.integrated).toBe(true);
  expect(outcome.mergeCommit).toBe(true);
  expect(outcome.linearFallback).toBe('branch_has_merges');
  expect('linear' in outcome).toBe(false);
  expect(warnings).toContain(`[gitWorktree] linear landing of ${worktree.branch} fell back to a merge commit (branch_has_merges)`);
  expect(git(['rev-parse', 'HEAD'], repoCwd).trim()).toBe(outcome.sha);
  expect(parentsOf(outcome.sha)).toEqual([baseTip, branchTip]);
  expect(git(['show', `${outcome.sha}:g`], repoCwd)).toBe('g\n');
  expect(git(['show', `${outcome.sha}:README.md`], repoCwd)).toBe('hello, hand-edited in the merge\n');
  expect(git(['show', `${outcome.sha}:b1.txt`], repoCwd)).toBe('b1\n');
  expect(git(['show', `${outcome.sha}:m2.txt`], repoCwd)).toBe('m2\n');
  expect(git(['status', '--porcelain'], repoCwd).trim()).toBe('');
  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch });
});

test('[linear] a clean merge of the base inside the branch still lands linear: true after the base moves', async () => {
  const slug = 'i1-in-checkout-clean';
  const { worktree, baseTip } = await inCheckoutBaseMerge(slug, false);
  const { result: outcome, warnings } = await withWarnSpy(() => gitWorktree.integrateJobBranch({ cwd: repoCwd, branch: worktree.branch, slug }));
  expect(outcome.ok).toBe(true);
  expect(outcome.integrated).toBe(true);
  expect(outcome.linear).toBe(true);
  expect(outcome.replayedCommits).toBe(1);
  expect('mergeCommit' in outcome).toBe(false);
  expect('linearFallback' in outcome).toBe(false);
  expect(warnings.filter((w) => w.includes('fell back to a merge commit'))).toEqual([]);
  expect(git(['rev-parse', 'HEAD'], repoCwd).trim()).toBe(outcome.sha);
  expect(git(['rev-list', '--merges', `${baseTip}..HEAD`], repoCwd).trim()).toBe('');
  for (const f of ['b1.txt', 'm1.txt', 'm2.txt']) expect(fs.existsSync(path.join(repoCwd, f))).toBe(true);
  expect(fs.readFileSync(path.join(repoCwd, 'README.md'), 'utf8')).toBe('hello\n');
  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch });
});

test('[integrateOntoRef] I-1: the lossy shape falls back with linearFallback branch_has_merges and g at the new ref tip', async () => {
  const targetRef = 'refs/heads/sm-land/i1-test';
  const { worktree, branchTip, baseTip } = await jobBranchWithBaseMerge({
    slug: 'i1-onto-ref',
    evil: true,
    baseRef: 'sm-land/i1-test',
    advanceBase: (f, c, m) => advanceDetachedBranch('sm-land/i1-test', { [f]: c }, m),
  });
  const headBefore = git(['rev-parse', 'HEAD'], repoCwd).trim();
  const { result: outcome, warnings } = await withWarnSpy(() => gitWorktree.integrateOntoRef({
    cwd: repoCwd, targetRef, branch: worktree.branch, message: 'i1 onto-ref test',
  }));
  expect(outcome.ok).toBe(true);
  expect(outcome.integrated).toBe(true);
  expect(outcome.mergeCommit).toBe(true);
  expect(outcome.linearFallback).toBe('branch_has_merges');
  expect('linear' in outcome).toBe(false);
  expect(warnings).toContain(`[gitWorktree] linear landing of ${worktree.branch} onto ${targetRef} fell back to a merge commit (branch_has_merges)`);
  expect(git(['rev-parse', targetRef], repoCwd).trim()).toBe(outcome.sha);
  expect(parentsOf(outcome.sha)).toEqual([baseTip, branchTip]);
  expect(git(['show', `${outcome.sha}:g`], repoCwd)).toBe('g\n');
  expect(git(['show', `${outcome.sha}:README.md`], repoCwd)).toBe('hello, hand-edited in the merge\n');
  expect(git(['show', `${outcome.sha}:b1.txt`], repoCwd)).toBe('b1\n');
  expect(git(['show', `${outcome.sha}:m2.txt`], repoCwd)).toBe('m2\n');
  expect(git(['rev-parse', 'HEAD'], repoCwd).trim()).toBe(headBefore);
  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch, keepBranch: true });
});

// ── Runtime-state backstop: a job branch that ADDS a gitignored file under a
// RUNTIME_NAMESPACES folder is refused; the base stays put, the branch stays.
function commitGitignore(lines) {
  fs.writeFileSync(path.join(repoCwd, '.gitignore'), lines.join('\n') + '\n', 'utf8');
  git(['add', '.gitignore'], repoCwd);
  git(['commit', '-q', '-m', 'gitignore'], repoCwd);
}

test('[runtime-state] refuses a branch that force-adds an ignored file under scheduler/, keeps the branch', async () => {
  commitGitignore(['session-manager-operations/scheduler/']);
  const slug = 'rs-refuse';
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  expect(worktree.ok).toBe(true);
  const rel = 'session-manager-operations/scheduler/epics/e1/validation/v.md';
  fs.mkdirSync(path.dirname(path.join(worktree.dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(worktree.dir, rel), 'record\n', 'utf8');
  fs.writeFileSync(path.join(worktree.dir, 'real-work.txt'), 'work\n', 'utf8');
  git(['add', '-f', rel, 'real-work.txt'], worktree.dir);
  git(['commit', '-q', '-m', 'job commit with runtime state'], worktree.dir);

  const baseBranch = git(['symbolic-ref', '--short', 'HEAD'], repoCwd).trim();
  const baseBefore = git(['rev-parse', baseBranch], repoCwd).trim();
  const outcome = await gitWorktree.integrateJobBranch({ cwd: repoCwd, branch: worktree.branch, slug });
  expect(outcome.ok).toBe(false);
  expect(outcome.failureKind).toBe('other');
  expect(outcome.reason).toMatch(/^refusing to integrate: branch adds app runtime state \(never committed\): /);
  expect(outcome.runtimeStatePaths).toEqual([rel]);
  expect(outcome.baseHeadSha).toBe(baseBefore);
  expect(git(['rev-parse', baseBranch], repoCwd).trim()).toBe(baseBefore);
  const names = git(['log', '--name-only', '--format=', baseBranch], repoCwd);
  expect(names.split('\n').some((l) => l.startsWith('session-manager-operations/scheduler/'))).toBe(false);
  expect(git(['branch', '--list', worktree.branch], repoCwd).trim()).not.toBe('');
  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch, keepBranch: true });
  expect(git(['branch', '--list', worktree.branch], repoCwd).trim()).not.toBe('');
});

test('[runtime-state] ref-landing path refuses the same branch without moving the base ref', async () => {
  commitGitignore(['session-manager-operations/scheduler/']);
  const slug = 'rs-refuse-ref';
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  expect(worktree.ok).toBe(true);
  const rel = 'session-manager-operations/scheduler/epics/e1/validation/v.md';
  fs.mkdirSync(path.dirname(path.join(worktree.dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(worktree.dir, rel), 'record\n', 'utf8');
  git(['add', '-f', rel], worktree.dir);
  git(['commit', '-q', '-m', 'job commit with runtime state'], worktree.dir);

  const baseBranch = git(['symbolic-ref', '--short', 'HEAD'], repoCwd).trim();
  const baseBefore = git(['rev-parse', baseBranch], repoCwd).trim();
  git(['checkout', '-q', '-b', 'human/side'], repoCwd);
  const outcome = await gitWorktree.integrateJobBranch({
    cwd: repoCwd, branch: worktree.branch, slug, baseBranch, allowRefLanding: true,
  });
  expect(outcome.ok).toBe(false);
  expect(outcome.runtimeStatePaths).toEqual([rel]);
  expect(git(['rev-parse', baseBranch], repoCwd).trim()).toBe(baseBefore);
  expect(git(['branch', '--list', worktree.branch], repoCwd).trim()).not.toBe('');
  git(['checkout', '-q', baseBranch], repoCwd);
  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch });
});

test('[runtime-state] a branch adding under reviews/ (not a runtime namespace) integrates', async () => {
  const slug = 'rs-reviews';
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  const rel = 'session-manager-operations/reviews/validation/e1/v.md';
  fs.mkdirSync(path.dirname(path.join(worktree.dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(worktree.dir, rel), 'record\n', 'utf8');
  git(['add', rel], worktree.dir);
  git(['commit', '-q', '-m', 'validation record'], worktree.dir);
  const outcome = await gitWorktree.integrateJobBranch({ cwd: repoCwd, branch: worktree.branch, slug });
  expect(outcome.ok).toBe(true);
  expect(outcome.integrated).toBe(true);
  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch });
});

test('[runtime-state] modifying a tracked, un-ignored scheduler/README.md integrates', async () => {
  const readme = 'session-manager-operations/scheduler/README.md';
  fs.mkdirSync(path.join(repoCwd, 'session-manager-operations/scheduler'), { recursive: true });
  fs.writeFileSync(path.join(repoCwd, readme), 'v1\n', 'utf8');
  fs.writeFileSync(path.join(repoCwd, '.gitignore'),
    'session-manager-operations/scheduler/*\n!session-manager-operations/scheduler/README.md\n', 'utf8');
  git(['add', '.gitignore', readme], repoCwd);
  git(['commit', '-q', '-m', 'tracked scheduler readme'], repoCwd);
  const slug = 'rs-readme';
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  fs.writeFileSync(path.join(worktree.dir, readme), 'v2\n', 'utf8');
  git(['add', readme], worktree.dir);
  git(['commit', '-q', '-m', 'edit readme'], worktree.dir);
  const outcome = await gitWorktree.integrateJobBranch({ cwd: repoCwd, branch: worktree.branch, slug });
  expect(outcome.ok).toBe(true);
  expect(outcome.integrated).toBe(true);
  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch });
});

// ── Namespace READMEs are the tracked layout contract: a branch that un-ignores
// and adds <ns>/README.md must integrate; other runtime files stay refused.
const NS_README = 'session-manager-operations/logs/README.md';
const UNIGNORE_LINES = ['session-manager-operations/logs/*', '!session-manager-operations/logs/README.md'];

async function readmeBranch({ slug, baseBytes = 'layout\n', extraForceAdd = null }) {
  commitGitignore(['session-manager-operations/logs/']);
  fs.mkdirSync(path.join(repoCwd, path.dirname(NS_README)), { recursive: true });
  fs.writeFileSync(path.join(repoCwd, NS_README), baseBytes, 'utf8');
  const worktree = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug });
  expect(worktree.ok).toBe(true);
  fs.writeFileSync(path.join(worktree.dir, '.gitignore'), UNIGNORE_LINES.join('\n') + '\n', 'utf8');
  fs.mkdirSync(path.join(worktree.dir, path.dirname(NS_README)), { recursive: true });
  fs.writeFileSync(path.join(worktree.dir, NS_README), 'layout\n', 'utf8');
  git(['add', '.gitignore', NS_README], worktree.dir);
  if (extraForceAdd) {
    fs.writeFileSync(path.join(worktree.dir, extraForceAdd), 'x\n', 'utf8');
    git(['add', '-f', extraForceAdd], worktree.dir);
  }
  git(['commit', '-q', '-m', 'track logs readme'], worktree.dir);
  return worktree;
}

test('[runtime-state] (a) branch un-ignoring + adding a byte-identical namespace README integrates', async () => {
  const slug = 'rs-ns-readme';
  const worktree = await readmeBranch({ slug });
  const outcome = await gitWorktree.integrateJobBranch({ cwd: repoCwd, branch: worktree.branch, slug });
  expect(outcome.reason).toBeUndefined();
  expect(outcome.ok).toBe(true);
  expect(outcome.integrated).toBe(true);
  expect(git(['ls-files', NS_README], repoCwd).trim()).toBe(NS_README);
  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch });
});

test('[runtime-state] (b) a force-added non-README runtime file is still refused', async () => {
  const slug = 'rs-ns-readme-x';
  const worktree = await readmeBranch({ slug, extraForceAdd: 'session-manager-operations/logs/x.json' });
  const outcome = await gitWorktree.integrateJobBranch({ cwd: repoCwd, branch: worktree.branch, slug });
  expect(outcome.ok).toBe(false);
  expect(outcome.reason).toMatch(/app runtime state/);
  expect(outcome.runtimeStatePaths).toEqual(['session-manager-operations/logs/x.json']);
  expect(git(['branch', '--list', worktree.branch], repoCwd).trim()).not.toBe('');
  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch, keepBranch: true });
});

test('[runtime-state] (c) a differing untracked base README is refused by the ignored-live-path guard', async () => {
  const slug = 'rs-ns-readme-diff';
  const worktree = await readmeBranch({ slug, baseBytes: 'different live bytes\n' });
  const outcome = await gitWorktree.integrateJobBranch({ cwd: repoCwd, branch: worktree.branch, slug });
  expect(outcome.ok).toBe(false);
  expect(outcome.reason).not.toMatch(/app runtime state/);
  expect(fs.readFileSync(path.join(repoCwd, NS_README), 'utf8')).toBe('different live bytes\n');
  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch, keepBranch: true });
});

test('[runtime-state] (d) ref-landing a README-only branch is not refused as runtime state', async () => {
  const slug = 'rs-ns-readme-ref';
  const worktree = await readmeBranch({ slug });
  const baseBranch = git(['symbolic-ref', '--short', 'HEAD'], repoCwd).trim();
  git(['checkout', '-q', '-b', 'human/side-readme'], repoCwd);
  const outcome = await gitWorktree.integrateJobBranch({
    cwd: repoCwd, branch: worktree.branch, slug, baseBranch, allowRefLanding: true,
  });
  expect(outcome.runtimeStatePaths).toBeUndefined();
  expect(outcome.reason || '').not.toMatch(/app runtime state/);
  git(['checkout', '-q', baseBranch], repoCwd);
  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: worktree.dir, branch: worktree.branch, keepBranch: true });
});

// ── Epic worktree git-lock (incident 2026-12-20: a sibling agent's plain
// `git worktree remove` deleted a live Epic's checkout) ──
const porcelainBlockFor = (dir) => {
  const out = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: repoCwd, encoding: 'utf8' });
  const real = fs.realpathSync(dir);
  return out.split('\n\n').find((b) => { const m = b.match(/^worktree (.+)$/m); return m && (m[1] === dir || m[1] === real); }) || '';
};
const plainRemoveFails = (args, dir) => {
  try { execFileSync('git', ['worktree', 'remove', ...args, dir], { cwd: repoCwd, stdio: 'pipe' }); return false; } catch { return true; }
};
// Rejects only `git worktree remove ...`; every other git call passes through.
const stubWorktreeRemoveFailure = () => {
  const gitExecMod = require('../gitExec.cjs');
  const original = gitExecMod.execGit;
  return vi.spyOn(gitExecMod, 'execGit').mockImplementation((cwd, args, opts) => (
    args[0] === 'worktree' && args[1] === 'remove'
      ? Promise.reject(Object.assign(new Error('simulated'), { stderrText: 'simulated' }))
      : original(cwd, args, opts)
  ));
};
const unlockCalledFor = (spy, dir) => spy.mock.calls.some(([, args]) => args[0] === 'worktree' && args[1] === 'unlock' && args[2] === dir);

test('[epic lock] createWorktree locks an Epic worktree; plain remove refuses it; cleanupWorktree still removes dir + branch', async () => {
  const res = await gitWorktree.createWorktree({ kind: 'epic', cwd: repoCwd, key: 'lock-me' });
  expect(res.ok).toBe(true);
  expect(porcelainBlockFor(res.dir)).toMatch(/^locked/m);
  expect(plainRemoveFails([], res.dir)).toBe(true);
  expect(plainRemoveFails(['--force'], res.dir)).toBe(true);
  expect(fs.existsSync(res.dir)).toBe(true);
  // reuse path re-locks idempotently (already locked is not an error)
  const again = await gitWorktree.createWorktree({ kind: 'epic', cwd: repoCwd, key: 'lock-me' });
  expect(again.ok).toBe(true);
  expect(again.reused).toBe(true);
  await gitWorktree.cleanupWorktree({ kind: 'epic', cwd: repoCwd, dir: res.dir, branch: res.branch });
  expect(fs.existsSync(res.dir)).toBe(false);
  const branches = execFileSync('git', ['branch', '--list', res.branch], { cwd: repoCwd, encoding: 'utf8' });
  expect(branches.trim()).toBe('');
});

test('[epic lock] a locked Epic worktree whose remove fails leaves no stale entry; recreate succeeds', async () => {
  const res = await gitWorktree.createWorktree({ kind: 'epic', cwd: repoCwd, key: 'stale-lock' });
  expect(res.ok).toBe(true);
  expect(porcelainBlockFor(res.dir)).toMatch(/^locked/m);
  const real = fs.realpathSync(res.dir);
  // Folder stays on disk; only the stub makes `worktree remove` fail.
  const spy = stubWorktreeRemoveFailure();
  try {
    await gitWorktree.cleanupWorktree({ kind: 'epic', cwd: repoCwd, dir: res.dir, branch: res.branch });
    expect(unlockCalledFor(spy, res.dir)).toBe(true);
  } finally { spy.mockRestore(); }
  const out = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: repoCwd, encoding: 'utf8' });
  expect(out.split('\n').some((l) => l === `worktree ${res.dir}` || l === `worktree ${real}`)).toBe(false);
  const again = await gitWorktree.createWorktree({ kind: 'epic', cwd: repoCwd, key: 'stale-lock' });
  expect(again.ok).toBe(true);
  await gitWorktree.cleanupWorktree({ kind: 'epic', cwd: repoCwd, dir: again.dir, branch: again.branch });
});

test('[epic lock] teardownOrphanedCheckout (via the stale sweep) unlocks a locked Epic worktree whose remove fails; no stale entry', async () => {
  const res = await gitWorktree.createWorktree({ kind: 'epic', cwd: repoCwd, key: 'stale-lock-sweep' });
  expect(res.ok).toBe(true);
  expect(porcelainBlockFor(res.dir)).toMatch(/^locked/m);
  const real = fs.realpathSync(res.dir);
  const spy = stubWorktreeRemoveFailure();
  try {
    const holders = new Set([path.resolve(tmpRoot, 'unrelated-live-holder')]);
    await gitWorktree.sweepStaleWorktreeCheckouts('epic', { staleAgeMs: 0, holders });
    expect(unlockCalledFor(spy, res.dir)).toBe(true);
  } finally { spy.mockRestore(); }
  expect(fs.existsSync(res.dir)).toBe(false);
  const out = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: repoCwd, encoding: 'utf8' });
  expect(out.split('\n').some((l) => l === `worktree ${res.dir}` || l === `worktree ${real}`)).toBe(false);
  try { execFileSync('git', ['branch', '-D', res.branch], { cwd: repoCwd, stdio: 'pipe' }); } catch { /* already gone */ }
});

test('[epic lock] the reuse path locks an unlocked live Epic worktree', async () => {
  const res = await gitWorktree.createWorktree({ kind: 'epic', cwd: repoCwd, key: 'relock' });
  execFileSync('git', ['worktree', 'unlock', res.dir], { cwd: repoCwd });
  expect(porcelainBlockFor(res.dir)).not.toMatch(/^locked/m);
  const again = await gitWorktree.createWorktree({ kind: 'epic', cwd: repoCwd, key: 'relock' });
  expect(again.reused).toBe(true);
  expect(porcelainBlockFor(res.dir)).toMatch(/^locked/m);
});

test('[epic lock] a job worktree is not locked', async () => {
  const res = await gitWorktree.createWorktree({ kind: 'job', cwd: repoCwd, key: 'job-nolock' });
  expect(res.ok).toBe(true);
  expect(porcelainBlockFor(res.dir)).not.toMatch(/^locked/m);
});

test('projectFolderInRepo reports where a folder sits in its repo and never throws', async () => {
  const { projectFolderInRepo } = gitWorktree;
  const outside = { inRepo: false, hasCommit: false, prefix: '', committed: false };
  expect(await projectFolderInRepo(repoCwd)).toEqual({ inRepo: true, hasCommit: true, prefix: '', committed: true });

  const app = path.join(repoCwd, 'packages', 'app');
  fs.mkdirSync(app, { recursive: true });
  fs.writeFileSync(path.join(app, 'a.txt'), 'a\n');
  expect(await projectFolderInRepo(app)).toEqual({ inRepo: true, hasCommit: true, prefix: 'packages/app', committed: false });
  git(['add', 'packages'], repoCwd);
  git(['commit', '-q', '-m', 'app'], repoCwd);
  expect(await projectFolderInRepo(app)).toEqual({ inRepo: true, hasCommit: true, prefix: 'packages/app', committed: true });

  const unborn = path.join(tmpRoot, 'unborn');
  fs.mkdirSync(path.join(unborn, 'sub'), { recursive: true });
  git(['init', '-q'], unborn);
  expect(await projectFolderInRepo(unborn)).toEqual({ inRepo: true, hasCommit: false, prefix: '', committed: false });
  expect(await projectFolderInRepo(path.join(unborn, 'sub'))).toEqual({ inRepo: true, hasCommit: false, prefix: 'sub', committed: false });

  const plain = path.join(tmpRoot, 'plain');
  fs.mkdirSync(plain);
  expect(await projectFolderInRepo(plain)).toEqual(outside);
  expect(await projectFolderInRepo(path.join(tmpRoot, 'missing'))).toEqual(outside);
  expect(await projectFolderInRepo(undefined)).toEqual(outside);
});

test('[job] a committed subfolder project returns subdir and links its deps in that subfolder', async () => {
  const app = path.join(repoCwd, 'packages', 'app');
  fs.mkdirSync(app, { recursive: true });
  fs.writeFileSync(path.join(app, 'a.txt'), 'a\n');
  fs.writeFileSync(path.join(repoCwd, '.gitignore'), 'node_modules/\n');
  git(['add', 'packages', '.gitignore'], repoCwd);
  git(['commit', '-q', '-m', 'app'], repoCwd);
  fs.mkdirSync(path.join(app, 'node_modules', 'dep'), { recursive: true });
  const r = await gitWorktree.createJobWorktree({ cwd: app, slug: '1-sub' });
  expect(r.ok).toBe(true);
  expect(r.subdir).toBe('packages/app');
  expect(fs.existsSync(path.join(r.dir, 'packages', 'app', 'node_modules', 'dep'))).toBe(true);
  expect(fs.existsSync(path.join(r.dir, 'node_modules'))).toBe(false);
  expect(git(['status', '--porcelain'], r.dir)).toBe('');
  await gitWorktree.cleanupJobWorktree({ cwd: app, dir: r.dir, branch: r.branch });
});

test('[job] a repo-root project has no subdir key and links its deps at the worktree top', async () => {
  fs.writeFileSync(path.join(repoCwd, '.gitignore'), 'node_modules/\n');
  git(['add', '.gitignore'], repoCwd);
  git(['commit', '-q', '-m', 'ignore'], repoCwd);
  fs.mkdirSync(path.join(repoCwd, 'node_modules', 'dep'), { recursive: true });
  const r = await gitWorktree.createJobWorktree({ cwd: repoCwd, slug: '1-root' });
  expect(r.ok).toBe(true);
  expect(r).not.toHaveProperty('subdir');
  expect(fs.existsSync(path.join(r.dir, 'node_modules', 'dep'))).toBe(true);
  expect(git(['status', '--porcelain'], r.dir)).toBe('');
  await gitWorktree.cleanupJobWorktree({ cwd: repoCwd, dir: r.dir, branch: r.branch });
});
