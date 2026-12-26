/**
 * scheduler-needs-review-autoresolve.test.cjs
 *
 * Covers the bounded automatic terminal decision for an EXHAUSTED
 * needs_review row (isExhaustedAutoFix === true): selectExhaustedNeedsReviewTargets
 * (the pure selector), applyNeedsReviewAutoResolve (the three-branch policy
 * applier, extracted from the 10-minute interval body so it's testable
 * without queue.json IO), needsReviewAutoResolveDisabled (its kill switch),
 * and the dependsOn carve-out in schedulerBatch.cjs's findBlockingDep that
 * lets a chain actually drain once this pass auto-skips a row.
 *
 * HOME is overridden to a tmp dir BEFORE requiring scheduler.cjs — same
 * reason as scheduler-failed-autoreset.test.cjs (appendAuditEvent writes
 * under $HOME/.claude/session-manager/audit-log.jsonl).
 *
 * Run: timeout 120 npx vitest run src/main/__tests__/scheduler-needs-review-autoresolve.test.cjs
 */

'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'needs-review-autoresolve-test-'));
process.env.HOME = tmpHome;

// Fixture cwd must be a REAL, writable dir: every transitionJob out of
// needs_review fire-and-forgets a history append under <cwd>/session-manager-operations.
// A fake path ('/home/user/project') made that append fail with EACCES *after*
// the synchronous test returned, so its console.error landed while vitest was
// closing the worker ("Closing rpc while onUserConsoleLog was pending" -> exit 1).
const PROJECT_CWD = path.join(tmpHome, 'project');
fs.mkdirSync(PROJECT_CWD, { recursive: true });

const { applyNeedsReviewAutoResolve, resetJobFields } = require('../scheduler.cjs');
const {
  selectExhaustedNeedsReviewTargets, NEEDS_REVIEW_RESOLVE_CAP, needsReviewAutoResolveDisabled,
  isEligibleForNeedsReviewAutoResolve, selectAutoFixTargets, isRescanCandidate,
} = require('../scheduler/reviewLadder.cjs');

const { environmentLimitMessage } = require('../lib/scheduler/sandboxEnvironmentLimit.cjs');
const { pickForProject } = require('../lib/scheduler/schedulerBatch.cjs');

const MIN_MS = 60_000;
const THRESHOLD_MS = 30 * MIN_MS;

function exhaustedJob(overrides = {}) {
  return {
    slug: 'exhausted-row',
    cwd: PROJECT_CWD,
    status: 'needs_review',
    autoFixAttempted: true,
    autoFixOutcome: 'no-plan',
    autoFixRetries: 1, // spent, per isExhaustedAutoFix
    statusHistory: [{ to: 'needs_review', at: new Date(Date.now() - 45 * MIN_MS).toISOString() }],
    ...overrides,
  };
}

// --- selectExhaustedNeedsReviewTargets ---

test('a fresh exhausted needs_review row (under threshold) is not selected', () => {
  const job = exhaustedJob({
    statusHistory: [{ to: 'needs_review', at: new Date(Date.now() - 2 * MIN_MS).toISOString() }],
  });
  assert.equal(selectExhaustedNeedsReviewTargets([job], Date.now(), THRESHOLD_MS).length, 0);
});

test('a non-exhausted needs_review row (still eligible for a real auto-fix investigation) is left alone', () => {
  // autoFixRetries: 0 — isExhaustedAutoFix is false here (an unspent retry
  // remains); this pass must never steal a row selectAutoFixTargets still owns.
  const job = exhaustedJob({ autoFixRetries: 0 });
  assert.equal(selectExhaustedNeedsReviewTargets([job], Date.now(), THRESHOLD_MS).length, 0);
});

test('a non-needs_review status is never selected', () => {
  const job = exhaustedJob({ status: 'failed' });
  assert.equal(selectExhaustedNeedsReviewTargets([job], Date.now(), THRESHOLD_MS).length, 0);
});

test('an exhausted row past threshold, under the cap, is selected', () => {
  const job = exhaustedJob({ exhaustedResolveAttempts: 0 });
  const found = selectExhaustedNeedsReviewTargets([job], Date.now(), THRESHOLD_MS);
  assert.equal(found.length, 1);
  assert.equal(found[0].slug, 'exhausted-row');
  assert.equal(found[0].attempts, 0);
});

test('an exhausted row AT the cap is still selected — this is the pass that must terminally skip it', () => {
  const job = exhaustedJob({ exhaustedResolveAttempts: NEEDS_REVIEW_RESOLVE_CAP });
  const found = selectExhaustedNeedsReviewTargets([job], Date.now(), THRESHOLD_MS);
  assert.equal(found.length, 1);
});

test('a row already past the cap (defensive — should never occur once skipped) is excluded', () => {
  const job = exhaustedJob({ exhaustedResolveAttempts: NEEDS_REVIEW_RESOLVE_CAP + 1 });
  assert.equal(selectExhaustedNeedsReviewTargets([job], Date.now(), THRESHOLD_MS).length, 0);
});

test('needsReviewAutoResolveDisabled reflects SM_NEEDS_REVIEW_AUTORESOLVE_DISABLE', () => {
  const saved = process.env.SM_NEEDS_REVIEW_AUTORESOLVE_DISABLE;
  try {
    delete process.env.SM_NEEDS_REVIEW_AUTORESOLVE_DISABLE;
    assert.equal(needsReviewAutoResolveDisabled(), false);
    process.env.SM_NEEDS_REVIEW_AUTORESOLVE_DISABLE = '1';
    assert.equal(needsReviewAutoResolveDisabled(), true);
  } finally {
    if (saved === undefined) delete process.env.SM_NEEDS_REVIEW_AUTORESOLVE_DISABLE;
    else process.env.SM_NEEDS_REVIEW_AUTORESOLVE_DISABLE = saved;
  }
});

// --- applyNeedsReviewAutoResolve: the three policy branches ---

test('branch 1: a looksDone annotation resolves the row to completed', () => {
  const job = exhaustedJob({
    exhaustedResolveAttempts: 1,
    looksDone: { commits: ['abc1234'], paths: ['src/main/scheduler.cjs'], detectedAt: new Date().toISOString() },
  });
  const outcome = applyNeedsReviewAutoResolve(job);
  assert.equal(outcome, 'completed');
  assert.equal(job.status, 'completed');
});

test('a sentinel_fail row carrying a stale looksDone is never completed — takes the requeue path (PRD 4500)', () => {
  const job = exhaustedJob({
    verifierVerdict: 'sentinel_fail',
    exhaustedResolveAttempts: 0,
    looksDone: { commits: ['eac6e7e'], paths: ['docs/submit.md'], detectedAt: new Date().toISOString(), rule: 'landedCommit' },
  });
  const outcome = applyNeedsReviewAutoResolve(job);
  assert.notEqual(outcome, 'completed');
  assert.notEqual(job.status, 'completed');
  assert.equal(outcome, 'requeued');
  assert.equal(job.status, 'pending');
});

test('a non-FAIL verdict (no_verdict_sentinel) carrying looksDone still completes', () => {
  const job = exhaustedJob({
    verifierVerdict: 'no_verdict_sentinel',
    exhaustedResolveAttempts: 0,
    looksDone: { commits: ['abc1234'], paths: ['src/x.cjs'], detectedAt: new Date().toISOString(), rule: 'landedCommit' },
  });
  assert.equal(applyNeedsReviewAutoResolve(job), 'completed');
});

test('branch 2: no looksDone, under the cap, requeues to pending and increments the attempt counter', () => {
  const job = exhaustedJob({ exhaustedResolveAttempts: 0 });
  const outcome = applyNeedsReviewAutoResolve(job);
  assert.equal(outcome, 'requeued');
  assert.equal(job.status, 'pending');
  assert.equal(job.exhaustedResolveAttempts, 1);
});

test('branch 2 again: a second requeue at attempts=1 also succeeds (cap is 2)', () => {
  const job = exhaustedJob({ exhaustedResolveAttempts: 1 });
  const outcome = applyNeedsReviewAutoResolve(job);
  assert.equal(outcome, 'requeued');
  assert.equal(job.status, 'pending');
  assert.equal(job.exhaustedResolveAttempts, 2);
});

test('branch 3: once the cap is spent, the row is auto-skipped with the reason recorded in job.error', () => {
  const job = exhaustedJob({ exhaustedResolveAttempts: NEEDS_REVIEW_RESOLVE_CAP });
  const outcome = applyNeedsReviewAutoResolve(job);
  assert.equal(outcome, 'skipped');
  assert.equal(job.status, 'skipped');
  assert.ok(typeof job.error === 'string' && job.error.length > 0, 'job.error must name the exhausted auto-fix path');
  assert.match(job.error, /exhausted auto-fix/i);
  assert.equal(job.needsReviewAutoResolvedSkip, true);
});

test('applyNeedsReviewAutoResolve race-guards against a row that moved off needs_review', () => {
  const job = exhaustedJob({ status: 'completed', exhaustedResolveAttempts: 0 });
  assert.equal(applyNeedsReviewAutoResolve(job), null);
  assert.equal(job.status, 'completed'); // untouched
});

test('reset after a looksDone park must not let rung 6 complete the next run', () => {
  // Run 1 parked needs_review and the reverify pass stamped looksDone on it.
  const job = exhaustedJob({
    exhaustedResolveAttempts: 1,
    looksDone: { commits: ['abc1234'], paths: ['src/main/scheduler.cjs'], detectedAt: new Date().toISOString() },
  });
  // The planner edits the PRD and resets the row (IPC/MCP reset) — this must
  // drop run 1's looksDone/evidenceScannedAt (fix-looksdone), not just the
  // generic run fields.
  resetJobFields(job, 'reset after needs_review park');
  assert.equal(job.looksDone, undefined);
  // Run 2 parks needs_review again, in the same eligible shape the other
  // tests in this file use — but genuinely with no looksDone evidence of
  // its own yet (computeLooksDone hasn't re-scanned this new run).
  job.status = 'needs_review';
  const outcome = applyNeedsReviewAutoResolve(job);
  assert.notEqual(outcome, 'completed');
  assert.notEqual(job.status, 'completed');
  assert.equal(outcome, 'requeued');
});

// --- a row stamped environmentLimit (the job sandbox refused the run) ---

const LIMIT = { kind: 'network-allowlist', evidence: 'deny network-outbound example.com:443' };

// An ordinary job: auto-fix refuses it because of the stamp, so none of the
// other doors into this ladder ever opens for it.
function stampedJob(overrides = {}) {
  return exhaustedJob({
    slug: 'stamped-row',
    autoFixAttempted: undefined,
    autoFixOutcome: undefined,
    autoFixRetries: undefined,
    verifierVerdict: 'sentinel_fail',
    environmentLimit: { ...LIMIT },
    ...overrides,
  });
}

const notTakenRequeue = (verdict, attempt) => `needs_review auto-resolve: parked on '${verdict}', auto-fix does not take this job — requeued for one more run (attempt ${attempt}/2)`;
const notTakenSkip = (verdict) => `needs_review auto-resolve: parked on '${verdict}', auto-fix does not take this job, no completion evidence after 2 requeue attempt(s) — auto-skipped to unblock downstream dependsOn rows`;

function assertSandboxSkip(job, attempts) {
  assert.equal(job.status, 'skipped');
  assert.equal(job.needsReviewAutoResolvedSkip, true);
  assert.equal(job.exhaustedResolveAttempts, attempts);
  assert.equal(
    job.error,
    `${environmentLimitMessage(LIMIT.kind, LIMIT.evidence)} — auto-skipped to unblock downstream dependsOn rows`,
  );
  const { reason } = job.statusHistory[job.statusHistory.length - 1];
  assert.match(reason, /sandbox/);
  assert.match(reason, /network-allowlist/);
  assert.doesNotMatch(reason, /requeue|exhausted/);
}

test.each([undefined, 'sentinel_fail', 'silent_no_op', 'pass_no_commit', 'no_verdict_sentinel', 'transcript_errors'])(
  'a stamped ordinary row with verdict %s is picked and skipped on the first pass',
  (verifierVerdict) => {
    const job = stampedJob({ verifierVerdict });
    assert.equal(selectExhaustedNeedsReviewTargets([job], Date.now(), THRESHOLD_MS).length, 1);
    assert.equal(applyNeedsReviewAutoResolve(job), 'skipped');
    assertSandboxSkip(job, undefined);
  },
);

test('a stamped fix plan, and a stamped row with spent auto-fix and one requeue, are skipped too', () => {
  const fixPlan = stampedJob({ slug: '3641-fix-x', isFixPlan: true });
  assert.equal(applyNeedsReviewAutoResolve(fixPlan), 'skipped');
  assertSandboxSkip(fixPlan, undefined);
  const spent = exhaustedJob({ environmentLimit: { ...LIMIT }, exhaustedResolveAttempts: 1 });
  assert.equal(applyNeedsReviewAutoResolve(spent), 'skipped');
  assertSandboxSkip(spent, 1);
});

test('a stamped row whose work landed completes; a stamped FAIL with looksDone is skipped', () => {
  const looksDone = { commits: ['abc1234'], paths: ['src/x.cjs'], detectedAt: new Date().toISOString(), rule: 'landedCommit' };
  const landed = stampedJob({ verifierVerdict: 'no_verdict_sentinel', looksDone });
  assert.equal(applyNeedsReviewAutoResolve(landed), 'completed');
  const failed = stampedJob({ looksDone });
  assert.equal(applyNeedsReviewAutoResolve(failed), 'skipped');
  assertSandboxSkip(failed, undefined);
});

test.each(['worktree_integration_failed', 'uncommitted_changes', 'run_commit_not_landed'])(
  'a stamped row parked on %s is requeued twice, without its stamp, then skipped, and never claims a spent auto-fix',
  (verifierVerdict) => {
    const job = stampedJob({ verifierVerdict });
    assert.equal(selectExhaustedNeedsReviewTargets([job], Date.now(), THRESHOLD_MS).length, 1);
    for (const attempt of [1, 2]) {
      job.status = 'needs_review';
      job.environmentLimit = { ...LIMIT };
      assert.equal(applyNeedsReviewAutoResolve(job), 'requeued');
      assert.equal(job.status, 'pending');
      assert.equal(job.exhaustedResolveAttempts, attempt);
      assert.equal(job.environmentLimit, undefined);
      assert.equal(
        job.statusHistory[job.statusHistory.length - 1].reason,
        notTakenRequeue(verifierVerdict, attempt),
      );
    }
    job.status = 'needs_review';
    job.environmentLimit = { ...LIMIT };
    assert.equal(applyNeedsReviewAutoResolve(job), 'skipped');
    assert.equal(job.error, notTakenSkip(verifierVerdict));
  },
);

// --- rows auto-fix never takes: no text may claim an exhausted auto-fix ---

const lastReason = (job) => job.statusHistory[job.statusHistory.length - 1].reason;

test.each(['sentinel_fail', undefined])('a fix plan parked on %s says auto-fix does not take it', (verifierVerdict) => {
  const job = stampedJob({ slug: '3641-fix-x', isFixPlan: true, environmentLimit: undefined, verifierVerdict });
  assert.equal(applyNeedsReviewAutoResolve(job), 'requeued');
  assert.equal(lastReason(job), notTakenRequeue(verifierVerdict ?? 'unknown', 1));
  job.status = 'needs_review';
  job.exhaustedResolveAttempts = NEEDS_REVIEW_RESOLVE_CAP;
  assert.equal(applyNeedsReviewAutoResolve(job), 'skipped');
  assert.equal(job.error, notTakenSkip(verifierVerdict ?? 'unknown'));
});

test('a mission keeps its own requeue text, and its skip says auto-fix does not take it', () => {
  const job = stampedJob({ mission: { rounds: 3 }, environmentLimit: undefined });
  assert.equal(applyNeedsReviewAutoResolve(job), 'requeued');
  assert.equal(
    lastReason(job),
    "needs_review auto-resolve: mission loop parked on 'sentinel_fail', no fix PRD — requeued for one more run (attempt 1/2)",
  );
  job.status = 'needs_review';
  job.exhaustedResolveAttempts = NEEDS_REVIEW_RESOLVE_CAP;
  assert.equal(applyNeedsReviewAutoResolve(job), 'skipped');
  assert.equal(job.error, notTakenSkip('sentinel_fail'));
});

test.each(['budget_exceeded', 'mission_no_result'])('a mission parked on %s is left alone by the ladder, auto-fix and the heal pass', (verifierVerdict) => {
  // Every other door is open too: the verdict alone decides.
  const rows = [{}, { environmentLimit: { ...LIMIT } }, { isFixPlan: true }, { autoFixAttempted: true, autoFixOutcome: 'no-plan', autoFixRetries: 1 }]
    .map((extra) => stampedJob({ mission: { rounds: 3 }, environmentLimit: undefined, runId: 'r', verifierVerdict, ...extra }));
  for (const job of rows) {
    assert.equal(isEligibleForNeedsReviewAutoResolve(job, [job]), false);
    assert.equal(selectExhaustedNeedsReviewTargets([job], Date.now(), THRESHOLD_MS).length, 0);
    assert.equal(applyNeedsReviewAutoResolve(job), null);
    assert.equal(job.status, 'needs_review');
    assert.deepEqual(selectAutoFixTargets([job], { fixSlugExists: () => false }), []);
    assert.equal(isRescanCandidate(job), false);
  }
});

test.each(['sentinel_fail', undefined])('a mission parked on %s stays eligible', (verifierVerdict) => {
  const job = stampedJob({ mission: { rounds: 3 }, environmentLimit: undefined, verifierVerdict });
  assert.equal(isEligibleForNeedsReviewAutoResolve(job, [job]), true);
});

test('an ordinary budget_exceeded row with a spent auto-fix stays eligible', () => {
  assert.equal(isEligibleForNeedsReviewAutoResolve(exhaustedJob({ verifierVerdict: 'budget_exceeded' })), true);
});

test('a row whose auto-fix really ran keeps the exhausted texts word for word', () => {
  const job = exhaustedJob({ verifierVerdict: 'sentinel_fail' });
  assert.equal(applyNeedsReviewAutoResolve(job), 'requeued');
  assert.equal(
    lastReason(job),
    'needs_review auto-resolve: exhausted auto-fix, no completion evidence — requeued for one more run (attempt 1/2)',
  );
  job.status = 'needs_review';
  job.exhaustedResolveAttempts = NEEDS_REVIEW_RESOLVE_CAP;
  assert.equal(applyNeedsReviewAutoResolve(job), 'skipped');
  assert.equal(
    job.error,
    'needs_review auto-resolve: exhausted auto-fix path (autoFixOutcome=no-plan, autoFixRetries=1) with no completion evidence '
      + 'after 2 requeue attempt(s) — auto-skipped to unblock downstream dependsOn rows',
  );
});

test('a stamped ordinary budget_exceeded row is not picked', () => {
  const job = stampedJob({ verifierVerdict: 'budget_exceeded' });
  assert.equal(selectExhaustedNeedsReviewTargets([job], Date.now(), THRESHOLD_MS).length, 0);
  assert.equal(applyNeedsReviewAutoResolve(job), null);
  assert.equal(job.status, 'needs_review');
});

test('a reset drops the stamp, so a later park without a new one is requeued, not skipped', () => {
  const job = stampedJob({ isFixPlan: true });
  assert.equal(resetJobFields(job, 'reset after a sandbox refusal'), true);
  assert.equal(job.environmentLimit, undefined);
  job.status = 'needs_review';
  job.verifierVerdict = 'sentinel_fail';
  assert.equal(applyNeedsReviewAutoResolve(job), 'requeued');
});

test('a reset releases a sandbox-widen park', () => {
  const job = stampedJob({ isFixPlan: true, environmentLimit: { kind: 'sandbox-widen' } });
  assert.equal(applyNeedsReviewAutoResolve(job), null);
  assert.equal(resetJobFields(job, 'architect reset'), true);
  assert.equal(job.status, 'pending');
  assert.equal(job.environmentLimit, undefined);
});

// --- chain drain: the actual point of this PRD ---

test('a 3-row dependsOn chain drains: the exhausted middle row auto-skips and the third row becomes eligible', () => {
  const now = Date.now();
  const rowA = {
    slug: 'a-first', cwd: PROJECT_CWD, status: 'completed',
  };
  const rowB = exhaustedJob({
    slug: 'b-middle',
    cwd: PROJECT_CWD,
    exhaustedResolveAttempts: NEEDS_REVIEW_RESOLVE_CAP,
    dependsOn: ['a-first'],
  });
  const rowC = {
    slug: 'c-last', cwd: PROJECT_CWD, status: 'pending', dependsOn: ['b-middle'],
  };
  const jobs = [rowA, rowB, rowC];

  // Before resolution: C is blocked behind B's live needs_review row.
  const before = pickForProject(jobs, new Set(), 5);
  assert.equal(before.batch.length, 0, 'C must not be eligible while B still sits in needs_review');

  const targets = selectExhaustedNeedsReviewTargets(jobs, now, THRESHOLD_MS);
  assert.equal(targets.length, 1);
  assert.equal(targets[0].slug, 'b-middle');
  const outcome = applyNeedsReviewAutoResolve(rowB);
  assert.equal(outcome, 'skipped');
  assert.equal(rowB.status, 'skipped');

  const after = pickForProject(jobs, new Set(), 5);
  assert.ok(after.batch.some((j) => j.slug === 'c-last'), 'C must become eligible once B is auto-skipped');
});

test('a generic (non-auto-resolved) skipped dep still blocks forever — the carve-out is narrow', () => {
  const rowB = { slug: 'b-middle', cwd: PROJECT_CWD, status: 'skipped' }; // no needsReviewAutoResolvedSkip marker
  const rowC = { slug: 'c-last', cwd: PROJECT_CWD, status: 'pending', dependsOn: ['b-middle'] };
  const { batch } = pickForProject([rowB, rowC], new Set(), 5);
  assert.equal(batch.length, 0, 'a PRD-source-vanished skip must remain a permanent block, unaffected by this carve-out');
});
