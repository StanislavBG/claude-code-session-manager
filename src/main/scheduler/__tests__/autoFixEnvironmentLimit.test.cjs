'use strict';
import { test, expect } from 'vitest';
const {
  selectAutoFixTargets, isEligibleForNeedsReviewAutoResolve, selectExhaustedNeedsReviewTargets,
  isRunCutShortBySandbox, NEEDS_REVIEW_RESOLVE_MS,
} = require('../reviewLadder.cjs');

const base = { slug: '1313-x', status: 'needs_review', runId: 'r1', verifierVerdict: 'transcript_errors', cwd: '/x' };
const opts = { fixSlugExists: () => false };

test('selectAutoFixTargets skips a row stamped environmentLimit', () => {
  const stamped = { ...base, environmentLimit: { kind: 'unix-socket', evidence: 'e' } };
  expect(selectAutoFixTargets([base], opts).map((j) => j.slug)).toEqual(['1313-x']);
  expect(selectAutoFixTargets([stamped], opts)).toEqual([]);
});

const limit = { kind: 'unix-socket', evidence: 'e' };
const parkedAgo = (ms) => [{ to: 'needs_review', at: new Date(Date.now() - ms).toISOString() }];

test.each([false, true])('the review ladder takes a stamped row auto-fix refuses (isFixPlan: %s)', (isFixPlan) => {
  const old = { ...base, isFixPlan, environmentLimit: limit, statusHistory: parkedAgo(NEEDS_REVIEW_RESOLVE_MS + 60_000) };
  const fresh = { ...old, statusHistory: parkedAgo(60_000) };
  expect(isEligibleForNeedsReviewAutoResolve(old)).toBe(true);
  expect(selectExhaustedNeedsReviewTargets([old], Date.now(), NEEDS_REVIEW_RESOLVE_MS)).toHaveLength(1);
  expect(selectExhaustedNeedsReviewTargets([fresh], Date.now(), NEEDS_REVIEW_RESOLVE_MS)).toEqual([]);
});

test('an ordinary row without the stamp still belongs to auto-fix, and a stamp opens no door outside needs_review', () => {
  expect(isEligibleForNeedsReviewAutoResolve(base)).toBe(false);
  expect(isEligibleForNeedsReviewAutoResolve({ ...base, status: 'failed', environmentLimit: limit })).toBe(false);
});

test('the stamp lets in no sandbox-widen, budget_exceeded or foreign-WIP park', () => {
  expect(isEligibleForNeedsReviewAutoResolve({ ...base, environmentLimit: { kind: 'sandbox-widen' } })).toBe(false);
  for (const verifierVerdict of ['budget_exceeded', 'blocked_by_foreign_wip_streak']) {
    const row = { ...base, verifierVerdict, environmentLimit: limit };
    expect(isEligibleForNeedsReviewAutoResolve(row)).toBe(false);
    // The rule they have without the stamp: a fix plan is still taken.
    expect(isEligibleForNeedsReviewAutoResolve({ ...row, isFixPlan: true })).toBe(true);
  }
});

test('isRunCutShortBySandbox needs both the stamp and a could-not-finish verdict', () => {
  for (const v of [undefined, null, 'sentinel_fail', 'silent_no_op', 'pass_no_commit', 'no_verdict_sentinel', 'transcript_errors']) {
    expect(isRunCutShortBySandbox({ ...base, verifierVerdict: v, environmentLimit: limit })).toBe(true);
    expect(isRunCutShortBySandbox({ ...base, verifierVerdict: v })).toBe(false);
  }
  for (const v of ['uncommitted_changes', 'worktree_integration_failed', 'run_commit_not_landed', 'a_later_verdict']) {
    expect(isRunCutShortBySandbox({ ...base, verifierVerdict: v, environmentLimit: limit })).toBe(false);
  }
});
