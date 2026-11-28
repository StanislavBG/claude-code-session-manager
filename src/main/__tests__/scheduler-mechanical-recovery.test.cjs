/**
 * scheduler-mechanical-recovery.test.cjs — PRD 1130: a fix-plan job parked
 * needs_review at investigationDepth >= 2 (isFixPlanBeyondDepthCap,
 * scheduler.cjs) gets no further investigation, and resume-first recovery
 * (selectResumeRecoveryTarget) is hard-gated on verdict 'uncommitted_changes'
 * — so a depth-capped job whose failure is fully mechanical (verdict
 * 'worktree_integration_failed') was previously stranded needs_review
 * forever (216-jupiter-sand-kazekage, 2026-09-06). This adds one bounded,
 * model-free recovery rung, evaluated independently of depth.
 *
 * selectMechanicalRecoveryTarget is the pure eligibility rule (no I/O, no
 * depth check); performMechanicalRecovery is the git plumbing + queue
 * transition, exercised against a real throwaway repo under os.tmpdir()
 * (same pattern as scheduler-leftover-quarantine.test.cjs and
 * scheduler-reap-dead-running-jobs.test.cjs).
 *
 * HOME is overridden to a tmp dir BEFORE requiring scheduler.cjs, since
 * queue.json I/O (mutate/readQueue/writeQueue) is baked into a top-level
 * ROOT const derived from os.homedir() at require time — this test must
 * never touch real state.
 *
 * Run: timeout 120 npx vitest run src/main/__tests__/scheduler-mechanical-recovery.test.cjs
 */

'use strict';

import { test, expect, beforeEach, afterEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { git, writeProjectQueue } = require('./_helpers/schedulerHarness.cjs');

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-mechanical-recovery-test-'));
process.env.HOME = tmpHome;

const scheduler = require('../scheduler.cjs');
const { performMechanicalRecovery } = scheduler;
const { selectMechanicalRecoveryTarget, MECHANICALLY_RESOLVABLE_VERDICTS } = require('../scheduler/reviewLadder.cjs');
const jobWorktree = require('../lib/git/jobWorktree.cjs');

function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(['init', '-q', '-b', 'master'], dir);
  // resolveDefaultBranch (gitWorktree.cjs) falls back to `git config --get
  // init.defaultBranch` when there's no origin/HEAD — which, unpinned, picks
  // up this Mac's Xcode SYSTEM gitconfig (init.defaultBranch=main) regardless
  // of the branch -b master just created, so it must be overridden locally
  // too or expectedBranch disagrees with HEAD on every job row that leaves
  // baseBranch unset.
  git(['config', 'init.defaultBranch', 'master'], dir);
  git(['config', 'user.email', 'test@example.com'], dir);
  git(['config', 'user.name', 'Test'], dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'original a\n', 'utf8');
  git(['add', '-A'], dir);
  git(['commit', '-q', '-m', 'initial'], dir);
}

function registerActiveProject(cwd, slugDirName) {
  const projectsDir = path.join(tmpHome, '.claude', 'projects');
  const slugDir = path.join(projectsDir, slugDirName);
  fs.mkdirSync(slugDir, { recursive: true });
  fs.writeFileSync(path.join(slugDir, 'transcript.jsonl'), JSON.stringify({ cwd }) + '\n');
}

let originalDisable;

beforeEach(() => {
  originalDisable = process.env.SM_MECHANICAL_RECOVERY_DISABLE;
  delete process.env.SM_MECHANICAL_RECOVERY_DISABLE;
});

afterEach(() => {
  if (originalDisable === undefined) delete process.env.SM_MECHANICAL_RECOVERY_DISABLE;
  else process.env.SM_MECHANICAL_RECOVERY_DISABLE = originalDisable;
});

// ──────────────────────────────────────────── selectMechanicalRecoveryTarget (pure)

function eligibleJob(overrides = {}) {
  return {
    slug: 'depth-capped-fix-plan',
    cwd: '/tmp/whatever-not-read-by-the-selector',
    status: 'needs_review',
    verifierVerdict: 'worktree_integration_failed',
    investigationDepth: 2,
    ...overrides,
  };
}

test('selectMechanicalRecoveryTarget: eligible depth-2 worktree_integration_failed job returns a target, depth never disqualifies it', () => {
  const target = selectMechanicalRecoveryTarget(eligibleJob({ investigationDepth: 5 }));
  expect(target).not.toBeNull();
  expect(target.slug).toBe('depth-capped-fix-plan');
  expect(target.branch).toBe(jobWorktree.branchNameFor('depth-capped-fix-plan'));
});

test('selectMechanicalRecoveryTarget: already-attempted job is not eligible', () => {
  expect(selectMechanicalRecoveryTarget(eligibleJob({ mechanicalRecoveryAttempted: true }))).toBeNull();
});

test('selectMechanicalRecoveryTarget: a verdict outside the closed set is not eligible', () => {
  expect(selectMechanicalRecoveryTarget(eligibleJob({ verifierVerdict: 'uncommitted_changes' }))).toBeNull();
  expect(selectMechanicalRecoveryTarget(eligibleJob({ verifierVerdict: 'transcript_errors' }))).toBeNull();
});

test('selectMechanicalRecoveryTarget: wrong status is not eligible', () => {
  expect(selectMechanicalRecoveryTarget(eligibleJob({ status: 'failed' }))).toBeNull();
  expect(selectMechanicalRecoveryTarget(eligibleJob({ status: 'completed' }))).toBeNull();
});

test('sandbox-widen park: both recovery selectors return null; without environmentLimit the row still gets a target', () => {
  const { selectResumeRecoveryTarget, isSandboxWidenPark } = require('../scheduler/reviewLadder.cjs');
  const limit = { environmentLimit: { kind: 'sandbox-widen' } };
  for (const verdict of MECHANICALLY_RESOLVABLE_VERDICTS) {
    expect(selectMechanicalRecoveryTarget(eligibleJob({ verifierVerdict: verdict, ...limit }))).toBeNull();
  }
  expect(isSandboxWidenPark(eligibleJob(limit))).toBe(true);
  expect(selectResumeRecoveryTarget(eligibleJob(limit))).toBeNull();
  expect(selectMechanicalRecoveryTarget(eligibleJob())).not.toBeNull();
  // Resume rung only fires on uncommitted_changes rows — check the guard there too.
  const resumeRow = eligibleJob({ verifierVerdict: 'uncommitted_changes', sessionId: 's1', uncommittedPaths: ['x.txt'] });
  expect(selectResumeRecoveryTarget(resumeRow)).not.toBeNull();
  expect(selectResumeRecoveryTarget({ ...resumeRow, ...limit })).toBeNull();
});

test('selectResumeRecoveryTarget: uncommitted_changes row gets a target; sandbox-widen twin gets null', () => {
  const { selectResumeRecoveryTarget } = require('../scheduler/reviewLadder.cjs');
  const row = eligibleJob({ verifierVerdict: 'uncommitted_changes', sessionId: 's1', uncommittedPaths: ['a.txt'] });
  expect(selectResumeRecoveryTarget(row)).not.toBeNull();
  expect(selectResumeRecoveryTarget({ ...row, environmentLimit: { kind: 'sandbox-widen' } })).toBeNull();
});

test('selectMechanicalRecoveryTarget: kill-switch SM_MECHANICAL_RECOVERY_DISABLE=1 always returns null', () => {
  process.env.SM_MECHANICAL_RECOVERY_DISABLE = '1';
  expect(selectMechanicalRecoveryTarget(eligibleJob())).toBeNull();
});

const conflictJob = (o = {}) => eligibleJob({ integrationFailureKind: 'content_conflict', integrationBaseHeadSha: 'aaa111', ...o });

test('selectMechanicalRecoveryTarget: content_conflict with unchanged HEAD is skipped', () => {
  expect(selectMechanicalRecoveryTarget(conflictJob(), 'aaa111')).toBeNull();
});

test('selectMechanicalRecoveryTarget: content_conflict with a moved HEAD returns a target', () => {
  expect(selectMechanicalRecoveryTarget(conflictJob(), 'bbb222')).not.toBeNull();
});

test('selectMechanicalRecoveryTarget: hook_rejected with unchanged HEAD is skipped', () => {
  expect(selectMechanicalRecoveryTarget(conflictJob({ integrationFailureKind: 'hook_rejected' }), 'aaa111')).toBeNull();
});

test('selectMechanicalRecoveryTarget: hook_rejected with a moved HEAD returns a target', () => {
  expect(selectMechanicalRecoveryTarget(conflictJob({ integrationFailureKind: 'hook_rejected' }), 'bbb222')).not.toBeNull();
});

test('resolveHeadShasForPass: real repo HEAD for hook_rejected, null for blocking_paths', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-head-pass-'));
  initRepo(repo);
  const head = git(['rev-parse', 'HEAD'], repo).trim();
  const hookJob = eligibleJob({ cwd: repo, integrationFailureKind: 'hook_rejected' });
  const repo2 = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-head-pass2-'));
  initRepo(repo2);
  const blockJob = eligibleJob({ cwd: repo2, slug: 'other', integrationFailureKind: 'blocking_paths' });
  const lookup = await scheduler.resolveHeadShasForPass([hookJob, blockJob]);
  expect(lookup(hookJob)).toBe(head);
  expect(lookup(blockJob)).toBeNull();
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(repo2, { recursive: true, force: true });
});

test('selectMechanicalRecoveryTarget: blocking_paths with unchanged HEAD still returns a target', () => {
  const job = eligibleJob({ integrationFailureKind: 'blocking_paths', integrationBaseHeadSha: 'aaa111' });
  expect(selectMechanicalRecoveryTarget(job, 'aaa111')).not.toBeNull();
});

test('selectMechanicalRecoveryTarget: a pre-mc-01 row with no integrationFailureKind still returns a target', () => {
  expect(selectMechanicalRecoveryTarget(eligibleJob(), 'aaa111')).not.toBeNull();
});

test('selectMechanicalRecoveryTarget: null currentHeadSha never skips', () => {
  expect(selectMechanicalRecoveryTarget(conflictJob(), null)).not.toBeNull();
});

test('selectMechanicalRecoveryTarget: target carries worktreeBaseBranch', () => {
  const target = selectMechanicalRecoveryTarget(eligibleJob({ worktreeBaseBranch: 'feat/json-display' }));
  expect(target).not.toBeNull();
  expect(target.baseBranch).toBe('feat/json-display');
});

test('selectMechanicalRecoveryTarget: target baseBranch is null when the job row has no worktreeBaseBranch', () => {
  const target = selectMechanicalRecoveryTarget(eligibleJob());
  expect(target).not.toBeNull();
  expect(target.baseBranch).toBeNull();
});

test('MECHANICALLY_RESOLVABLE_VERDICTS: closed set contains exactly worktree_integration_failed', () => {
  expect(Array.from(MECHANICALLY_RESOLVABLE_VERDICTS)).toEqual(['worktree_integration_failed']);
});

// ──────────────────────────────────────────── performMechanicalRecovery (real git + queue)

test('performMechanicalRecovery: successful re-integration transitions needs_review -> completed, clears verifierVerdict, deletes the branch', async () => {
  const projectCwd = path.join(tmpHome, 'proj-success');
  initRepo(projectCwd);
  registerActiveProject(projectCwd, 'proj-success-slug');

  const slug = 'fix-plan-depth2';
  const branch = jobWorktree.branchNameFor(slug);
  // Simulate a job whose worktree branch has one committed change, preserved
  // (never deleted) because its earlier integration attempt failed.
  git(['checkout', '-q', '-b', branch], projectCwd);
  fs.writeFileSync(path.join(projectCwd, 'b.txt'), 'from the fix plan\n', 'utf8');
  git(['add', '-A'], projectCwd);
  git(['commit', '-q', '-m', 'fix plan work'], projectCwd);
  git(['checkout', '-q', 'master'], projectCwd);

  const queuePath = writeProjectQueue(projectCwd, [
    {
      slug,
      status: 'needs_review',
      cwd: projectCwd,
      verifierVerdict: 'worktree_integration_failed',
      investigationDepth: 2,
      error: 'worktree branch integration FAILED (merge failed) — branch preserved for manual recovery',
    },
  ]);

  const target = selectMechanicalRecoveryTarget({ slug, cwd: projectCwd, status: 'needs_review', verifierVerdict: 'worktree_integration_failed' });
  expect(target).not.toBeNull();

  await performMechanicalRecovery({ slug, cwd: projectCwd }, target);

  const jobs = JSON.parse(fs.readFileSync(queuePath, 'utf8')).jobs;
  expect(jobs).toHaveLength(1);
  expect(jobs[0].status).toBe('completed');
  expect(jobs[0].verifierVerdict).toBeUndefined();
  expect(jobs[0].mechanicalRecoveryAttempted).toBe(true);
  expect(jobs[0].statusHistory.at(-1).source).toBe('scheduler:mechanicalRecovery');
  expect(fs.readFileSync(path.join(projectCwd, 'b.txt'), 'utf8')).toBe('from the fix plan\n');
  // The branch, now merged, is cleaned up.
  const branchList = git(['branch', '--list', branch], projectCwd);
  expect(branchList.trim()).toBe('');
});

test('performMechanicalRecovery: a real merge conflict keeps the job needs_review, stamps mechanicalRecoveryAttempted, appends the failure text', async () => {
  const projectCwd = path.join(tmpHome, 'proj-conflict');
  initRepo(projectCwd);
  registerActiveProject(projectCwd, 'proj-conflict-slug');

  const slug = 'fix-plan-conflict';
  const branch = jobWorktree.branchNameFor(slug);
  git(['checkout', '-q', '-b', branch], projectCwd);
  fs.writeFileSync(path.join(projectCwd, 'a.txt'), 'branch version\n', 'utf8');
  git(['add', '-A'], projectCwd);
  git(['commit', '-q', '-m', 'branch edits a.txt'], projectCwd);
  git(['checkout', '-q', 'master'], projectCwd);
  // Main tree diverges on the SAME line — a genuine, unresolvable conflict.
  fs.writeFileSync(path.join(projectCwd, 'a.txt'), 'main version\n', 'utf8');
  git(['add', '-A'], projectCwd);
  git(['commit', '-q', '-m', 'main edits a.txt'], projectCwd);

  const queuePath = writeProjectQueue(projectCwd, [
    { slug, status: 'needs_review', cwd: projectCwd, verifierVerdict: 'worktree_integration_failed', investigationDepth: 3, error: 'prior failure note' },
  ]);

  const target = selectMechanicalRecoveryTarget({ slug, cwd: projectCwd, status: 'needs_review', verifierVerdict: 'worktree_integration_failed' });
  await performMechanicalRecovery({ slug, cwd: projectCwd }, target);

  const jobs = JSON.parse(fs.readFileSync(queuePath, 'utf8')).jobs;
  expect(jobs[0].status).toBe('needs_review');
  expect(jobs[0].mechanicalRecoveryAttempted).toBe(true);
  expect(jobs[0].error).toMatch(/prior failure note/);
  expect(jobs[0].error).toMatch(/Mechanical recovery retry failed/);
  // The branch is preserved for manual recovery, exactly like the original failure.
  const branchList = git(['branch', '--list', branch], projectCwd);
  expect(branchList.trim()).not.toBe('');
});

test('performMechanicalRecovery: a branch that no longer exists is handled without throwing, and stamps an explicit reason', async () => {
  const projectCwd = path.join(tmpHome, 'proj-missing-branch');
  initRepo(projectCwd);
  registerActiveProject(projectCwd, 'proj-missing-branch-slug');

  const slug = 'fix-plan-already-merged';
  const queuePath = writeProjectQueue(projectCwd, [
    { slug, status: 'needs_review', cwd: projectCwd, verifierVerdict: 'worktree_integration_failed', investigationDepth: 2 },
  ]);

  const target = selectMechanicalRecoveryTarget({ slug, cwd: projectCwd, status: 'needs_review', verifierVerdict: 'worktree_integration_failed' });

  await expect(performMechanicalRecovery({ slug, cwd: projectCwd }, target)).resolves.not.toThrow();

  const jobs = JSON.parse(fs.readFileSync(queuePath, 'utf8')).jobs;
  expect(jobs[0].status).toBe('needs_review');
  expect(jobs[0].mechanicalRecoveryAttempted).toBe(true);
  expect(jobs[0].error).toMatch(/not found/);
});

test('performMechanicalRecovery: a stray checkout lands via ref, stamps landedCommit, and still completes the job', async () => {
  const projectCwd = path.join(tmpHome, 'proj-stray-ref');
  initRepo(projectCwd);
  registerActiveProject(projectCwd, 'proj-stray-ref-slug');
  const defaultBranch = git(['symbolic-ref', '--short', 'HEAD'], projectCwd).trim();

  const slug = 'fix-plan-stray-ref';
  const branch = jobWorktree.branchNameFor(slug);
  git(['checkout', '-q', '-b', branch], projectCwd);
  fs.writeFileSync(path.join(projectCwd, 'c.txt'), 'from the fix plan\n', 'utf8');
  git(['add', '-A'], projectCwd);
  git(['commit', '-q', '-m', 'fix plan work'], projectCwd);
  const branchHead = git(['rev-parse', branch], projectCwd).trim();
  // The checkout ends up on a THIRD branch, neither the job branch nor the
  // default branch — the "main checkout busy on something else" case
  // allowRefLanding exists for, not the ordinary in-checkout merge path the
  // other tests above exercise.
  git(['checkout', '-q', defaultBranch], projectCwd);
  git(['checkout', '-q', '-b', 'stray'], projectCwd);

  const queuePath = writeProjectQueue(projectCwd, [
    {
      slug,
      status: 'needs_review',
      cwd: projectCwd,
      verifierVerdict: 'worktree_integration_failed',
      investigationDepth: 2,
      error: 'worktree branch integration FAILED (merge failed) — branch preserved for manual recovery',
    },
  ]);

  const target = selectMechanicalRecoveryTarget({ slug, cwd: projectCwd, status: 'needs_review', verifierVerdict: 'worktree_integration_failed' });
  expect(target).not.toBeNull();

  await performMechanicalRecovery({ slug, cwd: projectCwd }, target);

  const jobs = JSON.parse(fs.readFileSync(queuePath, 'utf8')).jobs;
  expect(jobs).toHaveLength(1);
  expect(jobs[0].status).toBe('completed');
  expect(jobs[0].verifierVerdict).toBeUndefined();
  expect(jobs[0].mechanicalRecoveryAttempted).toBe(true);
  expect(jobs[0].landedCommit).toBe(branchHead);

  // The checkout never moved off 'stray' — its working tree has no c.txt —
  // while the default branch REF itself advanced to contain the commit.
  expect(git(['symbolic-ref', '--short', 'HEAD'], projectCwd).trim()).toBe('stray');
  expect(fs.existsSync(path.join(projectCwd, 'c.txt'))).toBe(false);
  expect(git(['rev-parse', defaultBranch], projectCwd).trim()).toBe(branchHead);
  expect(git(['show', `${defaultBranch}:c.txt`], projectCwd)).toBe('from the fix plan\n');
  // The branch, now landed, is cleaned up.
  const branchList = git(['branch', '--list', branch], projectCwd);
  expect(branchList.trim()).toBe('');
});

test('performMechanicalRecovery: a stray checkout with carried-WIP-only commits stays needs_review, branch preserved', async () => {
  const projectCwd = path.join(tmpHome, 'proj-stray-ref-carried');
  initRepo(projectCwd);
  registerActiveProject(projectCwd, 'proj-stray-ref-carried-slug');
  const defaultBranch = git(['symbolic-ref', '--short', 'HEAD'], projectCwd).trim();

  const slug = 'fix-plan-stray-ref-carried';
  const branch = jobWorktree.branchNameFor(slug);
  git(['checkout', '-q', '-b', branch], projectCwd);
  fs.writeFileSync(path.join(projectCwd, 'carried.txt'), 'carried content\n', 'utf8');
  git(['add', '-A'], projectCwd);
  git(['commit', '-q', '-m', 'fix plan work (carried path only)'], projectCwd);
  git(['checkout', '-q', defaultBranch], projectCwd);
  git(['checkout', '-q', '-b', 'stray'], projectCwd);

  const queuePath = writeProjectQueue(projectCwd, [
    {
      slug,
      status: 'needs_review',
      cwd: projectCwd,
      verifierVerdict: 'worktree_integration_failed',
      investigationDepth: 2,
      carriedPaths: ['carried.txt'],
      error: 'worktree branch integration FAILED (merge failed) — branch preserved for manual recovery',
    },
  ]);

  const target = selectMechanicalRecoveryTarget({
    slug, cwd: projectCwd, status: 'needs_review', verifierVerdict: 'worktree_integration_failed', carriedPaths: ['carried.txt'],
  });
  expect(target).not.toBeNull();
  expect(target.carriedPaths).toEqual(['carried.txt']);

  await performMechanicalRecovery({ slug, cwd: projectCwd }, target);

  const jobs = JSON.parse(fs.readFileSync(queuePath, 'utf8')).jobs;
  expect(jobs[0].status).toBe('needs_review');
  expect(jobs[0].mechanicalRecoveryAttempted).toBe(true);
  expect(jobs[0].error).toMatch(/Mechanical recovery retry failed/);
  // Carried-WIP-only is a refusal, not a success — the branch is preserved
  // for manual recovery, same as a real conflict.
  const branchList2 = git(['branch', '--list', branch], projectCwd);
  expect(branchList2.trim()).not.toBe('');
});
