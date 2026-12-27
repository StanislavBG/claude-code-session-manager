'use strict';

import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let tmpHome;
let originalHome;
let cwd;
let appendResponseEventWithReason;

function writeIndex(status) {
  const dir = path.join(cwd, 'session-manager-operations', 'prompt-sessions');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'active-index.json'), JSON.stringify({
    sessions: { e1: { id: 'e1', status } },
    events: { e1: [{ id: 'ev0', promptSessionId: 'e1', kind: 'prompt', at: new Date().toISOString(), text: 'x' }] },
  }));
}

beforeAll(() => {
  originalHome = process.env.HOME;
  tmpHome = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'review-notice-delivery-'));
  process.env.HOME = tmpHome;
  cwd = path.join(tmpHome, 'project');
  fs.mkdirSync(cwd, { recursive: true });
  require('../config.cjs').addAllowedRoot(cwd);
  ({ appendResponseEventWithReason } = require('../promptSessionEvents.cjs'));
});

afterAll(() => {
  process.env.HOME = originalHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test('completed Epic accepted with allowInactive', async () => {
  writeIndex('completed');
  const r = await appendResponseEventWithReason(cwd, 'e1', 'hi', { allowInactive: true, prdSlug: 'p' });
  expect(r).toEqual({ ok: true });
});

test('proposed Epic refused without the flag', async () => {
  writeIndex('proposed');
  const r = await appendResponseEventWithReason(cwd, 'e1', 'hi', {});
  expect(r).toEqual({ ok: false, reason: 'not-active' });
});

test('no-session still refused with the flag', async () => {
  writeIndex('completed');
  const r = await appendResponseEventWithReason(cwd, 'missing', 'hi', { allowInactive: true });
  expect(r).toEqual({ ok: false, reason: 'no-session' });
});

test('allowInactive is not written onto the event', async () => {
  writeIndex('completed');
  await appendResponseEventWithReason(cwd, 'e1', 'hi', { allowInactive: true });
  const data = JSON.parse(fs.readFileSync(path.join(cwd, 'session-manager-operations', 'prompt-sessions', 'active-index.json'), 'utf8'));
  expect(data.events.e1.at(-1)).not.toHaveProperty('allowInactive');
});

describe('a job that stopped after its session closed', () => {
  const EPIC = 'epic-1';
  const SID = 'sid-abc';
  const NOW = Date.parse('2026-10-01T12:00:00.000Z');
  let scheduler;
  let queueStore;
  let needsYouStore;
  let activeIndexPath;
  let epicMirrorPath;
  let prevSchedulerHome;
  let home;
  let root;

  beforeAll(() => {
    scheduler = require('../scheduler.cjs');
    queueStore = require('../lib/scheduler/queueStore.cjs');
    needsYouStore = require('../lib/feedback-remote/needsYouStore.cjs');
    ({ activeIndexPath } = require('../lib/epic/epicMint.cjs'));
    ({ epicMirrorPath } = require('../lib/epic/epicStatusMirror.cjs'));
  });

  beforeEach(() => {
    prevSchedulerHome = process.env.SM_SCHEDULER_HOME;
    home = fs.mkdtempSync(path.join(tmpHome, 'closed-'));
    process.env.SM_SCHEDULER_HOME = home;
    root = path.join(home, 'project');
    fs.mkdirSync(root);
    require('../config.cjs').addAllowedRoot(root);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (prevSchedulerHome === undefined) delete process.env.SM_SCHEDULER_HOME;
    else process.env.SM_SCHEDULER_HOME = prevSchedulerHome;
  });

  const readIndex = () => JSON.parse(fs.readFileSync(activeIndexPath(root), 'utf8'));
  const notes = () => needsYouStore.listNeedsYou({ status: 'open' });

  function closeSession({ archived = true } = {}) {
    fs.mkdirSync(path.dirname(activeIndexPath(root)), { recursive: true });
    fs.writeFileSync(activeIndexPath(root), JSON.stringify({ sessions: {}, events: {}, tombstones: {} }));
    if (!archived) return;
    const at = new Date(NOW).toISOString();
    fs.writeFileSync(epicMirrorPath(root, EPIC), JSON.stringify({
      session: { id: EPIC, cwd: root, claudeSessionId: SID, status: 'completed', completedAt: at },
      events: [{ id: 'e1', promptSessionId: EPIC, kind: 'prompt', at }],
      status: 'completed',
      archivedAt: at,
    }));
  }

  /** A row stopped long past the hold time, so its notice is due. */
  function stoppedJob(overrides = {}) {
    const { cause = 'uncommitted_changes', parkedMinutesAgo = 250, ...rest } = overrides;
    return {
      slug: 'job-a', cwd: root, status: 'needs_review',
      reviewNotice: {
        summary: 'stopped', reportPath: null, cause, epicId: EPIC,
        firstParkedAt: new Date(NOW - parkedMinutesAgo * 60_000).toISOString(), sentAt: null,
      },
      ...rest,
    };
  }

  function useQueue(jobs) {
    vi.spyOn(queueStore, 'readMerged').mockImplementation(async () => ({
      config: {}, jobs, scheduledFor: null, lastRunAt: null, lastDispatchAttemptAt: null,
      paused: null, drain: null, launchBlocks: {}, launchMitigations: {}, invalidJobs: [], unreadableCwds: [],
    }));
    vi.spyOn(queueStore, 'writeSplit').mockResolvedValue(undefined);
  }

  const refusedReopen = () => vi.fn(async () => ({ ok: false, code: 'transcript_missing', message: 'No saved transcript.' }));

  test('the session is reopened by the scheduler and the notice lands in it, once', async () => {
    closeSession();
    const job = stoppedJob();
    useQueue([job]);
    const { reopenEpicWithReason } = require('../lib/epic/epicReopen.cjs');
    const { encodeCwd } = require('../lib/util/encodeCwd.cjs');
    const transcript = path.join(home, '.claude', 'projects', encodeCwd(root), `${SID}.jsonl`);
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(transcript, '{"a":1}\n');
    const reopenSession = vi.fn((args) => reopenEpicWithReason({ ...args, deps: { homeDir: home, createWorktree: async () => null } }));

    await scheduler.flushDueReviewNotices({ reopenSession, now: NOW });
    await scheduler.flushDueReviewNotices({ reopenSession, now: NOW + 60_000 });

    expect(reopenSession).toHaveBeenCalledTimes(1);
    expect(reopenSession.mock.calls[0][0]).toMatchObject({ cwd: root, epicId: EPIC, by: 'scheduler', reason: expect.stringContaining('job-a') });
    expect(readIndex().sessions[EPIC]).toMatchObject({ claudeSessionId: SID, status: 'active' });
    expect(readIndex().events[EPIC].filter((e) => e.prdSlug === 'job-a')).toHaveLength(1);
    expect(job.reviewNotice.sentAt).toBe(new Date(NOW).toISOString());
    expect(await notes()).toEqual([]);
  });

  test.each(['no-session', 'not-active'])('a %s refusal sends the same text and meta again after the reopen', async (reason) => {
    closeSession();
    useQueue([stoppedJob()]);
    const reopenSession = vi.fn(async () => ({ ok: true }));
    const appendResponseEvent = vi.fn().mockResolvedValueOnce({ ok: false, reason }).mockResolvedValue({ ok: true });
    await scheduler.flushDueReviewNotices({ appendResponseEvent, reopenSession, now: NOW });
    expect(reopenSession).toHaveBeenCalledTimes(1);
    expect(appendResponseEvent).toHaveBeenCalledTimes(2);
    expect(appendResponseEvent.mock.calls[1]).toEqual(appendResponseEvent.mock.calls[0]);
  });

  test('any other refusal does not reopen the session', async () => {
    closeSession();
    const job = stoppedJob();
    useQueue([job]);
    const reopenSession = vi.fn();
    await scheduler.flushDueReviewNotices({ appendResponseEvent: async () => ({ ok: false, reason: 'no-events' }), reopenSession, now: NOW });
    expect(reopenSession).not.toHaveBeenCalled();
    expect(job.reviewNotice.sentAt).not.toBeNull();
  });

  test('a write error after the reopen leaves the notice for the next pass', async () => {
    closeSession();
    const job = stoppedJob();
    useQueue([job]);
    const appendResponseEvent = vi.fn().mockResolvedValueOnce({ ok: false, reason: 'no-session' }).mockRejectedValue(new Error('disk'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await scheduler.flushDueReviewNotices({ appendResponseEvent, reopenSession: async () => ({ ok: true }), now: NOW });
    expect(job.reviewNotice).toMatchObject({ sentAt: null, sendErrors: 1 });
  });

  test('a job still inside its hold time does not reopen anything', async () => {
    closeSession();
    const job = stoppedJob({ parkedMinutesAgo: 1 });
    useQueue([job]);
    const reopenSession = vi.fn();
    await scheduler.flushDueReviewNotices({ reopenSession, now: NOW });
    expect(reopenSession).not.toHaveBeenCalled();
    expect(job.reviewNotice.sentAt).toBeNull();
  });

  test.each([
    ['is refused', refusedReopen()],
    ['throws', vi.fn(async () => { throw new Error('No saved transcript.'); })],
  ])('a reopen that %s leaves one Needs you note and marks the notice sent', async (_name, reopenSession) => {
    closeSession();
    const jobs = [stoppedJob(), stoppedJob({ slug: 'job-b' })];
    useQueue(jobs);
    await scheduler.flushDueReviewNotices({ reopenSession, now: NOW });
    await scheduler.flushDueReviewNotices({ reopenSession, now: NOW + 60_000 });

    expect(reopenSession).toHaveBeenCalledTimes(1);
    const open = await notes();
    expect(open).toHaveLength(1);
    expect(open[0].id.startsWith(`${SID}:`)).toBe(true);
    expect(open[0]).toMatchObject({ epicId: EPIC, cwd: root });
    expect(open[0].why).toContain('job-a, job-b');
    expect(open[0].why).toContain('without committing them');
    expect(open[0].why).toContain('No saved transcript.');
    for (const j of jobs) expect(j.reviewNotice.sentAt).toBe(new Date(NOW).toISOString());
  });

  test('two causes in one session end as one note that names the jobs of both', async () => {
    closeSession();
    useQueue([stoppedJob(), stoppedJob({ slug: 'job-b', cause: 'silent_no_op' })]);
    await scheduler.flushDueReviewNotices({ reopenSession: refusedReopen(), now: NOW });
    const open = await notes();
    expect(open).toHaveLength(1);
    expect(open[0].why).toContain('job-a');
    expect(open[0].why).toContain('job-b');
  });

  test('a session with no archive is not reopened: the notice is marked sent, no note', async () => {
    closeSession({ archived: false });
    const job = stoppedJob();
    useQueue([job]);
    const reopenSession = vi.fn();
    await scheduler.flushDueReviewNotices({ reopenSession, now: NOW });
    expect(reopenSession).not.toHaveBeenCalled();
    expect(await notes()).toEqual([]);
    expect(job.reviewNotice.sentAt).toBe(new Date(NOW).toISOString());
  });

  test('a cancelled row never reopens the session', async () => {
    closeSession();
    const job = stoppedJob({ cancelledAt: new Date(NOW).toISOString() });
    useQueue([job]);
    const reopenSession = vi.fn();
    await scheduler.flushDueReviewNotices({ reopenSession, now: NOW });
    expect(reopenSession).not.toHaveBeenCalled();
    expect(await notes()).toEqual([]);
    expect(job.reviewNotice.sentAt).toBe(new Date(NOW).toISOString());
  });
});
