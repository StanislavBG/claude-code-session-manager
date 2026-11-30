import { describe, it, expect } from 'vitest';
const { usageHoldRowReason, usageHoldRowStamp, isStaleUsageHoldReason } = require('../scheduler.cjs');

const hold = { reason: 'utilization-held', window: 'weekly_all', percent: 95, threshold: 94.2333, resetsAt: '2026-12-01T00:00:00Z' };

describe('usageHoldRowReason', () => {
  it('formats window, percent, 1-dp threshold and reset', () => {
    expect(usageHoldRowReason(hold)).toBe('held: usage — weekly_all at 95% ≥ 94.2%, resets 2026-12-01T00:00:00Z');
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
