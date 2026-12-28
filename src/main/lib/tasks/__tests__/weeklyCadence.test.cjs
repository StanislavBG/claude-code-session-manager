/**
 * weeklyCadence.test.cjs — when a weekly review is due, where its window
 * starts and when a failed one is retried (lib/tasks/weeklyCadence.cjs). Pure.
 *
 * Run: timeout 120 npx vitest run src/main/lib/tasks/__tests__/weeklyCadence.test.cjs
 */
'use strict';

import { describe, test, expect } from 'vitest';
const { formatStep, parseStep, groupAttempts, decideWeeklyRun } = require('../weeklyCadence.cjs');

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-12-27T12:00:00Z');
const NOT_RUN = ['usage_held', 'slot_timeout'];

let seq = 0;
/** A ledger row that started `ageMs` before NOW. */
function row(step, status, ageMs) {
  seq += 1;
  const startedAt = typeof ageMs === 'number' ? new Date(NOW - ageMs).toISOString() : ageMs;
  return { taskId: `t${seq}`, startedAt, endedAt: null, status, caller: { pipeline: 'memory-consolidation', runId: '/p', step } };
}
/** The final row of an attempt made `ageMs` ago; the row itself starts an hour later. */
const final = (status, ageMs, reason = 'weekly') => row(formatStep({ reason, attemptMs: NOW - ageMs }), status, ageMs - HOUR);
const part = (status, ageMs, n, startAgeMs = ageMs) => row(formatStep({ reason: 'weekly', attemptMs: NOW - ageMs, part: n, parts: 4 }), status, startAgeMs);
const decide = (rows, overBudget = false, nowMs = NOW) => decideWeeklyRun({ rows, nowMs, overBudget, notRunStatuses: NOT_RUN });

describe('steps', () => {
  test('final and part steps round-trip', () => {
    expect(formatStep({ reason: 'weekly', attemptMs: 1766700000000 })).toBe('weekly@1766700000000');
    expect(formatStep({ reason: 'weekly', attemptMs: 1766700000000, part: 2, parts: 4 })).toBe('weekly@1766700000000:part-2-of-4');
    expect(parseStep('over_budget@1766700000000')).toEqual({ reason: 'over_budget', attemptMs: 1766700000000, part: null, parts: null });
    expect(parseStep('weekly@1766700000000:part-2-of-4')).toEqual({ reason: 'weekly', attemptMs: 1766700000000, part: 2, parts: 4 });
  });

  test('legacy steps parse as final rows; anything else is all null', () => {
    expect(parseStep('weekly')).toEqual({ reason: 'weekly', attemptMs: null, part: null, parts: null });
    expect(parseStep('over_budget')).toEqual({ reason: 'over_budget', attemptMs: null, part: null, parts: null });
    for (const s of [undefined, null, '', 'weekly@soon']) {
      expect(parseStep(s)).toEqual({ reason: null, attemptMs: null, part: null, parts: null });
    }
  });
});

describe('groupAttempts', () => {
  const group = (rows) => groupAttempts(rows, { notRunStatuses: NOT_RUN });

  test('rows of one attempt are grouped, newest attempt first', () => {
    const p1 = part('ok', 2 * DAY, 1);
    const f = final('ok', 2 * DAY);
    const old = row('weekly', 'timeout', 9 * DAY);
    const got = group([old, f, p1]);
    expect(got).toEqual([
      { attemptMs: NOW - 2 * DAY, startedMs: NOW - 2 * DAY, state: 'ok', finalTask: f, failedStatus: null, rows: [f, p1] },
      { attemptMs: NOW - 9 * DAY, startedMs: NOW - 9 * DAY, state: 'failed', finalTask: old, failedStatus: 'timeout', rows: [old] },
    ]);
  });

  test('any running row makes the attempt running', () => {
    expect(group([part('error', DAY, 1), part('running', DAY, 2)])[0]).toMatchObject({ state: 'running', failedStatus: null });
  });

  test('failedStatus: the final row, else the newest non-ok part, else incomplete', () => {
    expect(group([part('error', DAY, 1), final('timeout', DAY)])[0].failedStatus).toBe('timeout');
    expect(group([part('interrupted', DAY, 2, DAY - 2 * HOUR), part('error', DAY, 1), part('ok', DAY, 3, DAY - 3 * HOUR)])[0].failedStatus).toBe('interrupted');
    expect(group([part('ok', DAY, 1)])[0]).toMatchObject({ state: 'failed', finalTask: null, failedStatus: 'incomplete' });
  });
});

describe('decideWeeklyRun', () => {
  test('no rows, or only rows that never ran: due, with no window start', () => {
    for (const rows of [[], [final('usage_held', HOUR), row('weekly', 'slot_timeout', HOUR)]]) {
      expect(decide(rows)).toEqual({ due: true, reason: 'weekly', sinceMs: null, failures: 0, nextTryMs: null });
      expect(decide(rows, true)).toEqual({ due: true, reason: 'over_budget', sinceMs: null, failures: 0, nextTryMs: null });
    }
  });

  test('ok attempt: due again at 7 days, window from the attempt time', () => {
    expect(decide([final('ok', 7 * DAY - 1)])).toEqual({ due: false, reason: 'not_due', sinceMs: NOW - 7 * DAY + 1, failures: 0, nextTryMs: null });
    expect(decide([final('ok', 7 * DAY)])).toEqual({ due: true, reason: 'weekly', sinceMs: NOW - 7 * DAY, failures: 0, nextTryMs: null });
  });

  test('over budget: due early, but not within 24 hours of the newest attempt', () => {
    expect(decide([final('ok', DAY - 1)], true)).toMatchObject({ due: false, reason: 'not_due' });
    expect(decide([final('ok', DAY)], true)).toMatchObject({ due: true, reason: 'over_budget', sinceMs: NOW - DAY });
  });

  test('legacy rows count, window from startedAt', () => {
    expect(decide([row('weekly', 'ok', 2 * DAY)])).toMatchObject({ due: false, sinceMs: NOW - 2 * DAY });
    expect(decide([row('over_budget', 'ok', 8 * DAY)])).toMatchObject({ due: true, sinceMs: NOW - 8 * DAY });
  });

  test.each(['timeout', 'error', 'interrupted'])('%s: window stays at the last ok one, retried after 24 hours', (status) => {
    const ok = final('ok', 8 * DAY);
    expect(decide([final(status, DAY - 1), ok])).toEqual({ due: false, reason: 'not_due', sinceMs: NOW - 8 * DAY, failures: 1, nextTryMs: NOW + 1 });
    expect(decide([final(status, DAY), ok])).toEqual({ due: true, reason: 'weekly', sinceMs: NOW - 8 * DAY, failures: 1, nextTryMs: NOW });
    expect(decide([final(status, DAY)])).toMatchObject({ due: true, sinceMs: null });
  });

  test('3 failures since the last ok one: next try 7 days after the newest', () => {
    const rows = [final('timeout', 2 * DAY), final('error', 3 * DAY), final('timeout', 4 * DAY), final('ok', 11 * DAY)];
    expect(decide(rows, true)).toEqual({ due: false, reason: 'not_due', sinceMs: NOW - 11 * DAY, failures: 3, nextTryMs: NOW + 5 * DAY });
    expect(decide(rows, false, NOW + 5 * DAY)).toMatchObject({ due: true, reason: 'weekly' });
    // Failures before the last ok one do not count.
    expect(decide([rows[0], rows[1], final('ok', 3.5 * DAY), rows[2]])).toMatchObject({ due: true, failures: 2 });
  });

  test('incomplete attempts do not count: three in a row are still retried after 24 hours', () => {
    const rows = [part('ok', DAY, 1), part('ok', 2 * DAY, 1), part('ok', 3 * DAY, 1), final('ok', 10 * DAY)];
    expect(decide(rows)).toEqual({ due: true, reason: 'weekly', sinceMs: NOW - 10 * DAY, failures: 0, nextTryMs: NOW });
    expect(decide(rows, false, NOW - 1)).toMatchObject({ due: false, nextTryMs: NOW });
  });

  test('an incomplete attempt after 3 failures is itself retried after 24 hours', () => {
    const rows = [part('ok', DAY, 1), final('error', 8 * DAY), final('error', 9 * DAY), final('error', 10 * DAY)];
    expect(decide(rows)).toMatchObject({ due: true, failures: 3, nextTryMs: NOW });
  });

  test('failed over_budget attempt after a recent ok one: the retry rule wins', () => {
    const rows = [final('timeout', DAY, 'over_budget'), final('ok', 3 * DAY)];
    for (const over of [true, false]) {
      expect(decide(rows, over)).toEqual({ due: true, reason: 'over_budget', sinceMs: NOW - 3 * DAY, failures: 1, nextTryMs: NOW });
      expect(decide(rows, over, NOW - 1)).toMatchObject({ due: false, reason: 'not_due', nextTryMs: NOW });
    }
  });

  test('a running attempt blocks a start for 24 hours and is not a failure', () => {
    const ok = final('ok', 9 * DAY);
    expect(decide([final('running', DAY - 1), ok], true)).toEqual({ due: false, reason: 'not_due', sinceMs: NOW - 9 * DAY, failures: 0, nextTryMs: null });
    expect(decide([final('running', DAY), ok])).toMatchObject({ due: true, reason: 'weekly', failures: 0 });
    expect(decide([final('running', DAY), final('ok', 3 * DAY)])).toMatchObject({ due: false });
  });

  test('unreadable startedAt: a legacy row is ignored, a stamped row uses its attempt time', () => {
    expect(decide([row('weekly', 'ok', 'garbage'), row('weekly', 'ok', undefined), null])).toMatchObject({ due: true, sinceMs: null });
    const stamped = row(formatStep({ reason: 'weekly', attemptMs: NOW - 2 * DAY }), 'ok', 'garbage');
    expect(decide([stamped])).toMatchObject({ due: false, sinceMs: NOW - 2 * DAY });
    expect(groupAttempts([stamped])[0].startedMs).toBe(NOW - 2 * DAY);
  });
});
