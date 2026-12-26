/**
 * scheduler-failed-autoreset.test.cjs
 *
 * Covers selectFailedAutoResetTargets (the bounded failed -> pending
 * auto-reset selector, PRD 1151) and failedAutoResetDisabled (its kill
 * switch) in isolation. selectFailedAutoResetTargets is pure — no IO, no
 * `require` inside the function — so unlike findStuckFailedJobs' own test
 * file, there is no run-log fixture to set up here.
 *
 * HOME is overridden to a tmp dir BEFORE requiring scheduler.cjs — see
 * scheduler-reap-dead-running-jobs.test.cjs's comment for why.
 *
 * Run: timeout 120 npx vitest run src/main/__tests__/scheduler-failed-autoreset.test.cjs
 */

'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'failed-autoreset-test-'));
process.env.HOME = tmpHome;

const { selectFailedAutoResetTargets, FAILED_AUTORESET_CAP, failedAutoResetDisabled, isFailedForGood } = require('../scheduler/reviewLadder.cjs');

const MIN_MS = 60_000;
const THRESHOLD_MS = 10 * MIN_MS;

test('a fresh failed row (under threshold) is not selected', () => {
  const now = Date.now();
  const job = {
    slug: 'fresh-failure',
    status: 'failed',
    statusHistory: [{ to: 'failed', at: new Date(now - 2 * MIN_MS).toISOString() }],
  };
  assert.equal(selectFailedAutoResetTargets([job], now, THRESHOLD_MS).length, 0);
});

test('a row past threshold is selected, with its current attempt count', () => {
  const now = Date.now();
  const job = {
    slug: 'ripe-for-reset',
    cwd: '/home/user/project',
    status: 'failed',
    failedAutoResetAttempts: 1,
    statusHistory: [{ to: 'failed', at: new Date(now - 15 * MIN_MS).toISOString() }],
  };
  const found = selectFailedAutoResetTargets([job], now, THRESHOLD_MS);
  assert.equal(found.length, 1);
  assert.equal(found[0].slug, 'ripe-for-reset');
  assert.equal(found[0].cwd, '/home/user/project');
  assert.equal(found[0].attempts, 1);
  assert.ok(found[0].ageMs >= 15 * MIN_MS - 1000);
});

test('a row at the cap (failedAutoResetAttempts: 3) is not selected', () => {
  const now = Date.now();
  const job = {
    slug: 'cap-exhausted',
    status: 'failed',
    failedAutoResetAttempts: FAILED_AUTORESET_CAP,
    statusHistory: [{ to: 'failed', at: new Date(now - 15 * MIN_MS).toISOString() }],
  };
  assert.equal(selectFailedAutoResetTargets([job], now, THRESHOLD_MS).length, 0);
});

test('a non-failed status is never selected', () => {
  const now = Date.now();
  const job = {
    slug: 'needs-review-row',
    status: 'needs_review',
    statusHistory: [{ to: 'failed', at: new Date(now - 15 * MIN_MS).toISOString() }],
  };
  assert.equal(selectFailedAutoResetTargets([job], now, THRESHOLD_MS).length, 0);
});

test('the newest failed entry gates the threshold, not the first one', () => {
  const now = Date.now();
  const job = {
    slug: 'refailed-recently',
    status: 'failed',
    failedAutoResetAttempts: 1,
    statusHistory: [
      { to: 'failed', at: new Date(now - 2 * 24 * 60 * MIN_MS).toISOString() },
      { to: 'pending', at: new Date(now - 23 * 60 * MIN_MS).toISOString() },
      { to: 'failed', at: new Date(now - 2 * MIN_MS).toISOString() },
    ],
  };
  assert.equal(selectFailedAutoResetTargets([job], now, THRESHOLD_MS).length, 0, 'the old failed entry must not be used to gate this row');
});

test('a row whose newest failed entry came from spawnJob:fail-dirty is never selected — that source is a deliberate do-not-auto-requeue decision', () => {
  const now = Date.now();
  const job = {
    slug: 'dirty-worktree',
    status: 'failed',
    statusHistory: [
      { to: 'failed', at: new Date(now - 15 * MIN_MS).toISOString(), source: 'spawnJob:fail-dirty' },
    ],
  };
  assert.equal(selectFailedAutoResetTargets([job], now, THRESHOLD_MS).length, 0);
});

test('failedAutoResetDisabled reflects SM_FAILED_AUTORESET_DISABLE', () => {
  const saved = process.env.SM_FAILED_AUTORESET_DISABLE;
  try {
    delete process.env.SM_FAILED_AUTORESET_DISABLE;
    assert.equal(failedAutoResetDisabled(), false);
    process.env.SM_FAILED_AUTORESET_DISABLE = '1';
    assert.equal(failedAutoResetDisabled(), true);
  } finally {
    if (saved === undefined) delete process.env.SM_FAILED_AUTORESET_DISABLE;
    else process.env.SM_FAILED_AUTORESET_DISABLE = saved;
  }
});

test('isFailedForGood is true only for a failed row that automatic reset will never take', () => {
  const saved = process.env.SM_FAILED_AUTORESET_DISABLE;
  const at = new Date(Date.now() - 15 * MIN_MS).toISOString();
  const failed = { slug: 'f', status: 'failed', statusHistory: [{ to: 'failed', at }] };
  const spent = { ...failed, failedAutoResetAttempts: FAILED_AUTORESET_CAP };
  const dirty = { ...failed, statusHistory: [{ to: 'failed', at }, { to: 'failed', at, source: 'spawnJob:fail-dirty' }] };
  const oldDirty = { ...failed, statusHistory: [...dirty.statusHistory, { to: 'pending', at }, { to: 'failed', at }] };
  try {
    delete process.env.SM_FAILED_AUTORESET_DISABLE;
    for (const row of [spent, dirty]) {
      assert.equal(isFailedForGood(row), true);
      assert.equal(selectFailedAutoResetTargets([row], Date.now(), THRESHOLD_MS).length, 0);
      assert.equal(isFailedForGood({ ...row, cancelledAt: at }), false);
      for (const status of ['needs_review', 'pending', 'running', 'skipped', 'completed']) {
        assert.equal(isFailedForGood({ ...row, status }), false);
      }
    }
    for (const row of [failed, oldDirty]) {
      assert.equal(isFailedForGood(row), false);
      assert.equal(selectFailedAutoResetTargets([row], Date.now(), THRESHOLD_MS).length, 1);
    }
    for (const row of [null, undefined, {}]) assert.equal(isFailedForGood(row), false);
    process.env.SM_FAILED_AUTORESET_DISABLE = '1';
    assert.equal(isFailedForGood(failed), true);
    assert.equal(isFailedForGood({ ...failed, cancelledAt: at }), false);
    assert.equal(isFailedForGood({ ...failed, status: 'needs_review' }), false);
  } finally {
    if (saved === undefined) delete process.env.SM_FAILED_AUTORESET_DISABLE;
    else process.env.SM_FAILED_AUTORESET_DISABLE = saved;
  }
});
