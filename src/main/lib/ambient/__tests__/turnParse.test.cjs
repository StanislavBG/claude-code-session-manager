'use strict';
import { test, expect, describe } from 'vitest';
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

const { stripEcho, answerTail } = require('../turnParse.cjs');

test('stripEcho: full echo of a spoken reply', () => {
  const spoken =
    "Yes, I can hear you. I'm the voice agent for your computer. I can open apps, browse, and look things up on the web, and I can also manage Session Manager: sessions, projects, the scheduler, memory, and usage.";
  expect(
    stripEcho("I can hear you. I'm the voice agent for your computer. I can open apps, browse and look things up on the web.", [spoken]),
  ).toBe('');
});
test('stripEcho: garbled echo (b)', () => {
  const spoken = 'The desktop control kernel stopped with an error. Check the log line or reinstall it.';
  const r = stripEcho('Roll curdle stop with an error, check the log line or read install if.', [spoken]);
  // The stated algorithm cannot reach '': best prefix costs exceed 25%, so the text is returned unchanged.
  expect(r).toBe('Roll curdle stop with an error, check the log line or read install if.');
});
test('stripEcho: 1-2 shared words unchanged', () => {
  expect(stripEcho('Open the browser please', ['Opening the browser to check your X account now'])).toBe('Open the browser please');
});
test('stripEcho: no match / bad input', () => {
  expect(stripEcho('something else entirely here', ['say confirm or deny'])).toBe('something else entirely here');
  expect(stripEcho(42, ['a b c'])).toBe('');
});
test('stripEcho: echo then owner words', () => {
  expect(stripEcho('now say confirm or deny. Now go ahead', ['Opening the browser now, say confirm or deny.'])).toBe('Now go ahead');
});
test('answerTail', () => {
  expect(answerTail("But rather the chance you'll have to encounter out, say confirm or deny. Confirm")).toBe('confirm');
  expect(answerTail('Hey, I was not able to confirm the message that asked me to open a browser.')).toBeNull();
  expect(answerTail('say confirm or deny')).toBeNull();
  expect(answerTail('Confirm')).toBe('confirm');
  expect(answerTail('No.')).toBe('deny');
  expect(answerTail('')).toBeNull();
  expect(answerTail('...')).toBeNull();
  expect(answerTail(42)).toBeNull();
});

describe('6293 stripEcho answer tail', () => {
  const sp = ['Opening a browser — say confirm or deny.'];
  test('owner answer kept', () => {
    expect(stripEcho('say confirm or deny. Confirm', sp)).toBe('Confirm');
    expect(stripEcho('say confirm or deny. Deny', sp)).toBe('Deny');
  });
  test('echo only', () => {
    expect(stripEcho('say confirm or deny', sp)).toBe('');
  });
  test('answer word inside the echo is echo', () => {
    expect(stripEcho('Okay, do it.', ['Okay, do it.'])).toBe('');
    expect(stripEcho('Got it, yes.', ['Got it, yes.'])).toBe('');
    expect(stripEcho('Got it, yes.', [])).toBe('Got it, yes.');
  });
  test('6302: one misheard word in a short whole-text echo is still echo', () => {
    expect(stripEcho('God it, yes.', ['Got it, yes.'])).toBe('');
    expect(stripEcho('Got it, yes.', [])).toBe('Got it, yes.');
    expect(stripEcho('Okay, do it.', ['Opening a browser — say confirm or deny.'])).toBe('Okay, do it.');
  });
  test('unpunctuated tail (pinned landed outcome)', () => {
    expect(stripEcho('say confirm or deny confirm', sp)).toBe('');
  });
});

describe('6359 stripEcho strips exactly the echo', () => {
  const A =
    'Yes, here. Desktop control not ready yet, being rebuilt inside Session Manager. Can start web sessions, manage sessions, check scheduler. What you need?';
  const B = 'Desktop control not ready. Web lookup possible. Start web session for Woodenville weather?';
  const C = 'Nothing to confirm.';
  const garbledB = 'Desktop control not ready, web lookup possible. Start web session for wood and build weather';
  test('long echo then a real question keeps the question', () => {
    const turn =
      'Yes, here desktop control not ready yet. Being rebuilt inside session manager can start web sessions manage sessions check scheduler what you need how many sessions are open right now';
    expect(stripEcho(turn, [A])).toBe('how many sessions are open right now');
  });
  test('echo of two replies in a row is all echo', () => {
    expect(stripEcho(`${garbledB} nothing to confirm.`, [A, B, C])).toBe('');
  });
  test('unpunctuated yes after an echo is the owner answer', () => {
    expect(stripEcho(`${garbledB} yes`, [B])).toBe('yes');
  });
  test('a yes found only in a different recent reply is kept', () => {
    expect(stripEcho(`${garbledB} yes`, [A, B])).toBe('yes');
    expect(stripEcho(`${garbledB} yes`, [B, A])).toBe('yes');
  });
  test('the answer word must be a whole word of the stripped reply to be echo', () => {
    expect(stripEcho('nothing new to report no', ['Nothing new to report.'])).toBe('no');
    expect(stripEcho('say yes or no no', ['Please say yes or no.'])).toBe('');
  });
});
