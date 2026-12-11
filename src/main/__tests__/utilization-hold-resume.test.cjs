// Self 2026-12-11: every queued PRD sat held at 36% weekly use with 6 days to
// the reset (paced limit 27%, pause above 90), and the held text ended
// "resets Dec 17", which read as a 6-day wait. Weekly pacing is removed (the
// queue lane reads the pro-rated cap), and a hold names when dispatch resumes
// at current use.
import { test, expect } from 'vitest';
const uh = require('../scheduler/utilizationHold.cjs');
const { usageHoldRowReason } = require('../scheduler.cjs');

const NOW = Date.parse('2026-12-11T17:00:00Z');
const RESET = '2026-12-17T17:00:00Z'; // 6.0 days left
const reading = (percent, resetsAt = RESET) => ({
  known: true, percent, window: 'weekly_all', resetsAt,
  windows: [{ window: 'weekly_all', percent, resetsAt }],
});
const evalQueue = (percent) => uh.evaluateAutoDispatchHold({ firePolicy: 'auto', threshold: 90, reading: reading(percent), now: NOW, lane: 'queue' });

test('36% weekly use with 6 days to reset and pause above 90 does not hold the queue lane', () => {
  expect(evalQueue(36)).toBeNull();
  expect(evalQueue(89)).toBeNull();
});

test('a hold names when dispatch resumes at current use, before the window reset', () => {
  const hold = evalQueue(95); // pro-rated cap ~91.8 with 6 days left
  expect(hold).not.toBeNull();
  const resume = Date.parse(/** @type {string} */ (hold.resumesAt));
  expect(resume).toBeGreaterThan(NOW);
  expect(resume).toBeLessThan(Date.parse(RESET));
  const lim = (t) => uh.proRatedThreshold({ base: 90, window: 'weekly_all', resetsAt: RESET, now: t });
  expect(lim(resume - 2 * 60_000)).toBeLessThanOrEqual(95);
  expect(lim(resume)).toBeGreaterThan(95);
  expect(hold.detail).toContain(`resumes ${hold.resumesAt} at current use`);
  expect(hold.detail.indexOf('resumes')).toBeLessThan(hold.detail.indexOf('window resets'));
  expect(usageHoldRowReason(hold)).toBe(
    `held: usage — weekly_all at 95% ≥ ${Math.round(hold.threshold * 10) / 10}%, resumes ${hold.resumesAt} at current use, window resets ${RESET}`,
  );
});

test('a hold at or above the 99 ceiling only lifts at the reset: no resumesAt', () => {
  const hold = evalQueue(99.5);
  expect(hold.resumesAt).toBeUndefined();
  expect(hold.detail).not.toContain('resumes');
  expect(usageHoldRowReason(hold)).toBe(`held: usage — weekly_all at 99.5% ≥ ${Math.round(hold.threshold * 10) / 10}%, window resets ${RESET}`);
});

test('resumeAtMs covers the script lane too', () => {
  const ms = uh.resumeAtMs({ base: 90, window: 'weekly_all', resetsAt: RESET, now: NOW, percent: 98, lane: 'script' });
  expect(ms).not.toBeNull();
  expect(uh.scriptThreshold({ base: 90, window: 'weekly_all', resetsAt: RESET, now: ms })).toBeGreaterThan(98);
});

test('GET /admin/usage-hold forwards resumesAt only when the hold lifts before the reset', () => {
  const { publicHold } = require('../lib/scheduler/usageHoldRoute.cjs');
  const held = evalQueue(95);
  expect(publicHold(held).resumesAt).toBe(held.resumesAt);
  expect('resumesAt' in publicHold(evalQueue(99.5))).toBe(false);
});
