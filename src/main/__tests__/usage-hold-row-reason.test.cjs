const s = require('../scheduler.cjs');
const hold = { reason: 'utilization-held', window: 'weekly_all', percent: 42, threshold: 32.34, resetsAt: '2026-12-14T00:00:00Z' };

test('queue-lane hold names lane, pause above and Run now', () => {
  const r = s.usageHoldRowReason({ ...hold, lane: 'queue' }, 'p-1');
  expect(r).toBe('held: usage — queue lane: weekly_all at 42%, pause above 32.3%, resets 2026-12-14T00:00:00Z; Run now releases this plan');
});

test('hold without lane defaults to queue; no plan id → raise pause above', () => {
  expect(s.usageHoldRowReason(hold)).toBe('held: usage — queue lane: weekly_all at 42%, pause above 32.3%, resets 2026-12-14T00:00:00Z; raise pause above');
  expect(s.usageHoldRowReason({ ...hold, lane: 'script' }, 'x')).toContain('script lane');
});

test('stale/stamp helpers match old and new formats', () => {
  const oldR = 'held: usage — weekly_all at 42% ≥ 32.3%, resets 2026-12-14T00:00:00Z';
  const newR = s.usageHoldRowReason(hold, 'a');
  for (const r of [oldR, newR]) expect(s.isStaleUsageHoldReason({ heldReason: r })).toBe(true);
  const run = new Set();
  expect(s.usageHoldRowStamp({ slug: 'a', status: 'pending', heldReason: oldR }, newR, run)).toBe(newR);
  expect(s.usageHoldRowStamp({ slug: 'a', status: 'pending', heldReason: newR }, newR, run)).toBe(null);
  expect(s.usageHoldRowUpdates([{ slug: 'a', status: 'pending', heldReason: newR }], hold, run)).toEqual([]);
});
