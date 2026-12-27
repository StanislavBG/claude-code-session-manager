/**
 * scheduler-stop-timers.test.cjs — stop() ends the usage poll: no poll starts after it and
 * none is armed again, also when a poll was in flight. A leftover poll runs the reaper over
 * whatever queue exists by then. stop() also clears the maintenance and heartbeat intervals.
 * Runs the real init() in a temp HOME.
 *
 * Run: timeout 120 npx vitest run src/main/__tests__/scheduler-stop-timers.test.cjs
 */

'use strict';

import { test, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: realSleep } = require('node:timers/promises');
const { USAGE_REFRESH_INTERVAL_MS, POLL_INTERVAL_MS } = require('../lib/scheduler/schedulerConfig.cjs');

const ENV_KEYS = ['HOME', 'SM_AUTOFIX_DISABLE', 'SM_WORKTREE_ROOT'];
const READING = { kind: 'ok', data: { usage: { five_hour: { utilization: 1, resets_at: null } } } };
const savedEnv = {};
let tmpHome;
let scheduler;
let billing;
let polls; // only pollLoop() asks usageMeterApplicable(), once per poll
let fetchUsage;

beforeAll(() => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  tmpHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-stop-timers-')));
  process.env.HOME = tmpHome;
  process.env.SM_AUTOFIX_DISABLE = '1';
  process.env.SM_WORKTREE_ROOT = path.join(tmpHome, 'worktrees');
  scheduler = require('../scheduler.cjs');
  if (!scheduler.PRDS_DIR.startsWith(tmpHome)) throw new Error('refusing to run outside the temp HOME');
  billing = require('../usage.cjs');
  scheduler._setPeriodicReverifyEnabledForTests(false);
});

beforeEach(() => {
  polls = vi.spyOn(billing, 'usageMeterApplicable').mockReturnValue(true);
  fetchUsage = vi.spyOn(billing, 'fetchUsage').mockResolvedValue(READING);
  // Follows the real clock, so timers used by real file work still fire; tests jump it to the next poll.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
});

afterEach(async () => {
  scheduler.stop();
  vi.useRealTimers();
  await scheduler.whenIdle();
  vi.restoreAllMocks();
});

afterAll(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

/** Waits in real time, without moving the poll clock ahead. */
async function until(check) {
  const end = Date.now() + 20_000;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await realSleep(10);
  }
}

/** Jumps past the next poll twice; a poll that starts gets real time to be counted. */
async function expectNoFurtherPoll() {
  const before = polls.mock.calls.length;
  for (let i = 0; i < 2; i += 1) {
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS + USAGE_REFRESH_INTERVAL_MS);
    await realSleep(500);
  }
  expect(polls.mock.calls.length).toBe(before);
}

test('init() then stop(): the armed poll never runs; a later init() arms it again', async () => {
  await scheduler.init();
  scheduler.stop();
  await expectNoFurtherPoll();
  expect(polls).not.toHaveBeenCalled();

  await scheduler.init();
  await vi.advanceTimersByTimeAsync(USAGE_REFRESH_INTERVAL_MS);
  await until(() => polls.mock.calls.length === 1);
}, 60_000);

test('a running row put on the queue after stop() is not reaped by a leftover poll', async () => {
  await scheduler.init();
  scheduler.stop();
  const cwd = path.join(tmpHome, 'repo');
  const slug = `6946-stop-timers-${process.pid}`;
  const runDir = path.join(require('../lib/scheduler/schedulerPaths.cjs').runsDir(), 'run-1');
  const projDir = path.join(tmpHome, '.claude', 'projects', 'fake');
  for (const d of [cwd, runDir, projDir]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(projDir, 'session.jsonl'), `${JSON.stringify({ cwd })}\n`);
  require('../lib/activeSessions.cjs').__resetProjectCwdCacheForTests();
  require('../config.cjs').addAllowedRoot(cwd);
  // Dead pid, fresh log: app start adopts such a row, the reaper ends it.
  fs.writeFileSync(path.join(runDir, `${slug}.log`), '{"type":"system"}\n');
  await scheduler._mutateForTests((state) => {
    state.jobs = [{ slug, cwd, status: 'running', runId: 'run-1', startedAt: new Date().toISOString(), runtime: { pid: 2 ** 22 + 1, runId: 'run-1', cwd } }];
    state.paused = { reason: 'rate_limit', since: new Date().toISOString(), resumeAt: new Date(Date.now() + 3600_000).toISOString() };
  });
  try {
    await vi.advanceTimersByTimeAsync(USAGE_REFRESH_INTERVAL_MS);
    await realSleep(1000);
    const row = (await scheduler.readQueue()).jobs.find((j) => j.slug === slug);
    expect(row?.status).toBe('running');
  } finally {
    await scheduler._mutateForTests((state) => { state.jobs = []; state.paused = null; });
  }
}, 60_000);

test('stop() during a poll: the poll ends without arming the next one', async () => {
  await scheduler.init();
  let answer;
  const fetchesAtBoot = fetchUsage.mock.calls.length;
  fetchUsage.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
  await vi.advanceTimersByTimeAsync(USAGE_REFRESH_INTERVAL_MS);
  await until(() => fetchUsage.mock.calls.length > fetchesAtBoot);
  expect(polls).toHaveBeenCalledTimes(1);

  scheduler.stop();
  fetchUsage.mockResolvedValue(READING);
  answer(READING);
  await realSleep(500); // the poll finishes here
  await expectNoFurtherPoll();
}, 60_000);

test('a poll left over from before stop() does not add a second poll chain after init()', async () => {
  await scheduler.init();
  let answer;
  const fetchesAtBoot = fetchUsage.mock.calls.length;
  fetchUsage.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
  await vi.advanceTimersByTimeAsync(USAGE_REFRESH_INTERVAL_MS);
  await until(() => fetchUsage.mock.calls.length > fetchesAtBoot);

  scheduler.stop();
  fetchUsage.mockResolvedValue(READING);
  await scheduler.init();
  answer(READING);
  await realSleep(500);
  polls.mockClear();
  await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
  await until(() => polls.mock.calls.length > 0);
  await realSleep(500);
  expect(polls).toHaveBeenCalledTimes(1);
}, 60_000);

test('stop() clears the maintenance and heartbeat intervals; a later init() arms both again', async () => {
  const { REVERIFY_INTERVAL_MS } = require('../scheduler/reviewLadder.cjs'); // here: it must load after HOME is set
  const setSpy = vi.spyOn(globalThis, 'setInterval');
  const clearSpy = vi.spyOn(globalThis, 'clearInterval');
  // Other code may use the same delays, so the tick each callback runs is matched too.
  const armed = (tickName, delay) => {
    const cleared = new Set(clearSpy.mock.calls.map(([handle]) => handle));
    return setSpy.mock.calls
      .map(([fn, ms], i) => ({ fn, ms, handle: setSpy.mock.results[i].value }))
      .filter(({ fn, ms, handle }) => ms === delay && String(fn).includes(tickName) && !cleared.has(handle))
      .length;
  };
  const armedNow = () => ({
    maintenance: armed('rescheduleIntervalTick', REVERIFY_INTERVAL_MS),
    heartbeat: armed('heartbeatTick', 60_000),
  });

  await scheduler.init();
  expect(armedNow()).toEqual({ maintenance: 1, heartbeat: 1 });

  scheduler.stop();
  expect(armedNow()).toEqual({ maintenance: 0, heartbeat: 0 });

  await scheduler.init();
  expect(armedNow()).toEqual({ maintenance: 1, heartbeat: 1 });
}, 60_000);
