import { describe, it, expect } from 'vitest';
const { usageHoldRowReason, usageHoldRowStamp, isStaleUsageHoldReason } = require('../scheduler.cjs');

const hold = { reason: 'utilization-held', window: 'weekly_all', percent: 95, threshold: 94.2333, resetsAt: '2026-12-01T00:00:00Z' };

describe('usageHoldRowReason', () => {
  it('formats window, percent, 1-dp threshold and reset', () => {
    expect(usageHoldRowReason(hold)).toBe('held: usage — weekly_all at 95% ≥ 94.2%, window resets 2026-12-01T00:00:00Z');
  });
  it('names when dispatch resumes at current use before the reset', () => {
    expect(usageHoldRowReason({ ...hold, resumesAt: '2026-11-30T03:00:00.000Z' })).toBe('held: usage — weekly_all at 95% ≥ 94.2%, resumes 2026-11-30T03:00:00.000Z at current use, window resets 2026-12-01T00:00:00Z');
  });
});

describe('usageHoldRowStamp', () => {
  const reason = usageHoldRowReason(hold);
  it('replaces a stale plan-review reason on a pending row', () => {
    const row = { slug: 'a', status: 'pending', heldReason: 'held: plan-review — waiting on independent review' };
    expect(usageHoldRowStamp(row, reason, new Set())).toBe(reason);
  });
  it('skips running, non-pending, and already-stamped rows', () => {
    expect(usageHoldRowStamp({ slug: 'a', status: 'pending' }, reason, new Set(['a']))).toBeNull();
    expect(usageHoldRowStamp({ slug: 'b', status: 'running' }, reason, new Set())).toBeNull();
    expect(usageHoldRowStamp({ slug: 'c', status: 'pending', heldReason: reason }, reason, new Set())).toBeNull();
  });
  it('clears only usage reasons once the hold lifts', () => {
    expect(isStaleUsageHoldReason({ heldReason: reason })).toBe(true);
    expect(isStaleUsageHoldReason({ heldReason: 'held: plan-review — x' })).toBe(false);
    expect(isStaleUsageHoldReason({})).toBe(false);
  });
});

describe('usageHoldRowUpdates', () => {
  const { usageHoldRowUpdates } = require('../scheduler.cjs');
  const reason = usageHoldRowReason(hold);
  const none = new Set();
  it('stamps a stale plan-review row under a utilization hold', () => {
    const jobs = [{ slug: 'a', status: 'pending', heldReason: 'held: plan-review — x' }];
    expect(usageHoldRowUpdates(jobs, hold, none)).toEqual([{ slug: 'a', heldReason: reason }]);
  });
  it('leaves preflight and interrupt rows unchanged and omits already-stamped rows', () => {
    const jobs = [
      { slug: 'p', status: 'pending', heldReason: 'waiting on precondition: x exited 1 — re-check at y' },
      { slug: 'i', status: 'pending', heldReason: 'interrupted by a human — waiting for continue' },
      { slug: 's', status: 'pending', heldReason: reason },
    ];
    expect(usageHoldRowUpdates(jobs, hold, none)).toEqual([]);
  });
  it('no hold clears a held: usage row; no stale rows returns []', () => {
    expect(usageHoldRowUpdates([{ slug: 'a', status: 'pending', heldReason: reason }], null, none)).toEqual([{ slug: 'a', heldReason: null }]);
    expect(usageHoldRowUpdates([{ slug: 'a', status: 'pending', heldReason: 'held: plan-review — x' }, { slug: 'b', status: 'pending' }], null, none)).toEqual([]);
  });
  it('a manual-fire-policy hold stamps nothing and clears a held: usage row', () => {
    const jobs = [{ slug: 'a', status: 'pending', heldReason: reason }, { slug: 'b', status: 'pending' }];
    expect(usageHoldRowUpdates(jobs, { reason: 'manual-fire-policy' }, none)).toEqual([{ slug: 'a', heldReason: null }]);
  });
});
