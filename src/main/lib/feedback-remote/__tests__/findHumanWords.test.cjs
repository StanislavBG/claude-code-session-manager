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

describe('short question quoted whole', () => {
  const ASK = 'Fix the logo';
  const laterMessages = (n) => { for (let i = 1; i <= n; i++) L.recordHumanPrompt('s1', `later message number ${i}`, 1000 + i * 10); };

  test.each([
    ['Approve', { kind: 'approve' }, 'approve'],
    ['Approve with a note', { kind: 'approve', note: 'only the header' }, 'approve'],
    ['You decide', { kind: 'delegate' }, 'delegate'],
    ['a typed card answer', { kind: 'answer', text: 'yes' }, 'answer'],
  ])('%s: found, ignoring case, outer quotes and end punctuation', (_name, answer, via) => {
    reply(answer, 1000, ASK);
    laterMessages(2);
    for (const quote of [ASK, 'fix the LOGO', '"Fix the logo"', '\u201CFix the logo.\u201D', 'Fix the logo?!']) {
      expect(L.findHumanWords('s1', quote, 5000)).toMatchObject({ via, question: ASK, at: 1000 });
    }
  });

  test('end punctuation of the question itself is ignored', () => {
    reply({ kind: 'approve' }, 1000, 'Fix the logo?');
    expect(L.findHumanWords('s1', ASK, 2000)).toMatchObject({ via: 'approve', question: 'Fix the logo?' });
  });

  test.each([
    ['approve', { kind: 'approve' }], ['delegate', { kind: 'delegate' }], ['answer', { kind: 'answer', text: 'yes' }],
  ])('%s: a part, or a reply older than the 3 most recent, is not found', (_name, answer) => {
    reply(answer, 1000, ASK);
    for (const part of ['the logo', 'Fix', 'Fix the log']) expect(L.findHumanWords('s1', part, 2000)).toBeNull();
    laterMessages(3);
    expect(L.findHumanWords('s1', ASK, 5000)).toBeNull();
  });

  test('a short part of a long question is not found', () => {
    reply({ kind: 'approve' }, 1000);
    expect(L.findHumanWords('s1', 'usage limit', 2000)).toBeNull();
  });

  test('a refused or unanswered question is not found', () => {
    L.recordHumanPrompt('s1', 'hello there', 900);
    expect(L.findHumanWords('s1', ASK, 2000)).toBeNull();
    reply({ kind: 'answer', text: 'No.' }, 1000, ASK);
    expect(L.findHumanWords('s1', ASK, 2000)).toBeNull();
  });

  test('a long question quote still counts past the 3 most recent', () => {
    reply({ kind: 'approve' }, 1000);
    laterMessages(3);
    expect(L.findHumanWords('s1', 'raise the usage limit for all', 5000)).toMatchObject({ via: 'approve', question: Q });
  });
});

describe('a later plain no to the same question', () => {
  const ASK = 'Fix the logo';
  const PART = 'raise the usage limit for all';
  const NO = { kind: 'answer', text: 'No.' };
  const YES = { kind: 'answer', text: 'yes' };
  const find = (quote) => L.findHumanWords('s1', quote, 5000);

  describe.each([
    ['approve', { kind: 'approve' }], ['delegate', { kind: 'delegate' }], ['answer', YES],
  ])('after %s', (via, answer) => {
    test('cancels it for a short and a long quote of the question', () => {
      reply(answer, 1000, ASK); reply(NO, 1100, ASK);
      expect(find(ASK)).toBeNull();
      reply(answer, 1200); reply(NO, 1300);
      expect(find(PART)).toBeNull();
      expect(find(Q)).toBeNull();
    });

    test('a yes newer than the no is found', () => {
      reply(NO, 1000, ASK); reply(answer, 1100, ASK);
      expect(find(ASK)).toMatchObject({ via, at: 1100 });
      reply(NO, 1200); reply(answer, 1300);
      expect(find(PART)).toMatchObject({ via, at: 1300 });
    });

    test('a no to another question hides nothing', () => {
      reply(answer, 1000, ASK); reply(answer, 1100); reply(NO, 1200, 'Delete the old logo files?');
      expect(find(ASK)).toMatchObject({ via, at: 1000 });
      expect(find(PART)).toMatchObject({ via, at: 1100 });
    });

    test('a later repeat left empty cancels nothing', () => {
      reply(answer, 1000); reply({ kind: 'answer', text: ' ' }, 1100);
      expect(find(PART)).toMatchObject({ via, at: 1000 });
    });
  });

  test('every older yes is cancelled, whatever the case and spacing of the question', () => {
    reply({ kind: 'approve' }, 1000); reply(YES, 1100); reply(NO, 1200, Q.toUpperCase().replace(' ', '  '));
    expect(find(PART)).toBeNull();
  });

  test.each(['approve', 'delegate'])('cancels a quote of the %s button text', (kind) => {
    reply({ kind }, 1000); reply(NO, 1100);
    expect(find(TS_CHOICE[kind])).toBeNull();
    expect(find(TS_CHOICE[kind].slice(0, 30))).toBeNull();
  });

  test.each(['approve', 'delegate'])('the %s button text still finds a newer press, or one on another question', (kind) => {
    reply({ kind }, 1000, ASK); reply(NO, 1100);
    expect(find(TS_CHOICE[kind])).toMatchObject({ via: kind, question: ASK, at: 1000 });
    reply({ kind }, 1200);
    expect(find(TS_CHOICE[kind])).toMatchObject({ via: kind, question: Q, at: 1200 });
  });

  test('typed words are still found', () => {
    L.recordHumanPrompt('s1', 'please raise the usage limit for all of them', 900);
    reply({ kind: 'approve' }, 1000); reply(NO, 1100);
    expect(find(PART)).toMatchObject({ via: 'prompt', at: 900 });
  });

  describe.each([
    ['answer', (text) => ({ kind: 'answer', text })],
    ['approve', (note) => ({ kind: 'approve', note })],
    ['delegate', (note) => ({ kind: 'delegate', note })],
  ])('words typed with %s', (via, make) => {
    const WORDS = 'yes, do that for every one of them today';
    const WORDS_PART = 'do that for every one of them';
    const OTHER = 'Delete the old logo files?';
    const both = (first, second, at) => L.recordQuestionReply('s1', { questions: [Q, OTHER], answers: [first, second] }, at);

    test('are cancelled, whole, in part and short', () => {
      reply(make(WORDS), 1000);
      expect(find(WORDS)).toMatchObject({ via, at: 1000 });
      reply(NO, 1100);
      expect(find(WORDS)).toBeNull();
      expect(find(WORDS_PART)).toBeNull();
      reply(make('yes, do that'), 1200); reply(NO, 1300);
      expect(find('yes, do that')).toBeNull();
    });

    test.each([['long after', 3000], ['at once', 1101]])('are found when given again on the card %s', (_name, at) => {
      reply(make(WORDS), 1000); reply(NO, 1100); reply(make(WORDS), at);
      expect(find(WORDS_PART)).toMatchObject({ via, at, question: Q });
    });

    test.each([
      ['before the card', 500, 2000], ['after the card', 3000, 2000], ['right after the card', 2001, 2000],
    ])('are found when also typed in the chat %s', (_name, chatAt, cardAt) => {
      const steps = [[chatAt, () => L.recordHumanPrompt('s1', WORDS, chatAt)], [cardAt, () => reply(make(WORDS), cardAt)]];
      steps.sort((x, y) => x[0] - y[0]).forEach(([, run]) => run());
      reply(NO, 4000);
      const hit = find(WORDS_PART);
      expect(hit).toMatchObject({ via: 'prompt', at: chatAt });
      expect(Object.keys(hit).sort()).toEqual(['at', 'key', 'text', 'via']);
    });

    test('do not use up a waiting chat message with the same words', () => {
      L.recordHumanPrompt('s1', WORDS, 500, undefined, { queued: true });
      reply(make(WORDS), 2000); reply(NO, 2100);
      L.recordHumanPrompt('s1', WORDS, 4000);
      expect(find(WORDS_PART)).toMatchObject({ via: 'prompt', at: 500 });
    });

    test('that answered two questions in one reply count until both are refused', () => {
      both(make(WORDS), make(WORDS), 1000);
      reply(NO, 1100);
      expect(find(WORDS_PART)).toMatchObject({ via, at: 1000, question: OTHER });
      reply(NO, 1200, OTHER);
      expect(find(WORDS_PART)).toBeNull();
    });

    test('that answered another question are still found', () => {
      reply(make(WORDS), 1000, OTHER); reply({ kind: 'approve' }, 1050); reply(NO, 1100);
      expect(find(WORDS_PART)).toMatchObject({ via, at: 1000, question: OTHER });
    });

    test('stay cancelled after ten more card replies', () => {
      reply(make(WORDS), 1000); reply(NO, 1100);
      for (let i = 0; i < 10; i++) reply({ kind: 'approve' }, 1200 + i, `Later question number ${i}?`);
      expect(find(WORDS_PART)).toBeNull();
    });
  });

  test('a no removes no stored entry', () => {
    reply({ kind: 'answer', text: 'yes, do that' }, 1000); reply(NO, 1100);
    expect(L.__entryCountForTest('s1')).toBe(2);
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
