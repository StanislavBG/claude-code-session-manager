/**
 * scheduler-usage-hold-alert.test.cjs — tickBody follows the SCRIPT-lane usage
 * hold and tells the owner once when it starts and once past 24 h: audit
 * 'usage_hold_alert' + 'schedule:stall' toast (kind 'usage-hold'). Nov 29-Dec 3
 * a 4.7-day hold stopped 40 Burrow runs silently.
 * Harness: scheduler-auto-dispatch-hold-audit.test.cjs (temp HOME).
 * Run: timeout 180 npx vitest run src/main/__tests__/scheduler-usage-hold-alert.test.cjs
 */
'use strict';

import { test, expect, beforeAll, beforeEach, afterAll } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MINUTE = 60_000;

let tmpHome; let originalHome; let originalMeminfo;
let scheduler; let billing; let schedulerPaths; let originalFetchUsage;
let sent = []; let auditMark = 0;

const win = { isDestroyed: () => false, webContents: { isDestroyed: () => false, isCrashed: () => false, send: (ch, p) => sent.push({ ch, p }) } };

function minuteReset(offsetMs) { return Math.round((Date.now() + offsetMs) / MINUTE) * MINUTE; }

async function reading(pct, resetMs) {
  const session = { kind: 'session', percent: 10, resets_at: new Date(Date.now() + 2 * HOUR).toISOString(), scope: null };
  const limits = [session, { kind: 'weekly_all', percent: pct, resets_at: new Date(resetMs).toISOString(), scope: null }];
  billing.usageCircuit.recordSuccess({});
  billing.fetchUsage = async () => ({ kind: 'ok', data: { usage: { five_hour: { utilization: 10, resets_at: session.resets_at }, limits } } });
  await scheduler.refreshNextReset();
}

function alerts() {
  const p = schedulerPaths.auditLogPath();
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).slice(auditMark).filter((e) => e.kind === 'usage_hold_alert');
}
function toasts() { return sent.filter((s) => s.ch === 'schedule:stall' && s.p.kind === 'usage-hold'); }
function auditLen() {
  const p = schedulerPaths.auditLogPath();
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).length : 0;
}

beforeAll(() => {
  originalHome = process.env.HOME;
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-usage-hold-alert-'));
  process.env.HOME = tmpHome;
  process.env.SM_JOB_WORKTREE_DISABLE = '1';
  process.env.SM_AUTOFIX_DISABLE = '1';
  process.env.SM_CLAUDE_VERSION = '2.0.0-test';
  fs.mkdirSync(path.join(tmpHome, '.claude', 'session-manager'), { recursive: true });
  fs.mkdirSync(path.join(tmpHome, '.claude', 'projects'), { recursive: true });
  originalMeminfo = process.env.SM_MEMINFO_PATH;
  const ample = path.join(tmpHome, 'meminfo-64gb');
  fs.writeFileSync(ample, 'MemAvailable:    67108864 kB\nSwapTotal:             0 kB\nSwapFree:              0 kB\n');
  process.env.SM_MEMINFO_PATH = ample;
  scheduler = require('../scheduler.cjs');
  billing = require('../usage.cjs');
  schedulerPaths = require('../lib/scheduler/schedulerPaths.cjs');
  originalFetchUsage = billing.fetchUsage;
  scheduler._setSpawnJobForTests(async () => {});
});

beforeEach(async () => {
  await scheduler._mutateForTests((s) => { s.paused = false; s.config = { ...(s.config || {}), firePolicy: 'when-available', utilizationThreshold: 90, utilizationProRate: true }; });
  await reading(10, minuteReset(7 * DAY + HOUR));
  await scheduler.tickQueue();
  scheduler._forgetScriptLaneAlertForTests();
  scheduler.attachWindow(win);
  sent = [];
  auditMark = auditLen();
});

afterAll(() => {
  scheduler.attachWindow(null);
  scheduler._setSpawnJobForTests(null);
  billing.fetchUsage = originalFetchUsage;
  if (originalMeminfo === undefined) delete process.env.SM_MEMINFO_PATH;
  else process.env.SM_MEMINFO_PATH = originalMeminfo;
  delete process.env.SM_JOB_WORKTREE_DISABLE;
  delete process.env.SM_AUTOFIX_DISABLE;
  delete process.env.SM_CLAUDE_VERSION;
  process.env.HOME = originalHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test('hold opens -> one started toast + audit; 24 h later one over-24h naming a Burrow pipeline; restart resends nothing', async () => {
  const reset = minuteReset(7 * DAY + HOUR);
  await reading(100, reset);
  expect(scheduler.currentScriptJobHold()).toBeTruthy();
  const holdKey = `utilization-held|weekly_all|${new Date(reset).toISOString()}`;
  await scheduler.tickQueue();
  await scheduler.tickQueue();
  expect(alerts()).toHaveLength(1);
  expect(alerts()[0]).toMatchObject({ stage: 'started', holdKey, window: 'weekly_all', heldJobs: [] });
  expect(typeof alerts()[0].pending).toBe('number');
  expect(toasts()).toHaveLength(1);
  expect(toasts()[0].p).toMatchObject({ projects: [], kind: 'usage-hold' });
  expect(toasts()[0].p.message).toMatch(/weekly_all/);

  scheduler.noteScriptJobHeld({ cwd: '/home/x/Projects/Burrow', kind: 'task', name: 'daily-pipeline', holdKey });
  scheduler._getOpenScriptHoldForTests().startedAt = new Date(Date.now() - DAY - HOUR).toISOString();
  await scheduler.tickQueue();
  expect(alerts().map((a) => a.stage)).toEqual(['started', 'over-24h']);
  expect(toasts()).toHaveLength(2);
  expect(toasts()[1].p.message).toMatch(/Burrow: daily-pipeline/);
  expect(toasts()[1].p.message).toMatch(/for 25 h/);
  const startedAt = scheduler._getOpenScriptHoldForTests().startedAt;

  // Restart: memory dropped, state file restored.
  scheduler._forgetScriptLaneAlertForTests();
  scheduler.loadSchedulerState();
  expect(scheduler._getOpenScriptHoldForTests().startedAt).toBe(startedAt);
  await scheduler.tickQueue();
  expect(alerts()).toHaveLength(2);
  expect(toasts()).toHaveLength(2);
});

test('paused scheduler still alerts', async () => {
  await scheduler._mutateForTests((s) => { s.paused = true; });
  await reading(100, minuteReset(7 * DAY + 2 * HOUR));
  const r = await scheduler.tickQueue();
  expect(r.reason).toBe('paused');
  expect(alerts()).toHaveLength(1);
  expect(toasts()).toHaveLength(1);
});

test('script-lane alert persists state only on change', async () => {
  const config = require('../config.cjs');
  const real = config.writeJsonSync;
  let writes = 0;
  config.writeJsonSync = (p, ...rest) => {
    if (p === schedulerPaths.schedulerStatePath()) writes++;
    return real.call(config, p, ...rest);
  };
  try {
    await scheduler._mutateForTests((s) => { s.paused = true; });
    await reading(100, minuteReset(7 * DAY + 3 * HOUR));
    const tick = async () => { writes = 0; await scheduler.tickQueue(); return writes; };
    expect(await tick()).toBeGreaterThan(0);
    expect(await tick()).toBe(0);
    scheduler._getOpenScriptHoldForTests().startedAt = new Date(Date.now() - DAY - HOUR).toISOString();
    expect(await tick()).toBeGreaterThan(0);
    expect(alerts().map((a) => a.stage)).toEqual(['started', 'over-24h']);
    expect(await tick()).toBe(0);
    await reading(10, minuteReset(7 * DAY + HOUR));
    expect(await tick()).toBeGreaterThan(0);
    expect(scheduler._getOpenScriptHoldForTests()).toBeNull();
  } finally {
    config.writeJsonSync = real;
  }
});

test('no hold -> no alert; a paced queue hold without a script-lane hold sends nothing', async () => {
  await reading(10, minuteReset(7 * DAY + HOUR));
  await scheduler.tickQueue();
  // 50% on a far reset: over the paced queue line, under the script line.
  await reading(50, minuteReset(7 * DAY + 3 * HOUR));
  expect(scheduler.currentQueueHold()).toBeTruthy();
  expect(scheduler.currentScriptJobHold()).toBeNull();
  await scheduler.tickQueue();
  expect(alerts()).toEqual([]);
  expect(toasts()).toEqual([]);
});

test('manual fire policy never alerts', async () => {
  await scheduler._mutateForTests((s) => { s.config = { ...(s.config || {}), firePolicy: 'manual' }; });
  await reading(10, minuteReset(7 * DAY + HOUR));
  await scheduler.tickQueue();
  expect(alerts()).toEqual([]);
  expect(toasts()).toEqual([]);
});

test('missing window: audit still appended, toast retried on a later tick', async () => {
  scheduler.attachWindow(null);
  await reading(100, minuteReset(7 * DAY + 4 * HOUR));
  await scheduler.tickQueue();
  expect(alerts()).toHaveLength(1);
  expect(toasts()).toHaveLength(0);
  scheduler.attachWindow(win);
  await scheduler.tickQueue();
  expect(alerts()).toHaveLength(1);
  expect(toasts()).toHaveLength(1);
});

test('hold lifts with an unsent toast: kept across restart, sent once a window is alive, then never again', async () => {
  scheduler.attachWindow(null);
  await reading(100, minuteReset(7 * DAY + 5 * HOUR));
  await scheduler.tickQueue();
  expect(alerts()).toHaveLength(1);
  await reading(10, minuteReset(7 * DAY + HOUR));
  await scheduler.tickQueue();
  expect(scheduler._getOpenScriptHoldForTests()).toBeNull();
  expect(toasts()).toHaveLength(0);
  scheduler._forgetScriptLaneAlertForTests();
  scheduler.loadSchedulerState();
  scheduler.attachWindow(win);
  await scheduler.tickQueue();
  expect(toasts()).toHaveLength(1);
  expect(toasts()[0].p.message).toMatch(/^Lifted since this alert: .*weekly_all/);
  scheduler._forgetScriptLaneAlertForTests();
  scheduler.loadSchedulerState();
  await scheduler.tickQueue();
  expect(toasts()).toHaveLength(1);
});

test('a different hold replacing the open one keeps its unsent toast; a crashed window leaves it pending', async () => {
  const crashed = { isDestroyed: () => false, webContents: { isDestroyed: () => false, isCrashed: () => true, send: (ch, p) => sent.push({ ch, p }) } };
  scheduler.attachWindow(null);
  await reading(100, minuteReset(7 * DAY + 6 * HOUR));
  await scheduler.tickQueue();
  const firstKey = scheduler._getOpenScriptHoldForTests().holdKey;
  await reading(100, minuteReset(7 * DAY + 9 * HOUR));
  await scheduler.tickQueue();
  expect(scheduler._getOpenScriptHoldForTests().holdKey).not.toBe(firstKey);
  expect(alerts()).toHaveLength(2);
  scheduler.attachWindow(crashed);
  await scheduler.tickQueue();
  expect(toasts()).toHaveLength(0);
  scheduler.attachWindow(win);
  await scheduler.tickQueue();
  const msgs = toasts().map((t) => t.p.message);
  expect(msgs.filter((m) => m.startsWith('Lifted since this alert: '))).toHaveLength(1);
});

test('open hold with a due stage and a crashed window keeps its unsent toast until a live window sends it once', async () => {
  const crashed = { isDestroyed: () => false, webContents: { isDestroyed: () => false, isCrashed: () => true, send: (ch, p) => sent.push({ ch, p }) } };
  scheduler.attachWindow(crashed);
  await reading(100, minuteReset(7 * DAY + 11 * HOUR));
  await scheduler.tickQueue();
  expect(alerts()).toHaveLength(1);
  expect(toasts()).toHaveLength(0);
  expect(scheduler._getOpenScriptHoldForTests().unsentToast).toBeTruthy();
  scheduler.attachWindow(win);
  await scheduler.tickQueue();
  expect(toasts()).toHaveLength(1);
  expect(scheduler._getOpenScriptHoldForTests().unsentToast).toBeNull();
});
