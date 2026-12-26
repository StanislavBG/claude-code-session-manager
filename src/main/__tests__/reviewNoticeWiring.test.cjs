/**
 * reviewNoticeWiring.test.cjs — wires reviewNotice.cjs's pure selection logic
 * (covered on its own in reviewNotice.test.cjs) into scheduler.cjs's
 * flushDueReviewNotices and rescheduleIntervalTick's
 * hold-expiry else-branch.
 *
 * Mocks queueStore's readMerged/readMergedSync/writeSplit (same seam as
 * scheduler-mutate-reentrancy.test.cjs) so this never touches a real
 * queue.json — the fixture job array IS the queue, read fresh on every
 * readQueue()/readQueueSync() call and mutated in place by mutate(), which is
 * enough to observe flushDueReviewNotices' own effects (reviewNotice.sentAt)
 * without writing anything to disk. appendResponseEvent is the injected mock
 * everywhere except the two rescheduleIntervalTick tests below, which drive
 * the real no-DI call site on purpose — there it falls through to the real
 * appendResponseEventIfKnown, which safely returns false on a missing
 * active-index.json (no session known, nothing written) rather than needing
 * its own fixture.
 *
 * HOME is overridden to a tmp dir BEFORE requiring scheduler.cjs — same
 * reason as scheduler-mutate-reentrancy.test.cjs (several main/lib modules
 * bake os.homedir() into top-level consts at first require).
 *
 * Run: timeout 120 npx vitest run src/main/__tests__/reviewNoticeWiring.test.cjs
 */

'use strict';

import { test, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let tmpHome;
let originalHome;
let scheduler;
let queueStore;
let PROJECT_CWD;

beforeAll(() => {
  originalHome = process.env.HOME;
  tmpHome = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'review-notice-wiring-home-'));
  process.env.HOME = tmpHome;
  delete process.env.SM_REVIEW_NOTICE_HOLD_MINUTES;

  // scheduler.cjs itself is only required once per worker; PROJECT_CWD just
  // needs to be a real, writable path in case anything along the way stats it.
  PROJECT_CWD = path.join(tmpHome, 'project');
  fs.mkdirSync(PROJECT_CWD, { recursive: true });

  scheduler = require('../scheduler.cjs');
  queueStore = require('../lib/scheduler/queueStore.cjs');
});

afterAll(() => {
  process.env.HOME = originalHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const MIN_MS = 60_000;
const NOW = Date.parse('2026-10-01T12:00:00.000Z');

function freshState(jobs) {
  return {
    config: {}, jobs, scheduledFor: null, lastRunAt: null, lastDispatchAttemptAt: null,
    paused: null, drain: null, launchBlocks: {}, launchMitigations: {}, invalidJobs: [], unreadableCwds: [],
  };
}

// Mocks the two queueStore IO seams flushDueReviewNotices' readQueue()/mutate()
// go through, so every call reads/writes the SAME in-memory `jobs` array —
// mutations inside a mutate() body are visible on the caller's own reference.
function mockQueueStore(jobs, { readDelayMs = 0 } = {}) {
  const readMerged = vi.spyOn(queueStore, 'readMerged').mockImplementation(async () => {
    if (readDelayMs) await new Promise((r) => setTimeout(r, readDelayMs));
    return freshState(jobs);
  });
  // rescheduleIntervalTick reads through the SYNC seam (readQueueSync ->
  // queueStore.readMergedSync), never the async one above — mocked too so a
  // test that drives the tick directly sees this same fixture.
  const readMergedSync = vi.spyOn(queueStore, 'readMergedSync').mockImplementation(() => freshState(jobs));
  const writeSplit = vi.spyOn(queueStore, 'writeSplit').mockResolvedValue(undefined);
  return { readMerged, readMergedSync, writeSplit };
}

function parkedJob(overrides = {}) {
  return {
    slug: 'job-a',
    cwd: PROJECT_CWD,
    status: 'needs_review',
    reviewNotice: {
      summary: 'stopped', reportPath: null, cause: 'uncommitted_changes', epicId: 'epic-1',
      firstParkedAt: new Date(NOW - 1000).toISOString(), sentAt: null,
    },
    ...overrides,
  };
}

// --- resetJobFields: fresh clock per episode ---

test('resetJobFields deletes reviewNotice, so a later park starts a fresh hold clock', () => {
  const job = parkedJob();
  expect(job.reviewNotice).toBeTruthy();

  const result = scheduler.resetJobFields(job, 'human reset');

  expect(result).toBe(true);
  expect(job.reviewNotice).toBeUndefined();
});

// --- flushDueReviewNotices: quiet at park time ---

test('a freshly parked row, still inside the hold window, is not sent', async () => {
  const job = parkedJob();
  mockQueueStore([job]);
  const appendResponseEvent = vi.fn().mockResolvedValue(true);

  await scheduler.flushDueReviewNotices({ appendResponseEvent, now: NOW });

  expect(appendResponseEvent).not.toHaveBeenCalled();
  expect(job.reviewNotice.sentAt).toBeNull();
});

// --- flushDueReviewNotices: the two doors that make a notice due ---

test('an auto-resolve skip (the ladder gave up) sends one grouped event and marks the row sent', async () => {
  const job = parkedJob({
    status: 'skipped',
    needsReviewAutoResolvedSkip: true,
    autoFixAttempted: true,
  });
  mockQueueStore([job]);
  const appendResponseEvent = vi.fn().mockResolvedValue(true);

  await scheduler.flushDueReviewNotices({ appendResponseEvent, now: NOW });

  expect(appendResponseEvent).toHaveBeenCalledTimes(1);
  const [cwd, epicId, message, meta] = appendResponseEvent.mock.calls[0];
  expect(cwd).toBe(PROJECT_CWD);
  expect(epicId).toBe('epic-1');
  expect(message).toContain('gave up and skipped the job');
  expect(meta).toMatchObject({ prdSlug: 'job-a', outcome: 'needs_review', validation: 'unvalidated' });
  expect(job.reviewNotice.sentAt).toBe(new Date(NOW).toISOString());
});

test('a needs_review row that has sat past the hold window sends, with no skip involved', async () => {
  const job = parkedJob({
    reviewNotice: { ...parkedJob().reviewNotice, firstParkedAt: new Date(NOW - 250 * MIN_MS).toISOString() },
  });
  mockQueueStore([job]);
  const appendResponseEvent = vi.fn().mockResolvedValue(true);

  await scheduler.flushDueReviewNotices({ appendResponseEvent, now: NOW });

  expect(appendResponseEvent).toHaveBeenCalledTimes(1);
  expect(job.reviewNotice.sentAt).not.toBeNull();
});

test('a needs_review row under the default 240-minute hold is left alone', async () => {
  const job = parkedJob({
    reviewNotice: { ...parkedJob().reviewNotice, firstParkedAt: new Date(NOW - 60 * MIN_MS).toISOString() },
  });
  mockQueueStore([job]);
  const appendResponseEvent = vi.fn().mockResolvedValue(true);

  await scheduler.flushDueReviewNotices({ appendResponseEvent, now: NOW });

  expect(appendResponseEvent).not.toHaveBeenCalled();
  expect(job.reviewNotice.sentAt).toBeNull();
});

test('a 20 minute old stop that holds up its whole session sends exactly one message', async () => {
  const job = parkedJob({
    epicId: 'epic-1',
    verifierVerdict: 'budget_exceeded',
    reviewNotice: {
      ...parkedJob().reviewNotice, cause: 'budget_exceeded', firstParkedAt: new Date(NOW - 20 * MIN_MS).toISOString(),
    },
  });
  const waiting = { slug: 'job-b', cwd: PROJECT_CWD, epicId: 'epic-1', status: 'pending', dependsOn: ['job-a'] };
  mockQueueStore([job, waiting]);
  const appendResponseEvent = vi.fn().mockResolvedValue(true);

  await scheduler.flushDueReviewNotices({ appendResponseEvent, now: NOW });
  await scheduler.flushDueReviewNotices({ appendResponseEvent, now: NOW + MIN_MS });

  expect(appendResponseEvent).toHaveBeenCalledTimes(1);
  expect(job.reviewNotice.sentAt).toBe(new Date(NOW).toISOString());
});

// --- no resend ---

test('a parked-at-pickup row (stored notice) is sent once after the hold, and not again', async () => {
  const bornAt = new Date(NOW - 250 * MIN_MS).toISOString();
  const job = {
    slug: '9-fix-protected', cwd: PROJECT_CWD, status: 'needs_review', isFixPlan: true,
    environmentLimit: { kind: 'claude-dir-write', evidence: '.claude/x in # Files' },
    error: 'env limit',
    statusHistory: [{ from: null, to: 'needs_review', source: 'reconcile', at: bornAt }],
    reviewNotice: {
      summary: '9-fix-protected stopped (environment_limit:claude-dir-write)', reportPath: null,
      cause: 'environment_limit:claude-dir-write', epicId: 'epic-1', firstParkedAt: bornAt, sentAt: null,
    },
  };
  mockQueueStore([job]);
  const appendResponseEvent = vi.fn().mockResolvedValue(true);

  await scheduler.flushDueReviewNotices({ appendResponseEvent, now: NOW });
  expect(appendResponseEvent).toHaveBeenCalledTimes(1);
  expect(job.reviewNotice.sentAt).toBe(new Date(NOW).toISOString());

  await scheduler.flushDueReviewNotices({ appendResponseEvent, now: NOW + 60_000 });
  expect(appendResponseEvent).toHaveBeenCalledTimes(1);
});

test('a second flush does not resend an already-sent notice', async () => {
  const job = parkedJob({ status: 'skipped', needsReviewAutoResolvedSkip: true });
  mockQueueStore([job]);
  const appendResponseEvent = vi.fn().mockResolvedValue(true);

  await scheduler.flushDueReviewNotices({ appendResponseEvent, now: NOW });
  await scheduler.flushDueReviewNotices({ appendResponseEvent, now: NOW + 60_000 });

  expect(appendResponseEvent).toHaveBeenCalledTimes(1);
});

// --- grouping across rows sharing (cwd, epicId, cause) ---

test('two due rows sharing (cwd, epicId, cause) are sent as one message and both marked sent', async () => {
  const jobA = parkedJob({ slug: 'job-a', status: 'skipped', needsReviewAutoResolvedSkip: true });
  const jobB = parkedJob({ slug: 'job-b', status: 'skipped', needsReviewAutoResolvedSkip: true });
  mockQueueStore([jobA, jobB]);
  const appendResponseEvent = vi.fn().mockResolvedValue(true);

  await scheduler.flushDueReviewNotices({ appendResponseEvent, now: NOW });

  expect(appendResponseEvent).toHaveBeenCalledTimes(1);
  const [, , message] = appendResponseEvent.mock.calls[0];
  expect(message).toContain('2 PRD(s) stopped for the same reason');
  expect(message).toContain('job-a, job-b');
  expect(jobA.reviewNotice.sentAt).not.toBeNull();
  expect(jobB.reviewNotice.sentAt).not.toBeNull();
});

// --- no authoring Epic: report-only, but still marked sent ---

test('a due row with no resolved Epic logs report-only, sends nothing, but is still marked sent', async () => {
  const job = parkedJob({
    status: 'skipped',
    needsReviewAutoResolvedSkip: true,
    reviewNotice: { ...parkedJob().reviewNotice, epicId: null },
  });
  mockQueueStore([job]);
  const appendResponseEvent = vi.fn().mockResolvedValue(true);

  await scheduler.flushDueReviewNotices({ appendResponseEvent, now: NOW });

  expect(appendResponseEvent).not.toHaveBeenCalled();
  expect(job.reviewNotice.sentAt).not.toBeNull();
});

// --- single-flight ---

test('two overlapping calls share one pass over the queue — only one send happens', async () => {
  const job = parkedJob({ status: 'skipped', needsReviewAutoResolvedSkip: true });
  const { readMerged } = mockQueueStore([job], { readDelayMs: 30 });
  const appendResponseEvent = vi.fn().mockResolvedValue(true);

  const p1 = scheduler.flushDueReviewNotices({ appendResponseEvent, now: NOW });
  const p2 = scheduler.flushDueReviewNotices({ appendResponseEvent, now: NOW });
  await Promise.all([p1, p2]);

  // One pass = one outer readQueue() + one more inside its own mutate() that
  // stamps sentAt — 2 calls total. A second, independent pass from the
  // overlapping call would double that to 4; the single-flight guard keeps
  // it at 2, and keeps the send itself to exactly one.
  expect(readMerged).toHaveBeenCalledTimes(2);
  expect(appendResponseEvent).toHaveBeenCalledTimes(1);
});

// --- send outcomes: retry a transient error, stamp on any other refusal ---

test('a send that throws leaves sentAt unset and increments sendErrors', async () => {
  const job = parkedJob({ status: 'skipped', needsReviewAutoResolvedSkip: true });
  mockQueueStore([job]);
  const appendResponseEvent = vi.fn().mockRejectedValue(new Error('boom'));

  await scheduler.flushDueReviewNotices({ appendResponseEvent, now: NOW });

  expect(job.reviewNotice.sentAt).toBeNull();
  expect(job.reviewNotice.sendErrors).toBe(1);
  expect(job.reviewNotice.sendFailed).toBeUndefined();
});

test('after 3 send errors, sentAt is stamped anyway and sendFailed is set', async () => {
  const job = parkedJob({ status: 'skipped', needsReviewAutoResolvedSkip: true });
  mockQueueStore([job]);
  const appendResponseEvent = vi.fn().mockRejectedValue(new Error('boom'));

  await scheduler.flushDueReviewNotices({ appendResponseEvent, now: NOW });
  expect(job.reviewNotice.sendErrors).toBe(1);
  expect(job.reviewNotice.sentAt).toBeNull();

  await scheduler.flushDueReviewNotices({ appendResponseEvent, now: NOW });
  expect(job.reviewNotice.sendErrors).toBe(2);
  expect(job.reviewNotice.sentAt).toBeNull();

  await scheduler.flushDueReviewNotices({ appendResponseEvent, now: NOW });
  expect(job.reviewNotice.sendErrors).toBe(3);
  expect(job.reviewNotice.sentAt).not.toBeNull();
  expect(job.reviewNotice.sendFailed).toBe(true);
});

test('a refusal other than error (e.g. not-active) still stamps sentAt, with no retry', async () => {
  const job = parkedJob({ status: 'skipped', needsReviewAutoResolvedSkip: true });
  mockQueueStore([job]);
  const appendResponseEvent = vi.fn().mockResolvedValue({ ok: false, reason: 'not-active' });

  await scheduler.flushDueReviewNotices({ appendResponseEvent, now: NOW });

  expect(job.reviewNotice.sentAt).not.toBeNull();
  expect(job.reviewNotice.sendErrors).toBeUndefined();
});

test('a row whose notice changed (new firstParkedAt) between read and stamp is not stamped', async () => {
  const job = parkedJob({ status: 'skipped', needsReviewAutoResolvedSkip: true });
  mockQueueStore([job]);
  const originalFirstParkedAt = job.reviewNotice.firstParkedAt;
  // Mutate the SAME job object the mutate() below will re-read, from inside
  // the send itself — simulating a concurrent re-park (a new episode, with
  // its own fresh clock) landing between this group's read and the stamp.
  const appendResponseEvent = vi.fn().mockImplementation(async () => {
    job.reviewNotice = { ...job.reviewNotice, firstParkedAt: new Date(NOW + 1).toISOString(), sentAt: null };
    return true;
  });

  await scheduler.flushDueReviewNotices({ appendResponseEvent, now: NOW });

  expect(job.reviewNotice.firstParkedAt).not.toBe(originalFirstParkedAt);
  expect(job.reviewNotice.sentAt).toBeNull();
});

// --- recordMissingReviewNotices: a stopped row always has a notice ---
//
// reapDeadRunningJobs and applyOrphanOutcome park a row without writing a
// notice, so nothing above would ever report it. These run before the interval
// tests below, whose ticks leave background queue writes that would be counted.

// A row as reapDeadRunningJobs leaves it after a timeout across an app restart.
function reapedBudgetRow(parkedAt, overrides = {}) {
  return {
    slug: 'reaped-a', cwd: PROJECT_CWD, epicId: 'epic-1', status: 'needs_review',
    verifierVerdict: 'budget_exceeded', error: 'time limit reached', finishedAt: parkedAt,
    statusHistory: [
      { from: 'pending', to: 'running', source: 'tick', at: new Date(Date.parse(parkedAt) - 60 * MIN_MS).toISOString() },
      { from: 'running', to: 'needs_review', source: 'reapDeadRunningJobs', at: parkedAt },
    ],
    ...overrides,
  };
}

const minutesAgo = (n, now = NOW) => new Date(now - n * MIN_MS).toISOString();

test('a budget_exceeded row left by the reaper gets a notice and is sent when due', async () => {
  const parkedAt = minutesAgo(250);
  const job = reapedBudgetRow(parkedAt, { finishedAt: minutesAgo(1) });
  mockQueueStore([job]);
  const appendResponseEvent = vi.fn().mockResolvedValue(true);

  await scheduler.recordMissingReviewNotices({ now: NOW });
  expect(job.reviewNotice).toMatchObject({
    cause: 'budget_exceeded', epicId: 'epic-1', firstParkedAt: parkedAt, sentAt: null, reportPath: null,
  });

  await scheduler.flushDueReviewNotices({ appendResponseEvent, now: NOW });
  expect(appendResponseEvent).toHaveBeenCalledTimes(1);
  expect(job.reviewNotice.sentAt).toBe(new Date(NOW).toISOString());
});

test('an uncommitted_changes row left by applyOrphanOutcome gets a notice and is sent when due', async () => {
  const job = { slug: 'orphan-a', cwd: PROJECT_CWD, sourcePromptId: 'epic-2', status: 'running', statusHistory: [] };
  scheduler.applyOrphanOutcome(job, 'success', '', null, { sha: 'abc123', ref: 'refs/sm/snap' });
  expect(job.status).toBe('needs_review');
  expect(job.reviewNotice).toBeUndefined();
  mockQueueStore([job]);
  const appendResponseEvent = vi.fn().mockResolvedValue(true);
  const later = Date.now() + 250 * MIN_MS;

  await scheduler.recordMissingReviewNotices({ now: later });
  expect(job.reviewNotice).toMatchObject({
    cause: 'uncommitted_changes', epicId: 'epic-2', firstParkedAt: job.statusHistory.at(-1).at, sentAt: null,
  });

  await scheduler.flushDueReviewNotices({ appendResponseEvent, now: later });
  expect(appendResponseEvent).toHaveBeenCalledTimes(1);
  expect(appendResponseEvent.mock.calls[0][1]).toBe('epic-2');
});

test('rows that need no notice do not change and cause no mutate', async () => {
  const old = minutesAgo(250);
  const rows = [
    reapedBudgetRow(old, { slug: 'cancelled', cancelledAt: old }),
    reapedBudgetRow(minutesAgo(4), { slug: 'fresh' }),
    reapedBudgetRow(old, { slug: 'sent', reviewNotice: { ...parkedJob().reviewNotice, sentAt: old } }),
    reapedBudgetRow(old, { slug: 'unsent', reviewNotice: { ...parkedJob().reviewNotice } }),
    reapedBudgetRow(old, { slug: 'handler', agentType: 'report-handler' }),
    reapedBudgetRow(old, { slug: 'failed', status: 'failed' }),
  ];
  const before = structuredClone(rows);
  const { writeSplit } = mockQueueStore(rows);

  await scheduler.recordMissingReviewNotices({ now: NOW });

  expect(rows).toEqual(before);
  expect(writeSplit).not.toHaveBeenCalled();
});

test('the parked time falls back to finishedAt, then to now', async () => {
  const finished = reapedBudgetRow(minutesAgo(30), { slug: 'finished', statusHistory: [] });
  const undated = reapedBudgetRow(minutesAgo(30), { slug: 'undated', statusHistory: undefined, finishedAt: null });
  const { writeSplit } = mockQueueStore([finished, undated]);

  await scheduler.recordMissingReviewNotices({ now: NOW });

  expect(finished.reviewNotice.firstParkedAt).toBe(minutesAgo(30));
  expect(undated.reviewNotice.firstParkedAt).toBe(new Date(NOW).toISOString());
  expect(writeSplit).toHaveBeenCalledTimes(1);
});

test('the authoring Epic in the PRD wins over the epicId on the row', async () => {
  const job = reapedBudgetRow(minutesAgo(250), { slug: '77-from-prd' });
  const dir = path.join(PROJECT_CWD, 'session-manager-operations', 'scheduler', 'epics', 'epic-1', 'prds');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '77-from-prd.md'), '---\ntitle: T\nsourcePromptId: epic-from-prd\n---\n# Goal\nx\n');
  mockQueueStore([job]);
  vi.spyOn(require('../scheduler/prdPaths.cjs'), 'findPrdDir').mockResolvedValue(dir);

  await scheduler.recordMissingReviewNotices({ now: NOW });

  expect(job.reviewNotice.epicId).toBe('epic-from-prd');
});

test.each([
  ['was reset', (live) => { live.status = 'pending'; }],
  ['got its notice from the normal path', (live) => { live.reviewNotice = { cause: 'x', sentAt: null }; }],
])('a row that %s between the read and the mutate is left alone', async (_name, change) => {
  const live = reapedBudgetRow(minutesAgo(250));
  const stale = structuredClone(live);
  change(live);
  const expected = structuredClone(live);
  const { readMerged } = mockQueueStore([live]);
  readMerged.mockImplementationOnce(async () => freshState([stale]));

  await scheduler.recordMissingReviewNotices({ now: NOW });

  expect(readMerged).toHaveBeenCalledTimes(2);
  expect(live).toEqual(expected);
});

test('a failed queue read or write never throws', async () => {
  const { readMerged, writeSplit } = mockQueueStore([reapedBudgetRow(minutesAgo(250))]);
  writeSplit.mockRejectedValueOnce(new Error('disk full'));
  await expect(scheduler.recordMissingReviewNotices({ now: NOW })).resolves.toBeUndefined();
  readMerged.mockRejectedValueOnce(new Error('boom'));
  await expect(scheduler.recordMissingReviewNotices({ now: NOW })).resolves.toBeUndefined();
});

// --- a failed row whose automatic resets are used up ---

const { FAILED_AUTORESET_CAP } = require('../scheduler/reviewLadder.cjs');

// Fails for good at `failedAt`. The older needs_review entry must never set the clock.
function failedForGoodRow(failedAt, overrides = {}) {
  return {
    slug: 'failed-a', cwd: PROJECT_CWD, epicId: 'epic-1', status: 'failed', error: 'time limit reached',
    failedAutoResetAttempts: FAILED_AUTORESET_CAP,
    statusHistory: [
      { from: 'running', to: 'failed', at: new Date(Date.parse(failedAt) - 900 * MIN_MS).toISOString() },
      { from: 'running', to: 'needs_review', at: new Date(Date.parse(failedAt) - 600 * MIN_MS).toISOString() },
      { from: 'running', to: 'failed', at: failedAt },
    ],
    ...overrides,
  };
}

const waitingBehind = (slug, dependsOn) => ({ slug, cwd: PROJECT_CWD, epicId: 'epic-1', status: 'pending', dependsOn: [dependsOn] });

test('a job that failed for good reports a standstill once, after 20 minutes', async () => {
  vi.stubEnv('SM_FAILED_AUTORESET_DISABLE', '');
  const job = failedForGoodRow(minutesAgo(0));
  mockQueueStore([job, waitingBehind('wait-b', 'failed-a'), waitingBehind('wait-c', 'wait-b')]);
  const appendResponseEvent = vi.fn().mockResolvedValue(true);
  const passAt = async (minutes) => {
    const now = NOW + minutes * MIN_MS;
    await scheduler.recordMissingReviewNotices({ now });
    await scheduler.flushDueReviewNotices({ appendResponseEvent, now });
  };

  await passAt(10);
  expect(job.reviewNotice).toMatchObject({
    cause: 'failed_retries_used_up', epicId: 'epic-1', firstParkedAt: minutesAgo(0), sentAt: null,
  });
  expect(appendResponseEvent).not.toHaveBeenCalled();

  await passAt(21);
  expect(appendResponseEvent).toHaveBeenCalledTimes(1);
  const [cwd, epicId, message] = appendResponseEvent.mock.calls[0];
  expect([cwd, epicId]).toEqual([PROJECT_CWD, 'epic-1']);
  expect(message).toContain('wait-b');
  expect(message).toContain('wait-c');
  expect(job.reviewNotice.sentAt).toBe(new Date(NOW + 21 * MIN_MS).toISOString());

  await passAt(22);
  await passAt(600);
  expect(appendResponseEvent).toHaveBeenCalledTimes(1);
  expect(job.status).toBe('failed');
});

test('a job that failed for good days ago, before notices covered it, gets exactly one message', async () => {
  vi.stubEnv('SM_FAILED_AUTORESET_DISABLE', '');
  const job = failedForGoodRow(minutesAgo(5 * 24 * 60));
  mockQueueStore([job]);
  const appendResponseEvent = vi.fn().mockResolvedValue(true);

  for (const now of [NOW, NOW + MIN_MS, NOW + 600 * MIN_MS]) {
    await scheduler.recordMissingReviewNotices({ now });
    await scheduler.flushDueReviewNotices({ appendResponseEvent, now });
  }

  expect(appendResponseEvent).toHaveBeenCalledTimes(1);
  expect(job.reviewNotice).toMatchObject({ firstParkedAt: minutesAgo(5 * 24 * 60), sentAt: new Date(NOW).toISOString() });
});

test.each([
  ['with resets left', { failedAutoResetAttempts: FAILED_AUTORESET_CAP - 1 }],
  ['that was cancelled', { cancelledAt: minutesAgo(250) }],
  ['of a report handler', { agentType: 'report-handler' }],
])('a failed row %s gets no notice', async (_name, extra) => {
  vi.stubEnv('SM_FAILED_AUTORESET_DISABLE', '');
  const job = failedForGoodRow(minutesAgo(250), extra);
  const { writeSplit } = mockQueueStore([job]);

  await scheduler.recordMissingReviewNotices({ now: NOW });

  expect(job.reviewNotice).toBeUndefined();
  expect(writeSplit).not.toHaveBeenCalled();
});

test('a failed row that was reset while the message was sent is not stamped', async () => {
  vi.stubEnv('SM_FAILED_AUTORESET_DISABLE', '');
  const job = failedForGoodRow(minutesAgo(250));
  mockQueueStore([job]);
  await scheduler.recordMissingReviewNotices({ now: NOW });
  const appendResponseEvent = vi.fn().mockImplementation(async () => {
    job.failedAutoResetAttempts = 0;
    return true;
  });

  await scheduler.flushDueReviewNotices({ appendResponseEvent, now: NOW });

  expect(appendResponseEvent).toHaveBeenCalledTimes(1);
  expect(job.reviewNotice.sentAt).toBeNull();
});

test('the later 24 hour skip sends its own message after the failed one was sent', async () => {
  vi.stubEnv('SM_FAILED_AUTORESET_DISABLE', '');
  const job = failedForGoodRow(minutesAgo(250));
  mockQueueStore([job]);
  const appendResponseEvent = vi.fn().mockResolvedValue(true);
  await scheduler.recordMissingReviewNotices({ now: NOW });
  await scheduler.flushDueReviewNotices({ appendResponseEvent, now: NOW });
  expect(appendResponseEvent).toHaveBeenCalledTimes(1);

  expect(scheduler.applyStuckFailedAutoSkip(job, 24 * 60 * MIN_MS)).toBe('skipped');
  expect(job.reviewNotice.sentAt).toBeNull();
  await scheduler.flushDueReviewNotices({ appendResponseEvent, now: NOW + MIN_MS });
  await scheduler.flushDueReviewNotices({ appendResponseEvent, now: NOW + 2 * MIN_MS });

  expect(appendResponseEvent).toHaveBeenCalledTimes(2);
  expect(appendResponseEvent.mock.calls[1][2]).toContain('gave up and skipped the job');
});

// Parked and told its session, requeued by the ladder (which keeps the sent
// notice), then failed for good at `failedAt`. Only the first message went out.
function failedAfterSentNotice(failedAt, { sentAt, ...overrides } = {}) {
  const before = (n) => minutesAgo(n, Date.parse(failedAt));
  return failedForGoodRow(failedAt, {
    statusHistory: [
      { from: 'running', to: 'needs_review', at: before(300) },
      { from: 'needs_review', to: 'pending', at: before(40) },
      { from: 'pending', to: 'running', at: before(30) },
      { from: 'running', to: 'failed', at: failedAt },
    ],
    reviewNotice: {
      ...parkedJob().reviewNotice, firstParkedAt: before(300), sentAt: sentAt === undefined ? before(60) : sentAt,
    },
    ...overrides,
  });
}

test('a job that failed for good after an earlier message gets one new message, then the 24 hour skip its own', async () => {
  vi.stubEnv('SM_FAILED_AUTORESET_DISABLE', '');
  const job = failedAfterSentNotice(minutesAgo(0));
  const oldNotice = structuredClone(job.reviewNotice);
  mockQueueStore([job, waitingBehind('wait-b', 'failed-a')]);
  const appendResponseEvent = vi.fn().mockResolvedValue(true);
  const passAt = async (minutes) => {
    const now = NOW + minutes * MIN_MS;
    await scheduler.recordMissingReviewNotices({ now });
    await scheduler.flushDueReviewNotices({ appendResponseEvent, now });
  };

  await passAt(4);
  expect(job.reviewNotice).toEqual(oldNotice);

  await passAt(10);
  expect(job.reviewNotice).toMatchObject({
    cause: 'failed_retries_used_up', epicId: 'epic-1', firstParkedAt: minutesAgo(0), sentAt: null,
  });
  await passAt(19);
  expect(appendResponseEvent).not.toHaveBeenCalled();

  await passAt(21);
  expect(appendResponseEvent).toHaveBeenCalledTimes(1);
  expect(appendResponseEvent.mock.calls[0][2]).toContain('wait-b');

  await passAt(31);
  await passAt(600);
  expect(appendResponseEvent).toHaveBeenCalledTimes(1);

  expect(scheduler.applyStuckFailedAutoSkip(job, 24 * 60 * MIN_MS)).toBe('skipped');
  await passAt(24 * 60);
  await passAt(24 * 60 + 10);
  expect(appendResponseEvent).toHaveBeenCalledTimes(2);
  expect(appendResponseEvent.mock.calls[1][2]).toContain('gave up and skipped the job');
});

test.each([
  ['a failed row whose notice was sent after its last failure', () => failedAfterSentNotice(minutesAgo(250), { sentAt: minutesAgo(200) })],
  ['a failed row whose notice is unsent', () => failedAfterSentNotice(minutesAgo(250), { sentAt: null })],
  ['a failed row whose sent time cannot be read', () => failedAfterSentNotice(minutesAgo(250), { sentAt: 'not a time' })],
  ['a failed row with no known failure time', () => failedAfterSentNotice(minutesAgo(250), { statusHistory: [] })],
  ['a failed row with resets left', () => failedAfterSentNotice(minutesAgo(250), { failedAutoResetAttempts: FAILED_AUTORESET_CAP - 1 })],
  ['a cancelled failed row', () => failedAfterSentNotice(minutesAgo(250), { cancelledAt: minutesAgo(250) })],
  ['a failed report handler', () => failedAfterSentNotice(minutesAgo(250), { agentType: 'report-handler' })],
  ['a needs_review row parked again after its notice was sent', () => reapedBudgetRow(minutesAgo(250), {
    reviewNotice: { ...parkedJob().reviewNotice, sentAt: minutesAgo(400) },
  })],
])('%s keeps the notice it has', async (_name, makeRow) => {
  vi.stubEnv('SM_FAILED_AUTORESET_DISABLE', '');
  const job = makeRow();
  const before = structuredClone(job);
  const { writeSplit } = mockQueueStore([job]);

  await scheduler.recordMissingReviewNotices({ now: NOW });

  expect(job).toEqual(before);
  expect(writeSplit).not.toHaveBeenCalled();
});

// --- rescheduleIntervalTick: the hold-expiry gap ---
//
// Before this fix, flushDueReviewNotices only ran from inside the ladder's
// own mutate().finally() — so a needs_review row the ladder never touches at
// all (ineligible for isEligibleForNeedsReviewAutoResolve, or every target
// array empty for some other reason) had NO path that ever flushed its
// notice once the hold expired. It would sit `sentAt: null` forever. These
// two tests drive rescheduleIntervalTick itself, through its real (no-DI)
// call to flushDueReviewNotices, rather than calling flushDueReviewNotices
// directly as the tests above do.

test('rescheduleIntervalTick flushes a notice whose hold expired when the ladder found no targets this tick', async () => {
  // status: 'needs_review', no verifierVerdict/autoFixAttempted/failed/
  // quarantined fields anywhere in the queue — autoResetTargets, stuckFailed,
  // exhaustedNeedsReviewTargets and quarantineTargets are all empty, so the
  // ladder's own `if` is false and only the new `else if` can fire this.
  const job = parkedJob({
    reviewNotice: {
      ...parkedJob().reviewNotice,
      firstParkedAt: new Date(Date.now() - 250 * MIN_MS).toISOString(),
    },
  });
  const { readMerged } = mockQueueStore([job]);
  scheduler._setPeriodicReverifyEnabledForTests(false); // keep the unrelated periodic-reverify pass out of this

  try {
    scheduler.rescheduleIntervalTick();
    // rescheduleIntervalTick's else-branch fires flushDueReviewNotices() as
    // fire-and-forget — it is never awaited here. Wait for ITS effect
    // instead of calling flushDueReviewNotices a second time by hand: a
    // manual call would make this test pass even if the tick's own flush
    // call were deleted entirely, which is exactly the bug this test exists
    // to catch.
    await vi.waitFor(() => {
      expect(readMerged).toHaveBeenCalled();
      expect(job.reviewNotice.sentAt).not.toBeNull();
    });
  } finally {
    scheduler._setPeriodicReverifyEnabledForTests(true);
  }
});

test('rescheduleIntervalTick does not flush when no row carries an unsent notice', () => {
  const job = parkedJob({
    reviewNotice: { ...parkedJob().reviewNotice, sentAt: new Date().toISOString() },
  });
  const { readMerged } = mockQueueStore([job]);
  scheduler._setPeriodicReverifyEnabledForTests(false);

  try {
    scheduler.rescheduleIntervalTick();
  } finally {
    scheduler._setPeriodicReverifyEnabledForTests(true);
  }

  // The else-branch's own guard (s.jobs.some(unsent reviewNotice)) is
  // evaluated synchronously against the tick's own snapshot — false here, so
  // flushDueReviewNotices (and the extra queue read it would cost) never runs.
  expect(readMerged).not.toHaveBeenCalled();
});

// The extra row makes the ladder's own branch run (it failed long ago, so
// it is due an automatic reset); alone, the first row takes the other branch.
test.each([
  ['the ladder found no targets', []],
  ['the ladder had a target', [{ slug: 'q', cwd: null, status: 'failed', statusHistory: [{ to: 'failed', at: '2020-01-01T00:00:00.000Z' }] }]],
])('one interval pass records and sends when %s', async (_name, others) => {
  const job = reapedBudgetRow(minutesAgo(250, Date.now()));
  mockQueueStore([job, ...others]);
  scheduler._setPeriodicReverifyEnabledForTests(false);
  try {
    scheduler.rescheduleIntervalTick();
    await vi.waitFor(() => expect(job.reviewNotice?.sentAt).toBeTruthy());
  } finally {
    scheduler._setPeriodicReverifyEnabledForTests(true);
  }
});

test('one interval pass sends the recorded notice of a job that failed for good', async () => {
  vi.stubEnv('SM_FAILED_AUTORESET_DISABLE', '');
  const failedAt = minutesAgo(25, Date.now());
  const job = failedForGoodRow(failedAt, {
    reviewNotice: { ...parkedJob().reviewNotice, cause: 'failed_retries_used_up', firstParkedAt: failedAt },
  });
  mockQueueStore([job, waitingBehind('wait-b', 'failed-a')]);
  scheduler._setPeriodicReverifyEnabledForTests(false);
  try {
    scheduler.rescheduleIntervalTick();
    await vi.waitFor(() => expect(job.reviewNotice.sentAt).toBeTruthy());
    expect(job.status).toBe('failed');
  } finally {
    scheduler._setPeriodicReverifyEnabledForTests(true);
  }
});

test.each([
  ['records a new notice, not yet due,', 10, false],
  ['records and sends a due notice', 25, true],
])('one interval pass %s for a job that failed for good after an earlier message', async (_name, minutes, sent) => {
  vi.stubEnv('SM_FAILED_AUTORESET_DISABLE', '');
  const failedAt = minutesAgo(minutes, Date.now());
  const job = failedAfterSentNotice(failedAt);
  mockQueueStore([job, waitingBehind('wait-b', 'failed-a')]);
  scheduler._setPeriodicReverifyEnabledForTests(false);
  try {
    scheduler.rescheduleIntervalTick();
    await vi.waitFor(() => {
      expect(job.reviewNotice.firstParkedAt).toBe(failedAt);
      expect(Boolean(job.reviewNotice.sentAt)).toBe(sent);
    });
    expect(job.status).toBe('failed');
  } finally {
    scheduler._setPeriodicReverifyEnabledForTests(true);
  }
});
