/**
 * usage-hold-plan-release.test.cjs — one human Run now under a utilization hold
 * releases every plan it dispatched: later automatic ticks keep dispatching that
 * plan's pending rows (dependsOn still applies) while other plans stay held, and
 * the release is dropped once the plan has nothing pending or running.
 * Harness: scheduler-auto-dispatch-hold.test.cjs (temp HOME, spawn recorder).
 * Run: timeout 180 npx vitest run src/main/__tests__/usage-hold-plan-release.test.cjs
 */
'use strict';

import { test, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const prdBody = (deps, planId) => `---\ntitle: Release PRD\ncreatedVia: scheduler-api\nplanId: ${planId}\n${deps.length ? `dependsOn: [${deps.join(', ')}]\n` : ''}---\n\nRelease PRD.\n`;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

let tmpHome;
let originalHome;
let originalMeminfo;
let scheduler;
let createLoadGate;
let billing;
let queueStore;
let schedulerPaths;
let originalFetchUsage;
let spawned = [];
let seq = 0;

function iso(offsetMs) { return new Date(Date.now() + offsetMs).toISOString(); }

function makeProject(name) {
  const cwd = path.join(tmpHome, 'Projects', name);
  const stateDir = path.join(cwd, 'session-manager-operations', 'scheduler', 'state');
  const prdsDir = path.join(cwd, 'session-manager-operations', 'scheduler', 'epics', 'fixture-epic', 'prds');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(prdsDir, { recursive: true });
  const slugDir = path.join(tmpHome, '.claude', 'projects', `fake-project-slug-${name}`);
  fs.mkdirSync(slugDir, { recursive: true });
  fs.writeFileSync(path.join(slugDir, 'transcript.jsonl'), JSON.stringify({ cwd }) + '\n');
  return { cwd, prdsDir, queueFile: path.join(stateDir, 'queue.json') };
}

function writeRows(rows) {
  seq += 1;
  const proj = makeProject(`release-proj-${seq}`);
  const jobs = rows.map((r) => {
    fs.writeFileSync(path.join(proj.prdsDir, `${r.slug}.md`), prdBody(r.dependsOn || [], r.planId), 'utf8');
    return { title: r.slug, status: 'pending', cwd: proj.cwd, dependsOn: [], createdAt: new Date().toISOString(), ...r };
  });
  fs.writeFileSync(proj.queueFile, JSON.stringify({ jobs }));
  queueStore.bustCwdCache();
}

async function heldWeekly() {
  billing.usageCircuit.recordSuccess({});
  billing.fetchUsage = async () => ({
    kind: 'ok',
    data: { usage: { five_hour: { utilization: 10, resets_at: iso(2 * HOUR) }, limits: [
      { kind: 'session', percent: 10, resets_at: iso(2 * HOUR), scope: null },
      { kind: 'weekly_all', percent: 96, resets_at: iso(7 * DAY + HOUR), scope: null },
    ] } },
  });
  await scheduler.refreshNextReset();
}

async function complete(slug) {
  await scheduler._mutateForTests((s) => {
    for (const j of s.jobs) if (j.slug === slug) j.status = 'completed';
  });
}

function rowOf(slug) { return queueStore.readMergedSync().jobs.find((j) => j.slug === slug); }

function auditOf(kind) {
  const p = schedulerPaths.auditLogPath();
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.kind === kind);
}

beforeAll(() => {
  originalHome = process.env.HOME;
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-plan-release-'));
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
  // Pin the CPU load gate open: on a busy host the real gate returns
  // 'load-deferred' and these hold/release assertions never get reached.
  ({ createLoadGate } = require('../lib/scheduler/loadGate.cjs'));
  scheduler._setLoadGateForTests(createLoadGate({
    loadavg: () => [0, 0, 0],
    cores: () => 14,
    cpu: { observe() {}, sample: () => ({ busyFraction: 0, iowaitFraction: 0, windowMs: 61_000 }) },
  }));
  billing = require('../usage.cjs');
  queueStore = require('../lib/scheduler/queueStore.cjs');
  schedulerPaths = require('../lib/scheduler/schedulerPaths.cjs');
  originalFetchUsage = billing.fetchUsage;
  // Never resolves: a spawned row stays running until the test completes it.
  scheduler._setSpawnJobForTests(async (job) => {
    spawned.push(job.slug);
    await scheduler._mutateForTests((s) => { for (const j of s.jobs) if (j.slug === job.slug) j.status = 'running'; });
    return new Promise(() => {});
  });
});

beforeEach(async () => {
  spawned = [];
  await scheduler._mutateForTests((s) => { s.config = { ...(s.config || {}), firePolicy: 'when-available', utilizationThreshold: 90 }; });
});

afterAll(() => {
  scheduler._setSpawnJobForTests(null);
  scheduler._setLoadGateForTests(createLoadGate());
  billing.fetchUsage = originalFetchUsage;
  if (originalMeminfo === undefined) delete process.env.SM_MEMINFO_PATH;
  else process.env.SM_MEMINFO_PATH = originalMeminfo;
  delete process.env.SM_JOB_WORKTREE_DISABLE;
  delete process.env.SM_AUTOFIX_DISABLE;
  delete process.env.SM_CLAUDE_VERSION;
  process.env.HOME = originalHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test('one human press releases a 3-stage plan; an unrelated plan stays held; release cleared after the plan finishes', async () => {
  await heldWeekly();
  const p = `${process.pid}`;
  const s1 = `9501-stage1-${p}`;
  const s2 = `9502-stage2-${p}`;
  const s3 = `9503-stage3-${p}`;
  const other = `9509-other-${p}`;
  writeRows([
    { slug: s1, planId: 'plan-A' },
    { slug: s2, planId: 'plan-A', dependsOn: [s1] },
    { slug: s3, planId: 'plan-A', dependsOn: [s2] },
  ]);

  // Automatic tick: held.
  expect((await scheduler.tickQueue()).reason).toBe('utilization-held');
  expect(spawned).toEqual([]);

  // One human press dispatches stage 1 and releases plan-A.
  await scheduler.runDueJobs({ bypassLoadGate: true, human: true });
  expect(spawned).toEqual([s1]);
  const released = auditOf('usage_hold_plan_released');
  expect(released.at(-1)).toMatchObject({ planIds: ['plan-A'], window: 'weekly_all', percent: 96, threshold: 90 });
  expect(typeof released.at(-1).resetsAt).toBe('string');

  // ac-5: the release lives in persisted machine state (survives a restart).
  const persisted = JSON.parse(fs.readFileSync(schedulerPaths.machineStatePath(), 'utf8'));
  expect(persisted.usageHoldReleases['plan-A']).toMatchObject({ window: 'weekly_all' });
  expect(queueStore.readMergedSync().usageHoldReleases['plan-A']).toBeTruthy();
  // A fresh process (cold module) reads it back from disk.
  vi.resetModules();
  const coldStore = require('../lib/scheduler/queueStore.cjs');
  expect(coldStore.readMergedSync().usageHoldReleases['plan-A']).toMatchObject({ window: 'weekly_all' });

  // An unrelated plan queued after the press.
  writeRows([{ slug: other, planId: 'plan-B' }]);

  // Stage 1 finishes; automatic ticks dispatch stage 2, then stage 3.
  await complete(s1);
  await scheduler.tickQueue();
  expect(spawned).toEqual([s1, s2]);
  expect(rowOf(other).status).toBe('pending');
  expect(rowOf(other).heldReason).toMatch(/^held: usage/);

  await complete(s2);
  await scheduler.tickQueue();
  expect(spawned).toEqual([s1, s2, s3]);
  expect(rowOf(other).status).toBe('pending');

  // Plan finishes: the release is dropped; plan-B still held.
  await complete(s3);
  const r = await scheduler.tickQueue();
  expect(r.reason).toBe('utilization-held');
  expect(spawned).toEqual([s1, s2, s3]);
  expect(queueStore.readMergedSync().usageHoldReleases['plan-A']).toBeUndefined();
});

async function seedRelease(planId, release) {
  await scheduler._mutateForTests((s) => { s.usageHoldReleases = { ...(s.usageHoldReleases || {}), [planId]: { releasedAt: new Date().toISOString(), ...release } }; });
}
const releaseOf = (planId) => queueStore.readMergedSync().usageHoldReleases?.[planId];

test('a release is dropped and its plan held again once its resetsAt passes', async () => {
  await heldWeekly();
  const slug = `9511-reset-${process.pid}`;
  writeRows([{ slug, planId: 'plan-R' }]);
  await seedRelease('plan-R', { window: 'weekly_all', resetsAt: iso(-HOUR) });
  expect((await scheduler.tickQueue()).reason).toBe('utilization-held');
  expect(spawned).toEqual([]);
  expect(releaseOf('plan-R')).toBeUndefined();
  expect(rowOf(slug).heldReason).toMatch(/^held: usage/);
});

test('a release is dropped and its plan held again when the hold window changes', async () => {
  await heldWeekly();
  const slug = `9512-window-${process.pid}`;
  writeRows([{ slug, planId: 'plan-W' }]);
  await seedRelease('plan-W', { window: 'session', resetsAt: iso(DAY) });
  expect((await scheduler.tickQueue()).reason).toBe('utilization-held');
  expect(spawned).toEqual([]);
  expect(releaseOf('plan-W')).toBeUndefined();
  expect(rowOf(slug).heldReason).toMatch(/^held: usage/);
});

test('a released plan whose rows are all dependsOn-blocked records a utilization-held tick', async () => {
  await heldWeekly();
  const p = process.pid;
  const blocker = `9513-blocker-${p}`;
  const blocked = `9514-blocked-${p}`;
  writeRows([{ slug: blocker, planId: 'plan-X' }, { slug: blocked, planId: 'plan-D', dependsOn: [blocker] }]);
  await seedRelease('plan-D', { window: 'weekly_all', resetsAt: iso(7 * DAY + HOUR) });
  const r = await scheduler.tickQueue();
  // tickQueue returns the record recordTick stores as lastTickReason.
  expect(r).toMatchObject({ fired: false, reason: 'utilization-held' });
  expect(spawned).toEqual([]);
  expect(releaseOf('plan-D')).toBeTruthy();
  // Clean up: complete both so later tests start without them pending.
  await complete(blocker); await complete(blocked);
});

test('a manual-fire-policy hold never creates or honors a release', async () => {
  await heldWeekly();
  const slug = `9515-manual-${process.pid}`;
  writeRows([{ slug, planId: 'plan-M' }]);
  await seedRelease('plan-M', { window: 'weekly_all', resetsAt: iso(7 * DAY + HOUR) });
  await scheduler._mutateForTests((s) => { s.config = { ...(s.config || {}), firePolicy: 'manual' }; });
  expect((await scheduler.tickQueue()).reason).toBe('manual-fire-policy');
  expect(spawned).toEqual([]);
  expect(releaseOf('plan-M')).toBeUndefined();
  const before = auditOf('usage_hold_plan_released').length;
  await scheduler.runDueJobs({ bypassLoadGate: true, human: true });
  expect(spawned).toContain(slug);
  expect(auditOf('usage_hold_plan_released').length).toBe(before);
  expect(releaseOf('plan-M')).toBeUndefined();
});

test('a release is dropped when the utilization hold ends', async () => {
  await heldWeekly();
  const p = process.pid;
  const s1 = `9516-end-${p}`;
  writeRows([{ slug: s1, planId: 'plan-E2', dependsOn: [`9517-never-${p}`] }]);
  await seedRelease('plan-E2', { window: 'weekly_all', resetsAt: iso(7 * DAY + HOUR) });
  // Stamp the row as a held tick would, so the unheld tick must actively clear it.
  await scheduler._mutateForTests((s) => {
    for (const j of s.jobs) if (j.slug === s1) j.heldReason = 'held: usage — queue lane: weekly_all at 95%, pause above 90%, resets x; Run now releases the plans it starts';
  });
  expect(rowOf(s1).heldReason).toMatch(/^held: usage/);
  billing.fetchUsage = async () => ({
    kind: 'ok',
    data: { usage: { five_hour: { utilization: 10, resets_at: iso(2 * HOUR) }, limits: [
      { kind: 'session', percent: 10, resets_at: iso(2 * HOUR), scope: null },
      { kind: 'weekly_all', percent: 10, resets_at: iso(7 * DAY + HOUR), scope: null },
    ] } },
  });
  await scheduler.refreshNextReset();
  expect((await scheduler.tickQueue()).reason).not.toBe('utilization-held');
  expect(releaseOf('plan-E2')).toBeUndefined();
  expect(rowOf(s1).heldReason ?? '').not.toMatch(/^held: usage/);
});

test('a released row waiting only for a free slot records the slot-gate reason, not utilization-held', async () => {
  await heldWeekly();
  const slug = `9518-slot-${process.pid}`;
  writeRows([{ slug, planId: 'plan-S' }]);
  await seedRelease('plan-S', { window: 'weekly_all', resetsAt: iso(7 * DAY + HOUR) });
  const sessionSlots = require('../lib/scheduler/sessionSlots.cjs');
  const spy = vi.spyOn(sessionSlots, 'availableFor').mockReturnValue(0);
  try {
    const r = await scheduler.tickQueue();
    expect(r.fired).toBe(false);
    expect(r.reason).toBe('slots-exhausted');
    expect(spawned).toEqual([]);
  } finally {
    spy.mockRestore();
    await complete(slug);
  }
});
