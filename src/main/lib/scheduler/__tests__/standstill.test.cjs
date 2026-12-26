'use strict';

import { describe, it, expect, vi, afterEach } from 'vitest';

const { findStandstillStops, pendingBehind } = require('../standstill.cjs');

const row = (slug, status, extra = {}) => ({ slug, status, cwd: '/p', epicId: 'E', ...extra });
const stop = (slug = '1-stop', extra = {}) => row(slug, 'needs_review', extra);
const pend = (slug, dependsOn = [], extra = {}) => row(slug, 'pending', { dependsOn, ...extra });
const cancelled = (slug) => stop(slug, { cancelledAt: '2026-12-24T00:00:00.000Z' });
const stops = (...jobs) => [...findStandstillStops(jobs)];

/** Deep-freeze so any mutation of the input throws (strict mode). */
const freeze = (v) => {
  if (v && typeof v === 'object') Object.values(Object.freeze(v)).forEach(freeze);
  return v;
};

describe('empty and frozen input', () => {
  it('returns empty for missing or empty input', () => {
    for (const jobs of [undefined, null, [], [null]]) {
      expect(findStandstillStops(jobs)).toEqual(new Set());
      expect(pendingBehind([stop()], jobs)).toEqual([]);
    }
    for (const rows of [undefined, null, []]) expect(pendingBehind(rows, [stop()])).toEqual([]);
  });

  it('does not mutate its input', () => {
    const s = stop();
    const jobs = freeze([s, pend('3-b', ['2-a']), pend('2-a', ['1-stop'])]);
    expect(stops(...jobs)).toEqual([s]);
    expect(pendingBehind([s], jobs)).toEqual(['2-a', '3-b']);
  });
});

describe('pendingBehind', () => {
  it('follows a transitive chain, sorted and de-duplicated across stopped rows', () => {
    const a = stop('1-a');
    const b = stop('2-b');
    const jobs = [a, b, pend('5-z', ['4-y']), pend('4-y', ['3-x']), pend('3-x', ['1-a', '2-b']), pend('6-free')];
    expect(pendingBehind([a, b], jobs)).toEqual(['3-x', '4-y', '5-z']);
    expect(pendingBehind(new Set([b]), jobs)).toEqual(['3-x', '4-y', '5-z']);
  });

  it('ends on a dependsOn cycle, whatever the row order', () => {
    const s = stop();
    const jobs = [s, pend('2-a', ['3-b']), pend('3-b', ['2-a', '1-stop']), pend('4-self', ['4-self'])];
    for (const order of [jobs, [...jobs].reverse()]) {
      expect(pendingBehind([s], order)).toEqual(['2-a', '3-b']);
    }
  });

  it('resolves a bare-name dependsOn', () => {
    const s = stop('12-core');
    expect(pendingBehind([s], [s, pend('13-ui', ['core'])])).toEqual(['13-ui']);
  });

  it('keeps two projects with the same slugs apart', () => {
    const here = stop('1-stop');
    const there = stop('1-stop', { cwd: '/q' });
    const jobs = [here, there, pend('2-here', ['1-stop']), pend('2-there', ['1-stop'], { cwd: '/q' })];
    expect(pendingBehind([here], jobs)).toEqual(['2-here']);
    expect(pendingBehind([there], jobs)).toEqual(['2-there']);
  });

  it('groups rows with no cwd together', () => {
    const s = stop('1-stop', { cwd: undefined });
    expect(pendingBehind([s], [s, pend('2-a', ['1-stop'], { cwd: null }), pend('3-b', ['1-stop'])])).toEqual(['2-a']);
  });

  it('does not wait on a finished dependency', () => {
    const done = row('1-done', 'completed');
    expect(pendingBehind([done], [done, pend('2-a', ['1-done'])])).toEqual([]);
  });
});

describe('findStandstillStops: a standstill', () => {
  it('returns the row object when everything pending waits on it', () => {
    const s = stop();
    const got = findStandstillStops([s, pend('2-a', ['1-stop']), pend('3-b', ['2-a'])]);
    expect(got).toBeInstanceOf(Set);
    expect([...got][0]).toBe(s);
    expect(got.size).toBe(1);
  });

  it('returns only stopped rows that something of the session waits on', () => {
    const s = stop();
    expect(stops(s, stop('9-lonely'), pend('2-a', ['1-stop']))).toEqual([s]);
    expect(stops(stop('9-lonely'))).toEqual([]);
  });

  it('finds the stop through a cycle', () => {
    const s = stop();
    expect(stops(pend('2-a', ['3-b']), pend('3-b', ['2-a', '1-stop']), s)).toEqual([s]);
  });

  it('uses sourcePromptId when a row has no epicId', () => {
    const viaPrompt = { epicId: undefined, sourcePromptId: 'E' };
    const s = stop('1-stop', viaPrompt);
    expect(stops(s, pend('2-a', ['1-stop']))).toEqual([s]);
  });

  it.each([
    ['its own preflight', [pend('3-pre', [], { preflightHold: { nextAt: 'x' } })]],
    ['a row waiting on a preflight', [pend('3-pre', [], { preflightHold: {} }), pend('4-c', ['3-pre'])]],
    ['a cancelled row', [cancelled('3-gone'), pend('4-c', ['3-gone'])]],
    ['a skipped row', [row('3-skip', 'skipped'), pend('4-c', ['3-skip'])]],
  ])('still returns the stop when another pending row waits on %s', (_name, extra) => {
    const s = stop();
    expect(stops(s, pend('2-a', ['1-stop']), ...extra)).toEqual([s]);
  });

  it('BEHIND wins over a preflight hold and over a runnable dependency', () => {
    const s = stop();
    const other = row('7-run', 'running', { epicId: 'F' });
    expect(stops(s, other, pend('2-a', ['7-run', '1-stop'], { preflightHold: {} }))).toEqual([s]);
  });

  it('a row behind a stop of another session does not count as able to run', () => {
    const s = stop();
    const foreign = stop('8-foreign', { epicId: 'F' });
    // The foreign stop has no pending row of its own session behind it.
    expect(stops(s, foreign, pend('2-a', ['1-stop']), pend('3-b', ['8-foreign']))).toEqual([s]);
  });

  it('a running job of another session or project changes nothing', () => {
    const s = stop();
    expect(stops(
      s, pend('2-a', ['1-stop']),
      row('5-r', 'running', { epicId: 'F' }), row('6-r', 'running', { cwd: '/q' }),
    )).toEqual([s]);
  });

  it('judges two projects with the same slugs separately', () => {
    const here = stop();
    const there = stop('1-stop', { cwd: '/q' });
    expect(stops(
      here, pend('2-a', ['1-stop']),
      there, pend('2-a', ['1-stop'], { cwd: '/q' }), pend('3-free', [], { cwd: '/q' }),
    )).toEqual([here]);
  });
});

describe('findStandstillStops: failed rows', () => {
  afterEach(() => { vi.unstubAllEnvs(); });
  const dirty = { statusHistory: [{ to: 'failed', source: 'spawnJob:fail-dirty' }] };

  it.each([
    ['with its resets used up', { failedAutoResetAttempts: 3 }],
    ['that left uncommitted work', dirty],
    ['of a mission', { failedAutoResetAttempts: 3, mission: { outcome: 'x' } }],
  ])('a failed row %s is a stop', (_name, extra) => {
    vi.stubEnv('SM_FAILED_AUTORESET_DISABLE', '');
    const f = row('1-stop', 'failed', extra);
    expect(stops(f, pend('2-a', ['1-stop']))).toEqual([f]);
    expect(stops(f, pend('2-a', ['1-stop']), pend('3-free'))).toEqual([]);
    expect(stops({ ...f, cancelledAt: '2026-12-24T00:00:00.000Z' }, pend('2-a', ['1-stop']))).toEqual([]);
  });

  it('a failed row with resets left still counts as able to run', () => {
    vi.stubEnv('SM_FAILED_AUTORESET_DISABLE', '');
    const f = row('1-stop', 'failed', { failedAutoResetAttempts: 2 });
    expect(stops(f, pend('2-a', ['1-stop']))).toEqual([]);
    expect(stops(f, pend('2-a', ['1-stop']), stop('3-s'), pend('4-b', ['3-s']))).toEqual([]);
    vi.stubEnv('SM_FAILED_AUTORESET_DISABLE', '1');
    expect(stops(f, pend('2-a', ['1-stop']))).toEqual([f]);
  });
});

describe('findStandstillStops: not a standstill', () => {
  it('one runnable row is enough, even with 14 rows behind the stop', () => {
    const behind = Array.from({ length: 14 }, (_, i) => pend(`${i + 10}-w${i}`, ['1-stop']));
    expect(stops(stop(), ...behind)).toHaveLength(1);
    expect(stops(stop(), ...behind, pend('90-free'))).toEqual([]);
  });

  it.each([
    ['held for plan review', [pend('3-c', [], { heldReason: 'held: plan-review pending' })]],
    ['waiting on a failed row', [row('3-f', 'failed'), pend('4-c', ['3-f'])]],
    ['waiting on a quarantined row', [row('3-q', 'quarantined'), pend('4-c', ['3-q'])]],
    ['waiting on a pending row of another session', [pend('3-o', [], { epicId: 'F' }), pend('4-c', ['3-o'])]],
    ['waiting on a running row of another session', [row('3-o', 'running', { epicId: 'F' }), pend('4-c', ['3-o'])]],
    ['waiting on a row that already left the queue', [pend('4-c', ['3-archived'])]],
    ['waiting on an auto-resolved skip', [row('3-s', 'skipped', { needsReviewAutoResolvedSkip: true }), pend('4-c', ['3-s'])]],
  ])('a pending row %s counts as able to run', (_name, extra) => {
    expect(stops(stop(), pend('2-a', ['1-stop']), ...extra)).toEqual([]);
  });

  it.each(['running', 'investigating'])('a %s row of the session', (status) => {
    expect(stops(stop(), pend('2-a', ['1-stop']), row('3-r', status))).toEqual([]);
  });
});

describe('findStandstillStops: fix jobs', () => {
  const base = () => [stop(), pend('2-a', ['1-stop'])];
  const fix = (status, extra = {}) => row('5-fix', status, { epicId: 'F', fixOf: '1-stop', ...extra });

  it.each(['pending', 'running', 'investigating'])('a %s fix job is live, in any session', (status) => {
    expect(stops(...base(), fix(status))).toEqual([]);
  });

  it('a fix of any stopped row of the session covers the session', () => {
    expect(stops(...base(), stop('6-other'), fix('running', { fixOf: '6-other' }))).toEqual([]);
  });

  it.each([
    ['finished', fix('completed')],
    ['itself behind a stopped row', fix('pending', { dependsOn: ['1-stop'] })],
    ['of another project', fix('running', { cwd: '/q' })],
    ['naming the row by bare name only', fix('running', { fixOf: 'stop' })],
  ])('a fix job %s does not count', (_name, fixRow) => {
    const jobs = base();
    expect(stops(...jobs, fixRow)).toEqual([jobs[0]]);
  });
});

describe('findStandstillStops: rows that never count', () => {
  it('a human-cancelled row is not a stop', () => {
    expect(stops(cancelled('1-stop'), pend('2-a', ['1-stop']))).toEqual([]);
  });

  it('a row with no session is never returned', () => {
    const none = { epicId: undefined };
    expect(stops(stop('1-stop', none), pend('2-a', ['1-stop'], none))).toEqual([]);
  });

  it('report-handler rows are ignored entirely', () => {
    const rh = { agentType: 'report-handler' };
    const s = stop();
    expect(stops(s, pend('2-a', ['1-stop']), pend('3-rh', [], rh), row('4-rh', 'running', rh))).toEqual([s]);
    expect(stops(s, pend('3-rh', ['1-stop'], rh))).toEqual([]);
    expect(stops(stop('1-stop', rh), pend('2-a', ['1-stop']))).toEqual([]);
    expect(pendingBehind([s], [s, pend('3-rh', ['1-stop'], rh)])).toEqual([]);
  });
});
