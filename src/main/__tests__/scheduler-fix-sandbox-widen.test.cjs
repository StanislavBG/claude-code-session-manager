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
const OWN0 = 'aaaaaaa0000000000000000000000000000000a0';
const OWN1 = 'aaaaaaa1111111111111111111111111111111a1';
const SIB0 = 'bbbbbbb0000000000000000000000000000000b0';
const SIB1 = 'bbbbbbb1111111111111111111111111111111b1';
const widenPaths = async (sha) => (sha === SIB1 || sha === OWN1 ? ['.claude/environments/x.json'] : ['src/a.js']);

test('inPlaceSandboxWidenDecision: sibling-only hit with overlap → null', async () => {
  assert.equal(await inPlaceSandboxWidenDecision({ isFixPlan: true, rangeCommits: [OWN0, SIB1], ownShas: [OWN0], siblingOverlap: true, pathsForCommits: widenPaths }), null);
});

test('inPlaceSandboxWidenDecision: same range without overlap → hit', async () => {
  const out = await inPlaceSandboxWidenDecision({ isFixPlan: true, rangeCommits: [OWN0, SIB1], ownShas: [OWN0], siblingOverlap: false, pathsForCommits: widenPaths });
  assert.deepEqual(out, { sandboxWidenPaths: ['.claude/environments/x.json'], landedShas: [SIB1] });
});

test('inPlaceSandboxWidenDecision: own commit hit → landedShas is that sha', async () => {
  const out = await inPlaceSandboxWidenDecision({ isFixPlan: true, rangeCommits: [{ sha: OWN1 }, SIB0], ownShas: [OWN1], siblingOverlap: true, pathsForCommits: widenPaths });
  assert.deepEqual(out, { sandboxWidenPaths: ['.claude/environments/x.json'], landedShas: [OWN1] });
});

test('inPlaceSandboxWidenDecision: non-fix → null', async () => {
  assert.equal(await inPlaceSandboxWidenDecision({ isFixPlan: false, rangeCommits: [OWN1], ownShas: [OWN1], siblingOverlap: false, pathsForCommits: widenPaths }), null);
});

test('inPlaceSandboxWidenDecision: per-commit diff error → unavailable (park)', async () => {
  const out = await inPlaceSandboxWidenDecision({ isFixPlan: true, rangeCommits: [OWN0], ownShas: [OWN0], siblingOverlap: false, pathsForCommits: async () => { throw new Error('boom'); } });
  assert.equal(out.unavailable, true);
  assert.match(out.error, /boom/);
});

test('inPlaceSandboxWidenDecision: overlap + empty ownShas → whole range checked, sibling hit parks', async () => {
  const out = await inPlaceSandboxWidenDecision({ isFixPlan: true, rangeCommits: [OWN0, SIB1], ownShas: [], siblingOverlap: true, pathsForCommits: widenPaths });
  assert.deepEqual(out, { sandboxWidenPaths: ['.claude/environments/x.json'], landedShas: [SIB1] });
});

const gitTreeGuardMod = require('../scheduler/gitTreeGuard.cjs');
const { inPlaceFixGuardOutcome } = require('../scheduler.cjs');
const base = { cwd: '/x', headBefore: 'h0', headNow: 'h1', committed: true, ownShas: [], siblingOverlap: false, pathsForCommits: widenPaths };
function stubRange(impl) { return vi.spyOn(gitTreeGuardMod, 'gitRangeCommitsStrict').mockImplementation(impl); }

test('inPlaceFixGuardOutcome: rejected range → unavailable', async () => {
  const sp = stubRange(async () => { throw new Error('rev-list boom'); });
  try { assert.match((await inPlaceFixGuardOutcome(base)).unavailableError, /rev-list boom/); } finally { sp.mockRestore(); }
});
test('inPlaceFixGuardOutcome: null headNow with headBefore → unavailable', async () => {
  const out = await inPlaceFixGuardOutcome({ ...base, headNow: null });
  assert.ok(out.unavailableError);
});
test('inPlaceFixGuardOutcome: null headBefore + committed → commit range unknown; not committed → no-op', async () => {
  assert.equal((await inPlaceFixGuardOutcome({ ...base, headBefore: null })).unavailableError, 'commit range unknown');
  assert.deepEqual(await inPlaceFixGuardOutcome({ ...base, headBefore: null, committed: false }), { decision: null });
});
test('inPlaceFixGuardOutcome: abbreviated own sha prefix-matches range commit', async () => {
  const sp = stubRange(async () => [OWN1, SIB0]);
  try {
    const out = await inPlaceFixGuardOutcome({ ...base, siblingOverlap: true, ownShas: [OWN1.slice(0, 7)] });
    assert.deepEqual(out.decision, { sandboxWidenPaths: ['.claude/environments/x.json'], landedShas: [OWN1] });
  } finally { sp.mockRestore(); }
});
test('inPlaceFixGuardOutcome: short/empty ownShas ignored → whole range', async () => {
  const sp = stubRange(async () => [OWN0, SIB1]);
  try {
    const out = await inPlaceFixGuardOutcome({ ...base, siblingOverlap: true, ownShas: ['aaaa', ''] });
    assert.deepEqual(out.decision.landedShas, [SIB1]);
  } finally { sp.mockRestore(); }
});
test('inPlaceFixGuardOutcome: ownShas matching nothing in range → whole range', async () => {
  const sp = stubRange(async () => [OWN0, SIB1]);
  try {
    const out = await inPlaceFixGuardOutcome({ ...base, siblingOverlap: true, ownShas: ['cccccccdeadbeef'] });
    assert.deepEqual(out.decision.landedShas, [SIB1]);
  } finally { sp.mockRestore(); }
});

test('sandboxWidenFinalizeDecision: unavailable → park', () => {
  assert.equal(sandboxWidenFinalizeDecision({ sandboxWidenPaths: null, effectiveStatus: 'completed', unavailable: 'boom' }).effectiveStatus, 'needs_review');
});

const { guardOutcomeToDecision } = require('../scheduler.cjs');
test('guardOutcomeToDecision: decision passthrough, unavailable mapping, null', () => {
  const d = { sandboxWidenPaths: ['a'], landedShas: ['b'] };
  assert.equal(guardOutcomeToDecision({ decision: d }), d);
  assert.deepEqual(guardOutcomeToDecision({ unavailableError: 'x' }), { sandboxWidenPaths: [], landedShas: [], unavailable: true, error: 'x' });
  assert.equal(guardOutcomeToDecision({ decision: null }), null);
});
