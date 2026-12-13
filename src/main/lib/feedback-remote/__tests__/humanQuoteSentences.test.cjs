'use strict';

import { test, expect } from 'vitest';
const { sentenceSpans, isQuestion, sentencesAtQuote } = require('../humanQuoteSentences.cjs');

test('a decimal is not a sentence break', () => {
  const s = sentenceSpans('Set it to 14.5 now. Done');
  expect(s.map((x) => x.body)).toEqual(['set it to 14#5 now', 'done']);
  expect(s[0].term).toBe('.');
  expect(s[1].term).toBe('');
});

test('a question is detected', () => {
  const s = sentenceSpans('Raise the limit to 5? Yes!');
  expect(isQuestion(s[0])).toBe(true);
  expect(isQuestion(s[1])).toBe(false);
});

test('multi-sentence prompt: spans map back to the original text', () => {
  const text = 'Hello there.  Raise   the limit to 5;\nthanks';
  const s = sentenceSpans(text);
  expect(s.map((x) => x.body)).toEqual(['hello there', 'raise the limit to 5', 'thanks']);
  expect(text.slice(s[1].start, s[1].end)).toBe('Raise   the limit to 5');
  const hits = sentencesAtQuote(text, 'raise the LIMIT');
  expect(hits).toHaveLength(1);
  expect(hits[0].map((x) => x.body)).toEqual(['raise the limit to 5']);
});

test('a quote spanning a sentence break yields only sentences wholly inside it', () => {
  const text = 'One two. Three four. Five six.';
  const hits = sentencesAtQuote(text, 'two. Three four. Five');
  expect(hits).toHaveLength(1);
  expect(hits[0].map((x) => x.body)).toEqual(['three four']);
});

test('quote not found or empty yields nothing', () => {
  expect(sentencesAtQuote('abc', 'xyz')).toEqual([]);
  expect(sentencesAtQuote('abc', '   ')).toEqual([]);
});
