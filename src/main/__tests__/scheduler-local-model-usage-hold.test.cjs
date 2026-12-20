'use strict';
import { test, expect } from 'vitest';
const { localJobsUnderHold, usageHoldRowUpdates, makeJobModelLookup } = require('../scheduler.cjs');

const util = { reason: 'utilization-held', window: 'five_hour', percent: 95, threshold: 90 };
const manual = { reason: 'manual-fire-policy' };
const jobs = [
  { slug: 'a-local', status: 'pending', cwd: '/p', agentType: 'local-dev' },
  { slug: 'b-sonnet', status: 'pending', cwd: '/p', agentType: 'dev-lead' },
  { slug: 'c-broken', status: 'pending', cwd: '/p', agentType: 'broken' },
];
const models = { 'local-dev': 'ollama:gemma3', 'dev-lead': 'sonnet' };
const read = (agentType) => { if (agentType === 'broken') throw new Error('boom'); return models[agentType] ?? null; };

test('utilization hold: local job dispatchable, sonnet + broken held', () => {
  const modelOf = makeJobModelLookup(read);
  expect(localJobsUnderHold(jobs, util, modelOf)).toEqual(['a-local']);
  const updates = usageHoldRowUpdates(jobs, util, new Set(), modelOf).map((u) => u.slug);
  expect(updates).toEqual(['b-sonnet', 'c-broken']);
});

test('manual fire policy: both held, no local exemption', () => {
  const modelOf = makeJobModelLookup(read);
  expect(localJobsUnderHold(jobs, manual, modelOf)).toEqual([]);
  expect(localJobsUnderHold(jobs, null, modelOf)).toEqual([]);
});

test('stale usage stamp on a local row is cleared under a utilization hold', () => {
  const modelOf = makeJobModelLookup(read);
  const rows = [{ ...jobs[0], heldReason: 'held: usage old' }];
  const out = usageHoldRowUpdates(rows, util, new Set(), modelOf);
  expect(out.every((u) => u.heldReason == null)).toBe(true);
});

test('lookup memoises per (cwd, agentType) and defaults to dev-lead', () => {
  let calls = 0;
  const modelOf = makeJobModelLookup((t, d) => { calls++; expect(d.cwd).toBe('/p'); return t === 'dev-lead' ? 'sonnet' : null; });
  modelOf({ cwd: '/p' }); modelOf({ cwd: '/p', agentType: 'dev-lead' }); modelOf({ cwd: '/p' });
  expect(calls).toBe(1);
});

const { usageReleaseDispatch } = require('../scheduler.cjs');
const { pickNextBatch } = require('../lib/scheduler/schedulerBatch.cjs');

const snaps = {
  'snap-local': { name: 'dev-lead', model: 'ollama:gemma3' },
  'snap-sonnet': { name: 'local-dev', model: 'sonnet' },
  'snap-repin': { name: 'other', model: 'sonnet' },
};
const readSnap = (_cwd, id) => snaps[id] ?? null;

test('pinned local snapshot with sonnet persona -> exempt; reverse -> held', () => {
  const modelOf = makeJobModelLookup(read, readSnap);
  const rows = [
    { slug: 'p-local', status: 'pending', cwd: '/p', agentType: 'dev-lead', agentSnapshotId: 'snap-local' },
    { slug: 'p-sonnet', status: 'pending', cwd: '/p', agentType: 'local-dev', agentSnapshotId: 'snap-sonnet' },
  ];
  expect(localJobsUnderHold(rows, util, modelOf)).toEqual(['p-local']);
  expect(usageHoldRowUpdates(rows, util, new Set(), modelOf).map((u) => u.slug)).toEqual(['p-sonnet']);
});

test('re-pin uses persona model; missing snapshot -> held', () => {
  const modelOf = makeJobModelLookup(read, readSnap);
  const rows = [
    { slug: 'r', status: 'pending', cwd: '/p', agentType: 'local-dev', agentSnapshotId: 'snap-repin' },
    { slug: 'm', status: 'pending', cwd: '/p', agentType: 'local-dev', agentSnapshotId: 'gone' },
  ];
  expect(modelOf(rows[0])).toBe('ollama:gemma3');
  expect(localJobsUnderHold(rows, util, modelOf)).toEqual(['r']);
});

test('usageReleaseDispatch -> pickNextBatch picks the local slug, not sonnet', () => {
  const modelOf = makeJobModelLookup(read, readSnap);
  const rows = [
    { slug: 'x-local', status: 'pending', cwd: '/p', agentType: 'dev-lead', agentSnapshotId: 'snap-local' },
    { slug: 'y-sonnet', status: 'pending', cwd: '/p', agentType: 'dev-lead' },
  ];
  const out = usageReleaseDispatch({ jobs: rows, hold: util, releasedPlans: new Set(), running: new Set(), modelOf });
  expect(out.localSlugs).toEqual(['x-local']);
  expect(out.logLine).toContain('x-local');
  expect(out.logLine).not.toContain('[]');
  expect(out.logLine).not.toContain('released plan(s)');
  const { batch } = pickNextBatch(rows, new Set(), 4, { heldSlugs: out.heldSlugs, now: Date.now() });
  const slugs = batch.map((j) => (typeof j === 'string' ? j : j.slug));
  expect(slugs).toContain('x-local');
  expect(slugs).not.toContain('y-sonnet');
});

test('manual fire policy: pinned-local row not exempt; only stale-stamp clears', () => {
  const modelOf = makeJobModelLookup(read, readSnap);
  const rows = [
    { slug: 'x-local', status: 'pending', cwd: '/p', agentType: 'dev-lead', agentSnapshotId: 'snap-local' },
    { slug: 'z', status: 'pending', cwd: '/p', agentType: 'dev-lead', heldReason: 'held: usage old' },
  ];
  expect(localJobsUnderHold(rows, manual, modelOf)).toEqual([]);
  expect(usageHoldRowUpdates(rows, manual, new Set(), modelOf)).toEqual([{ slug: 'z', heldReason: null }]);
});

test('usageReleaseDispatch logLine names only released plans when no local slugs', () => {
  const rows = [{ slug: 'p1', planId: 'plan-a', status: 'pending', cwd: '/p', agentType: 'dev-lead' }];
  const out = usageReleaseDispatch({ jobs: rows, hold: util, releasedPlans: new Set(['plan-a']), running: new Set(), modelOf: () => null });
  expect(out.logLine).toContain('plan-a');
  expect(out.logLine).not.toContain('[]');
  expect(out.logLine).not.toContain('local-model job(s)');
});
