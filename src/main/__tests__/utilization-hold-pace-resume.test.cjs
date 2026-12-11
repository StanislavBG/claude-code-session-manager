// Self 2026-12-11: every queued PRD sat held at 36% weekly use with 6 days to
// the reset (paced limit 27%, pause above 90), and the held text ended
// "resets Dec 17", which read as a 6-day wait. The paced lane now starts with
// 35 points of headroom, and a hold names when dispatch resumes at current use.
import { test, expect } from 'vitest';
const uh = require('../scheduler/utilizationHold.cjs');
const { usageHoldRowReason } = require('../scheduler.cjs');

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-11T17:00:00Z');
const RESET = '2026-12-17T17:00:00Z'; // 6.0 days left
const reading = (percent, resetsAt = RESET) => ({
  known: true, percent, window: 'weekly_all', resetsAt,
  windows: [{ window: 'weekly_all', percent, resetsAt }],
});

test('36% weekly use with 6 days to reset and pause above 90 does not hold the queue lane', () => {
  expect(uh.evaluateAutoDispatchHold({ firePolicy: 'auto', threshold: 90, reading: reading(36), now: NOW, lane: 'queue' })).toBeNull();
  // the reported Dec 11 reading: 6.0 days left -> limit well above 36
  expect(uh.pacedThreshold({ base: 90, window: 'weekly_all', resetsAt: RESET, now: NOW })).toBeGreaterThan(44);
});

test('the pace line starts at PACE_SLACK and is still pro-rated-capped', () => {
  expect(uh.PACE_SLACK).toBe(35);
  const atReset = uh.pacedThreshold({ base: 90, window: 'weekly_all', resetsAt: new Date(NOW + 7 * DAY).toISOString(), now: NOW });
  expect(atReset).toBeCloseTo(35, 5);
});

test('a paced hold names when dispatch resumes at current use, before the window reset', () => {
  const hold = uh.evaluateAutoDispatchHold({ firePolicy: 'auto', threshold: 90, reading: reading(60), now: NOW, lane: 'queue' });
  expect(hold).not.toBeNull();
  const resume = Date.parse(/** @type {string} */ (hold.resumesAt));
  expect(resume).toBeGreaterThan(NOW);
  expect(resume).toBeLessThan(Date.parse(RESET));
  // limit just before resume is <= 70, at resume it is > 70
  const lim = (t) => uh.pacedThreshold({ base: 90, window: 'weekly_all', resetsAt: RESET, now: t });
  expect(lim(resume - 2 * 60_000)).toBeLessThanOrEqual(60);
  expect(lim(resume)).toBeGreaterThan(60);
  expect(hold.detail).toContain(`resumes ${hold.resumesAt} at current use`);
  expect(hold.detail.indexOf('resumes')).toBeLessThan(hold.detail.indexOf('window resets'));
  expect(usageHoldRowReason(hold)).toBe(
    `held: usage — weekly_all at 60% ≥ ${Math.round(hold.threshold * 10) / 10}%, resumes ${hold.resumesAt} at current use, window resets ${RESET}`,
  );
});

test('a hold at or above the 99 ceiling only lifts at the reset: no resumesAt', () => {
  const hold = uh.evaluateAutoDispatchHold({ firePolicy: 'auto', threshold: 90, reading: reading(99.5), now: NOW, lane: 'queue' });
  expect(hold.resumesAt).toBeUndefined();
  expect(hold.detail).not.toContain('resumes');
  expect(usageHoldRowReason(hold)).toBe(`held: usage — weekly_all at 99.5% ≥ ${Math.round(hold.threshold * 10) / 10}%, window resets ${RESET}`);
});

test('resumeAtMs covers the pro-rated (usage) lane too', () => {
  const ms = uh.resumeAtMs({ base: 90, window: 'weekly_all', resetsAt: RESET, now: NOW, percent: 95, lane: 'usage' });
  expect(ms).not.toBeNull();
  expect(uh.proRatedThreshold({ base: 90, window: 'weekly_all', resetsAt: RESET, now: ms })).toBeGreaterThan(95);
});

test('GET /admin/usage-hold forwards resumesAt only when the hold lifts before the reset', () => {
  const { publicHold } = require('../lib/scheduler/usageHoldRoute.cjs');
  const paced = uh.evaluateAutoDispatchHold({ firePolicy: 'auto', threshold: 90, reading: reading(60), now: NOW, lane: 'queue' });
  expect(publicHold(paced).resumesAt).toBe(paced.resumesAt);
  const capped = uh.evaluateAutoDispatchHold({ firePolicy: 'auto', threshold: 90, reading: reading(99.5), now: NOW, lane: 'queue' });
  expect('resumesAt' in publicHold(capped)).toBe(false);
});
