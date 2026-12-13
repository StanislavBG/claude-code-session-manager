'use strict';
/**
 * Pro-rated 'pause above' callers (PRD 4503): health's held check reads the
 * same pro-rated threshold as scheduler/utilizationHold.cjs, not the flat cap.
 */
import { test } from 'vitest';
const assert = require('node:assert/strict');
const { evaluateTickLiveness } = require('../health.cjs');
const { proRatedThreshold, pacedThreshold } = require('../scheduler/utilizationHold.cjs');

const DAY = 86_400_000;
const LAST_RUN = '2026-11-20T00:00:00.000Z';
const NOW = Date.parse(LAST_RUN) + 2 * 3_600_000; // tick silent 2 h

function queue() {
  return {
    config: { firePolicy: 'when-available', utilizationThreshold: 90, utilizationProRate: true, enabled: true },
    jobs: [{ slug: 'a-job', status: 'pending' }],
    lastRunAt: LAST_RUN,
    paused: null,
    slotCap: 3,
  };
}

const HOUR = 3_600_000;

function heartbeat(utilization, daysLeft, window = 'weekly_all') {
  return {
    ts: NOW - 30_000,
    utilization,
    utilizationWindow: window,
    nextReset: new Date(NOW + daysLeft * DAY).toISOString(),
  };
}

/** A five_hour (session) heartbeat: the queue lane is pro-rated there, never paced. */
function sessionHeartbeat(utilization, hoursLeft) {
  return heartbeat(utilization, hoursLeft * HOUR / DAY, 'five_hour');
}

test('five_hour 92% with 40 min left is not held (pro-rated cap is 99)', () => {
  const r = evaluateTickLiveness(queue(), sessionHeartbeat(92, 40 / 60), NOW);
  assert.notStrictEqual(r.reason, 'utilization-at-threshold');
  assert.strictEqual(r.stalled, true);
});

test('weekly_all 93% with 6 days left is held (effective cap about 91.8)', () => {
  const hb = heartbeat(93, 6);
  const cap = proRatedThreshold({ base: 90, window: hb.utilizationWindow, resetsAt: hb.nextReset, now: NOW });
  assert.ok(Math.abs(cap - 91.8) < 0.01, `cap ${cap}`);
  const r = evaluateTickLiveness(queue(), hb, NOW);
  assert.strictEqual(r.stalled, false);
  assert.strictEqual(r.reason, 'utilization-at-threshold');
});

test('five_hour 91% with 4 h left is not held (below the pro-rated cap, above the flat base)', () => {
  const hb = sessionHeartbeat(91, 4);
  const cap = pacedThreshold({ base: 90, window: hb.utilizationWindow, resetsAt: hb.nextReset, now: NOW });
  assert.ok(cap > 91, `cap ${cap}`);
  const r = evaluateTickLiveness(queue(), hb, NOW);
  assert.strictEqual(r.stalled, true);
});

test('weekly 40% is paced-held (queue lane) while five_hour 60% binds: utilizationHold names the weekly window', () => {
  const weeklyReset = new Date(NOW + 4 * DAY).toISOString();
  const hb = {
    ...sessionHeartbeat(60, 4),
    utilizationHold: { window: 'weekly_all', percent: 40, threshold: 51, baseThreshold: 90, resetsAt: weeklyReset },
  };
  // The binding window alone would not hold: 60% is under the five_hour cap.
  assert.ok(pacedThreshold({ base: 90, window: hb.utilizationWindow, resetsAt: hb.nextReset, now: NOW }) > 60);
  const r = evaluateTickLiveness(queue(), hb, NOW);
  assert.strictEqual(r.stalled, false);
  assert.strictEqual(r.reason, 'utilization-at-threshold');
  assert.strictEqual(r.window, 'weekly_all');
  assert.strictEqual(r.utilization, 40);
  assert.strictEqual(r.nextReset, weeklyReset);
  assert.strictEqual(r.longHold, true);
});

test('a utilizationHold whose reset already passed is ignored; the binding window decides', () => {
  const hb = {
    ...sessionHeartbeat(60, 4),
    utilizationHold: { window: 'weekly_all', percent: 40, threshold: 51, resetsAt: new Date(NOW - HOUR).toISOString() },
  };
  assert.strictEqual(evaluateTickLiveness(queue(), hb, NOW).stalled, true);
});

test('no utilizationHold: weekly 55% with 4 days left is held on the paced cap (51), not the pro-rated one', () => {
  const hb = heartbeat(55, 4);
  const paced = pacedThreshold({ base: 90, window: hb.utilizationWindow, resetsAt: hb.nextReset, now: NOW });
  assert.ok(Math.abs(paced - 51) < 0.01, `paced ${paced}`);
  assert.ok(proRatedThreshold({ base: 90, window: hb.utilizationWindow, resetsAt: hb.nextReset, now: NOW }) > 55);
  const r = evaluateTickLiveness(queue(), hb, NOW);
  assert.strictEqual(r.stalled, false);
  assert.strictEqual(r.reason, 'utilization-at-threshold');
  assert.strictEqual(r.window, 'weekly_all');
});
