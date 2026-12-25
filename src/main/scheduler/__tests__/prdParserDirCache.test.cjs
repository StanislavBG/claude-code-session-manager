'use strict';

// prdParser.listPrdFiles must cache per prdsDir: scheduler.cjs scans every
// Epic prds/ folder in parallel, and folders often share one mtime tick.
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const prdParser = require('../prdParser.cjs');

describe('prdParser.listPrdFiles per-dir cache', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-prd-dir-cache-'));
  let a;
  let b;

  beforeEach(() => {
    prdParser._resetCache();
    a = fs.mkdtempSync(path.join(root, 'a-'));
    b = fs.mkdtempSync(path.join(root, 'b-'));
    fs.writeFileSync(path.join(a, '9201-a-one.md'), '---\ntitle: A1\n---\n\n# Goal\na\n');
    fs.writeFileSync(path.join(a, '9202-a-two.md'), '---\ntitle: A2\n---\n\n# Goal\na\n');
    fs.writeFileSync(path.join(b, '9301-b-one.md'), '---\ntitle: B1\n---\n\n# Goal\nb\n');
    fs.utimesSync(a, 1_000_000_000, 1_000_000_000);
    fs.utimesSync(b, 1_000_000_000, 1_000_000_000);
  });

  afterEach(() => { vi.restoreAllMocks(); });
  afterAll(() => { fs.rmSync(root, { recursive: true, force: true }); });

  test('two folders with identical mtimes each get their own files, in parallel and repeated', async () => {
    expect(fs.statSync(a).mtimeMs).toBe(fs.statSync(b).mtimeMs);
    const want = {
      a: [path.join(a, '9201-a-one.md'), path.join(a, '9202-a-two.md')],
      b: [path.join(b, '9301-b-one.md')],
    };
    for (let pass = 0; pass < 3; pass++) {
      const [la, lb] = await Promise.all([prdParser.listPrdFiles(a), prdParser.listPrdFiles(b)]);
      expect(la).toEqual(want.a);
      expect(lb).toEqual(want.b);
      const [lb2, la2] = await Promise.all([prdParser.listPrdFiles(b), prdParser.listPrdFiles(a)]);
      expect(la2).toEqual(want.a);
      expect(lb2).toEqual(want.b);
    }
  });

  test('a second pass over unchanged folders re-parses no PRD file', async () => {
    const pass = async () => {
      const lists = await Promise.all([prdParser.listPrdFiles(a), prdParser.listPrdFiles(b)]);
      return Promise.all(lists.flat().map((f) => prdParser.parsePrd(f)));
    };
    const first = await pass();
    expect(first.map((p) => p.title)).toEqual(['A1', 'A2', 'B1']);
    const readSpy = vi.spyOn(fsp, 'readFile');
    const readdirSpy = vi.spyOn(fsp, 'readdir');
    const second = await pass();
    expect(second.map((p) => p.title)).toEqual(['A1', 'A2', 'B1']);
    expect(readSpy).not.toHaveBeenCalled();
    expect(readdirSpy).not.toHaveBeenCalled();
  });

  test('an edit that kept the mtime is parsed again', async () => {
    const file = path.join(a, '9201-a-one.md');
    fs.utimesSync(file, 1_000_000_000, 1_000_000_000);
    expect((await prdParser.parsePrd(file)).title).toBe('A1');
    fs.writeFileSync(file, '---\ntitle: A1 edited\n---\n\n# Goal\na\n');
    fs.utimesSync(file, 1_000_000_000, 1_000_000_000);
    expect((await prdParser.parsePrd(file)).title).toBe('A1 edited');
  });

  test.each(['ctimeMs', 'size', 'dev', 'ino', 'mtimeMs'])('a change of %s alone is parsed again', async (field) => {
    const file = path.join(a, '9201-a-one.md');
    const stat = fs.statSync(file);
    const statSpy = vi.spyOn(fsp, 'stat').mockResolvedValue(stat);
    expect((await prdParser.parsePrd(file)).title).toBe('A1');
    fs.writeFileSync(file, '---\ntitle: A9\n---\n\n# Goal\na\n');
    expect((await prdParser.parsePrd(file)).title).toBe('A1');
    statSpy.mockResolvedValue(Object.assign(Object.create(stat), stat, { [field]: stat[field] + 1 }));
    expect((await prdParser.parsePrd(file)).title).toBe('A9');
  });

  test('pruning drops only vanished entries of the listed folder', async () => {
    const lists = await Promise.all([prdParser.listPrdFiles(a), prdParser.listPrdFiles(b)]);
    await Promise.all(lists.flat().map((f) => prdParser.parsePrd(f)));
    fs.rmSync(path.join(a, '9202-a-two.md'));
    fs.utimesSync(a, 1_000_000_005, 1_000_000_005);
    expect(await prdParser.listPrdFiles(a)).toEqual([path.join(a, '9201-a-one.md')]);
    const readSpy = vi.spyOn(fsp, 'readFile');
    // b's and a's surviving parses are still cached.
    await prdParser.parsePrd(path.join(b, '9301-b-one.md'));
    await prdParser.parsePrd(path.join(a, '9201-a-one.md'));
    expect(readSpy).not.toHaveBeenCalled();
  });
});

describe('prdParser.retainPrdDirs', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-prd-retain-'));
  let a;
  let b;

  beforeEach(() => {
    prdParser._resetCache();
    a = fs.mkdtempSync(path.join(root, 'a-'));
    b = fs.mkdtempSync(path.join(root, 'b-'));
    fs.writeFileSync(path.join(a, '9401-a-one.md'), '---\ntitle: A1\n---\n\n# Goal\na\n');
    fs.writeFileSync(path.join(b, '9501-b-one.md'), '---\ntitle: B1\n---\n\n# Goal\nb\n');
  });

  afterEach(() => { vi.restoreAllMocks(); });
  afterAll(() => { fs.rmSync(root, { recursive: true, force: true }); });

  test('drops a folder no longer scanned; the kept folder still hits its cache', async () => {
    const lists = await Promise.all([prdParser.listPrdFiles(a), prdParser.listPrdFiles(b)]);
    await Promise.all(lists.flat().map((f) => prdParser.parsePrd(f)));
    const before = prdParser._cacheKeys();
    expect(before.dirs.sort()).toEqual([a, b].sort());
    expect(before.files.sort()).toEqual([path.join(a, '9401-a-one.md'), path.join(b, '9501-b-one.md')].sort());

    prdParser.retainPrdDirs([a]);

    const after = prdParser._cacheKeys();
    expect(after.dirs).toEqual([a]);
    expect(after.files).toEqual([path.join(a, '9401-a-one.md')]);

    const readSpy = vi.spyOn(fsp, 'readFile');
    const readdirSpy = vi.spyOn(fsp, 'readdir');
    expect(await prdParser.listPrdFiles(a)).toEqual([path.join(a, '9401-a-one.md')]);
    expect((await prdParser.parsePrd(path.join(a, '9401-a-one.md'))).title).toBe('A1');
    expect(readSpy).not.toHaveBeenCalled();
    expect(readdirSpy).not.toHaveBeenCalled();
  });

  test('a trailing separator on a retained dir still keeps it', async () => {
    await prdParser.listPrdFiles(a);
    await prdParser.parsePrd(path.join(a, '9401-a-one.md'));
    prdParser.retainPrdDirs([a + path.sep]);
    expect(prdParser._cacheKeys().files).toEqual([path.join(a, '9401-a-one.md')]);
  });
});
