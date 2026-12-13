'use strict';
/**
 * utilizationProRate switch (owner 2026-12-13): off = flat 'pause above' for the
 * hold and health; on = the paced queue lane. 36% weekly at base 90, 6 days left.
 */
import { test, expect } from 'vitest';
const { evaluateTickLiveness } = require('../health.cjs');
const { evaluateAutoDispatchHold } = require('../scheduler/utilizationHold.cjs');

const DAY = 86_400_000;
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
