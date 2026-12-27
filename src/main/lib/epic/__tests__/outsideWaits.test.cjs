'use strict';

import { test, expect } from 'vitest';
const { isOutsideWaitRow, selectOutsideWaits, onlyOutsideWaitsLeft } = require('../outsideWaits.cjs');

const row = (slug, extra = {}) => ({ slug, status: 'pending', epicId: 'e1', cwd: '/p', ...extra });
const hold = (slug, extra = {}) => row(slug, { preflightHold: { reason: 'red' }, heldReason: 'waiting on precondition', ...extra });
const slugs = (jobs, args = {}) => selectOutsideWaits({ jobs, epicId: 'e1', cwd: '/p', ...args }).map((w) => w.slug);
const only = (jobs) => onlyOutsideWaitsLeft({ jobs, epicId: 'e1', cwd: '/p' });

test('a direct hold is its own root', () => {
  const h = hold('1-live');
  expect(selectOutsideWaits({ jobs: [h], epicId: 'e1', cwd: '/p' })).toEqual([
    { slug: '1-live', epicId: 'e1', cwd: '/p', rootSlug: '1-live', row: h, rootRow: h },
  ]);
  expect(only([h])).toBe(true);
});

test('a chain behind a hold waits on the root hold, sorted by slug', () => {
  const h = hold('3-live');
  const jobs = [h, row('2-b', { dependsOn: ['1-a'] }), row('1-a', { dependsOn: ['live'] })];
  const waits = selectOutsideWaits({ jobs, epicId: 'e1', cwd: '/p' });
  expect(waits.map((w) => [w.slug, w.rootSlug])).toEqual([['1-a', '3-live'], ['2-b', '3-live'], ['3-live', '3-live']]);
  expect(waits.every((w) => w.rootRow === h)).toBe(true);
  expect(only(jobs)).toBe(true);
});

test('a mixed dependency (one held, one runnable) is not a wait', () => {
  const jobs = [hold('1-live'), row('2-work'), row('3-c', { dependsOn: ['live', 'work'] })];
  expect(slugs(jobs)).toEqual(['1-live']);
  expect(only(jobs)).toBe(false);
});

test('a finished dependency is ignored beside a held one', () => {
  const jobs = [hold('1-live'), row('2-work', { status: 'completed' }), row('3-c', { dependsOn: ['live', 'work'] })];
  expect(slugs(jobs)).toEqual(['1-live', '3-c']);
});

test('a dependency with no row counts as met', () => {
  const alone = [row('2-a', { dependsOn: ['gone', '1-pruned'] })];
  expect(slugs(alone)).toEqual([]);
  expect(only(alone)).toBe(false);
  expect(slugs([hold('1-live'), row('2-a', { dependsOn: ['gone', 'live'] })])).toEqual(['1-live', '2-a']);
});

test('a dependency cycle ends and is not a wait, even with a hold beside it', () => {
  const jobs = [
    hold('1-live'),
    row('2-a', { dependsOn: ['live', 'b'] }),
    row('3-b', { dependsOn: ['live', 'a'] }),
    row('4-c', { dependsOn: ['b'] }),
    row('5-self', { dependsOn: ['5-self'] }),
  ];
  expect(slugs(jobs)).toEqual(['1-live']);
  expect(slugs([...jobs].reverse())).toEqual(['1-live']);
  expect(only(jobs)).toBe(false);
});

test('a plan-review hold is not a wait, nor is a row behind it', () => {
  const jobs = [
    row('1-a', { heldReason: 'held: plan-review — waiting on independent review of plan x' }),
    row('2-b', { dependsOn: ['a'] }),
    hold('3-c', { heldReason: 'held: plan-review — waiting' }),
  ];
  expect(slugs(jobs)).toEqual([]);
  expect(only(jobs)).toBe(false);
});

test('a cross-session dependency is a wait only when that row is one', () => {
  const mine = row('2-mine', { dependsOn: ['1-theirs'] });
  const held = [hold('1-theirs', { epicId: 'e2' }), mine];
  expect(slugs(held)).toEqual(['2-mine']);
  expect(only(held)).toBe(true);
  expect(slugs(held, { epicId: null })).toEqual(['1-theirs', '2-mine']);

  for (const status of ['pending', 'running', 'needs_review']) {
    const busy = [row('1-theirs', { epicId: 'e2', status }), mine];
    expect(slugs(busy)).toEqual([]);
    expect(only(busy)).toBe(false);
  }
});

test('cancelled, completed and skipped own rows do not matter; a row behind a cancelled one is not a wait', () => {
  const cancelled = row('2-x', { status: 'failed', cancelledAt: '2026-12-26T00:00:00Z' });
  const rest = [
    hold('1-live'),
    cancelled,
    row('3-y', { status: 'needs_review', cancelledAt: '2026-12-26T00:00:00Z' }),
    row('4-z', { status: 'completed' }),
    row('5-s', { status: 'skipped' }),
  ];
  expect(only(rest)).toBe(true);
  expect(slugs([...rest, row('6-w', { dependsOn: ['2-x'] })])).toEqual(['1-live']);
  expect(only([cancelled])).toBe(false);
});

test('a pending report-handler row counts as runnable work', () => {
  expect(only([hold('1-live'), row('2-report-settled-abc', { agentType: 'report-handler' })])).toBe(false);
});

test('rows of another project with the same bare slug never mix', () => {
  const other = { epicId: 'e1', cwd: '/other' };
  const heldElsewhere = [hold('1-dep', other), row('2-dep'), row('3-a', { dependsOn: ['dep'] })];
  expect(slugs(heldElsewhere)).toEqual([]);
  const busyElsewhere = [row('1-dep', { ...other, status: 'running' }), hold('2-dep'), row('3-a', { dependsOn: ['dep'] })];
  expect(slugs(busyElsewhere)).toEqual(['2-dep', '3-a']);
  expect(only(busyElsewhere)).toBe(true);
  // The same full slug in two projects: each row gets its own project's answer.
  const twins = [hold('1-dep', other), row('1-dep')];
  expect(twins.map((r) => isOutsideWaitRow(r, twins))).toEqual([true, false]);
});

test('onlyOutsideWaitsLeft is false while any own row is live or stopped, or with no wait at all', () => {
  for (const status of ['running', 'investigating', 'pending', 'quarantined', 'needs_review', 'failed']) {
    expect(only([hold('1-live'), row('2-a', { status })])).toBe(false);
    expect(only([hold('1-live'), row('2-a', { status, epicId: 'e2' })])).toBe(true);
  }
  expect(only([])).toBe(false);
  expect(only([row('1-a', { status: 'completed' })])).toBe(false);
  expect(onlyOutsideWaitsLeft({ jobs: [hold('1-live')], cwd: '/p' })).toBe(false);
});

test('a session is epicId, else sourcePromptId; bad input is empty', () => {
  const jobs = [hold('1-live', { epicId: undefined, sourcePromptId: 'e1' })];
  expect(slugs(jobs)).toEqual(['1-live']);
  expect(only(jobs)).toBe(true);
  expect(selectOutsideWaits()).toEqual([]);
  expect(selectOutsideWaits({ jobs: [null, undefined] })).toEqual([]);
  expect(isOutsideWaitRow(null, jobs)).toBe(false);
});

test('isOutsideWaitRow accepts a copy of the queue row', () => {
  const jobs = [hold('1-live'), row('2-a', { dependsOn: ['live'] }), row('3-b')];
  expect(jobs.map((r) => isOutsideWaitRow({ ...r }, jobs))).toEqual([true, true, false]);
});
