'use strict';
import { test, expect, beforeEach, describe } from 'vitest';
import { CHOICE_TEXT as TS_CHOICE } from '../../../../renderer/lib/questionReply';
const L = require('../humanPromptLedger.cjs');
const HOUR = 3600000;
const Q = 'Should I raise the usage limit for all of the projects now?';
const reply = (answer, at, q = Q) => L.recordQuestionReply('s1', { questions: [q], answers: [answer] }, at);
beforeEach(() => L._resetForTests());

describe('answers', () => {
  test('whole answer and question quote', () => {
    reply({ kind: 'answer', text: 'yes, all of t hem' }, 1000);
    const a = L.findHumanWords('s1', 'yes, all of t hem', 2000);
    expect(a).toMatchObject({ via: 'answer', question: Q, text: 'yes, all of t hem', at: 1000 });
    const b = L.findHumanWords('s1', 'raise the usage limit for all', 2000);
    expect(b).toMatchObject({ via: 'answer', question: Q });
    expect(b.key).toBe(a.key);
  });
});

describe('buttons', () => {
  test.each(['approve', 'delegate'])('%s with and without note', (kind) => {
    reply({ kind }, 1000);
    const t = L.findHumanWords('s1', TS_CHOICE[kind], 2000);
    expect(t).toMatchObject({ via: kind, question: Q });
    expect(L.findHumanWords('s1', 'raise the usage limit for all', 2000).key).toBe(t.key);
    L._resetForTests();
    reply({ kind, note: 'only for Self' }, 1000);
    const n = L.findHumanWords('s1', 'only for Self', 2000);
    expect(n).toMatchObject({ via: kind, question: Q });
    expect(L.findHumanWords('s1', TS_CHOICE[kind], 2000).key).toBe(n.key);
    expect(L.findHumanWords('s1', 'raise the usage limit for all', 2000).key).toBe(n.key);
    expect(L.findHumanWords('s1', `${TS_CHOICE[kind]} My note: only for Self`, 2000).key).toBe(n.key);
  });
});

describe('null cases', () => {
  test('agent words, other session, old, bad input, refusals', () => {
    reply({ kind: 'answer', text: 'no' }, 1000);
    expect(L.findHumanWords('s1', 'raise the usage limit for all', 2000)).toBeNull();
    expect(L.findHumanWords('s1', 'no', 2000)).toBeNull();
    L.recordHumanPrompt('s1', 'No.', 1500); L.recordHumanPrompt('s1', 'not now', 1600);
    expect(L.findHumanWords('s1', 'No.', 2000)).toBeNull();
    expect(L.findHumanWords('s1', 'not now', 2000)).toBeNull();
    L.recordHumanPrompt('s1', 'ok go', 1700, 'Agent said: shall I proceed with the plan?');
    expect(L.findHumanWords('s1', 'shall I proceed with the plan?', 2000)).toBeNull();
    expect(L.findHumanWords('s1', 'ok go', 2000)).toMatchObject({ via: 'prompt', replyTo: expect.any(String) });
    expect(L.findHumanWords('s2', 'ok go', 2000)).toBeNull();
    expect(L.findHumanWords('s1', 'ok go', 1700 + 25 * HOUR)).toBeNull();
    for (const bad of ['', '  ', '...', '?!', null, 5, undefined]) expect(L.findHumanWords('s1', bad, 2000)).toBeNull();
    expect(L.findHumanWords(null, 'ok go', 2000)).toBeNull();
    expect(L.isBareRefusal('no, make it 85')).toBe(false);
  });
  test('never answered question', () => {
    expect(L.findHumanWords('s1', 'raise the usage limit for all', 2000)).toBeNull();
  });
});

describe('recency', () => {
  test('short quote only among 3 most recent', () => {
    L.recordHumanPrompt('s1', 'yes', 1000);
    expect(L.findHumanWords('s1', 'Yes.', 5000)).toMatchObject({ via: 'prompt' });
    for (let i = 1; i <= 3; i++) L.recordHumanPrompt('s1', `later message number ${i}`, 1000 + i * 10);
    expect(L.findHumanWords('s1', 'yes', 5000)).toBeNull();
  });
  test('button text typed as prompt', () => {
    L.recordHumanPrompt('s1', TS_CHOICE.approve, 1000);
    expect(L.findHumanWords('s1', TS_CHOICE.approve, 5000)).toMatchObject({ via: 'approve' });
    for (let i = 1; i <= 3; i++) L.recordHumanPrompt('s1', `later message number ${i}`, 1000 + i * 10);
    expect(L.findHumanWords('s1', TS_CHOICE.approve, 5000)).toBeNull();
  });
});

describe('emoji', () => {
  const UP = '\u{1F44D}';
  const DOWN = '\u{1F44E}';
  const TONE = '\u{1F3FD}';
  const VS16 = '\u{FE0F}';
  const CHECK = '\u{2714}';
  const typed = (text, at = 1000) => L.recordHumanPrompt('s1', text, at);

  test.each([['thumbs-up', UP], ['toned thumbs-up', UP + TONE], ['check mark', CHECK]])('%s typed and as a card answer', (_name, e) => {
    typed(e);
    expect(L.findHumanWords('s1', e, 2000)).toMatchObject({ via: 'prompt', text: e });
    L._resetForTests();
    reply({ kind: 'answer', text: e }, 1000);
    const a = L.findHumanWords('s1', e, 2000);
    expect(a).toMatchObject({ via: 'answer', text: e, question: Q });
    expect(L.findHumanWords('s1', 'raise the usage limit for all', 2000).key).toBe(a.key);
  });

  test('U+FE0F is ignored on either side, skin tone is exact', () => {
    typed(CHECK + VS16);
    expect(L.findHumanWords('s1', CHECK, 2000)).toMatchObject({ via: 'prompt' });
    L._resetForTests();
    typed(CHECK);
    expect(L.findHumanWords('s1', CHECK + VS16, 2000)).toMatchObject({ via: 'prompt' });
    typed(UP + TONE, 1100);
    expect(L.findHumanWords('s1', UP, 2000)).toBeNull();
  });

  test('matches the whole message only, among the 3 most recent', () => {
    typed(`${UP} looks good`);
    expect(L.findHumanWords('s1', UP, 2000)).toBeNull();
    typed(UP, 1001);
    typed('later message 1', 1010); typed('later message 2', 1020);
    expect(L.findHumanWords('s1', UP, 2000)).toMatchObject({ via: 'prompt' });
    typed('later message 3', 1030);
    expect(L.findHumanWords('s1', UP, 2000)).toBeNull();
  });

  test.each([
    ['plain', DOWN], ['toned', DOWN + TONE], ['with U+FE0F', DOWN + VS16], ['repeated', DOWN + DOWN],
    ['repeated with a space', `${DOWN} ${DOWN}`], ['toned and repeated', `${DOWN}${TONE} ${DOWN}${TONE}`],
    ['with !', `${DOWN}!`], ['toned with ...', `${DOWN}${TONE}...`], ['no + emoji', `no ${DOWN}`],
  ])('thumbs-down is a bare refusal: %s', (_name, e) => {
    expect(L.isBareRefusal(e)).toBe(true);
    typed(e);
    expect(L.findHumanWords('s1', e, 2000)).toBeNull();
    expect(L.findHumanWords('s1', UP, 2000)).toBeNull();
    L._resetForTests();
    reply({ kind: 'answer', text: e }, 1000);
    expect(L.findHumanWords('s1', e, 2000)).toBeNull();
    expect(L.findHumanWords('s1', 'raise the usage limit for all', 2000)).toBeNull();
  });

  test('other emoji and thumbs-down with words are not bare refusals', () => {
    for (const t of [UP, CHECK, UP + DOWN, `${DOWN} make it 85`, '', '...', TONE]) expect(L.isBareRefusal(t)).toBe(false);
  });

  test.each(['.', '?!', '...', '-', VS16])('punctuation-only %j is refused and never matches a thumbs-up', (p) => {
    typed(p);
    expect(L.findHumanWords('s1', p, 2000)).toBeNull();
    expect(L.findHumanWords('s1', UP, 2000)).toBeNull();
  });
});

test('CHOICE_TEXT equals the renderer one', () => {
  expect(L.CHOICE_TEXT).toEqual(TS_CHOICE);
});
