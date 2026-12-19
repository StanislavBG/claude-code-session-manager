'use strict';
import { test, expect } from 'vitest';
const { computeTokenAttribution } = require('../tokenAttribution.cjs');

// cost = input + 2*write + read + 4*output
const costOf = (_m, b) => ({ costUsd: b.inputTokens + 2 * b.cacheCreationTokens + b.cacheReadTokens + 4 * b.outputTokens });
const T0 = Date.parse('2026-12-18T00:00:00Z');
const at = (ms) => new Date(T0 + ms).toISOString();
const row = (o) => ({ kind: 'main', sessionId: 's', ts: at(0), model: 'm', input: 0, cacheWrite: 0, cacheWrite1h: 0, cacheRead: 0, output: 0, ...o });
const run = (rows) => computeTokenAttribution(rows, { costOf });
const ids = (r) => r.findings.map((f) => f.id);

test('empty input is zeroed, no NaN, no findings', () => {
  const r = run([]);
  expect(r.totals).toEqual({ calls: 0, input: 0, cacheWrite: 0, cacheRead: 0, output: 0, costUsd: 0 });
  expect(r.costShareByType).toEqual({ input: 0, cacheWrite: 0, cacheRead: 0, output: 0 });
  expect(r.costShareByKind).toEqual({ job: 0, epic: 0, main: 0, task: 0, subagent: 0 });
  expect(r.startupWriteShare).toBe(0);
  expect(r.coldTurns).toEqual({ count: 0, costShare: 0, gapBuckets: { lt5m: 0, lt1h: 0, gte1h: 0 } });
  expect(r.findings).toEqual([]);
});

test('shares by type and kind', () => {
  const r = run([
    row({ kind: 'job', sessionId: 'a', input: 10, cacheWrite: 10, cacheRead: 20, output: 5 }), // 10+20+20+20=70
    row({ kind: 'epic', sessionId: 'b', cacheRead: 30 }), // 30
  ]);
  expect(r.totals).toEqual({ calls: 2, input: 10, cacheWrite: 10, cacheRead: 50, output: 5, costUsd: 100 });
  expect(r.costShareByType).toEqual({ input: 0.1, cacheWrite: 0.2, cacheRead: 0.5, output: 0.2 });
  expect(r.costShareByKind.job).toBeCloseTo(0.7);
  expect(r.costShareByKind.epic).toBeCloseTo(0.3);
  expect(r.costShareByKind.main).toBe(0);
});

test('startupWriteShare and gap buckets', () => {
  const r = run([
    row({ ts: at(0), cacheWrite: 30 }),
    row({ ts: at(299999), cacheWrite: 10, cacheRead: 1e6 }),
    row({ ts: at(299999 + 300000), cacheRead: 1 }),
    row({ ts: at(299999 + 300000 + 3600000), cacheRead: 1 }),
  ]);
  expect(r.startupWriteShare).toBeCloseTo(0.75);
  expect(r.gapBucketsByKind.main).toEqual({ lt5m: 1, lt1h: 1, gte1h: 1 });
  expect(ids(r)).toContain('startup-writes');
});

test('zero cache-write cost gives startupWriteShare 0', () => {
  expect(run([row({ cacheRead: 5 }), row({ ts: at(1), cacheRead: 5 })]).startupWriteShare).toBe(0);
});

test('cold-turn edges: exactly 50% and exactly 30,000 are not cold', () => {
  const base = row({ ts: at(0), cacheRead: 1 });
  expect(run([base, row({ ts: at(4e6), input: 20000, cacheRead: 20000 })]).coldTurns.count).toBe(0); // 50%
  expect(run([base, row({ ts: at(4e6), input: 20000, cacheRead: 10000 })]).coldTurns.count).toBe(0); // ctx 30000
  const r = run([base, row({ ts: at(4e6), input: 20001, cacheRead: 10000 })]);
  expect(r.coldTurns.count).toBe(1);
  expect(r.coldTurns.gapBuckets).toEqual({ lt5m: 0, lt1h: 0, gte1h: 1 });
  expect(r.coldTurns.costShare).toBeCloseTo(30001 / 30002);
  expect(ids(r)).toContain('cold-resumes');
});

test('first call is never cold', () => {
  expect(run([row({ input: 1e6 })]).coldTurns.count).toBe(0);
});

test('cold-resumes threshold at 5%', () => {
  const big = row({ ts: at(0), sessionId: 'x', cacheRead: 1e6 });
  const cold = row({ ts: at(1), input: 40000 });
  const first = row({ ts: at(0), cacheRead: 1 });
  // cold cost 40000 vs total
  expect(ids(run([first, cold, { ...big, cacheRead: 759998 }]))).toContain('cold-resumes');
  expect(ids(run([first, cold, { ...big, cacheRead: 759999 }]))).not.toContain('cold-resumes');
});

test('startup-writes threshold at 25%', () => {
  const mk = (later) => run([row({ ts: at(0), cacheWrite: 25 }), row({ ts: at(1), cacheWrite: later, cacheRead: 1e7 })]);
  expect(ids(mk(75))).not.toContain('startup-writes');
  expect(ids(mk(74))).toContain('startup-writes');
});

test('output-heavy threshold at 35%', () => {
  expect(ids(run([row({ output: 35, input: 260 })]))).not.toContain('output-heavy'); // 140/400
  const r = run([row({ output: 36, input: 256 })]); // 144/400
  expect(ids(r)).toContain('output-heavy');
  expect(r.findings[0].sharePct).toBe(36);
  expect(r.findings[0].severity).toBe('info');
  expect(r.findings[0].message.length).toBeGreaterThan(10);
});

test('job-ttl: 1h share above and below 50%, gap rule, zero gaps', () => {
  const jobs = (w1h, gap = 1000) => [
    row({ kind: 'job', sessionId: 'j', ts: at(0), cacheWrite: 10, cacheWrite1h: w1h, cacheRead: 1e7 }),
    row({ kind: 'job', sessionId: 'j', ts: at(gap), cacheWrite: 10, cacheWrite1h: w1h, cacheRead: 1e7 }),
  ];
  expect(ids(run(jobs(6)))).toContain('job-ttl');
  expect(ids(run(jobs(5)))).not.toContain('job-ttl');
  expect(ids(run(jobs(10, 300000)))).not.toContain('job-ttl');
  expect(ids(run([jobs(10)[0]]))).not.toContain('job-ttl');
  // cacheWrite1h clamped to cacheWrite: 1h share never exceeds 1
  const r = run(jobs(999));
  expect(r.findings.find((f) => f.id === 'job-ttl').sharePct).toBe(100);
});

test('non-finite numbers count as 0; unknown kind ignored', () => {
  const r = run([row({ input: NaN, output: Infinity, cacheRead: 'x', cacheWrite: 3 }), row({ kind: 'weird', input: 99 })]);
  expect(r.totals).toEqual({ calls: 1, input: 0, cacheWrite: 3, cacheRead: 0, output: 0, costUsd: 6 });
});

test('unparsable ts counts in totals but not in gap/first-call logic', () => {
  const r = run([row({ ts: 'nope', cacheWrite: 50 }), row({ ts: at(0), cacheWrite: 10 }), row({ ts: at(10), input: 1 })]);
  expect(r.totals.calls).toBe(3);
  expect(r.startupWriteShare).toBeCloseTo(10 / 60);
  expect(r.gapBucketsByKind.main.lt5m).toBe(1);
});

test('equal ts keep input order for first call', () => {
  const r = run([row({ ts: at(0), cacheWrite: 10 }), row({ ts: at(0), cacheWrite: 30 })]);
  expect(r.startupWriteShare).toBeCloseTo(0.25);
  const r2 = run([row({ ts: at(0), cacheWrite: 30 }), row({ ts: at(0), cacheWrite: 10 })]);
  expect(r2.startupWriteShare).toBeCloseTo(0.75);
});

test('default costOf uses modelPricing', () => {
  const r = computeTokenAttribution([row({ model: 'claude-sonnet-4-5', input: 1000 })]);
  expect(r.totals.costUsd).toBeGreaterThan(0);
});
