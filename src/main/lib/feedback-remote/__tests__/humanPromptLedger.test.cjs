/**
 * humanPromptLedger.test.cjs — in-memory ledger of human-typed chat prompts.
 *
 * Run: timeout 300 npx vitest run src/main/lib/feedback-remote/__tests__/humanPromptLedger.test.cjs
 */

'use strict';

import { test, expect, beforeEach } from 'vitest';
const ledger = require('../humanPromptLedger.cjs');

const HOUR = 60 * 60 * 1000;

beforeEach(() => ledger._resetForTests());

test('exact match returns text and timestamp', () => {
  ledger.recordHumanPrompt('s1', 'please send feedback to the billing project', 1000);
  expect(ledger.findHumanPromptContaining('s1', 'send feedback to the billing', 2000)).toEqual({
    text: 'please send feedback to the billing project',
    at: 1000,
  });
});

test('whitespace and case insensitive match', () => {
  ledger.recordHumanPrompt('s1', 'Please   SEND\n feedback\tto the Billing project', 1000);
  const hit = ledger.findHumanPromptContaining('s1', '  send FEEDBACK   to the billing  ', 1500);
  expect(hit).not.toBeNull();
  expect(hit.at).toBe(1000);
});

test('short quote rejected', () => {
  ledger.recordHumanPrompt('s1', 'a'.repeat(100), 1000);
  expect(ledger.MIN_QUOTE_CHARS).toBe(20);
  expect(ledger.findHumanPromptContaining('s1', 'a'.repeat(19), 1000)).toBeNull();
  expect(ledger.findHumanPromptContaining('s1', 'a'.repeat(20), 1000)).not.toBeNull();
});

test('wrong or unknown session rejected', () => {
  ledger.recordHumanPrompt('s1', 'please send feedback to the billing project', 1000);
  expect(ledger.findHumanPromptContaining('s2', 'send feedback to the billing', 1000)).toBeNull();
  expect(ledger.findHumanPromptContaining('s1', 'something never typed by anyone', 1000)).toBeNull();
});

test('entries expire after 24 hours', () => {
  ledger.recordHumanPrompt('s1', 'please send feedback to the billing project', 0);
  expect(ledger.findHumanPromptContaining('s1', 'send feedback to the billing', 23 * HOUR)).not.toBeNull();
  expect(ledger.findHumanPromptContaining('s1', 'send feedback to the billing', 25 * HOUR)).toBeNull();
  // pruned: still gone even when queried at an earlier clock
  expect(ledger.findHumanPromptContaining('s1', 'send feedback to the billing', 1000)).toBeNull();
});

test('per-session cap of 10 drops the oldest', () => {
  for (let i = 0; i < 11; i++) {
    ledger.recordHumanPrompt('s1', `prompt number ${String(i).padStart(2, '0')} with padding`, 1000 + i);
  }
  expect(ledger.findHumanPromptContaining('s1', 'prompt number 00 with padding', 2000)).toBeNull();
  expect(ledger.findHumanPromptContaining('s1', 'prompt number 01 with padding', 2000)).not.toBeNull();
  expect(ledger.findHumanPromptContaining('s1', 'prompt number 10 with padding', 2000)).not.toBeNull();
});

test('200-session cap evicts least-recently-recorded session', () => {
  for (let i = 0; i < 200; i++) ledger.recordHumanPrompt(`s${i}`, `session prompt text number ${i}`, 1000);
  // re-record s0 so s1 becomes least recent
  ledger.recordHumanPrompt('s0', 'session prompt text number 0 again', 1001);
  ledger.recordHumanPrompt('s200', 'session prompt text number 200', 1002);
  expect(ledger.findHumanPromptContaining('s1', 'session prompt text number 1', 1003)).toBeNull();
  expect(ledger.findHumanPromptContaining('s0', 'session prompt text number 0', 1003)).not.toBeNull();
  expect(ledger.findHumanPromptContaining('s200', 'session prompt text number 200', 1003)).not.toBeNull();
});

test('bad input is ignored and long text truncated', () => {
  expect(() => ledger.recordHumanPrompt(null, 'x'.repeat(30))).not.toThrow();
  expect(() => ledger.recordHumanPrompt('s1', 42)).not.toThrow();
  expect(() => ledger.recordHumanPrompt('s1', '')).not.toThrow();
  ledger.recordHumanPrompt('s1', 'y'.repeat(30000), 1000);
  const hit = ledger.findHumanPromptContaining('s1', 'y'.repeat(20), 1000);
  expect(hit.text.length).toBe(20000);
});

const Q = 'Should I turn on the Scripts may run Tasks switch for this project?';

test('recordQuestionReply: answer text matchable, question text is not human-matchable', () => {
  ledger.recordQuestionReply('s1', { questions: [Q, 'Which day should the weekly pass run?'], answers: [
    { kind: 'answer', text: 'yes' },
    { kind: 'delegate', note: 'pick whichever day has the least traffic' },
  ] }, 1000);
  expect(ledger.findHumanPromptContaining('s1', 'turn on the Scripts may run Tasks', 2000)).toBeNull();
  expect(ledger.findHumanPromptContaining('s1', 'which day should the weekly', 2000)).toBeNull();
  expect(ledger.findHumanPromptContaining('s1', 'whichever day has the least', 2000)).not.toBeNull();
  ledger.recordQuestionReply('s2', { questions: [Q], answers: [{ kind: 'answer', text: 'yes, go ahead and turn it on today' }] }, 1000);
  expect(ledger.findHumanPromptContaining('s2', 'go ahead and turn it on', 2000)).not.toBeNull();
});

test('recordQuestionReply ignores malformed input and never throws', () => {
  const bad = [
    null, {}, { questions: [Q], answers: [] }, { questions: [], answers: [] },
    { questions: [''], answers: [{ kind: 'answer', text: 'yes' }] },
    { questions: [42], answers: [{ kind: 'answer', text: 'yes' }] },
    { questions: [Q], answers: [{ kind: 'answer', text: 7 }] },
    { questions: [Q], answers: [{ kind: 'bogus' }] },
    { questions: 'x', answers: 'y' },
  ];
  for (const b of bad) expect(() => ledger.recordQuestionReply('s1', b, 1000)).not.toThrow();
  expect(() => ledger.recordQuestionReply(null, { questions: [Q], answers: [{ kind: 'answer', text: 'yes' }] })).not.toThrow();
  expect(ledger.findHumanWords('s1', 'turn on the Scripts may run Tasks', 1000)).toBeNull();
});

test('a card question is not findable by findHumanPromptContaining; the note is the human\'s words', () => {
  ledger.recordQuestionReply('a1', { questions: [Q], answers: [{ kind: 'approve' }] }, 1000);
  expect(ledger.findHumanWords('a1', Q, 2000)).toMatchObject({ via: 'approve', question: Q, at: 1000 });
  expect(ledger.findHumanPromptContaining('a1', Q, 2000)).toBeNull();
  ledger.recordQuestionReply('a2', { questions: [Q], answers: [{ kind: 'approve', note: 'but only after the next release' }] }, 1000);
  expect(ledger.findHumanPromptContaining('a2', 'only after the next release', 2000)).not.toBeNull();
});

test('answered questions obey per-session cap, MAX_SESSIONS, and text bound', () => {
  for (let i = 0; i < 11; i++)
    ledger.recordQuestionReply('s1', { questions: [`question number ${String(i).padStart(2, '0')} padding`], answers: [{ kind: 'answer', text: 'yes' }] }, 1000 + i);
  expect(ledger.findHumanWords('s1', 'question number 00 padding', 2000)).toBeNull();
  expect(ledger.findHumanWords('s1', 'question number 10 padding', 2000)).not.toBeNull();
  ledger.recordQuestionReply('qa', { questions: [Q], answers: [{ kind: 'answer', text: 'yes' }] }, 3000);
  for (let i = 0; i < 200; i++) ledger.recordHumanPrompt(`x${i}`, 'some prompt text here', 3001);
  expect(ledger.findHumanWords('qa', 'turn on the Scripts may run Tasks', 3002)).toBeNull();
  ledger.recordQuestionReply('big', { questions: ['z'.repeat(30000)], answers: [{ kind: 'answer', text: 'yes' }] }, 1000);
  expect(ledger.findHumanWords('big', 'z'.repeat(20), 1000).question.length).toBe(20000);
});

const TYPED = 'yes, go ahead and turn it on today';
const TYPED_PART = 'go ahead and turn it on';
const card = (answer, at, question = Q) => ledger.recordQuestionReply('s1', { questions: [question], answers: [answer] }, at);
const NO = { kind: 'answer', text: 'no' };

test.each([
  ['answer', { kind: 'answer', text: TYPED }], ['approve', { kind: 'approve', note: TYPED }], ['delegate', { kind: 'delegate', note: TYPED }],
])('words typed with a card %s are not found after a later plain no', (_name, answer) => {
  card(answer, 1000);
  expect(ledger.findHumanPromptContaining('s1', TYPED_PART, 5000)).toEqual({ text: TYPED, at: 1000 });
  card(NO, 1100, 'Another question entirely?');
  expect(ledger.findHumanPromptContaining('s1', TYPED_PART, 5000)).toEqual({ text: TYPED, at: 1000 });
  card(NO, 1200);
  expect(ledger.findHumanPromptContaining('s1', TYPED_PART, 5000)).toBeNull();
  for (let i = 0; i < 10; i++) card({ kind: 'approve' }, 1300 + i, `Later question number ${i}?`);
  expect(ledger.findHumanPromptContaining('s1', TYPED_PART, 5000)).toBeNull();
  card(answer, 3000);
  expect(ledger.findHumanPromptContaining('s1', TYPED_PART, 5000)).toEqual({ text: TYPED, at: 3000 });
});

test('the same words typed in the chat before the card are still found after a no', () => {
  ledger.recordHumanPrompt('s1', TYPED, 1000);
  card({ kind: 'answer', text: TYPED }, 3000);
  card(NO, 4000);
  expect(ledger.findHumanPromptContaining('s1', TYPED_PART, 5000)).toEqual({ text: TYPED, at: 1000 });
});
