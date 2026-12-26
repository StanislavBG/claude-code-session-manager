/**
 * reviewNotice.test.cjs — unit tests for src/main/lib/scheduler/reviewNotice.cjs, the
 * pure helpers behind the quiet, grouped needs_review notice: a park records
 * a notice and sends nothing; one grouped message goes out only once the
 * self-heal ladder gives up (an auto-resolve skip) or the hold time passes.
 *
 * Run: timeout 120 npx vitest run src/main/__tests__/reviewNotice.test.cjs
 */

'use strict';

import { test, expect, vi, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const {
  DEFAULT_HOLD_MINUTES,
  STANDSTILL_HOLD_MINUTES,
  buildReviewNotice,
  selectDueReviewNotices,
  formatReviewNotice,
  holdMsFromEnv,
} = require('../lib/scheduler/reviewNotice.cjs');

// --- buildReviewNotice ---

test('buildReviewNotice uses the filed report\'s own summary and path', () => {
  const job = { slug: '1-foo', verifierVerdict: 'uncommitted_changes' };
  const report = { filed: true, summary: 'root cause: uncommitted changes', path: '/runs/1/root-cause-1-foo.md' };
  const notice = buildReviewNotice({ job, report, epicId: 'epic-1', now: '2026-10-01T00:00:00.000Z' });
  expect(notice.summary).toBe('root cause: uncommitted changes');
  expect(notice.reportPath).toBe('/runs/1/root-cause-1-foo.md');
  expect(notice.cause).toBe('uncommitted_changes');
  expect(notice.epicId).toBe('epic-1');
  expect(notice.firstParkedAt).toBe('2026-10-01T00:00:00.000Z');
  expect(notice.sentAt).toBeNull();
});

test('buildReviewNotice falls back to a deterministic summary and null path when report is null', () => {
  const job = { slug: '2-bar', verifierVerdict: 'transcript_errors' };
  const notice = buildReviewNotice({ job, report: null, epicId: null, now: '2026-10-01T00:00:00.000Z' });
  expect(notice.summary).toBe('2-bar stopped (transcript_errors)');
  expect(notice.reportPath).toBeNull();
});

test('buildReviewNotice falls back the same way when the report explicitly skipped filing', () => {
  const job = { slug: '3-baz', verifierVerdict: 'no_verdict_sentinel' };
  const report = { filed: false, reason: 'no-verdict' };
  const notice = buildReviewNotice({ job, report, epicId: null, now: '2026-10-01T00:00:00.000Z' });
  expect(notice.summary).toBe('3-baz stopped (no_verdict_sentinel)');
  expect(notice.reportPath).toBeNull();
});

test('buildReviewNotice appends integrationFailureKind onto the cause when set', () => {
  const job = { slug: '4-qux', verifierVerdict: 'worktree_integration_failed', integrationFailureKind: 'stray_checkout' };
  const notice = buildReviewNotice({ job, report: null, epicId: null, now: '2026-10-01T00:00:00.000Z' });
  expect(notice.cause).toBe('worktree_integration_failed:stray_checkout');
});

test('buildReviewNotice defaults an unknown verdict to "unknown"', () => {
  const job = { slug: '5-nothing' };
  const notice = buildReviewNotice({ job, report: null, epicId: null, now: '2026-10-01T00:00:00.000Z' });
  expect(notice.cause).toBe('unknown');
});

test('buildReviewNotice keeps the prior firstParkedAt when the prior notice is still unsent', () => {
  const job = { slug: '6-again', verifierVerdict: 'uncommitted_changes' };
  const prior = { summary: 'old', reportPath: null, cause: 'uncommitted_changes', epicId: 'epic-1', firstParkedAt: '2026-09-01T00:00:00.000Z', sentAt: null };
  const notice = buildReviewNotice({ job, report: null, epicId: 'epic-1', now: '2026-10-01T00:00:00.000Z', prior });
  expect(notice.firstParkedAt).toBe('2026-09-01T00:00:00.000Z');
});

test('buildReviewNotice starts a fresh clock when the prior notice was already sent', () => {
  const job = { slug: '7-fresh', verifierVerdict: 'uncommitted_changes' };
  const prior = { summary: 'old', reportPath: null, cause: 'uncommitted_changes', epicId: 'epic-1', firstParkedAt: '2026-09-01T00:00:00.000Z', sentAt: '2026-09-02T00:00:00.000Z' };
  const notice = buildReviewNotice({ job, report: null, epicId: 'epic-1', now: '2026-10-01T00:00:00.000Z', prior });
  expect(notice.firstParkedAt).toBe('2026-10-01T00:00:00.000Z');
});

// --- selectDueReviewNotices ---

const HOLD_MS = 240 * 60000;
const NOW = Date.parse('2026-10-01T12:00:00.000Z');

function parkedJob(overrides = {}) {
  return {
    slug: 'job-a',
    cwd: '/proj',
    status: 'needs_review',
    reviewNotice: {
      summary: 'stopped', reportPath: null, cause: 'uncommitted_changes', epicId: 'epic-1',
      firstParkedAt: new Date(NOW - HOLD_MS - 60000).toISOString(), sentAt: null,
    },
    ...overrides,
  };
}

test('a needs_review row past the hold time is due', () => {
  const groups = selectDueReviewNotices([parkedJob()], { now: NOW, holdMs: HOLD_MS });
  expect(groups).toHaveLength(1);
  expect(groups[0].jobs.map((j) => j.slug)).toEqual(['job-a']);
});

test('a needs_review row under the hold time is not due', () => {
  const job = parkedJob({ reviewNotice: { ...parkedJob().reviewNotice, firstParkedAt: new Date(NOW - 1000).toISOString() } });
  expect(selectDueReviewNotices([job], { now: NOW, holdMs: HOLD_MS })).toHaveLength(0);
});

test('a skipped row with needsReviewAutoResolvedSkip is due regardless of firstParkedAt age', () => {
  const job = parkedJob({
    status: 'skipped',
    needsReviewAutoResolvedSkip: true,
    reviewNotice: { ...parkedJob().reviewNotice, firstParkedAt: new Date(NOW - 1000).toISOString() },
  });
  const groups = selectDueReviewNotices([job], { now: NOW, holdMs: HOLD_MS });
  expect(groups).toHaveLength(1);
});

test('a generic skipped row (no needsReviewAutoResolvedSkip) is never due', () => {
  const job = parkedJob({ status: 'skipped' });
  expect(selectDueReviewNotices([job], { now: NOW, holdMs: HOLD_MS })).toHaveLength(0);
});

test('a parked report-handler job is never due: the orphan sweep sends its report', () => {
  const parked = parkedJob({ slug: 'report-settled-1', agentType: 'report-handler' });
  const skipped = { ...parked, status: 'skipped', needsReviewAutoResolvedSkip: true };
  expect(selectDueReviewNotices([parked, skipped], { now: NOW, holdMs: HOLD_MS })).toEqual([]);
  const groups = selectDueReviewNotices([parked, parkedJob()], { now: NOW, holdMs: HOLD_MS });
  expect(groups.map((g) => g.jobs.map((j) => j.slug))).toEqual([['job-a']]);
});

test('completed, pending and running rows are ignored even with a reviewNotice', () => {
  const jobs = ['completed', 'pending', 'running'].map((status) => parkedJob({ slug: `job-${status}`, status }));
  expect(selectDueReviewNotices(jobs, { now: NOW, holdMs: HOLD_MS })).toHaveLength(0);
});

test('a row with no reviewNotice at all is ignored', () => {
  const job = { slug: 'job-none', cwd: '/proj', status: 'needs_review' };
  expect(selectDueReviewNotices([job], { now: NOW, holdMs: HOLD_MS })).toHaveLength(0);
});

test('an already-sent notice is never selected again', () => {
  const job = parkedJob({ reviewNotice: { ...parkedJob().reviewNotice, sentAt: new Date(NOW - 1000).toISOString() } });
  expect(selectDueReviewNotices([job], { now: NOW, holdMs: HOLD_MS })).toHaveLength(0);
});

test('two due rows sharing (cwd, epicId, cause) land in one group', () => {
  const a = parkedJob({ slug: 'job-a' });
  const b = parkedJob({ slug: 'job-b' });
  const groups = selectDueReviewNotices([a, b], { now: NOW, holdMs: HOLD_MS });
  expect(groups).toHaveLength(1);
  expect(groups[0].jobs.map((j) => j.slug).sort()).toEqual(['job-a', 'job-b']);
});

test('a not-yet-due row at least 30 minutes old is swept into the group once a sibling with the same key is due', () => {
  const due = parkedJob({ slug: 'job-due', status: 'skipped', needsReviewAutoResolvedSkip: true });
  const notYetDue = parkedJob({
    slug: 'job-not-yet',
    reviewNotice: { ...parkedJob().reviewNotice, firstParkedAt: new Date(NOW - 40 * 60000).toISOString() },
  });
  const groups = selectDueReviewNotices([due, notYetDue], { now: NOW, holdMs: HOLD_MS });
  expect(groups).toHaveLength(1);
  expect(groups[0].jobs.map((j) => j.slug).sort()).toEqual(['job-due', 'job-not-yet']);
});

test('a not-yet-due row under 30 minutes old is never swept in, even when a sibling with the same key is due', () => {
  const due = parkedJob({ slug: 'job-due', status: 'skipped', needsReviewAutoResolvedSkip: true });
  const tooYoung = parkedJob({
    slug: 'job-too-young',
    reviewNotice: { ...parkedJob().reviewNotice, firstParkedAt: new Date(NOW - 10 * 60000).toISOString() },
  });
  const groups = selectDueReviewNotices([due, tooYoung], { now: NOW, holdMs: HOLD_MS });
  expect(groups).toHaveLength(1);
  expect(groups[0].jobs.map((j) => j.slug)).toEqual(['job-due']);
});

test('a row due on its own (hold expired) is never held back by the sweep-in age gate', () => {
  // Same scenario as "a needs_review row past the hold time is due" above,
  // but worth pinning here too: isDue short-circuits before parkedAgeMs is
  // ever consulted for a row that is due on its own — the 30-minute gate
  // only ever holds back a row being swept into someone else's group.
  const groups = selectDueReviewNotices([parkedJob()], { now: NOW, holdMs: HOLD_MS });
  expect(groups).toHaveLength(1);
});

test('rows with a different cwd, epicId, or cause never merge into the same group', () => {
  const base = parkedJob();
  const diffCwd = parkedJob({ slug: 'job-cwd', cwd: '/other' });
  const diffEpic = parkedJob({ slug: 'job-epic', reviewNotice: { ...base.reviewNotice, epicId: 'epic-2' } });
  const diffCause = parkedJob({ slug: 'job-cause', reviewNotice: { ...base.reviewNotice, cause: 'transcript_errors' } });
  const groups = selectDueReviewNotices([base, diffCwd, diffEpic, diffCause], { now: NOW, holdMs: HOLD_MS });
  expect(groups).toHaveLength(4);
});

test('holdMs defaults to DEFAULT_HOLD_MINUTES when not passed', () => {
  const job = parkedJob({ reviewNotice: { ...parkedJob().reviewNotice, firstParkedAt: new Date(NOW - DEFAULT_HOLD_MINUTES * 60000 - 1000).toISOString() } });
  expect(selectDueReviewNotices([job], { now: NOW })).toHaveLength(1);
});

// --- the short hold: a stopped job that holds up its whole session ---

afterEach(() => { vi.unstubAllEnvs(); });

/** One session: `stop-a` parked `minutes` ago, one pending job behind it. */
function standstill(minutes, overrides = {}) {
  return [stoppedRow('1-stop-a', minutes, overrides), pendingRow('2-next', ['1-stop-a'])];
}
function stoppedRow(slug, minutes, overrides = {}) {
  return {
    slug, cwd: '/proj', epicId: 'epic-1', status: 'needs_review', verifierVerdict: 'budget_exceeded', runId: `run-${slug}`,
    reviewNotice: {
      summary: 'stopped', reportPath: null, cause: 'budget_exceeded', epicId: 'epic-1',
      firstParkedAt: new Date(NOW - minutes * 60000).toISOString(), sentAt: null,
    },
    ...overrides,
  };
}
function pendingRow(slug, dependsOn = []) {
  return { slug, cwd: '/proj', epicId: 'epic-1', status: 'pending', dependsOn };
}
const dueSlugs = (jobs, holdMs = HOLD_MS) => selectDueReviewNotices(jobs, { now: NOW, holdMs })
  .map((g) => g.jobs.map((j) => j.slug));

test('a budget_exceeded stop that holds up its whole session is due at 20 minutes, not at 19', () => {
  expect(STANDSTILL_HOLD_MINUTES).toBe(20);
  expect(dueSlugs(standstill(19))).toEqual([]);
  expect(dueSlugs(standstill(20))).toEqual([['1-stop-a']]);
});

test.each([
  ['a pending job that can still run', pendingRow('3-free')],
  ['a running job', { ...pendingRow('3-live'), status: 'running' }],
])('with %s in the session, the normal hold applies', (_label, extra) => {
  expect(dueSlugs([...standstill(20), extra])).toEqual([]);
  expect(dueSlugs([...standstill(239), extra])).toEqual([]);
  expect(dueSlugs([...standstill(240), extra])).toEqual([['1-stop-a']]);
});

test('a hold shorter than 20 minutes applies to every row', () => {
  const free = pendingRow('3-free');
  const hold = 5 * 60000;
  expect(dueSlugs(standstill(4), hold)).toEqual([]);
  expect(dueSlugs(standstill(5), hold)).toEqual([['1-stop-a']]);
  expect(dueSlugs([...standstill(4), free], hold)).toEqual([]);
  expect(dueSlugs([...standstill(5), free], hold)).toEqual([['1-stop-a']]);
});

test.each([
  ['silent_no_op', 'SM_NEEDS_REVIEW_AUTORESOLVE_DISABLE', { runId: undefined }],
  ['sentinel_fail', 'SM_AUTOFIX_DISABLE', {}],
])('a %s standstill the scheduler still retries keeps the normal hold, unless %s=1', (verifierVerdict, killSwitch, extra) => {
  vi.stubEnv('SM_NEEDS_REVIEW_AUTORESOLVE_DISABLE', '');
  vi.stubEnv('SM_AUTOFIX_DISABLE', '');
  const row = { verifierVerdict, ...extra };
  expect(dueSlugs(standstill(20, row))).toEqual([]);
  expect(dueSlugs(standstill(240, row))).toEqual([['1-stop-a']]);
  vi.stubEnv(killSwitch, '1');
  expect(dueSlugs(standstill(20, row))).toEqual([['1-stop-a']]);
});

test('a standstill row whose automatic requeues are spent gets the short hold', () => {
  const row = { verifierVerdict: 'silent_no_op', runId: undefined };
  expect(dueSlugs(standstill(20, { ...row, exhaustedResolveAttempts: 2 }))).toEqual([]);
  expect(dueSlugs(standstill(20, { ...row, exhaustedResolveAttempts: 3 }))).toEqual([['1-stop-a']]);
});

test('a same-named row in another project does not change which hold applies', () => {
  const other = { ...pendingRow('99-fix-stop-a'), cwd: '/other' };
  vi.stubEnv('SM_AUTOFIX_DISABLE', '');
  expect(dueSlugs([...standstill(20, { verifierVerdict: 'sentinel_fail' }), other])).toEqual([]);
});

test('a second short-hold row joins at once; any other row still needs 30 minutes to sweep in', () => {
  const both = [...standstill(20), stoppedRow('4-stop-b', 1), pendingRow('5-after-b', ['4-stop-b'])];
  expect(dueSlugs(both)).toEqual([['1-stop-a', '4-stop-b']]);

  // Nothing waits on 4-stop-b here, so it is not part of the standstill.
  const plain = (minutes) => [...standstill(20), stoppedRow('4-stop-b', minutes)];
  expect(dueSlugs(plain(29))).toEqual([['1-stop-a']]);
  expect(dueSlugs(plain(30))).toEqual([['1-stop-a', '4-stop-b']]);
});

test('a short-hold row does not skip the sweep-in wait when only a normal row is due', () => {
  const skipped = stoppedRow('9-gave-up', 1, { status: 'skipped', needsReviewAutoResolvedSkip: true });
  expect(dueSlugs([...standstill(10), skipped])).toEqual([['9-gave-up']]);
});

// --- formatReviewNotice ---

test('formatReviewNotice maps a known cause to plain language', () => {
  const group = { cwd: '/proj', epicId: 'epic-1', cause: 'worktree_integration_failed:stray_checkout', jobs: [{ slug: '1-a', reviewNotice: {} }] };
  const text = formatReviewNotice(group);
  expect(text).toContain('the main checkout was on a different branch, so the work could not be merged');
  expect(text).toContain('1 PRD(s) stopped for the same reason');
});

test('formatReviewNotice falls back to the raw cause when no human mapping exists', () => {
  const group = { cwd: '/proj', epicId: 'epic-1', cause: 'some_new_cause', jobs: [{ slug: '1-a', reviewNotice: {} }] };
  expect(formatReviewNotice(group)).toContain('reason: some_new_cause.');
});

test('formatReviewNotice unions ladder flags across every job in the group', () => {
  const group = {
    cwd: '/proj', epicId: 'epic-1', cause: 'uncommitted_changes',
    jobs: [
      { slug: '1-a', resumeRecoveryAttempted: true, reviewNotice: {} },
      { slug: '1-b', needsReviewAutoResolvedSkip: true, autoFixAttempted: true, reviewNotice: {} },
    ],
  };
  const text = formatReviewNotice(group);
  expect(text).toContain('resumed the session');
  expect(text).toContain('ran an auto-fix job');
  expect(text).toContain('gave up and skipped the job');
  expect(text).toContain('PRDs: 1-a, 1-b');
});

test('formatReviewNotice says "nothing yet" when no ladder flags are set on any row', () => {
  const group = { cwd: '/proj', epicId: 'epic-1', cause: 'uncommitted_changes', jobs: [{ slug: '1-a', reviewNotice: {} }] };
  expect(formatReviewNotice(group)).toContain('nothing yet');
});

test('formatReviewNotice omits the Reports line when no job carries a reportPath', () => {
  const group = { cwd: '/proj', epicId: 'epic-1', cause: 'uncommitted_changes', jobs: [{ slug: '1-a', reviewNotice: { reportPath: null } }] };
  expect(formatReviewNotice(group)).not.toContain('Reports:');
});

test('formatReviewNotice lists every non-null reportPath on the Reports line', () => {
  const group = {
    cwd: '/proj', epicId: 'epic-1', cause: 'uncommitted_changes',
    jobs: [
      { slug: '1-a', reviewNotice: { reportPath: '/runs/1/root-cause-1-a.md' } },
      { slug: '1-b', reviewNotice: { reportPath: null } },
    ],
  };
  expect(formatReviewNotice(group)).toContain('Reports: /runs/1/root-cause-1-a.md');
});

test('formatReviewNotice names a pending row the group blocks via dependsOn', () => {
  const group = {
    cwd: '/proj', epicId: 'epic-1', cause: 'uncommitted_changes',
    jobs: [{ slug: '1-a', cwd: '/proj', status: 'needs_review', reviewNotice: {} }],
  };
  const jobs = [...group.jobs, { slug: '2-b', status: 'pending', cwd: '/proj', dependsOn: ['1-a'] }];
  const text = formatReviewNotice(group, { jobs });
  expect(text).toContain('These PRDs block 1 other PRD(s) until they are fixed, reset or archived: 2-b.');
  expect(text).not.toContain('Nothing is waiting');
});

test('formatReviewNotice matches a dependsOn entry by bare name, same rule as findBlockingDep', () => {
  const group = {
    cwd: '/proj', epicId: 'epic-1', cause: 'uncommitted_changes',
    jobs: [{ slug: '12-foo', cwd: '/proj', status: 'needs_review', reviewNotice: {} }],
  };
  const jobs = [...group.jobs, { slug: '2-b', status: 'pending', cwd: '/proj', dependsOn: ['foo'] }];
  const text = formatReviewNotice(group, { jobs });
  expect(text).toContain('block 1 other PRD(s)');
  expect(text).toContain('2-b');
});

test('formatReviewNotice keeps the "nothing is waiting" wording when no pending row depends on a blocking row', () => {
  const group = {
    cwd: '/proj', epicId: 'epic-1', cause: 'uncommitted_changes',
    jobs: [{ slug: '1-a', cwd: '/proj', status: 'needs_review', reviewNotice: {} }],
  };
  const jobs = [...group.jobs, { slug: '2-b', status: 'pending', cwd: '/proj', dependsOn: ['9-unrelated'] }];
  const text = formatReviewNotice(group, { jobs });
  expect(text).toContain('The rest of the plan keeps running. Nothing is waiting on you unless you want to act.');
});

test('formatReviewNotice defaults to the "nothing is waiting" wording when jobs is omitted', () => {
  const group = { cwd: '/proj', epicId: 'epic-1', cause: 'uncommitted_changes', jobs: [{ slug: '1-a', status: 'needs_review', reviewNotice: {} }] };
  expect(formatReviewNotice(group)).toContain('Nothing is waiting on you unless you want to act.');
});

/** `count` pending jobs in one chain behind a stopped `00-stop`. */
function chainText(count) {
  const slugs = Array.from({ length: count }, (_, i) => `${String(i + 1).padStart(2, '0')}-step`);
  const stop = stoppedRow('00-stop', 20);
  const jobs = [stop, ...slugs.map((slug, i) => pendingRow(slug, [i ? slugs[i - 1] : '00-stop']))];
  return formatReviewNotice({ cwd: '/proj', epicId: 'epic-1', cause: 'budget_exceeded', jobs: [stop] }, { jobs });
}

test('formatReviewNotice counts the whole chain behind the group and cuts the names after 10', () => {
  const text = chainText(14);
  expect(text).toContain('block 14 other PRD(s)');
  expect(text).toContain('09-step, 10-step and 4 more.');
  expect(text).not.toContain('11-step');
});

test('formatReviewNotice names every held-up job when there are 10 or fewer', () => {
  const text = chainText(10);
  expect(text).toContain('block 10 other PRD(s)');
  expect(text).toContain('09-step, 10-step.');
  expect(text).not.toContain('more.');
});

// --- self-contained per-PRD blocks ---

test('buildReviewNotice captures title, goalLine, reason and blockingPaths', () => {
  const job = {
    slug: '8-x', title: 'Fix the thing', verifierVerdict: 'worktree_integration_failed', integrationFailureKind: 'stray_checkout',
    bodyPreview: '# Goal\n\nMake the thing work. Then more text.\n\n# Acceptance', error: 'could   not merge\nbranch',
    integrationConflictPaths: ['a.cjs', 'b.cjs'],
  };
  const n = buildReviewNotice({ job, report: null, epicId: 'e', now: '2026-10-01T00:00:00.000Z' });
  expect(n.title).toBe('Fix the thing');
  expect(n.goalLine).toBe('Make the thing work.');
  expect(n.reason).toBe('could not merge branch');
  expect(n.blockingPaths).toEqual(['a.cjs', 'b.cjs']);
});

test('buildReviewNotice uses humanQuestion as reason for needs_human and caps lengths', () => {
  const job = { slug: '9-q', verifierVerdict: 'needs_human', humanQuestion: 'Which db?', error: 'ignored', bodyPreview: 'x'.repeat(500) };
  const n = buildReviewNotice({ job, report: null, now: 't' });
  expect(n.reason).toBe('Which db?');
  expect(n.goalLine.length).toBeLessThanOrEqual(200);
  const long = buildReviewNotice({ job: { slug: 's', error: 'e'.repeat(900) }, report: null, now: 't' });
  expect(long.reason.length).toBeLessThanOrEqual(300);
  expect(long.blockingPaths).toEqual([]);
});

test('a needs_human needs_review row waits the same hold window as every other park', () => {
  const young = parkedJob({
    verifierVerdict: 'needs_human',
    reviewNotice: { ...parkedJob().reviewNotice, firstParkedAt: new Date(NOW - 1000).toISOString() },
  });
  expect(selectDueReviewNotices([young], { now: NOW, holdMs: HOLD_MS })).toHaveLength(0);
  const old = parkedJob({
    verifierVerdict: 'needs_human',
    reviewNotice: { ...parkedJob().reviewNotice, firstParkedAt: new Date(NOW - HOLD_MS - 1000).toISOString() },
  });
  expect(selectDueReviewNotices([old], { now: NOW, holdMs: HOLD_MS })).toHaveLength(1);
});

function blockGroup(cause, notice, cwd = '/proj') {
  return { cwd, epicId: 'e', cause, jobs: [{ slug: '1-a', reviewNotice: notice }] };
}

test('formatReviewNotice renders a per-PRD block with needs_human Answer needed', () => {
  const text = formatReviewNotice(blockGroup('needs_human', { title: 'T', goalLine: 'G.', reason: 'Which db?' }));
  expect(text).toContain('1-a — T');
  expect(text).toContain('Goal: G.');
  expect(text).toContain('Why it stopped: Which db?');
  expect(text).toContain('Answer needed: Which db? — reply here; this Epic will update the PRD and reset it.');
});

test('formatReviewNotice Answer needed names blocking paths for integration failures', () => {
  const text = formatReviewNotice(blockGroup('worktree_integration_failed:content_conflict', { blockingPaths: ['a.cjs', 'b.cjs'] }));
  expect(text).toContain('Answer needed: commit or discard a.cjs, b.cjs in /proj, then reset 1-a.');
});

test('formatReviewNotice Answer needed falls back to the generic reset line', () => {
  const text = formatReviewNotice(blockGroup('worktree_integration_failed', { blockingPaths: [] }));
  expect(text).toContain('Answer needed: reset 1-a to retry, update its PRD if the spec is wrong, or archive it if the work is already done.');
  expect(formatReviewNotice(blockGroup('sentinel_fail', {}))).toContain('could not complete the work');
});

function rowText(cause, row) {
  return formatReviewNotice({ cwd: '/proj', epicId: 'e', cause, jobs: [{ slug: '1-a', status: 'needs_review', reviewNotice: {}, ...row }] });
}
const lineOf = (text, prefix) => text.split('\n').find((l) => l.startsWith(prefix));

test.each([
  ['the patch', { salvagePatch: '/runs/1/1-a.patch' }, '/runs/1/1-a.patch'],
  ['the snapshot ref', { uncommittedSnapshot: { sha: 'abc', ref: 'refs/sm/1-a' } }, 'refs/sm/1-a'],
  ['both', { salvagePatch: '/runs/1/1-a.patch', uncommittedSnapshot: { sha: 'abc', ref: 'refs/sm/1-a' } }, '/runs/1/1-a.patch, refs/sm/1-a'],
])('formatReviewNotice says where unfinished work was saved: %s', (_label, row, where) => {
  expect(lineOf(rowText('uncommitted_changes', row), 'Unfinished work')).toBe(`Unfinished work saved at: ${where}`);
});

test('formatReviewNotice has no saved-work line when nothing was saved', () => {
  expect(rowText('uncommitted_changes', { salvagePatch: null, uncommittedSnapshot: null })).not.toContain('Unfinished work');
});

const RAISE_ESTIMATE = 'Answer needed: raise estimateMinutes for 1-a with scheduler_update_prd first, then reset it. '
  + 'The time limit is 3 times the estimate, at least 45 and at most 180 minutes. '
  + 'If the work is already done, archive it instead.';

test.each([
  ['no estimate', {}],
  ['an estimate just under the ceiling', { estimateMinutes: 59 }],
  ['a landed commit without the finish-review phase', { estimateMinutes: 30, landedCommit: 'abc1234' }],
  ['the finish-review phase without a landed commit', { estimateMinutes: 30, budgetKillPhase: 'finish-review' }],
])('a timed-out job with %s is told to raise the estimate, then reset', (_label, row) => {
  expect(lineOf(rowText('budget_exceeded', row), 'Answer needed')).toBe(RAISE_ESTIMATE);
});

test.each([60, 90])('a timed-out job with a %i minute estimate is told to split the work', (estimateMinutes) => {
  const line = lineOf(rowText('budget_exceeded', { estimateMinutes }), 'Answer needed');
  expect(line).toContain('split the work of 1-a into smaller PRDs');
  expect(line).toContain('180 minutes');
  expect(line).not.toContain('raise estimateMinutes');
});

test('a recorded limit at the ceiling means split the work, even without an estimate', () => {
  const line = lineOf(rowText('budget_exceeded', { budgetWarning: { budgetMs: 180 * 60_000 } }), 'Answer needed');
  expect(line).toContain('split the work of 1-a into smaller PRDs');
  expect(line).not.toContain('raise estimateMinutes');
});

test('a recorded limit above the one from the estimate names the limit and the estimate to beat', () => {
  const line = lineOf(rowText('budget_exceeded', { budgetWarning: { budgetMs: 90 * 60_000 } }), 'Answer needed');
  expect(line).toContain('raise estimateMinutes for 1-a');
  expect(line).toContain('This run already had 90 minutes, so the new estimate must be above 30.');
});

test.each([
  ['zero', { budgetWarning: { budgetMs: 0 } }],
  ['negative', { budgetWarning: { budgetMs: -1 } }],
  ['not finite', { budgetWarning: { budgetMs: Infinity } }],
  ['a string', { budgetWarning: { budgetMs: '10800000' } }],
  ['missing', { budgetWarning: {} }],
  ['the same as the limit from the estimate', { estimateMinutes: 30, budgetWarning: { budgetMs: 90 * 60_000 } }],
])('a recorded limit that is %s leaves the raise advice unchanged', (_label, row) => {
  expect(lineOf(rowText('budget_exceeded', row), 'Answer needed')).toBe(RAISE_ESTIMATE);
});

test('a job timed out during its finish review names the landed commit and says to archive it', () => {
  const row = { estimateMinutes: 60, budgetKillPhase: 'finish-review', landedCommit: 'abc1234', budgetWarning: { budgetMs: 180 * 60_000 } };
  const line = lineOf(rowText('budget_exceeded', row), 'Answer needed');
  expect(line).toContain('abc1234');
  expect(line).toContain('only the review was cut off');
  expect(line).toContain('archive 1-a rather than resetting it');
  expect(line).not.toContain('split');
  // Another cause keeps its own advice.
  expect(rowText('sentinel_fail', row)).toContain('Answer needed: reset 1-a to retry');
});

// --- a job the sandbox stopped ---

const SANDBOX_ANSWER = "Answer needed: a plain reset of 1-a hits the same wall. Do the blocked step from this session's chat, "
  + 'or change the PRD with scheduler_update_prd so the job does not need it. '
  + 'Then reset 1-a, or archive it if nothing is left to do.';
const GENERIC_ANSWER = 'Answer needed: reset 1-a to retry, update its PRD if the spec is wrong, or archive it if the work is already done.';

// Through buildReviewNotice, so the cause is the one a real park records.
function stampedText(verifierVerdict, kind = 'network-allowlist') {
  const job = { slug: '1-a', status: 'needs_review', verifierVerdict, environmentLimit: { kind, evidence: 'x' } };
  const { cause } = buildReviewNotice({ job, report: null, now: 't' });
  return { cause, text: rowText(cause, job) };
}

test('a stamped sentinel_fail row is not told that a plain reset helps', () => {
  const { text } = stampedText('sentinel_fail');
  expect(lineOf(text, 'Answer needed')).toBe(SANDBOX_ANSWER);
  expect(text.split('\n')[0]).toBe('1 PRD(s) stopped for the same reason: the run reported that it could not complete the work.');
});

test('a stamped row with no verdict names the sandbox in plain words', () => {
  const { cause, text } = stampedText(undefined);
  expect(cause).toBe('environment_limit:network-allowlist');
  expect(lineOf(text, 'Answer needed')).toBe(SANDBOX_ANSWER);
  expect(text.split('\n')[0]).toBe('1 PRD(s) stopped for the same reason: the job sandbox blocked a step the job needs.');
});

test('a stamped uncommitted_changes row keeps the generic answer', () => {
  expect(lineOf(stampedText('uncommitted_changes').text, 'Answer needed')).toBe(GENERIC_ANSWER);
});

test('a sandbox-widen row says what the fix job wants and keeps the generic answer', () => {
  const { cause, text } = stampedText(undefined, 'sandbox-widen');
  expect(cause).toBe('environment_limit:sandbox-widen');
  expect(lineOf(text, 'Answer needed')).toBe(GENERIC_ANSWER);
  expect(text.split('\n')[0]).toBe(
    '1 PRD(s) stopped for the same reason: a fix job wants to change the job sandbox, which only this session may decide.',
  );
});

test('rows with one cause each get their own answer', () => {
  const row = { status: 'needs_review', verifierVerdict: 'sentinel_fail', reviewNotice: {} };
  const text = formatReviewNotice({
    cwd: '/proj', epicId: 'e', cause: 'sentinel_fail',
    jobs: [{ ...row, slug: '1-a', environmentLimit: { kind: 'network-allowlist' } }, { ...row, slug: '2-b' }],
  });
  expect(text).toContain(SANDBOX_ANSWER);
  expect(text).toContain('Answer needed: reset 2-b to retry');
});

// --- a failed job that will not be retried ---

const SPENT = { failedAutoResetAttempts: 3 };
const DIRTY = { statusHistory: [{ to: 'failed', source: 'spawnJob:fail-dirty' }] };

test.each([
  ['its retries used up', SPENT],
  ['uncommitted work left behind', DIRTY],
  ['a mission and its retries used up', { ...SPENT, mission: { outcome: 'x' } }],
])('a failed row with %s follows the needs_review holds', (_label, extra) => {
  vi.stubEnv('SM_FAILED_AUTORESET_DISABLE', '');
  vi.stubEnv('SM_NEEDS_REVIEW_AUTORESOLVE_DISABLE', '');
  const failed = { status: 'failed', verifierVerdict: undefined, ...extra };
  expect(dueSlugs(standstill(19, failed))).toEqual([]);
  expect(dueSlugs(standstill(20, failed))).toEqual([['1-stop-a']]);
  const free = pendingRow('3-free');
  expect(dueSlugs([...standstill(239, failed), free])).toEqual([]);
  expect(dueSlugs([...standstill(240, failed), free])).toEqual([['1-stop-a']]);
});

test('a failed row with resets left is never selected, not even swept in', () => {
  vi.stubEnv('SM_FAILED_AUTORESET_DISABLE', '');
  const failed = { status: 'failed', failedAutoResetAttempts: 2 };
  expect(dueSlugs(standstill(9999, failed))).toEqual([]);
  expect(dueSlugs([...standstill(9999, failed), stoppedRow('4-stop-b', 240)])).toEqual([['4-stop-b']]);
});

function failedText(extra) {
  const job = { slug: '1-a', cwd: '/proj', epicId: 'e', status: 'failed', error: 'exit 1: boom', ...extra };
  job.reviewNotice = buildReviewNotice({ job, report: null, epicId: 'e', now: 't' });
  const { cause } = job.reviewNotice;
  const jobs = [job, { slug: '2-next', cwd: '/proj', epicId: 'e', status: 'pending', dependsOn: ['1-a'] }];
  return { cause, text: formatReviewNotice({ cwd: '/proj', epicId: 'e', cause, jobs: [job] }, { jobs }) };
}

test.each([
  ['retries used up', SPENT, '', 'the automatic retries are used up'],
  ['uncommitted work', DIRTY, '', 'it left uncommitted work behind, and a retry could lose that work'],
  ['retry off', {}, '1', 'automatic retry is turned off'],
])('a failed row says why it will not be retried: %s', (_label, extra, disabled, why) => {
  vi.stubEnv('SM_FAILED_AUTORESET_DISABLE', disabled);
  for (const [more, wantCause] of [
    [{}, 'failed_retries_used_up'],
    [{ environmentLimit: { kind: 'network-allowlist' } }, 'environment_limit:network-allowlist'],
    [{ environmentLimit: {} }, 'failed_retries_used_up'],
    [{ verifierVerdict: 'sentinel_fail' }, 'sentinel_fail'],
    [{ verifierVerdict: 'needs_human', humanQuestion: 'Which db?' }, 'needs_human'],
  ]) {
    const { cause, text } = failedText({ ...extra, ...more });
    expect(cause).toBe(wantCause);
    expect(text).toContain(`This job failed and will not be retried: ${why}.`);
    expect(text).toContain('Why it stopped: exit 1: boom');
    expect(text).toContain('block 1 other PRD(s) until they are fixed, reset or archived: 2-next.');
    expect(text).not.toMatch(/unknown|undefined|failed_retries_used_up/);
  }
});

test('the summary says a failed job was retried, and a needs_review row gets no failed line', () => {
  vi.stubEnv('SM_FAILED_AUTORESET_DISABLE', '');
  expect(failedText(SPENT).text).toContain('on its own: retried the job after it failed.');
  expect(rowText('sentinel_fail', SPENT)).not.toContain('will not be retried');
});

test('a stop with no recorded cause is described in plain words', () => {
  expect(rowText('unknown', {})).not.toContain('unknown');
});

// --- missions ---

const MISSION = { mission: { outcome: 'x' } };

test.each([
  ['below the longest limit', { estimateMinutes: 30 }, 'raise estimateMinutes for 1-a'],
  ['at the longest limit', { estimateMinutes: 60 }, 'ask for less work per round in the brief of 1-a'],
  ['cut off in a finish review', { budgetKillPhase: 'finish-review', landedCommit: 'abc1234' }, 'raise estimateMinutes for 1-a'],
])('a timed-out mission %s is told the limit is per round and what a reset does', (_label, row, advice) => {
  const line = lineOf(rowText('budget_exceeded', { ...MISSION, ...row }), 'Answer needed');
  expect(line).toContain(advice);
  expect(line).toContain('The time limit is per round, not for the whole mission.');
  expect(line).toContain('After a reset the maker starts at round 1 and is told where any saved work is.');
});

test('a mission_no_result row has its own cause text and answer', () => {
  const text = rowText('mission_no_result', MISSION);
  expect(text).toContain('the mission ended before any round gave a result that could be used');
  expect(text).not.toContain('mission_no_result');
  expect(lineOf(text, 'Answer needed')).toContain(
    'change the brief of 1-a with scheduler_update_prd, or remove the cause of the stop, before you reset it.',
  );
});

// --- time limits changed by env vars ---
// budget.cjs reads them once, at load, so each case needs its own process.

function runNode(code, env = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'review-notice-'));
  const childEnv = { ...process.env, HOME: home, USERPROFILE: home, SM_SCHEDULER_HOME: path.join(home, 'scheduler') };
  for (const key of Object.keys(childEnv)) if (key.startsWith('SM_JOB_BUDGET_')) delete childEnv[key];
  try {
    return spawnSync(process.execPath, ['-e', code], { env: { ...childEnv, ...env }, encoding: 'utf8', timeout: 30_000 });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}
const mainFile = (rel) => JSON.stringify(path.join(__dirname, '..', rel));

function timedOutLine(estimateMinutes, env) {
  const group = {
    cwd: '/proj', epicId: 'e', cause: 'budget_exceeded',
    jobs: [{ slug: '1-a', status: 'needs_review', reviewNotice: {}, estimateMinutes }],
  };
  const child = runNode(
    `console.log(require(${mainFile('lib/scheduler/reviewNotice.cjs')}).formatReviewNotice(${JSON.stringify(group)}))`,
    env,
  );
  expect(child.status, child.stderr).toBe(0);
  return lineOf(child.stdout, 'Answer needed');
}

test('a timed-out job is told the limits set by env vars, not the defaults', () => {
  const env = { SM_JOB_BUDGET_CEILING_MINUTES: '240', SM_JOB_BUDGET_FLOOR_MINUTES: '60' };
  const line = timedOutLine(60, env);
  expect(line).toContain('raise estimateMinutes for 1-a');
  expect(line).toContain('at least 60 and at most 240 minutes');
  expect(line).not.toContain('split the work');
});

test('a floor above the ceiling means the job already had the longest limit: split the work', () => {
  const line = timedOutLine(30, { SM_JOB_BUDGET_FLOOR_MINUTES: '200' });
  expect(line).toContain('split the work of 1-a');
  expect(line).toContain('the longest time limit, 180 minutes');
  expect(line).not.toContain('raise estimateMinutes');
});

test.each([
  'lib/scheduler/reviewNotice.cjs',
  'lib/scheduler/standstill.cjs',
  'scheduler/reviewLadder.cjs',
  'scheduler/budget.cjs',
  'scheduler.cjs',
])('%s loads first in its own process', (rel) => {
  const child = runNode(`require(${mainFile(rel)}); process.exit(0)`);
  expect(child.status, child.stderr).toBe(0);
  // A circular load only warns, and leaves the reader with undefined limits.
  expect(child.stderr).not.toContain('circular dependency');
}, 40_000);

// --- holdMsFromEnv ---

test('holdMsFromEnv defaults to 240 minutes when unset', () => {
  expect(holdMsFromEnv({})).toBe(240 * 60000);
});

test('holdMsFromEnv honors a positive SM_REVIEW_NOTICE_HOLD_MINUTES', () => {
  expect(holdMsFromEnv({ SM_REVIEW_NOTICE_HOLD_MINUTES: '30' })).toBe(30 * 60000);
});

test('holdMsFromEnv falls back to the default for zero, negative, or non-numeric values', () => {
  expect(holdMsFromEnv({ SM_REVIEW_NOTICE_HOLD_MINUTES: '0' })).toBe(240 * 60000);
  expect(holdMsFromEnv({ SM_REVIEW_NOTICE_HOLD_MINUTES: '-5' })).toBe(240 * 60000);
  expect(holdMsFromEnv({ SM_REVIEW_NOTICE_HOLD_MINUTES: 'not-a-number' })).toBe(240 * 60000);
});

test('formatReviewNotice maps run_commit_not_landed to plain language', () => {
  const group = { cwd: '/proj', epicId: 'epic-1', cause: 'run_commit_not_landed', jobs: [{ slug: '1-a', reviewNotice: {} }] };
  const text = formatReviewNotice(group);
  expect(text).toContain('the run committed work that never reached the main branch; the commit is kept under a named ref');
  expect(text).not.toContain('reason: run_commit_not_landed');
});
