'use strict';
/**
 * utilizationProRate switch (owner 2026-12-13): off = flat 'pause above' for the
 * hold and health; on = the paced queue lane. 36% weekly at base 90, 6 days left.
 */
import { test, expect, beforeAll, afterEach, afterAll, vi } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// A weekly reset a full week ahead keeps the pro-rated cap at the saved base
// (proRatedThreshold: f >= 1 -> base). The extra hour keeps f >= 1 after the
// milliseconds between building the fixture and reading it (and the 61 s
// half_open advance below); exactly 7 days would pro-rate to 90.0000x.
const WEEK_AHEAD = 7 * DAY + HOUR;

let tmpHome;
let originalHome;
let originalMeminfo;
let scheduler;
let billing;
let queueStore;
let originalFetchUsage;

function iso(offsetMs) { return new Date(Date.now() + offsetMs).toISOString(); }

function okUsage(limits) {
  const session = limits.find((l) => l.kind === 'session');
  return {
    kind: 'ok',
    data: { usage: { five_hour: session ? { utilization: session.percent, resets_at: session.resets_at } : undefined, limits } },
  };
}

function weekly(pct, resetIn = 3 * DAY) {
  return okUsage([
    { kind: 'session', percent: 10, resets_at: iso(2 * HOUR), scope: null },
    { kind: 'weekly_all', percent: pct, resets_at: iso(resetIn), scope: null },
  ]);
}

async function goodReading(usage) {
  billing.usageCircuit.recordSuccess({});
  billing.fetchUsage = async () => usage;
  await scheduler.refreshNextReset();
}

function openCircuit() {
  for (let i = 0; i < 3; i += 1) billing.usageCircuit.recordFailure('x');
  expect(billing.usageCircuit.state()).toBe('open');
}

async function setConfig(firePolicy, utilizationThreshold) {
  await scheduler._mutateForTests((s) => { s.config = { ...(s.config || {}), firePolicy, utilizationThreshold }; });
}

beforeAll(() => {
  originalHome = process.env.HOME;
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-pro-rate-switch-'));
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
  queueStore = require('../lib/scheduler/queueStore.cjs');
  originalFetchUsage = billing.fetchUsage;
});

afterEach(() => {
  billing.fetchUsage = originalFetchUsage;
  vi.useRealTimers();
});

afterAll(() => {
  billing.fetchUsage = originalFetchUsage;
  if (originalMeminfo === undefined) delete process.env.SM_MEMINFO_PATH;
  else process.env.SM_MEMINFO_PATH = originalMeminfo;
  delete process.env.SM_JOB_WORKTREE_DISABLE;
  delete process.env.SM_AUTOFIX_DISABLE;
  delete process.env.SM_CLAUDE_VERSION;
  process.env.HOME = originalHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

const { evaluateTickLiveness } = require('../health.cjs');
const { evaluateAutoDispatchHold } = require('../scheduler/utilizationHold.cjs');

const LAST_RUN = '2026-11-20T00:00:00.000Z';
const NOW = Date.parse(LAST_RUN) + 2 * 3_600_000;
const resetsAt = new Date(NOW + 6 * DAY).toISOString();
const reading = { known: true, percent: 36, window: 'weekly_all', resetsAt, windows: [{ window: 'weekly_all', percent: 36, resetsAt }] };

function queue(proRate) {
  return {
    config: { firePolicy: 'when-available', utilizationThreshold: 90, utilizationProRate: proRate, enabled: true },
    jobs: [{ slug: 'a-job', status: 'pending' }],
    lastRunAt: LAST_RUN,
    paused: null,
    slotCap: 3,
  };
}
const hb = { ts: NOW - 30_000, utilization: 36, utilizationWindow: 'weekly_all', nextReset: resetsAt };

test('queue lane: 36% weekly at base 90 is not held with proRate off, held with it on', () => {
  const ev = (proRate) => evaluateAutoDispatchHold({ firePolicy: 'when-available', threshold: 90, reading, now: NOW, lane: 'queue', proRate });
  expect(ev(undefined)).toBeNull();
  expect(ev(false)).toBeNull();
  const held = ev(true);
  expect(held).toMatchObject({ reason: 'utilization-held', lane: 'queue', percent: 36, baseThreshold: 90 });
  expect(held.threshold).toBeLessThanOrEqual(36);
  expect(held.detail).toMatch(/paced/);
});

test('health: switch off -> not utilization-at-threshold; switch on -> utilization-at-threshold', () => {
  const off = evaluateTickLiveness(queue(false), hb, NOW);
  expect(off?.reason).not.toBe('utilization-at-threshold');
  const on = evaluateTickLiveness(queue(true), hb, NOW);
  expect(on).toMatchObject({ reason: 'utilization-at-threshold' });
});

// Characterization: only a boolean true turns the switch on; anything else is flat.
const SWITCH_CASES = [
  ['string "true"', () => ({ utilizationProRate: 'true' })],
  ['empty config', () => ({})],
  ['config read throws', () => { throw new Error('boom'); }],
];
for (const [name, impl] of SWITCH_CASES) {
  test(`switch off for ${name}: flat 90 for script and queue lanes at 92% weekly`, async () => {
    await goodReading(weekly(92, WEEK_AHEAD));
    const spy = vi.spyOn(queueStore, 'readMachineConfigSync').mockImplementation(impl);
    try {
      expect(scheduler.usageHoldProRate()).toBe(false);
      expect(scheduler.currentScriptJobHold()).toMatchObject({ reason: 'utilization-held', lane: 'script', percent: 92, threshold: 90 });
      expect(scheduler.currentQueueHold()).toMatchObject({ reason: 'utilization-held', lane: 'queue', percent: 92, threshold: 90 });
    } finally {
      spy.mockRestore();
    }
  });
}

test("health: utilizationProRate 'true' (string) is treated as flat", () => {
  const r = evaluateTickLiveness(queue('true'), hb, NOW);
  expect(r?.reason).not.toBe('utilization-at-threshold');
});
