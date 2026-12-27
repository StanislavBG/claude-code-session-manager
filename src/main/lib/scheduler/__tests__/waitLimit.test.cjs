/**
 * waitLimit.test.cjs — validation of the PRD wait fields (`waitsFor`,
 * `waitUntil`) and lastWaitAt, the last moment a held row may wait.
 *
 * Run: timeout 120 npx vitest run src/main/lib/scheduler/__tests__/waitLimit.test.cjs
 */

'use strict';

import { test, expect } from 'vitest';

const {
  normalizeWaitsFor, normalizeWaitUntil, normalizeWaitFields, lastWaitAt, isWaitUntilPast,
  waitExpiredError, DEFAULT_WAIT_DAYS,
} = require('../waitLimit.cjs');

// Local noon, so every expectation holds in any timezone.
const NOW = new Date(2026, 11, 26, 12).getTime();

test('normalizeWaitsFor: one line, 1 to 200 characters, trimmed; blank is null', () => {
  expect(normalizeWaitsFor('  Apple: approve "the app"  ')).toBe('Apple: approve "the app"');
  expect(normalizeWaitsFor('x'.repeat(200))).toHaveLength(200);
  for (const blank of [undefined, null, '', '   ']) expect(normalizeWaitsFor(blank)).toBeNull();
  expect(() => normalizeWaitsFor('x'.repeat(201))).toThrow(/at most 200/);
  for (const nl of ['\n', '\r', '\u2028', '\u2029']) expect(() => normalizeWaitsFor(`a${nl}b`)).toThrow(/one line/);
  expect(() => normalizeWaitsFor(42)).toThrow(/waitsFor must be a string/);
});

test('normalizeWaitUntil: a real YYYY-MM-DD date', () => {
  expect(normalizeWaitUntil(' 2027-01-05 ', NOW)).toBe('2027-01-05');
  for (const blank of [undefined, null, '', '  ']) expect(normalizeWaitUntil(blank, NOW)).toBeNull();
  for (const bad of ['2027-1-5', '01/05/2027', '2027-02-30', '2027-13-01', '2027-00-10', '2027-01-05T00:00:00Z', 'soon', 20270105]) {
    expect(() => normalizeWaitUntil(bad, NOW), String(bad)).toThrow(/YYYY-MM-DD/);
  }
});

test('normalizeWaitUntil: today and 180 days ahead pass, yesterday and 181 days do not', () => {
  expect(normalizeWaitUntil('2026-12-26', NOW)).toBe('2026-12-26');
  expect(normalizeWaitUntil('2027-06-24', NOW)).toBe('2027-06-24');
  expect(() => normalizeWaitUntil('2026-12-25', NOW)).toThrow(/past/);
  expect(() => normalizeWaitUntil('2027-06-25', NOW)).toThrow(/180 days/);
});

test('normalizeWaitUntil: today still passes in the last and first minute of the local day', () => {
  expect(normalizeWaitUntil('2026-12-26', new Date(2026, 11, 26, 23, 59, 59).getTime())).toBe('2026-12-26');
  expect(normalizeWaitUntil('2026-12-26', new Date(2026, 11, 26, 0, 0, 0).getTime())).toBe('2026-12-26');
});

test('normalizeWaitFields refuses either field without a preflight', () => {
  expect(normalizeWaitFields({ preflight: 'test -f a', waitsFor: 'x', waitUntil: '2027-01-05' }, NOW))
    .toEqual({ ok: true, waitsFor: 'x', waitUntil: '2027-01-05' });
  expect(normalizeWaitFields({ waitsFor: 'x' }, NOW)).toEqual({ ok: false, error: expect.stringMatching(/waitsFor needs a preflight/) });
  expect(normalizeWaitFields({ preflight: ' ', waitUntil: '2027-01-05' }, NOW)).toEqual({ ok: false, error: expect.stringMatching(/waitUntil needs a preflight/) });
  expect(normalizeWaitFields({ waitsFor: '', waitUntil: '' }, NOW)).toEqual({ ok: true, waitsFor: null, waitUntil: null });
});

test('lastWaitAt: end of the waitUntil day, else hold start plus 30 days, else null', () => {
  const since = '2026-12-01T10:00:00.000Z';
  expect(DEFAULT_WAIT_DAYS).toBe(30);
  expect(lastWaitAt({ waitUntil: '2027-01-05', preflightHold: { since } })).toBe(new Date(2027, 0, 5, 23, 59, 59, 999).getTime());
  // A past date is still read: only setting one is refused.
  expect(lastWaitAt({ waitUntil: '2020-01-05' })).toBe(new Date(2020, 0, 5, 23, 59, 59, 999).getTime());
  expect(lastWaitAt({ preflightHold: { since } })).toBe(Date.parse(since) + 30 * 86_400_000);
  expect(lastWaitAt({ waitUntil: 'garbage', preflightHold: { since } })).toBe(Date.parse(since) + 30 * 86_400_000);
  for (const row of [undefined, null, {}, { preflightHold: {} }, { preflightHold: { since: 'nope' } }]) expect(lastWaitAt(row)).toBeNull();
});

test('lastWaitAt counts from waitFrom when the hold has one', () => {
  const [since, waitFrom] = ['2026-09-01T10:00:00.000Z', '2026-12-01T10:00:00.000Z'];
  expect(lastWaitAt({ preflightHold: { since, waitFrom } })).toBe(Date.parse(waitFrom) + 30 * 86_400_000);
  expect(lastWaitAt({ preflightHold: { since, waitFrom: 'nope' } })).toBe(Date.parse(since) + 30 * 86_400_000);
});

test('isWaitUntilPast: only for a real date whose day is over', () => {
  expect(isWaitUntilPast({ waitUntil: '2026-12-25' }, NOW)).toBe(true);
  expect(isWaitUntilPast({ waitUntil: '2026-12-26' }, NOW)).toBe(false);
  for (const row of [undefined, {}, { waitUntil: null }, { preflightHold: { since: '2020-01-01T00:00:00.000Z' } }]) expect(isWaitUntilPast(row, NOW)).toBe(false);
});

test('waitExpiredError names the date and what was waited for, else the command', () => {
  const lastAt = lastWaitAt({ waitUntil: '2027-01-05' });
  expect(waitExpiredError({ lastAt, waitsFor: 'the store', command: 'test -f a' })).toBe('waited until 2027-01-05, but the precondition never came true: the store');
  expect(waitExpiredError({ lastAt, waitsFor: null, command: 'test -f a' })).toBe('waited until 2027-01-05, but the precondition never came true: test -f a');
});
