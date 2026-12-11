/**
 * utilizationHold.simulation.test.cjs — hour-by-hour model of one weekly
 * window: the queue lane spends to the pro-rated cap (no weekly pacing since
 * 2026-12-11, owner: spend the subscription, do not ration it); the script
 * lane keeps its reserve band above it. Pure: no timers, no fs.
 *
 * Measured sources: queue burn ~3 points/h (2026-11-24); non-queue burn ~0.26
 * points/h (2026-12-10/11, queue held, nothing running).
 *
 * Known trade-off, accepted with the pacing removal: in this model the queue
 * reaches the cap in about 30 h, and chat use then carries the meter past the
 * script line, so script-started daily jobs are held for days late in the week
 * (the 2026-11-28 incident shape). The paced lane that prevented it was removed.
 *
 * Run: timeout 120 npx vitest run src/main/scheduler/__tests__/utilizationHold.simulation.test.cjs
 */
'use strict';

import { test, expect } from 'vitest';
const utilizationHold = require('../utilizationHold.cjs');

const HOUR = 3600 * 1000;
const WEEK_HOURS = 168;
const BASE = 90;
const QUEUE_BURN = 3; // points/h while the queue runs (measured 2026-11-24)
const OWNER_RATE = 0.35; // non-queue points/h: measured ~0.26 2026-12-10/11, plus margin
const SCRIPT_BURN = 0.05; // points/h of script-started daily jobs
const RESET = '2026-12-10T17:00:00Z';
const R = Date.parse(RESET);

function simulate() {
  let meter = 0;
  let queueHeldFirstAt = null;
  let scriptHeldFirstAt = null;
  for (let h = 0; h < WEEK_HOURS; h++) {
    const now = R - (WEEK_HOURS - h) * HOUR;
    const reading = { percent: meter, window: 'weekly_all', resetsAt: RESET, known: true, windows: null };
    const ev = (lane) => utilizationHold.evaluateAutoDispatchHold({ firePolicy: 'auto', threshold: BASE, reading, now, lane });
    const queueHeld = ev('queue') !== null;
    const scriptHeld = ev('script') !== null;
    if (queueHeld && queueHeldFirstAt === null) queueHeldFirstAt = h;
    if (scriptHeld && scriptHeldFirstAt === null) scriptHeldFirstAt = h;
    if (!queueHeld) meter += QUEUE_BURN;
    meter += OWNER_RATE;
    if (!scriptHeld) meter += SCRIPT_BURN;
    meter = Math.min(100, meter); // the account limit refuses everything above 100
  }
  return { meter, queueHeldFirstAt, scriptHeldFirstAt };
}

test('no pacing: the queue runs unheld until the pro-rated cap and the week is spent to >= 90%', () => {
  const r = simulate();
  expect(r.meter).toBeGreaterThanOrEqual(90);
  // Nothing holds the queue early in the week (the old pace line held at hour ~6).
  expect(r.queueHeldFirstAt).toBeGreaterThanOrEqual(24);
});

test('the script lane still holds later than the queue lane (reserve band)', () => {
  const r = simulate();
  expect(r.scriptHeldFirstAt).not.toBeNull();
  expect(r.scriptHeldFirstAt).toBeGreaterThan(r.queueHeldFirstAt);
});
