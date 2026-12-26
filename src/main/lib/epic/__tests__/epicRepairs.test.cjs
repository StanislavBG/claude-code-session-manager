'use strict';

import { test, expect, describe } from 'vitest';
const { makeRepairResolver } = require('../epicRepairs.cjs');

const ok = (t, validator = 'validate-w') => ({ verdict: 'verified', t, validator });
const bad = (t, validator = 'validate-w') => ({ verdict: 'refuted', t, validator });
const link = (slug, fixes = [], dependsOn = []) => ({ slug, fixes, dependsOn });

const input = ({ verdicts = {}, finishedAt = {}, live = [], links = [] }) => ({
  verdicts: new Map(Object.entries(verdicts)),
  finishedAt: new Map(Object.entries(finishedAt)),
  live: new Set(live),
  links,
});
const resolver = (over) => makeRepairResolver(input(over));

// `a` was refuted at 100; `fix-a` names it.
const LINKS = [link('10-a'), link('20-fix-a', ['10-a'])];

describe('which repairs count', () => {
  test('a repair that finished later and was verified, prefixes stripped', () => {
    const r = resolver({ verdicts: { a: bad(100), 'fix-a': ok(220) }, finishedAt: { 'fix-a': 200 }, links: LINKS });
    expect(r.repairedBy('a', 100)).toEqual(['fix-a']);
  });

  test('a verdict at the very moment of the finish is not older than it', () => {
    const r = resolver({ verdicts: { 'fix-a': ok(200) }, finishedAt: { 'fix-a': 200 }, links: LINKS });
    expect(r.repairedBy('a', 100)).toEqual(['fix-a']);
  });

  test('several passed repairs come back sorted', () => {
    const r = resolver({
      verdicts: { z: ok(300), b: ok(300) },
      finishedAt: { z: 200, b: 210 },
      links: [link('a'), link('z', ['a']), link('b', ['a'])],
    });
    expect(r.repairedBy('a', 100)).toEqual(['b', 'z']);
  });

  test.each([[50], [100]])('a repair finished at %i, not after the miss, does not count', (finish) => {
    const r = resolver({ verdicts: { 'fix-a': ok(300) }, finishedAt: { 'fix-a': finish }, links: LINKS });
    expect(r.repairedBy('a', 100)).toEqual([]);
  });

  test('an earlier or never-run repair is ignored, it does not hold back a passed one', () => {
    const r = resolver({
      verdicts: { early: bad(60), 'fix-a': ok(220) },
      finishedAt: { early: 50, 'fix-a': 200 },
      links: [...LINKS, link('early', ['a']), link('never', ['a'])],
    });
    expect(r.repairedBy('a', 100)).toEqual(['fix-a']);
    expect(resolver({ links: LINKS }).repairedBy('a', 100)).toEqual([]);
  });

  test('a PRD is never its own repair', () => {
    const r = resolver({ verdicts: { a: ok(300) }, finishedAt: { a: 200 }, links: [link('a', ['a'])] });
    expect(r.repairedBy('a', 100)).toEqual([]);
  });
});

describe('every candidate must have passed', () => {
  const two = (verdict, extra = {}) => resolver({
    verdicts: { 'fix-a': ok(220), ...(verdict ? { second: verdict } : {}) },
    finishedAt: { 'fix-a': 200, second: 300 },
    links: [...LINKS, link('second', ['a'])],
    ...extra,
  });

  test('control: both passed', () => {
    expect(two(ok(320)).repairedBy('a', 100)).toEqual(['fix-a', 'second']);
  });

  test.each([
    ['unvalidated', undefined],
    ['refuted', bad(320)],
    ['verified before its newest finish', ok(250)],
    ['verified at an unknown time', ok(NaN)],
  ])('one %s', (_name, verdict) => {
    expect(two(verdict).repairedBy('a', 100)).toEqual([]);
  });

  test('one live, even with an old verified run', () => {
    expect(two(ok(320), { live: ['second'] }).repairedBy('a', 100)).toEqual([]);
  });

  test('one live that never finished', () => {
    const r = resolver({
      verdicts: { 'fix-a': ok(220) }, finishedAt: { 'fix-a': 200 }, live: ['next'], links: [...LINKS, link('next', ['a'])],
    });
    expect(r.repairedBy('a', 100)).toEqual([]);
  });
});

describe('a refuted repair', () => {
  const chain = (last) => resolver({
    verdicts: { a: bad(100), 'fix-a': bad(220), 'fix-fix-a': last },
    finishedAt: { 'fix-a': 200, 'fix-fix-a': 300 },
    links: [...LINKS, link('fix-fix-a', ['fix-a'])],
  });

  test('passes when it was itself repaired', () => {
    expect(chain(ok(320)).repairedBy('a', 100)).toEqual(['fix-a']);
  });

  test('does not pass when its own repair was refuted', () => {
    expect(chain(bad(320)).repairedBy('a', 100)).toEqual([]);
  });

  test('does not pass when it ran again after the refutation and was not checked', () => {
    const r = resolver({
      verdicts: { 'fix-a': bad(220), 'fix-fix-a': ok(320) },
      finishedAt: { 'fix-a': 400, 'fix-fix-a': 300 },
      links: [...LINKS, link('fix-fix-a', ['fix-a'])],
    });
    expect(r.repairedBy('a', 100)).toEqual([]);
  });

  test('a fixes cycle ends and is not a repair', () => {
    const r = resolver({
      verdicts: { a: ok(420), b: bad(220) },
      finishedAt: { a: 400, b: 200 },
      links: [link('a', ['b']), link('b', ['a'])],
    });
    expect(r.repairedBy('a', 100)).toEqual([]);
  });

  test('a long line of repairs that each name all earlier ones resolves quickly', () => {
    const names = Array.from({ length: 60 }, (_, i) => `r${i}`);
    const verdicts = Object.fromEntries(names.map((n, i) => [n, i === 59 ? ok(i * 10 + 5) : bad(i * 10 + 5)]));
    const finishedAt = Object.fromEntries(names.map((n, i) => [n, i * 10]));
    const r = resolver({ verdicts, finishedAt, links: names.map((n, i) => link(n, names.slice(0, i))) });
    expect(r.repairedBy('r0', 5)).toHaveLength(59);
  });
});

describe('what a repair may name', () => {
  test('rule 2: a self-refuted validator is repaired through the PRD it checked', () => {
    const r = resolver({
      verdicts: { 'validate-x-live': bad(100, 'validate-x-live'), 'x-recheck': ok(220) },
      finishedAt: { 'x-recheck': 200 },
      links: [link('1-x'), link('2-validate-x-live', [], ['1-x']), link('3-x-recheck', ['1-x'])],
    });
    expect(r.repairedBy('validate-x-live', 100)).toEqual(['x-recheck']);
  });

  test('rule 2 is broad: one repair of either dependency counts', () => {
    const r = resolver({
      verdicts: { 'validate-xy': bad(100, 'validate-xy'), 'fix-y': ok(220) },
      finishedAt: { 'fix-y': 200 },
      links: [link('x'), link('y'), link('validate-xy', [], ['x', 'y']), link('fix-y', ['y'])],
    });
    expect(r.repairedBy('validate-xy', 100)).toEqual(['fix-y']);
  });

  test('rule 2 is for validators only: a repair of a work PRD dependency does not count', () => {
    const r = resolver({
      verdicts: { 'fix-x': ok(220) },
      finishedAt: { 'fix-x': 200 },
      links: [link('x'), link('y', [], ['x']), link('fix-x', ['x'])],
    });
    expect(r.repairedBy('y', 100)).toEqual([]);
  });

  test('rule 3: a made-up label is repaired through the validator that gave it', () => {
    const r = resolver({
      verdicts: { 'football-live': bad(100, 'validate-football'), 'fix-1': ok(220), 'fix-2': ok(320) },
      finishedAt: { 'fix-1': 200, 'fix-2': 300 },
      links: [link('validate-football'), link('fix-1', ['9-validate-football']), link('fix-2', ['validate-football'])],
    });
    expect(r.repairedBy('football-live', 100)).toEqual(['fix-1', 'fix-2']);
  });

  test('rule 3 does not apply to a known PRD', () => {
    const r = resolver({
      verdicts: { a: bad(100, 'validate-a'), 'fix-v': ok(220) },
      finishedAt: { 'fix-v': 200 },
      links: [link('a'), link('validate-a', [], ['a']), link('fix-v', ['validate-a'])],
    });
    expect(r.repairedBy('a', 100)).toEqual([]);
  });

  test('rule 3 with no validator on the verdict', () => {
    const r = resolver({
      verdicts: { label: bad(100, null), 'fix-a': ok(220) }, finishedAt: { 'fix-a': 200 }, links: LINKS,
    });
    expect(r.repairedBy('label', 100)).toEqual([]);
  });
});

describe('bad input', () => {
  test.each([[undefined], [null], [{}], ['x'], [{ verdicts: {}, finishedAt: [], live: 'a', links: {} }]])('%j', (arg) => {
    expect(makeRepairResolver(arg).repairedBy('a', 100)).toEqual([]);
  });

  test('malformed entries are skipped', () => {
    const r = resolver({
      verdicts: { a: null, 'fix-a': ok(220) },
      finishedAt: { 'fix-a': 200 },
      links: [null, 7, {}, { slug: 5 }, { slug: 'n', fixes: 'a' }, { slug: 'm', fixes: [null, 3], dependsOn: null }, ...LINKS],
    });
    expect(r.repairedBy('a', 100)).toEqual(['fix-a']);
    expect(r.repairedBy(undefined, 100)).toEqual([]);
    expect(r.repairedBy('', 100)).toEqual([]);
  });

  test.each([[NaN], [undefined], [null], ['100'], [-Infinity]])('sinceMs %s is not a time', (since) => {
    const r = resolver({ verdicts: { 'fix-a': ok(220) }, finishedAt: { 'fix-a': 200 }, links: LINKS });
    expect(r.repairedBy('a', since)).toEqual([]);
  });

  test('the input is never changed', () => {
    const arg = input({ verdicts: { a: bad(100), 'fix-a': ok(220) }, finishedAt: { 'fix-a': 200 }, live: ['q'], links: LINKS });
    const before = structuredClone(arg);
    makeRepairResolver(arg).repairedBy('a', 100);
    expect(arg).toEqual(before);
  });
});

describe('a stopped repair', () => {
  const stoppedResolver = (links, over = {}) => makeRepairResolver({
    ...input({ finishedAt: { 'fix-a': 200, ...over.finishedAt }, verdicts: over.verdicts, links }),
    stopped: new Map([['fix-a', 200], ...(over.stopped ?? [])]),
  });

  test('does not pass by itself, passes through its own repair', () => {
    expect(stoppedResolver(LINKS).repairedBy('a', 100)).toEqual([]);
    const links = [...LINKS, link('30-fix-2', ['20-fix-a'])];
    expect(stoppedResolver(links, { finishedAt: { 'fix-2': 300 }, verdicts: { 'fix-2': ok(310) } }).repairedBy('a', 100)).toEqual(['fix-a']);
  });

  test('a fixes cycle through stopped repairs ends with []', () => {
    const links = [...LINKS, link('30-fix-2', ['20-fix-a']), link('20-fix-a', ['30-fix-2'])];
    expect(stoppedResolver(links, { finishedAt: { 'fix-2': 300 }, stopped: [['fix-2', 300]] }).repairedBy('a', 100)).toEqual([]);
  });
});
