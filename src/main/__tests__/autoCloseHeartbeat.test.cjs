/**
 * autoCloseHeartbeat.test.cjs — the 60 s heartbeat starts the auto-close sweep
 * at most every 5 minutes, never in the first 5 minutes after boot, never on an
 * unreadable queue, and survives a sweep that throws.
 *
 * Run: timeout 120 npx vitest run src/main/__tests__/autoCloseHeartbeat.test.cjs
 */
'use strict';

import { test, expect, beforeEach, afterEach, vi } from 'vitest';
const fs = require('node:fs');
const path = require('node:path');
const schedulerPaths = require('../lib/scheduler/schedulerPaths.cjs');
const { auditLogPath } = require('../lib/telemetry/auditLog.cjs');
const { isTabBusy } = require('../chatRunner.cjs');
const scheduler = require('../scheduler.cjs');

const MIN = 60_000;
const BOOT = Date.parse(scheduler.SCHEDULER_BOOTED_AT);
const CHANNEL = 'promptSessions:agentRequest';
// The audit log is shared by the whole test run: find our lines by a unique id.
const EPIC = 'auto-close-heartbeat-epic';

let sweep;
let errorLog;
const beat = (minutes, over = {}) => scheduler.heartbeatTick({
  readQueueSync: () => ({ jobs: [], paused: null }),
  drainHeldSchedulerTurns: () => {},
  recoverOrphanReports: () => {},
  now: () => BOOT + minutes * MIN,
  runAutoCloseSweep: sweep,
  ...over,
});
const audits = () => (fs.existsSync(auditLogPath()) ? fs.readFileSync(auditLogPath(), 'utf8') : '')
  .split('\n').filter(Boolean).map((l) => JSON.parse(l))
  .filter((r) => r.kind === 'session_auto_close_requested' && r.epicId === EPIC);

beforeEach(() => {
  fs.mkdirSync(path.dirname(schedulerPaths.heartbeatPath()), { recursive: true });
  scheduler._resetAutoCloseSweepForTests();
  sweep = vi.fn(async () => ({ asked: [] }));
  errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  scheduler.attachWindow(null);
  vi.restoreAllMocks();
});

test('no sweep in the first 5 minutes after the app starts', () => {
  for (const m of [0, 1, 4.99]) beat(m);
  expect(sweep).not.toHaveBeenCalled();
  beat(5);
  expect(sweep).toHaveBeenCalledTimes(1);
});

test('at most one sweep every 5 minutes', () => {
  for (let m = 5; m <= 15; m += 1) beat(m);
  expect(sweep).toHaveBeenCalledTimes(3); // 5, 10, 15
});

test('an unreadable queue skips the sweep and does not use up the interval', () => {
  beat(5, { readQueueSync: () => ({ jobs: [], unreadable: true, paused: null }) });
  beat(6, { readQueueSync: () => { throw new Error('boom-queue'); } });
  expect(sweep).not.toHaveBeenCalled();
  beat(7);
  expect(sweep).toHaveBeenCalledTimes(1);
});

test.each([
  ['throws', () => { throw new Error('boom-sweep'); }],
  ['rejects', async () => { throw new Error('boom-sweep'); }],
])('a sweep that %s does not fail the heartbeat and is retried after the interval', async (_name, impl) => {
  sweep.mockImplementation(impl);
  const entry = beat(5);
  expect(entry.degraded).toBeUndefined();
  expect(entry.counts).toBeDefined();
  await new Promise((r) => setImmediate(r));
  expect(errorLog.mock.calls.some((c) => c.some((a) => a?.message === 'boom-sweep'))).toBe(true);
  beat(6);
  expect(sweep).toHaveBeenCalledTimes(1);
  beat(10);
  expect(sweep).toHaveBeenCalledTimes(2);
});

test('the heartbeat does not wait for a sweep that never ends', () => {
  sweep.mockImplementation(() => new Promise(() => {}));
  expect(beat(5).counts).toBeDefined();
});

test('the sweep gets the queue already read and the real busy check', () => {
  const jobs = [];
  const readQueueSync = vi.fn(() => ({ jobs, paused: null }));
  beat(5, { readQueueSync });
  const deps = sweep.mock.calls[0][0];
  expect(deps.loadJobs()).toBe(jobs);
  expect(readQueueSync).toHaveBeenCalledTimes(1);
  expect(deps.isTabBusy).toBe(isTabBusy);
});

test('a request goes to the main window and writes one audit event with the waiting slugs', () => {
  const jobs = [
    { slug: '2-wait', cwd: '/p', epicId: EPIC, status: 'pending', preflightHold: { reason: 'red' } },
    { slug: '3-after', cwd: '/p', epicId: EPIC, status: 'pending', dependsOn: ['2-wait'] },
    { slug: '4-other', cwd: '/p', epicId: 'e2', status: 'pending', preflightHold: { reason: 'red' } },
    { slug: '1-done', cwd: '/p', epicId: EPIC, status: 'completed' },
  ];
  const send = vi.fn();
  beat(5, { readQueueSync: () => ({ jobs, paused: null }) });
  const { sendToRenderer } = sweep.mock.calls[0][0];
  const request = { action: 'complete-waiting', cwd: '/p', epicId: EPIC };

  // No window: the sweep is told that nobody was asked, and nothing is recorded.
  expect(sendToRenderer(CHANNEL, request)).toBe(false);
  expect(audits()).toEqual([]);

  scheduler.attachWindow({ isDestroyed: () => false, webContents: { isDestroyed: () => false, send } });
  expect(sendToRenderer(CHANNEL, request)).toBe(true);
  expect(send.mock.calls.filter((c) => c[0] === CHANNEL)).toEqual([[CHANNEL, request]]);
  expect(audits()).toEqual([expect.objectContaining({ cwd: '/p', epicId: EPIC, waiting: ['2-wait', '3-after'] })]);
});
