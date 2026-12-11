/**
 * utilizationHold.simulation.test.cjs — hour-by-hour model of one weekly
 * window: the paced queue lane spreads the budget, the script lane keeps a
 * reserve so daily jobs are not held for days. Pure: no timers, no fs.
 *
 * Measured sources: weekly hold 2026-11-29T00:51Z..2026-12-03T17:00Z (all
 * automatic work held 4.7 days); queue burn ~3 points/h measured 2026-11-24.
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
const OWNER_RATE = 0.35; // non-queue points/h: measured ~0.26 2026-12-10/11 (queue held, nothing running), plus margin
const SCRIPT_BURN = 0.05; // points/h of script-started daily jobs
const RESET = '2026-12-10T17:00:00Z';
const R = Date.parse(RESET);

/** @param {boolean} laned */
function simulate(laned) {
  let meter = 0;
  let run = 0;
  let longest = 0;
  for (let h = 0; h < WEEK_HOURS; h++) {
    const now = R - (WEEK_HOURS - h) * HOUR;
    const reading = { percent: meter, window: 'weekly_all', resetsAt: RESET, known: true, windows: null };
    const ev = (lane) => utilizationHold.evaluateAutoDispatchHold({ firePolicy: 'auto', threshold: BASE, reading, now, lane });
    const queueHeld = ev(laned ? 'queue' : undefined) !== null;
    const scriptHeld = ev(laned ? 'script' : undefined) !== null;
    if (!queueHeld) meter += QUEUE_BURN;
    meter += OWNER_RATE;
    if (!scriptHeld) meter += SCRIPT_BURN;
    meter = Math.min(100, meter); // the account limit refuses everything above 100
    run = scriptHeld ? run + 1 : 0;
    longest = Math.max(longest, run);
  }
  return { meter, longest };
}

test('lanes: scripts never held > 24 h and the week is still spent to >= 90%', () => {
  const r = simulate(true);
  expect(r.meter).toBeLessThanOrEqual(100);
  expect(r.longest).toBeLessThanOrEqual(24);
  expect(r.meter).toBeGreaterThanOrEqual(90);
});

test('old rule (no lane) holds scripts > 24 h in the same model', () => {
  expect(simulate(false).longest).toBeGreaterThan(24);
});
