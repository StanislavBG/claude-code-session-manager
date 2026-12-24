/**
 * missionRounds.test.cjs — the pure rules of a mission loop: score a round,
 * pick the best round, decide whether to go on.
 *
 * Run: timeout 120 npx vitest run src/main/lib/scheduler/__tests__/missionRounds.test.cjs
 */

'use strict';

import { describe, test, expect } from 'vitest';
const { scoreRound, bestRound, nextStep, needsComparison } = require('../missionRounds.cjs');

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

// Every input is frozen, so any mutation throws (strict mode) and fails the test.
const makeBrief = (over = {}) => deepFreeze({
  qualities: [{ id: 'clear', pass: 8 }, { id: 'true', pass: 7 }],
  maxRounds: 6,
  noGainRounds: 2,
  ...over,
});
const brief = makeBrief();
const judge = (clear, truth, fixes = []) => deepFreeze({
  scores: [{ quality: 'clear', score: clear }, { quality: 'true', score: truth }],
  fixes,
});
/** Rounds from totals; a string is an unscored status, an object adds fields. */
const makeRounds = (...specs) => deepFreeze(specs.map((spec, i) => {
  if (typeof spec === 'string') return { n: i + 1, status: spec };
  const fields = typeof spec === 'number' ? { total: spec } : spec;
  return { n: i + 1, status: 'scored', passed: false, ...fields };
}));

describe('scoreRound', () => {
  test('passes when every quality reaches its mark, with half points', () => {
    expect(scoreRound(brief, judge(8.5, 7))).toEqual({
      scores: { clear: 8.5, true: 7 }, total: 15.5, passed: true, fixes: [],
    });
  });

  test('one quality below its mark fails the round, whatever the total', () => {
    expect(scoreRound(brief, judge(7.5, 10))).toMatchObject({ total: 17.5, passed: false });
  });

  test('keeps the first 3 non-empty fixes', () => {
    expect(scoreRound(brief, judge(5, 5, ['', 'a', '  ', null, 'b', 'c', 'd'])).fixes)
      .toEqual(['a', 'b', 'c']);
  });

  test.each([0, 0.5, 10.5, 7.25, NaN, Infinity, '8', null, undefined])('rejects score %s', (score) => {
    expect(scoreRound(brief, judge(score, 7))).toEqual({ error: expect.any(String) });
  });

  test.each([
    ['missing', [{ quality: 'clear', score: 8 }]],
    ['unknown', [...judge(8, 8).scores, { quality: 'toString', score: 8 }]],
    ['listed twice', [...judge(8, 8).scores, { quality: 'clear', score: 8 }]],
  ])('rejects a quality that is %s', (word, scores) => {
    expect(scoreRound(brief, { scores, fixes: [] })).toEqual({ error: expect.stringContaining(word) });
  });

  test.each([null, undefined, 'text', {}, { scores: 'x' }, { scores: [null] }])(
    'a malformed answer %j is an error, not a throw',
    (output) => expect(scoreRound(brief, output)).toEqual({ error: expect.any(String) }),
  );
});

describe('bestRound', () => {
  test('null when no round is scored', () => {
    expect(bestRound([])).toBeNull();
    expect(bestRound(makeRounds('judge-failed', 'no-evidence'))).toBeNull();
  });

  test('the best round need not be the last', () => {
    expect(bestRound(makeRounds(10, 14, 'judge-failed', 12)).n).toBe(2);
  });

  test('a passed round beats a higher total that did not pass, in either order', () => {
    const pass = { total: 15, passed: true };
    expect(bestRound(makeRounds(17, pass)).n).toBe(2);
    expect(bestRound(makeRounds(pass, 17)).n).toBe(1);
  });

  test('a tie keeps the earlier round unless the later one beat it', () => {
    expect(bestRound(makeRounds(12, 12)).n).toBe(1);
    expect(bestRound(makeRounds(12, { total: 12, beatsBest: true })).n).toBe(2);
  });

  test('beatsBest does not lift a lower total', () => {
    expect(bestRound(makeRounds(12, { total: 11, beatsBest: true })).n).toBe(1);
  });

  test('three-way tie where only the second has beatsBest', () => {
    expect(bestRound(makeRounds(12, { total: 12, beatsBest: true }, 12)).n).toBe(2);
  });
});

describe('needsComparison', () => {
  test('true only when the newest scored round ties the best before it', () => {
    expect(needsComparison(brief, makeRounds(10, 12, 12))).toBe(true);
    expect(needsComparison(brief, makeRounds(12, 10, 10))).toBe(false);
    expect(needsComparison(brief, makeRounds(12, 13))).toBe(false);
    expect(needsComparison(brief, makeRounds(12, { total: 12, passed: true }))).toBe(false);
  });

  test('false without two scored rounds; unscored rounds are skipped', () => {
    expect(needsComparison(brief, [])).toBe(false);
    expect(needsComparison(brief, makeRounds('no-evidence', 12))).toBe(false);
    expect(needsComparison(brief, makeRounds(12, 'judge-failed', 12))).toBe(true);
  });
});

describe('nextStep', () => {
  const go = { action: 'continue' };
  const stop = (reason) => ({ action: 'stop', reason });

  test('continues before any round', () => {
    expect(nextStep(brief, [])).toEqual(go);
  });

  test('a pass in round 1 stops', () => {
    const round = { n: 1, status: 'scored', ...scoreRound(brief, judge(8, 7)) };
    expect(nextStep(brief, [round])).toEqual(stop('passed'));
  });

  test('a pass in the final round reports passed, not max-rounds', () => {
    const rounds = makeRounds(10, { total: 15, passed: true });
    expect(nextStep(makeBrief({ maxRounds: 2 }), rounds)).toEqual(stop('passed'));
  });

  test('no-gain at 2 scored rounds without a new best', () => {
    expect(nextStep(brief, makeRounds(12, 11))).toEqual(go);
    expect(nextStep(brief, makeRounds(12, 11, 12))).toEqual(stop('no-gain'));
    expect(nextStep(brief, makeRounds(12, 11, 13))).toEqual(go);
    expect(nextStep(brief, makeRounds(12, 13, 11))).toEqual(go);
  });

  test('no no-gain stop when a tied round won its comparison', () => {
    expect(nextStep(brief, makeRounds(12, 11, { total: 12, beatsBest: true }))).toEqual(go);
  });

  test('unscored rounds do not count towards no-gain', () => {
    expect(nextStep(brief, makeRounds(12, 'judge-failed', 'no-evidence', 11))).toEqual(go);
  });

  test('all-unscored rounds go on until max-rounds', () => {
    const four = makeBrief({ maxRounds: 4 });
    expect(nextStep(four, makeRounds(...Array(3).fill('judge-failed')))).toEqual(go);
    expect(nextStep(four, makeRounds(...Array(4).fill('judge-failed')))).toEqual(stop('max-rounds'));
  });

  test('max-rounds at 4 counts scored and unscored rounds', () => {
    const four = makeBrief({ maxRounds: 4 });
    expect(nextStep(four, makeRounds(10, 11, 12))).toEqual(go);
    expect(nextStep(four, makeRounds(10, 'no-evidence', 11, 12))).toEqual(stop('max-rounds'));
  });

  test.each([20, undefined])('hard stop at 8 when maxRounds is %s', (maxRounds) => {
    const loose = makeBrief({ maxRounds });
    expect(nextStep(loose, makeRounds(1, 2, 3, 4, 5, 6, 7))).toEqual(go);
    expect(nextStep(loose, makeRounds(1, 2, 3, 4, 5, 6, 7, 8))).toEqual(stop('max-rounds'));
  });
});
