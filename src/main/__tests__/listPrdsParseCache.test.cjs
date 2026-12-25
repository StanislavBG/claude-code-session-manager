/**
 * listPrdsParseCache.test.cjs — listing PRDs parses a file again only when
 * its stat changed (2026-12-24: 5773 unchanged files cost 6 s per listing).
 *
 * HOME is overridden, prdParser.parsePrd is wrapped with a counter, and
 * createPrdListCache is wrapped to expose the live cache, all BEFORE requiring
 * scheduler.cjs (which binds both at load).
 *
 * Run: timeout 300 npx vitest run src/main/__tests__/listPrdsParseCache.test.cjs
 */
'use strict';

import { test, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const EPIC = 'parse-cache-epic';

let tmpHome;
let originalHome;
let scheduler;
let prdParser;
let realParsePrd;
let prdPaths;
let cacheModule;
let realCreateCache;
let cache;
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

async function list(scope = { cwd }) {
  parsedNames = [];
  const res = await scheduler.remote.listPrds({ ...scope, fields: 'full', fresh: true, limit: 1000 });
  return res.prds;
}

/** Lists every project; the machine's PRD directories are the ones given. */
function listAll(live = [prdsDir], archived = [archiveDir]) {
  vi.spyOn(prdPaths, 'candidatePrdsDirs').mockReturnValue(live);
  vi.spyOn(prdPaths, 'candidateArchivedPrdsDirs').mockReturnValue(archived);
  return list({});
}

/** Puts an archived PRD under prds-archived/<timestamp>/. */
function archiveNested(slug) {
  const dir = path.join(archiveDir, '2026-12-24T00-00-00');
  fs.mkdirSync(dir, { recursive: true });
  fs.renameSync(path.join(prdsDir, `${slug}.md`), path.join(dir, `${slug}.md`));
  return dir;
}

/** readdir of `dir` fails with `code`; every other directory reads normally. */
function failReaddir(dir, code) {
  const real = fsp.readdir;
  return vi.spyOn(fsp, 'readdir').mockImplementation((d, ...rest) => (
    d === dir ? Promise.reject(Object.assign(new Error(code), { code })) : real(d, ...rest)));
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
  cacheModule = require('../lib/prd/prdListCache.cjs');
  realCreateCache = cacheModule.createPrdListCache;
  cacheModule.createPrdListCache = () => { cache = realCreateCache(); return cache; };
  prdPaths = require('../scheduler/prdPaths.cjs');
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

afterEach(() => { vi.restoreAllMocks(); });

afterAll(() => {
  cacheModule.createPrdListCache = realCreateCache;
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

test('an edit that kept the mtime shows its new title', async () => {
  const file = path.join(prdsDir, '1-one.md');
  fs.utimesSync(file, 1_000_000_000, 1_000_000_000);
  await list();
  writePrd('1-one', 'edited, same mtime');
  fs.utimesSync(file, 1_000_000_000, 1_000_000_000);
  const prds = await list();
  expect(parsedNames).toEqual(['1-one.md']);
  expect(prds[0].title).toBe('edited, same mtime');
});

test('a second machine-wide listing does not parse a nested archived PRD again', async () => {
  archiveNested('1-one');
  await listAll();
  expect(parsedNames.sort()).toEqual(['1-one.md', '2-two.md']);
  const prds = await listAll();
  expect(parsedNames).toEqual([]);
  expect(prds.map((p) => [p.slug, p.archived])).toEqual([['1-one', true], ['2-two', false]]);
});

test.each([['scoped', () => list()], ['machine-wide', () => listAll()]])(
  'a %s listing drops the rows of removed files and removed directories',
  async (_name, run) => {
    writePrd('3-three');
    const nested = archiveNested('1-one');
    await run();
    expect(cache.size()).toBe(3);
    fs.rmSync(path.join(prdsDir, '3-three.md'));
    await run();
    expect(cache.size()).toBe(2);
    fs.rmSync(nested, { recursive: true });
    await run();
    expect(cache.size()).toBe(1);
    fs.rmSync(prdsDir, { recursive: true });
    await run();
    expect(cache.size()).toBe(0);
  },
);

test('a removed prds-archived/ loses the rows of its subfolders too', async () => {
  archiveNested('1-one');
  await list();
  fs.rmSync(archiveDir, { recursive: true });
  // Listed when the scan began, gone when it was read.
  const { existsSync } = fs;
  vi.spyOn(fs, 'existsSync').mockImplementation((p) => p === archiveDir || existsSync(p));
  await list();
  expect(cache.size()).toBe(1);
});

test('only a machine-wide listing drops rows of directories it did not scan', async () => {
  const other = fs.mkdtempSync(path.join(tmpHome, 'other-'));
  const otherArchive = path.join(other, 'prds-archived');
  const otherNested = path.join(otherArchive, '2026-12-24T00-00-00');
  fs.mkdirSync(otherNested, { recursive: true });
  fs.copyFileSync(path.join(prdsDir, '1-one.md'), path.join(other, '8-other.md'));
  fs.copyFileSync(path.join(prdsDir, '1-one.md'), path.join(otherNested, '9-other.md'));
  const everything = () => listAll([prdsDir, other], [archiveDir, otherArchive]);
  await everything();
  expect(cache.size()).toBe(4);

  await list();
  expect(cache.size()).toBe(4);
  await everything();
  expect(parsedNames).toEqual([]);

  await listAll();
  expect(cache.size()).toBe(2);
});

test('a directory that could not be read keeps its rows and those of its subfolders', async () => {
  archiveNested('1-one');
  await listAll();
  for (const dir of [prdsDir, archiveDir]) {
    const spy = failReaddir(dir, 'EACCES');
    await listAll();
    await list();
    expect(cache.size()).toBe(2);
    spy.mockRestore();
  }
  await listAll();
  expect(parsedNames).toEqual([]);
});
