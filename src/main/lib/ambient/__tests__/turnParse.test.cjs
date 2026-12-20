'use strict';
import { test, expect } from 'vitest';
const { parseTurn } = require('../turnParse.cjs');

test.each(['stop', 'Cancel.', '  never mind!', 'never   mind', 'NEVERMIND?'])('stop: %s', (s) => {
  expect(parseTurn(s)).toEqual({ kind: 'stop' });
});
test.each(['confirm', 'Approve', 'yes', 'yes do it', 'do it!'])('confirm: %s', (s) => {
  expect(parseTurn(s)).toEqual({ kind: 'confirm' });
});
test.each(['deny', 'No.', "don't", 'Don’t'])('deny: %s', (s) => {
  expect(parseTurn(s)).toEqual({ kind: 'deny' });
});
test('stop the timer is agent', () => {
  expect(parseTurn('stop the timer')).toEqual({ kind: 'agent', text: 'stop the timer' });
});
test('dictate forms', () => {
  expect(parseTurn('prompt Build It')).toEqual({ kind: 'dictate', text: 'Build It' });
  expect(parseTurn('Prompt: Build It')).toEqual({ kind: 'dictate', text: 'Build It' });
  expect(parseTurn('prompt to Alpha: Fix Bug')).toEqual({ kind: 'dictate', target: 'Alpha', text: 'Fix Bug' });
  expect(parseTurn('prompt to Alpha, Fix Bug')).toEqual({ kind: 'dictate', target: 'Alpha', text: 'Fix Bug' });
  expect(parseTurn('prompt to build a login page')).toEqual({ kind: 'dictate', text: 'to build a login page' });
});
test('empty forms', () => {
  for (const s of ['prompt', 'prompt to alpha:', '', '   ', null, undefined, 42, {}]) {
    expect(parseTurn(s)).toEqual({ kind: 'empty' });
  }
});
test('truncates to 2000 chars', () => {
  const r = parseTurn('a'.repeat(5000));
  expect(r).toEqual({ kind: 'agent', text: 'a'.repeat(2000) });
});
