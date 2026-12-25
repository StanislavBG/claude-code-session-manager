/**
 * listPrdsParseCache.test.cjs — listing PRDs parses a file again only when
 * its stat changed (2026-12-24: 5773 unchanged files cost 6 s per listing).
 *
 * HOME is overridden, and prdParser.parsePrd is wrapped with a counter,
 * BEFORE requiring scheduler.cjs (which binds parsePrd at load).
 *
 * Run: timeout 300 npx vitest run src/main/__tests__/listPrdsParseCache.test.cjs
 */
'use strict';

import { test, expect, beforeAll, beforeEach, afterAll } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const EPIC = 'parse-cache-epic';

let tmpHome;
let originalHome;
let scheduler;
let prdParser;
let realParsePrd;
let cwd;
let prdsDir;
let archiveDir;
let parsedNames = [];

function writePrd(slug, title = slug) {
  fs.writeFileSync(
    path.join(prdsDir, `${slug}.md`),
    `---\ntitle: ${title}\ncwd: ${cwd}\nestimateMinutes: 10\nsourcePromptId: ${EPIC}\ndependsOn: [0-dep]\n---\n\n# Goal\n\nx\n`,
  );
}

async function list() {
  parsedNames = [];
  const res = await scheduler.remote.listPrds({ cwd, fields: 'full', fresh: true });
  return res.prds;
}

beforeAll(async () => {
  originalHome = process.env.HOME;
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-list-prds-parse-cache-'));
  process.env.HOME = tmpHome;
  prdParser = require('../scheduler/prdParser.cjs');
  realParsePrd = prdParser.parsePrd;
  prdParser.parsePrd = (filePath) => {
    parsedNames.push(path.basename(filePath));
    return realParsePrd(filePath);
  };
  scheduler = require('../scheduler.cjs');
  if (!scheduler.PRDS_DIR.startsWith(tmpHome)) throw new Error('PRDS_DIR not under temp HOME');
  await scheduler.writeQueue({ jobs: [], config: {}, paused: null });
});

beforeEach(() => {
  scheduler._resetPrdListCacheForTests();
  cwd = fs.mkdtempSync(path.join(tmpHome, 'proj-'));
  const epicRoot = path.join(cwd, 'session-manager-operations', 'scheduler', 'epics', EPIC);
  prdsDir = path.join(epicRoot, 'prds');
  archiveDir = path.join(epicRoot, 'prds-archived');
  fs.mkdirSync(prdsDir, { recursive: true });
  fs.mkdirSync(archiveDir, { recursive: true });
  writePrd('1-one');
  writePrd('2-two');
});

afterAll(() => {
  prdParser.parsePrd = realParsePrd;
  process.env.HOME = originalHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test('a second listing of unchanged files parses nothing and returns the same rows', async () => {
  const first = await list();
  expect(parsedNames.sort()).toEqual(['1-one.md', '2-two.md']);
  const before = structuredClone(first);
  // What a caller does to its rows must not reach the next listing.
  Object.assign(first[0], { status: 'failed', cancelled: true, title: 'changed' });
  first[0].dependsOn.push('9-x');

  const second = await list();
  expect(parsedNames).toEqual([]);
  expect(second).toEqual(before);
});

test('an edited file is parsed again, alone, and shows its new title', async () => {
  await list();
  writePrd('1-one', 'a new title');
  const prds = await list();
  expect(parsedNames).toEqual(['1-one.md']);
  expect(prds.map((p) => p.title)).toEqual(['a new title', '2-two']);
});

test('an archive move shows the PRD once, as archived', async () => {
  await list();
  fs.renameSync(path.join(prdsDir, '1-one.md'), path.join(archiveDir, '1-one.md'));
  for (let i = 0; i < 2; i++) {
    const prds = await list();
    expect(prds.map((p) => [p.slug, p.archived])).toEqual([['1-one', true], ['2-two', false]]);
  }
  expect(parsedNames).toEqual([]);
});

test('a new file shows up and is the only one parsed', async () => {
  await list();
  writePrd('3-three');
  const prds = await list();
  expect(parsedNames).toEqual(['3-three.md']);
  expect(prds.map((p) => p.slug)).toEqual(['1-one', '2-two', '3-three']);
});

test('a file that fails to parse is skipped and tried again on every listing', async () => {
  // Over prdParser's 1 MB cap, so parsePrd throws.
  fs.writeFileSync(path.join(prdsDir, '4-big.md'), 'x'.repeat(1024 * 1024 + 1));
  for (let i = 0; i < 2; i++) {
    const prds = await list();
    expect(prds.map((p) => p.slug)).toEqual(['1-one', '2-two']);
    expect(parsedNames).toContain('4-big.md');
  }
});
