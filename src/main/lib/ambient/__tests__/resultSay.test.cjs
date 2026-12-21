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

test('desktop.status enabled but not installed, no reason', () => {
  const r = s('desktop.status', { enabled: true, installed: false });
  expect(r).toBe(`Desktop control is not ready: ${refusalText('not-installed').replace(/[.\s]+$/, '')}.`);
});

test('secret filter matches whole key segments only', () => {
  const r = s('x', { keys: 3, keyboard: 'us', monkey: 1, author: 'a', apiKey: 'K1', auth_token: 'T1', secret: 'S1' });
  expect(r).toContain('keys: 3');
  expect(r).toContain('keyboard: us');
  expect(r).not.toMatch(/K1|T1|S1/);
  expect(s('x', { author: 'a', monkey: 1 })).toBe('author: a, monkey: 1');
});

const RI_SAY = 'Desktop control is on, but it cannot click or type here: the desktop screen-sharing portal offers no remote keyboard or mouse (RemoteDesktop), so desktop control can watch but cannot click or type here. Known on Pop!_OS COSMIC.';
test('desktop.status with remote-input-unavailable says it cannot click or type', () => {
  const out = s('desktop.status', { enabled: true, installed: true, driveRefusal: 'remote-input-unavailable' });
  expect(out).toBe(RI_SAY);
  expect(out.length).toBeLessThan(300);
  expect(out).not.toContain('ready');
  expect(out).not.toContain('…');
  expect(out).not.toContain('...');
});
test('desktop.status driveRefusal keeps off / not-ready sentences and ignores non-strings', () => {
  expect(s('desktop.status', { enabled: false, installed: true, driveRefusal: 'remote-input-unavailable' })).toBe('Desktop control is off.');
  expect(s('desktop.status', { enabled: true, installed: false, driveRefusal: 'remote-input-unavailable' })).toMatch(/^Desktop control is not ready/);
  expect(s('desktop.status', { enabled: true, installed: true, driveRefusal: 7 })).toBe('Desktop control is on and ready.');
});
