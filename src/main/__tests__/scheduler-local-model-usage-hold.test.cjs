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
