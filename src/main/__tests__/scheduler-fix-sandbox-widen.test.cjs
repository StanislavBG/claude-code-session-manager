/**
 * scheduler-fix-sandbox-widen.test.cjs — a fix plan whose branch changes a job
 * sandbox environment file is not integrated (branch kept, row + original parked).
 *
 * Run: timeout 120 npx vitest run src/main/__tests__/scheduler-fix-sandbox-widen.test.cjs
 */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.SM_SCHEDULER_HOME = process.env.SM_SCHEDULER_HOME || fs.mkdtempSync(path.join(os.tmpdir(), 'sched-widen-home-'));
const { finalizeJobWorktree, applySandboxWidenRefusal } = require('../scheduler.cjs');

function makeDeps(changed) {
  const integrateCalls = [];
  const cleanupCalls = [];
  const jobWorktree = {
    salvageJobWorktreeDiff: async () => ({ ok: false }),
    reconcileWorktreeHead: async () => ({ action: 'on-branch', finalHead: null }),
    integrateJobBranch: async (a) => { integrateCalls.push(a); return { ok: true, integrated: true, sha: 'abc' }; },
    pinUnlandedWorktreeCommits: async () => [],
    cleanupJobWorktree: async (a) => { cleanupCalls.push(a); return { removed: true }; },
  };
  return {
    integrateCalls,
    cleanupCalls,
    deps: {
      jobWorktree,
      changedPaths: async () => { if (changed instanceof Error) throw changed; return changed; },
      uncommittedChanges: async () => [],
      reportSchedulerError: () => {},
      isRunCancelled: async () => false,
    },
  };
}

function run(slug, deps) {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-widen-'));
  return finalizeJobWorktree({
    job: { slug },
    runId: 'r1',
    runDir,
    worktree: { dir: path.join(runDir, 'wt'), branch: `sm-job/${slug}`, baseBranch: 'main', forkSha: 'f0' },
    guardCwd: runDir,
    carriedPaths: [],
    deps,
  }).finally(() => fs.rmSync(runDir, { recursive: true, force: true }));
}

test('fix plan + environment path → not integrated, branch kept', async () => {
  const d = makeDeps(['src/a.js', '.claude/environments/headless-default.json']);
  const out = await run('1567-fix-foo', d.deps);
  assert.equal(d.integrateCalls.length, 0);
  assert.equal(d.cleanupCalls.length, 1);
  assert.equal(d.cleanupCalls[0].keepBranch, true);
  assert.equal(out.worktreeIntegrationFailure, 'sandbox-widen-refused');
  assert.deepEqual(out.sandboxWidenPaths, ['.claude/environments/headless-default.json']);
});

test('fix plan + git error → unavailable, not integrated, branch kept', async () => {
  const d = makeDeps(new Error('boom'));
  const out = await run('1567-fix-foo', d.deps);
  assert.equal(d.integrateCalls.length, 0);
  assert.equal(d.cleanupCalls[0].keepBranch, true);
  assert.equal(out.worktreeIntegrationFailure, 'sandbox-widen-refused');
  assert.equal(out.sandboxWidenUnavailable, 'boom');
});

test('applySandboxWidenRefusal unavailable → parks both with check-unavailable evidence', () => {
  const fix = { slug: '1567-fix-foo', status: 'completed', statusHistory: [] };
  const orig = { slug: '1567-foo', status: 'needs_review', statusHistory: [] };
  applySandboxWidenRefusal(fix, [orig, fix], [], 1000, { unavailable: 'boom' });
  assert.equal(fix.status, 'needs_review');
  assert.deepEqual(fix.environmentLimit, { kind: 'sandbox-widen', evidence: 'sandbox check unavailable: boom' });
  assert.equal(orig.environmentLimit.evidence, 'sandbox check unavailable: boom');
  assert.ok(orig.reviewNotice);
});

test('fix plan + ordinary paths → integrated once', async () => {
  const d = makeDeps(['src/a.js']);
  const out = await run('1567-fix-foo', d.deps);
  assert.equal(d.integrateCalls.length, 1);
  assert.equal(out.worktreeIntegrationFailure, null);
  assert.equal(out.sandboxWidenPaths, null);
});

test('non-fix job + environment path → integrated (OS sandbox owns ordinary jobs)', async () => {
  const d = makeDeps(['.claude/environments/headless-default.json']);
  await run('1567-foo', d.deps);
  assert.equal(d.integrateCalls.length, 1);
});

test('applySandboxWidenRefusal parks fix row and original with a notice', () => {
  const fix = { slug: '1567-fix-foo', status: 'completed', statusHistory: [] };
  const orig = { slug: '1567-foo', status: 'needs_review', statusHistory: [], sourcePromptId: 'ep1', title: 'Foo' };
  const paths = ['.claude/environments/headless-default.json', '.claude/environments/x.json'];
  const out = applySandboxWidenRefusal(fix, [orig, fix], paths, 1000);
  assert.equal(out, orig);
  assert.equal(fix.status, 'needs_review');
  assert.deepEqual(fix.environmentLimit, { kind: 'sandbox-widen', evidence: paths.join(', ') });
  assert.match(fix.error, /headless-default\.json/);
  assert.equal(orig.status, 'needs_review');
  assert.equal(orig.environmentLimit.kind, 'sandbox-widen');
  assert.ok(orig.reviewNotice);
  const text = JSON.stringify(orig.reviewNotice);
  for (const p of paths) assert.ok(text.includes(p), `notice names ${p}`);
});

const { sandboxWidenFinalizeDecision, autoPromoteTargetForFix } = require('../scheduler.cjs');

test('sandboxWidenFinalizeDecision: non-empty paths → park, skip recovery + promote', () => {
  assert.deepEqual(
    sandboxWidenFinalizeDecision({ sandboxWidenPaths: ['.claude/environments/x.json'], effectiveStatus: 'completed' }),
    { effectiveStatus: 'needs_review', skipRecovery: true, skipAutoPromote: true },
  );
});

test('sandboxWidenFinalizeDecision: null/empty paths → input unchanged', () => {
  for (const p of [null, undefined, []]) {
    assert.deepEqual(
      sandboxWidenFinalizeDecision({ sandboxWidenPaths: p, effectiveStatus: 'completed' }),
      { effectiveStatus: 'completed', skipRecovery: false, skipAutoPromote: false },
    );
  }
});

test('reverify auto-promote skips a sandbox-widen original; ordinary original still promotable', () => {
  const fix = { slug: '1567-fix-foo', status: 'completed', isFixPlan: true, statusHistory: [] };
  const orig = { slug: '1567-foo', status: 'needs_review', statusHistory: [], environmentLimit: { kind: 'sandbox-widen', evidence: 'x' } };
  assert.equal(autoPromoteTargetForFix(fix.slug, [orig, fix], 'reverifyNeedsReview:auto-promote'), null);
  assert.equal(orig.status, 'needs_review');
  const plain = { slug: '1567-foo', status: 'needs_review', statusHistory: [] };
  assert.equal(autoPromoteTargetForFix(fix.slug, [plain, fix], 'reverifyNeedsReview:auto-promote'), plain);
});

const { inPlaceSandboxWidenDecision } = require('../scheduler.cjs');
const widenPaths = async (sha) => (sha === 'sib1' || sha === 'own1' ? ['.claude/environments/x.json'] : ['src/a.js']);

test('inPlaceSandboxWidenDecision: sibling-only hit with overlap → null', async () => {
  assert.equal(await inPlaceSandboxWidenDecision({ isFixPlan: true, rangeCommits: ['own0', 'sib1'], ownShas: ['own0'], siblingOverlap: true, pathsForCommits: widenPaths }), null);
});

test('inPlaceSandboxWidenDecision: same range without overlap → hit', async () => {
  const out = await inPlaceSandboxWidenDecision({ isFixPlan: true, rangeCommits: ['own0', 'sib1'], ownShas: ['own0'], siblingOverlap: false, pathsForCommits: widenPaths });
  assert.deepEqual(out, { sandboxWidenPaths: ['.claude/environments/x.json'], landedShas: ['sib1'] });
});

test('inPlaceSandboxWidenDecision: own commit hit → landedShas is that sha', async () => {
  const out = await inPlaceSandboxWidenDecision({ isFixPlan: true, rangeCommits: [{ sha: 'own1' }, 'sib0'], ownShas: ['own1'], siblingOverlap: true, pathsForCommits: widenPaths });
  assert.deepEqual(out, { sandboxWidenPaths: ['.claude/environments/x.json'], landedShas: ['own1'] });
});

test('inPlaceSandboxWidenDecision: non-fix → null', async () => {
  assert.equal(await inPlaceSandboxWidenDecision({ isFixPlan: false, rangeCommits: ['own1'], ownShas: ['own1'], siblingOverlap: false, pathsForCommits: widenPaths }), null);
});

test('inPlaceSandboxWidenDecision: per-commit diff error → unavailable (park)', async () => {
  const out = await inPlaceSandboxWidenDecision({ isFixPlan: true, rangeCommits: ['own0'], ownShas: ['own0'], siblingOverlap: false, pathsForCommits: async () => { throw new Error('boom'); } });
  assert.equal(out.unavailable, true);
  assert.match(out.error, /boom/);
});

test('inPlaceSandboxWidenDecision: overlap + empty ownShas → whole range checked, sibling hit parks', async () => {
  const out = await inPlaceSandboxWidenDecision({ isFixPlan: true, rangeCommits: ['own0', 'sib1'], ownShas: [], siblingOverlap: true, pathsForCommits: widenPaths });
  assert.deepEqual(out, { sandboxWidenPaths: ['.claude/environments/x.json'], landedShas: ['sib1'] });
});

test('sandboxWidenFinalizeDecision: unavailable → park', () => {
  assert.equal(sandboxWidenFinalizeDecision({ sandboxWidenPaths: null, effectiveStatus: 'completed', unavailable: 'boom' }).effectiveStatus, 'needs_review');
});
