/**
 * prdMissionField.test.cjs — the `mission` frontmatter key (the brief as one line
 * of JSON) through prdFrontmatter.cjs and the queue's prdParser.cjs.
 *
 * Run: timeout 120 npx vitest run src/main/lib/prd/__tests__/prdMissionField.test.cjs
 */

'use strict';

import { test, expect } from 'vitest';
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { parsePrdFile, serializePrdFile, splitFrontmatter } = require('../prdFrontmatter.cjs');
const { parsePrdRaw } = require('../../../scheduler/prdParser.cjs');

const BRIEF = {
  goal: 'say "hi": it\'s key: value',
  notes: 'line one\n---\nmission: nope\r\n---\n# not a comment',
  odd: 'line\u2028sep\u2029par',
  nested: { list: ['a, b', '[c]'], n: 3, off: false, none: null },
};
const CRITERIA = 'criteria: [{"id":"ac-1","statement":"s","check":{"kind":"judge"}}]';
const file = (...lines) => `---\ntitle: x\ncwd: /tmp\nestimateMinutes: 5\n${lines.map((l) => `${l}\n`).join('')}---\n# Goal\n\nbody\n`;
const BROKEN = ['{not json', '[{"a":1}]', '"text"', '42', 'null', '', "'{\"a\":1}'"];

async function parseFromDisk(text) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sm-prd-mission-'));
  try {
    const p = path.join(dir, '12-x.md');
    await fsp.writeFile(p, text);
    return await parsePrdRaw(p);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

test('a hostile brief survives parse, emit and parse again', async () => {
  const start = parsePrdFile(file(CRITERIA, 'planReview: required', 'zzz: extra'));
  const text = serializePrdFile({ ...start.frontmatter, mission: BRIEF }, start.body);

  const lines = text.split('\n');
  const at = lines.findIndex((l) => l.startsWith('mission: '));
  expect(lines[at - 1]).toBe(CRITERIA);
  expect(lines[at + 1]).toBe('planReview: required');

  const again = parsePrdFile(text);
  expect(again.frontmatter.mission).toEqual(BRIEF);
  expect(again.body).toBe(start.body);
  expect(serializePrdFile(again.frontmatter, again.body)).toBe(text);

  // The line splitter and the queue parser agree with the full parser.
  expect(splitFrontmatter(text).body).toBe(start.body);
  const row = await parseFromDisk(text);
  expect(row.mission).toEqual(BRIEF);
  expect(row.planReview).toBe('required');
});

test('an unedited hand-spaced line is kept; an edit is written', () => {
  const text = file('mission: { "goal": "g" }');
  const { frontmatter, body } = parsePrdFile(text);
  expect(serializePrdFile(frontmatter, body)).toBe(text);
  frontmatter.mission.goal = 'changed';
  expect(serializePrdFile(frontmatter, body)).toBe(file('mission: {"goal":"changed"}'));
});

test.each(BROKEN)('a broken value is dropped: %s', async (value) => {
  const text = file(`mission: ${value}`);
  const { frontmatter, body } = parsePrdFile(text);
  expect(frontmatter).not.toHaveProperty('mission');
  expect(serializePrdFile(frontmatter, body)).toBe(file());
  expect((await parseFromDisk(text)).mission).toBeNull();
});

test('a non-object value set in memory is not emitted', () => {
  const { frontmatter, body } = parsePrdFile(file());
  for (const mission of ['text', [1], 7]) {
    expect(serializePrdFile({ ...frontmatter, mission }, body)).toBe(file());
  }
});

test('a PRD without mission reads and writes byte for byte as before', async () => {
  const text = file(CRITERIA, 'planReview: required', 'zzz: extra');
  const { frontmatter, body } = parsePrdFile(text);
  expect(frontmatter).not.toHaveProperty('mission');
  expect(serializePrdFile(frontmatter, body)).toBe(text);
  expect((await parseFromDisk(text)).mission).toBeNull();
});

test('missionParent round-trips right after mission, and a broken one is dropped', async () => {
  const text = file(CRITERIA, 'mission: {"goal":"g"}', 'missionParent: 10-world', 'planReview: required');
  const { frontmatter, body } = parsePrdFile(text);
  expect(frontmatter.missionParent).toBe('10-world');
  expect(serializePrdFile(frontmatter, body)).toBe(text);
  const { _raw, ...bare } = frontmatter;
  expect(serializePrdFile(bare, body)).toBe(text);
  expect((await parseFromDisk(text)).missionParent).toBe('10-world');

  for (const value of ['../x', 'a b', '', '[a]', '7']) {
    const bad = file(`missionParent: ${value}`);
    expect(parsePrdFile(bad).frontmatter).not.toHaveProperty('missionParent');
  }
  expect((await parseFromDisk(file())).missionParent).toBeNull();
});
