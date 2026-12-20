'use strict';
import { test, expect } from 'vitest';
const { summarizeOpResult: s } = require('../resultSay.cjs');
const { refusalText } = require('../../desktop/desktopContract.cjs');

test('string fields win', () => {
  expect(s('x', { message: 'Hello there' })).toBe('Hello there');
  expect(s('x', { summary: 'Sum', message: 'm' })).toBe('Sum');
});
test('scalars, arrays, secret skip, max 5', () => {
  expect(s('x', { a: 1, apiKey: 'z', authToken: 'q', list: [1, 2], nested: { y: 1 }, b: true, c: 'c', d: null, e: 5 }))
    .toBe('a: 1, list: 2 items, b: true, c: c, d: null');
});
test('malformed', () => {
  for (const v of [null, undefined, 3, 'x', [], {}]) expect(s('x', v)).toBe('Done.');
  const bad = {}; Object.defineProperty(bad, 'say', { get() { throw new Error('x'); }, enumerable: true });
  expect(s('x', bad)).toBe('Done.');
});
test('300-char cap', () => {
  expect(s('x', { say: 'a'.repeat(1000) }).length).toBeLessThanOrEqual(300);
});
test('desktop.status', () => {
  expect(s('desktop.status', { enabled: true, installed: true })).toBe('Desktop control is on and ready.');
  expect(s('desktop.status', { enabled: false })).toBe('Desktop control is off.');
  const r = s('desktop.status', { enabled: true, reason: 'not-installed', taskRunning: true });
  expect(r).toContain(refusalText('not-installed').replace(/[.\s]+$/, ''));
  expect(r).not.toContain('not-installed');
  expect(r.endsWith(' A task is running.')).toBe(true);
});
