'use strict';
import { test, expect } from 'vitest';
const { createUsageHoldAlert, sameHold, MAX_ENTRIES } = require('../usageHoldAlert.cjs');

const H = 3600_000;
const T0 = Date.parse('2026-11-29T00:00:00.000Z');
const RESET = '2026-12-05T00:00:00.000Z';
const KEY = `threshold|seven_day|${RESET}`;

function make(start = T0) {
  let t = start;
  const a = createUsageHoldAlert({ now: () => t });
  return { a, set: (v) => { t = v; } };
}

test('started fires once, over-24h fires once at the 24 h boundary', () => {
  const { a, set } = make();
  const args = { holdKey: KEY, window: 'seven_day', startedAt: new Date(T0).toISOString(), pendingSlugs: ['a', 'b'] };
  const s = a.due(args);
  expect(s.stage).toBe('started');
  expect(s.message).toContain('seven_day');
  expect(s.message).toContain('2 pending');
  expect(a.due(args)).toBeNull();
  set(T0 + 24 * H - 1);
  expect(a.due(args)).toBeNull();
  set(T0 + 24 * H);
  const o = a.due(args);
  expect(o.stage).toBe('over-24h');
  expect(o.message).toContain('24');
  expect(a.due(args)).toBeNull();
});

test('first call already past 24 h returns only over-24h; startedAt as ms', () => {
  const { a } = make(T0 + 30 * H);
  const args = { holdKey: KEY, window: 'seven_day', startedAt: T0, pendingSlugs: [] };
  const o = a.due(args);
  expect(o.stage).toBe('over-24h');
  expect(o.message).toContain('0 pending');
  expect(o.message).toContain('no script job has been refused yet');
  expect(a.due(args)).toBeNull();
  expect(a.snapshot()).toEqual({ holdKey: KEY, stagesSent: ['started', 'over-24h'] });
});

test('malformed due input -> null; noteHeld ignores missing cwd/name', () => {
  const { a } = make();
  expect(a.due({ holdKey: KEY, startedAt: 'nope' })).toBeNull();
  expect(a.due({ holdKey: '', startedAt: T0 })).toBeNull();
  expect(a.due(/** @type {any} */ (undefined))).toBeNull();
  a.noteHeld({ cwd: '', kind: 'task', name: 'x', holdKey: KEY });
  a.noteHeld({ cwd: '/p', kind: 'task', name: '', holdKey: KEY });
  a.noteHeld(/** @type {any} */ (null));
  expect(a.heldJobs(KEY)).toEqual([]);
  a.restore(/** @type {any} */ ({ holdKey: 5 }));
  a.restore(/** @type {any} */ ('x'));
  expect(a.snapshot()).toBeNull();
});

test('jitter: resets 30 s apart are the same hold', () => {
  const { a, set } = make();
  const k2 = `threshold|seven_day|2026-12-05T00:00:30.000Z`;
  expect(sameHold(KEY, k2)).toBe(true);
  expect(sameHold(KEY, 'threshold|seven_day|2026-12-05T00:02:00.000Z')).toBe(false);
  a.noteHeld({ cwd: '/home/x/Burrow', kind: 'macro', name: 'daily', holdKey: KEY });
  set(T0 + 1000);
  a.noteHeld({ cwd: '/home/x/Burrow', kind: 'macro', name: 'daily', holdKey: k2 });
  const j = a.heldJobs(k2);
  expect(j).toHaveLength(1);
  expect(j[0]).toMatchObject({ count: 2, firstAt: T0, lastAt: T0 + 1000 });
  expect(a.due({ holdKey: KEY, startedAt: T0 }).stage).toBe('started');
  expect(a.due({ holdKey: k2, startedAt: T0 })).toBeNull();
});

test('window alternation keeps jobs and stages per window', () => {
  const { a } = make();
  const k5 = 'threshold|five_hour|2026-11-29T03:00:00.000Z';
  a.noteHeld({ cwd: '/p/A', kind: 'task', name: 't', holdKey: KEY });
  expect(a.due({ holdKey: KEY, startedAt: T0 }).stage).toBe('started');
  a.noteHeld({ cwd: '/p/A', kind: 'task', name: 'u', holdKey: k5 });
  expect(a.due({ holdKey: k5, startedAt: T0 }).stage).toBe('started');
  expect(a.due({ holdKey: KEY, startedAt: T0 })).toBeNull();
  expect(a.heldJobs(KEY).map((j) => j.name)).toEqual(['t']);
  expect(a.heldJobs(k5).map((j) => j.name)).toEqual(['u']);
});

test('a new reset for a window starts a new hold; past reset drops group', () => {
  const { a, set } = make();
  a.noteHeld({ cwd: '/p/A', kind: 'task', name: 't', holdKey: KEY });
  a.due({ holdKey: KEY, startedAt: T0 });
  const next = 'threshold|seven_day|2026-12-12T00:00:00.000Z';
  expect(a.heldJobs(next)).toEqual([]);
  expect(a.due({ holdKey: next, startedAt: T0 }).stage).toBe('started');
  set(Date.parse('2026-12-13T00:00:00.000Z'));
  expect(a.heldJobs(next)).toEqual([]);
  expect(a.snapshot()).toBeNull();
});

test('snapshot/restore prevents a repeat stage', () => {
  const { a } = make();
  a.due({ holdKey: KEY, startedAt: T0 });
  const snap = a.snapshot();
  const { a: b, set } = make();
  b.restore(JSON.parse(JSON.stringify(snap)));
  expect(b.due({ holdKey: KEY, startedAt: T0 })).toBeNull();
  set(T0 + 25 * H);
  expect(b.due({ holdKey: KEY, startedAt: T0 }).stage).toBe('over-24h');
  b.reset();
  expect(b.snapshot()).toBeNull();
});

test('cap 200 entries per hold, oldest dropped; sorted by count', () => {
  const { a, set } = make();
  for (let i = 0; i < 205; i++) {
    set(T0 + i);
    a.noteHeld({ cwd: '/p/A', kind: 'task', name: `j${i}`, holdKey: KEY });
  }
  a.noteHeld({ cwd: '/p/A', kind: 'task', name: 'j204', holdKey: KEY });
  const j = a.heldJobs(KEY);
  expect(j).toHaveLength(MAX_ENTRIES);
  expect(j[0].name).toBe('j204');
  expect(j.some((e) => e.name === 'j0')).toBe(false);
});

test('message truncates at 10 jobs with +N more', () => {
  const { a } = make();
  for (let i = 0; i < 13; i++) {
    for (let c = 0; c <= i; c++) a.noteHeld({ cwd: '/home/x/Burrow', kind: 'macro', name: `m${i}`, holdKey: KEY });
  }
  const r = a.due({ holdKey: KEY, window: 'seven_day', startedAt: T0, pendingSlugs: ['x'] });
  expect(r.message).toContain('Burrow: m12 (x13)');
  expect(r.message).toContain('+3 more');
  expect(r.message).not.toContain('m2 (x3)');
  expect(r.heldJobs).toHaveLength(13);
});
