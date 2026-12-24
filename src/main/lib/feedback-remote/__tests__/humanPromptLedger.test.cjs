/**
 * humanPromptLedger.test.cjs — in-memory ledger of human-typed chat prompts.
 *
 * Run: timeout 300 npx vitest run src/main/lib/feedback-remote/__tests__/humanPromptLedger.test.cjs
 */

'use strict';

import { test, expect, beforeEach, describe } from 'vitest';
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
  expect(ledger.findAffirmedQuestion('s1', 'turn on the Scripts may run Tasks', 1000)).toBeNull();
});

test('findAffirmedQuestion finds affirmed questions and rejects others', () => {
  ledger.recordQuestionReply('s1', { questions: [Q], answers: [{ kind: 'answer', text: 'Yes.' }] }, 1000);
  expect(ledger.findAffirmedQuestion('s1', '  turn ON the scripts may   run tasks ', 2000)).toEqual({ question: Q, answer: 'Yes.', at: 1000 });
  expect(ledger.findAffirmedQuestion('s2', 'turn on the Scripts may run Tasks', 2000)).toBeNull();
  expect(ledger.findAffirmedQuestion('s1', 'turn on', 2000)).toBeNull();
  expect(ledger.findAffirmedQuestion('s1', 'turn on the Scripts may run Tasks', 1000 + 25 * HOUR)).toBeNull();
  ledger.recordQuestionReply('s3', { questions: [Q], answers: [{ kind: 'delegate', note: 'you decide' }] }, 1000);
  expect(ledger.findAffirmedQuestion('s3', 'turn on the Scripts may run Tasks', 2000)).toBeNull();
  ledger.recordQuestionReply('s4', { questions: [Q], answers: [{ kind: 'answer', text: 'not yet' }] }, 1000);
  expect(ledger.findAffirmedQuestion('s4', 'turn on the Scripts may run Tasks', 2000)).toBeNull();
});

test('Approve affirms the question only without a note; the note is the human\'s words', () => {
  ledger.recordQuestionReply('a1', { questions: [Q], answers: [{ kind: 'approve' }] }, 1000);
  const hit = ledger.findAffirmedQuestion('a1', Q, 2000);
  expect(hit).toEqual({ question: Q, answer: 'Approved', at: 1000 });
  expect(ledger.isAffirmativeAnswer(hit.answer)).toBe(true);
  expect(ledger.findHumanPromptContaining('a1', Q, 2000)).toBeNull();
  ledger.recordQuestionReply('a2', { questions: [Q], answers: [{ kind: 'approve', note: 'but only after the next release' }] }, 1000);
  expect(ledger.findAffirmedQuestion('a2', Q, 2000)).toBeNull();
  expect(ledger.findHumanPromptContaining('a2', 'only after the next release', 2000)).not.toBeNull();
});

test('isAffirmativeAnswer is conservative', () => {
  for (const t of ['yes', 'Yes.', 'y', 'yep', 'yeah', 'ok', 'okay', 'sure', 'approved', 'do it', 'go ahead', 'yes please', 'yes, turn it on'])
    expect(ledger.isAffirmativeAnswer(t)).toBe(true);
  for (const t of ['no', 'not yet', 'yes but only next week', '', 'yes ' + 'x'.repeat(60), 42])
    expect(ledger.isAffirmativeAnswer(t)).toBe(false);
});

test('answered questions obey per-session cap, MAX_SESSIONS, and text bound', () => {
  for (let i = 0; i < 11; i++)
    ledger.recordQuestionReply('s1', { questions: [`question number ${String(i).padStart(2, '0')} padding`], answers: [{ kind: 'answer', text: 'yes' }] }, 1000 + i);
  expect(ledger.findAffirmedQuestion('s1', 'question number 00 padding', 2000)).toBeNull();
  expect(ledger.findAffirmedQuestion('s1', 'question number 10 padding', 2000)).not.toBeNull();
  ledger.recordQuestionReply('qa', { questions: [Q], answers: [{ kind: 'answer', text: 'yes' }] }, 3000);
  for (let i = 0; i < 200; i++) ledger.recordHumanPrompt(`x${i}`, 'some prompt text here', 3001);
  expect(ledger.findAffirmedQuestion('qa', 'turn on the Scripts may run Tasks', 3002)).toBeNull();
  ledger.recordQuestionReply('big', { questions: ['z'.repeat(30000)], answers: [{ kind: 'answer', text: 'yes' }] }, 1000);
  expect(ledger.findAffirmedQuestion('big', 'z'.repeat(20), 1000).question.length).toBe(20000);
});

describe('findConsentReply', () => {
  const L = require('../humanPromptLedger.cjs');
  const ASK = "Turn on Bilko's Scripts may run Tasks switch.";
  test.each([
    ['do it', 'do it', true],
    ['Yes.', 'yes', true],
    ['you do it or implement mcp for next time', 'you do it or implement mcp for next time', true],
    ['go ahead and turn it on for the blog. thanks', 'go ahead and turn it on for the blog', true],
    ['do it later', 'do it later', false],
    ['yesterday I did it', 'yesterday I did it', false],
    ["sure, but don't", "sure, but don't", false],
    ['do it now please ok', 'do it', false],
  ])('%s / quote %s -> %s', (prompt, quote, ok) => {
    L._resetForTests();
    L.recordHumanPrompt('s', prompt, 1000, ASK);
    const r = L.findConsentReply('s', quote, 2000);
    expect(!!r).toBe(ok);
    if (ok) expect(r).toEqual({ text: prompt, replyTo: ASK, at: 1000 });
  });
  test('no replyTo, expired, or over 200 chars -> null', () => {
    L._resetForTests();
    L.recordHumanPrompt('s', 'do it', 1000);
    expect(L.findConsentReply('s', 'do it', 2000)).toBeNull();
    L.recordHumanPrompt('t', 'do it', 1000, ASK);
    expect(L.findConsentReply('t', 'do it', 1000 + 25 * 3600 * 1000)).toBeNull();
    L.recordHumanPrompt('u', `ok ${'x'.repeat(250)}`, 1000, ASK);
    expect(L.findConsentReply('u', `ok ${'x'.repeat(250)}`, 2000)).toBeNull();
  });
});
