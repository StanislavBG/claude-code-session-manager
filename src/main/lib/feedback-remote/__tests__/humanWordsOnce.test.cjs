'use strict';

import { test, expect } from 'vitest';
const { createHumanWordsOnce, HUMAN_WORDS_NOT_FOUND, REQUEST_ALREADY_USED } = require('../humanWordsOnce.cjs');

const H = 24 * 60 * 60 * 1000;

test('reserve then repeated reserve', () => {
  const o = createHumanWordsOnce();
  expect(o.reserve('a', 0)).toBe(true);
  expect(o.reserve('a', 1)).toBe(false);
  expect(o.reserve('b', 1)).toBe(true);
});
test('release frees', () => {
  const o = createHumanWordsOnce();
  o.reserve('a', 0);
  o.release('a');
  expect(o.reserve('a', 1)).toBe(true);
});
test('expiry boundary: held at exactly ttl, free after', () => {
  const o = createHumanWordsOnce({ ttlMs: 100 });
  o.reserve('a', 0);
  expect(o.reserve('a', 100)).toBe(false);
  expect(o.reserve('a', 101)).toBe(true);
  expect(createHumanWordsOnce().reserve('x', 0)).toBe(true);
  const d = createHumanWordsOnce();
  d.reserve('x', 0);
  expect(d.reserve('x', H)).toBe(false);
  expect(d.reserve('x', H + 1)).toBe(true);
});
test('touch restarts ttl and records unheld keys', () => {
  const o = createHumanWordsOnce({ ttlMs: 100 });
  o.reserve('a', 0);
  o.touch('a', 90);
  expect(o.reserve('a', 150)).toBe(false);
  o.touch('n', 0);
  expect(o.reserve('n', 1)).toBe(false);
});
test('instances do not share keys', () => {
  const a = createHumanWordsOnce();
  const b = createHumanWordsOnce();
  a.reserve('k', 0);
  expect(b.reserve('k', 0)).toBe(true);
});
test('refusal texts exported', () => {
  expect(HUMAN_WORDS_NOT_FOUND).toMatch(/^the quoted words were not found/);
  expect(REQUEST_ALREADY_USED).toMatch(/already authorized one change/);
});
