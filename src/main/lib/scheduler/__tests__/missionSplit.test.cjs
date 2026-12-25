'use strict';
import { test, expect, describe } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readSplitRequest, planSplit } = require('../missionSplit.cjs');
const { normalizeMissionBrief } = require('../missionBrief.cjs');

const mission = (over = {}) => ({ outcome: 'Do it.', qualities: [{ id: 'q-one', name: 'Q', guide: 'g', pass: 5 }], ...over });
const kid = (slug, over = {}) => ({ slug, title: `T ${slug}`, mission: mission(), ...over });
const parent = (over = {}) => ({ slug: 'p', files: ['src/a/', 'x.js'], maxRounds: 8, roundsRun: 1, ...over });
const tree = (over = {}) => ({ level: 1, childCount: 0, childSlugs: [], roundsUsed: 1, roundBudget: 8, ...over });
const plan = (kids, t = {}, p = {}) => planSplit({ parent: parent(p), request: { children: kids, why: 'w' }, tree: tree(t) });
const reason = (r) => (r.ok ? null : r.reason);

describe('planSplit refusals', () => {
  test('level 2', () => expect(plan([kid('a')], { level: 2 }).ok).toBe(false));
  test('more than 5 over all splits', () => {
    expect(plan([kid('a'), kid('b'), kid('c')], { childCount: 3, roundBudget: 16 }).ok).toBe(false);
    expect(plan([kid('a'), kid('b')], { childCount: 3, roundBudget: 16 }).ok).toBe(true);
  });
  test('bad brief', () => expect(reason(plan([kid('a', { mission: { outcome: '' } })]))).toMatch(/mission/));
  test('no round budget', () => expect(plan([kid('a'), kid('b')], { roundBudget: 3 }).ok).toBe(false));
  test('empty, duplicate, bad slugs', () => {
    expect(plan([]).ok).toBe(false);
    expect(plan([kid('a'), kid('a')]).ok).toBe(false);
    expect(plan([kid('Bad_Slug')]).ok).toBe(false);
    expect(plan([kid('12-x')]).ok).toBe(false);
  });
  test('second split reusing a slug', () => {
    expect(plan([kid('a')], { childCount: 1, childSlugs: ['a'] }).ok).toBe(false);
    expect(plan([kid('b')], { childCount: 1, childSlugs: ['a'] }).ok).toBe(true);
  });
  test('titles', () => {
    expect(plan([kid('a', { title: undefined })]).ok).toBe(false);
    expect(plan([kid('a', { title: 'x'.repeat(201) })]).ok).toBe(false);
    expect(plan([kid('a', { title: 'one\ntwo' })]).ok).toBe(false);
    expect(plan([kid('a', { title: 'one\u2028two' })]).ok).toBe(false);
  });
  test('parent has no round left', () => expect(plan([kid('a')], {}, { roundsRun: 8 }).ok).toBe(false));
});

describe('shares', () => {
  test('remainder goes to first children', () => {
    const r = plan([kid('a'), kid('b'), kid('c')], { roundsUsed: 0, roundBudget: 11 });
    expect(r.children.map((c) => c.share)).toEqual([4, 3, 3]);
    expect(r.children.map((c) => c.mission.maxRounds)).toEqual([4, 3, 3]);
    expect(r.parentRounds).toBe(1);
  });
  test('capped by child maxRounds and 8', () => {
    const r = plan([kid('a', { mission: mission({ maxRounds: 2 }) })], { roundsUsed: 0, roundBudget: 16 }, { maxRounds: 20 });
    expect(r.children[0].share).toBe(2);
    expect(r.parentRounds).toBe(14);
    expect(plan([kid('a')], { roundsUsed: 0, roundBudget: 16 }, { maxRounds: 20 }).children[0].share).toBe(8);
  });
  test('share of 1 clamps noGainRounds', () => {
    const r = plan([kid('a', { mission: mission({ noGainRounds: 5, maxRounds: 8 }) }), kid('b')], { roundsUsed: 0, roundBudget: 3 });
    expect(r.ok).toBe(true);
    expect(r.children[0].share).toBe(1);
    expect(r.children[0].mission.noGainRounds).toBe(1);
    for (const c of r.children) expect(normalizeMissionBrief(c.mission).ok).toBe(true);
  });
});

describe('files', () => {
  test('inherit, inside, outside', () => {
    expect(plan([kid('a')]).children[0].files).toEqual(['src/a/', 'x.js']);
    expect(plan([kid('a', { files: ['src/a/b.js'] })]).children[0].files).toEqual(['src/a/b.js']);
    expect(plan([kid('a', { files: ['src/z.js'] })]).ok).toBe(false);
    expect(plan([kid('a', { files: ['/etc/x'] })]).ok).toBe(false);
    expect(plan([kid('a', { files: ['src/a/../z'] })]).ok).toBe(false);
  });
  test('parent without files', () => {
    expect(plan([kid('a', { files: ['q.js'] })], {}, { files: undefined }).children[0].files).toEqual(['q.js']);
    expect(plan([kid('a')], {}, { files: undefined }).children[0].files).toEqual([]);
  });
});

describe('readSplitRequest', () => {
  const mk = () => fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'split-'));
  const put = (d, s) => { fs.mkdirSync(path.join(d, '.sm-mission'), { recursive: true }); fs.writeFileSync(path.join(d, '.sm-mission', 'split.json'), s); };
  test('absent', () => expect(readSplitRequest(mk())).toBeNull());
  test('good', () => { const d = mk(); put(d, '{"children":[]}'); expect(readSplitRequest(d)).toEqual({ request: { children: [] } }); });
  test('broken', () => { const d = mk(); put(d, '{'); expect(readSplitRequest(d).error).toBeTruthy(); });
  test('too big', () => { const d = mk(); put(d, ' '.repeat(65 * 1024)); expect(readSplitRequest(d).error).toBeTruthy(); });
  test('symlink', () => {
    const d = mk(); put(d, '{}');
    const f = path.join(d, '.sm-mission', 'split.json'); fs.renameSync(f, path.join(d, 'real.json')); fs.symlinkSync(path.join(d, 'real.json'), f);
    expect(readSplitRequest(d).error).toBeTruthy();
  });
  test('linked or non-folder .sm-mission is not read through', () => {
    const outside = mk(); put(outside, '{"children":[]}');
    const d = mk(); fs.symlinkSync(path.join(outside, '.sm-mission'), path.join(d, '.sm-mission'));
    expect(readSplitRequest(d).error).toMatch(/\.sm-mission/);
    const f = mk(); fs.writeFileSync(path.join(f, '.sm-mission'), 'x');
    expect(readSplitRequest(f).error).toMatch(/\.sm-mission/);
  });
  test('never throws', () => { expect(() => readSplitRequest(undefined)).not.toThrow(); expect(planSplit(undefined).ok).toBe(false); });
});
