/**
 * pagesLibrary.test.cjs — Project Home library listing + one-shot legacy migration.
 *
 * Run: timeout 120 npx vitest run src/main/lib/project-pages/__tests__/pagesLibrary.test.cjs
 */

'use strict';

import { test, expect, afterEach, vi } from 'vitest';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const config = require('../../../config.cjs');
const { schemas } = require('../../../ipcSchemas.cjs');
const { listLibrary, migrateLegacy } = require('../pagesLibrary.cjs');
const { injectPlayerBridge } = require('../playerBridge.cjs');

const tmpDirs = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (tmpDirs.length) await fsp.rm(tmpDirs.pop(), { recursive: true, force: true });
});

async function mkTmpCwd() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sm-pages-library-'));
  fs.mkdirSync(path.join(dir, 'session-manager-operations'), { recursive: true });
  config.addAllowedRoot(dir);
  tmpDirs.push(dir);
  return dir;
}
const pagesDir = (cwd) => path.join(cwd, 'session-manager-operations', 'project-pages');

function pageMeta(id, createdAt) {
  return { id, title: id, topic: 't', createdAt, model: 'm' };
}
function videoMeta(id, createdAt) {
  return {
    id, title: id, kind: 'project-demo', style: 's', lengthS: 30, createdAt, character: null,
    sources: [], report: { lufs: null, truePeakDb: null, speechS: null, readingGrade: null, checks: [], bytes: 1 },
    macroVersion: 0, seedVersion: 0, model: 'm', effort: 'e',
  };
}
function putEntry(cwd, kind, id, meta, html = '<p>x</p>') {
  const d = path.join(pagesDir(cwd), kind, id);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'index.html'), html);
  if (meta !== undefined) fs.writeFileSync(path.join(d, 'meta.json'), typeof meta === 'string' ? meta : JSON.stringify(meta));
}

test('empty project lists nothing', async () => {
  const cwd = await mkTmpCwd();
  expect(await listLibrary(cwd)).toEqual({ knowledge: [], videos: [], persona: null, outcomes: [] });
});

test('sorts newest first by createdAt, falling back to mtime', async () => {
  const cwd = await mkTmpCwd();
  putEntry(cwd, 'knowledge', 'old', pageMeta('old', '2026-01-01T00:00:00.000Z'));
  putEntry(cwd, 'knowledge', 'new', pageMeta('new', '2026-03-01T00:00:00.000Z'));
  putEntry(cwd, 'knowledge', 'nometa', undefined); // mtime = now -> newest
  const { knowledge } = await listLibrary(cwd);
  expect(knowledge.map((e) => e.id)).toEqual(['nometa', 'new', 'old']);
  expect(knowledge[1].meta.id).toBe('new');
  expect(knowledge[1].path).toBe(path.join(pagesDir(cwd), 'knowledge', 'new', 'index.html'));
  expect(typeof knowledge[1].mtimeMs).toBe('number');
});

test('invalid or missing meta is reported, not dropped', async () => {
  const cwd = await mkTmpCwd();
  putEntry(cwd, 'knowledge', 'bad', { id: 'bad' });
  putEntry(cwd, 'videos', 'garbled', '{not json');
  putEntry(cwd, 'videos', 'missing', undefined);
  putEntry(cwd, 'videos', 'good', videoMeta('good', '2026-01-01T00:00:00.000Z'));
  const lib = await listLibrary(cwd);
  expect(lib.knowledge[0]).toMatchObject({ id: 'bad', meta: null });
  expect(lib.knowledge[0].error).toMatch(/\S/);
  expect(lib.knowledge[0].error).not.toMatch(/\n/);
  const byId = Object.fromEntries(lib.videos.map((e) => [e.id, e]));
  expect(byId.garbled.meta).toBeNull();
  expect(byId.garbled.error).toBeTruthy();
  expect(byId.missing.meta).toBeNull();
  expect(byId.missing.error).toBeTruthy();
  expect(byId.good.error).toBeNull();
  expect(byId.good.meta.id).toBe('good');
});

test('videos/_character is never listed', async () => {
  const cwd = await mkTmpCwd();
  putEntry(cwd, 'videos', '_character', undefined);
  putEntry(cwd, 'videos', 'a', videoMeta('a', '2026-01-01T00:00:00.000Z'));
  expect((await listLibrary(cwd)).videos.map((e) => e.id)).toEqual(['a']);
});

test('migrates legacy home.html and demo video, then renames them', async () => {
  const cwd = await mkTmpCwd();
  const dir = pagesDir(cwd);
  fs.mkdirSync(path.join(dir, 'demo-video'), { recursive: true });
  const home = '<h1>Home é</h1>';
  const demo = '<html><head><meta name="sm-demo-duration" content="42"></head></html>';
  fs.writeFileSync(path.join(dir, 'home.html'), home);
  fs.writeFileSync(path.join(dir, 'demo-video', 'index.html'), demo);

  await migrateLegacy(cwd);

  const overview = path.join(dir, 'knowledge', 'overview');
  expect(fs.readFileSync(path.join(overview, 'index.html'), 'utf8')).toBe(home);
  const pm = JSON.parse(fs.readFileSync(path.join(overview, 'meta.json'), 'utf8'));
  expect(schemas.projectPageMeta.safeParse(pm).success).toBe(true);
  expect(pm).toMatchObject({ title: 'Overview', topic: 'overview', model: 'unknown' });

  const hex = crypto.createHash('sha256').update(demo).digest('hex').slice(0, 10);
  const vdir = path.join(dir, 'videos', `legacy-${hex}`);
  const migratedVideo = fs.readFileSync(path.join(vdir, 'index.html'), 'utf8');
  expect(migratedVideo.split('data-sm-player-bridge')).toHaveLength(2);
  expect(migratedVideo).toBe(injectPlayerBridge(demo));
  expect(fs.readFileSync(path.join(dir, 'demo-video', 'index.html.migrated'), 'utf8')).toBe(demo);
  const vm = JSON.parse(fs.readFileSync(path.join(vdir, 'meta.json'), 'utf8'));
  expect(schemas.projectVideoMeta.safeParse(vm).success).toBe(true);
  expect(vm).toMatchObject({ kind: 'project-demo', lengthS: 42 });
  expect(vm.report.checks).toEqual([]);
  expect(vm.report.lufs).toBeNull();
  expect(vm.report.bytes).toBe(Buffer.byteLength(migratedVideo));

  expect(fs.existsSync(path.join(dir, 'home.html'))).toBe(false);
  expect(fs.existsSync(path.join(dir, 'home.html.migrated'))).toBe(true);
  expect(fs.existsSync(path.join(dir, 'demo-video', 'index.html'))).toBe(false);
  expect(fs.existsSync(path.join(dir, 'demo-video', 'index.html.migrated'))).toBe(true);

  const lib = await listLibrary(cwd);
  expect(lib.knowledge.map((e) => e.id)).toEqual(['overview']);
  expect(lib.videos).toHaveLength(1);
  expect(lib.videos[0].error).toBeNull();
});

test('demo without duration meta defaults to 30s', async () => {
  const cwd = await mkTmpCwd();
  fs.mkdirSync(path.join(pagesDir(cwd), 'demo-video'), { recursive: true });
  fs.writeFileSync(path.join(pagesDir(cwd), 'demo-video', 'index.html'), '<p>d</p>');
  await migrateLegacy(cwd);
  const spy2 = vi.spyOn(config, 'writeTextAtomic');
  await migrateLegacy(cwd);
  expect(spy2).not.toHaveBeenCalled();
  spy2.mockRestore();
  const [v] = (await listLibrary(cwd)).videos;
  expect(v.meta.lengthS).toBe(30);
});

test('second call is a no-op and a deleted entry never returns', async () => {
  const cwd = await mkTmpCwd();
  fs.mkdirSync(pagesDir(cwd), { recursive: true });
  fs.writeFileSync(path.join(pagesDir(cwd), 'home.html'), '<p>h</p>');
  await migrateLegacy(cwd);
  const spy = vi.spyOn(config, 'writeTextAtomic');
  await migrateLegacy(cwd);
  expect(spy).not.toHaveBeenCalled();
  await fsp.rm(path.join(pagesDir(cwd), 'knowledge', 'overview'), { recursive: true });
  await migrateLegacy(cwd);
  expect((await listLibrary(cwd)).knowledge).toEqual([]);
});

test('a failed copy leaves the legacy file in place', async () => {
  const cwd = await mkTmpCwd();
  fs.mkdirSync(pagesDir(cwd), { recursive: true });
  fs.writeFileSync(path.join(pagesDir(cwd), 'home.html'), '<p>h</p>');
  vi.spyOn(config, 'writeTextAtomic').mockRejectedValue(new Error('disk full'));
  await migrateLegacy(cwd).catch(() => {});
  expect(fs.existsSync(path.join(pagesDir(cwd), 'home.html'))).toBe(true);
  expect(fs.existsSync(path.join(pagesDir(cwd), 'home.html.migrated'))).toBe(false);
});

function putCharacter(cwd, json, js) {
  const d = path.join(pagesDir(cwd), 'videos', '_character');
  fs.mkdirSync(d, { recursive: true });
  if (json !== undefined) fs.writeFileSync(path.join(d, 'character.json'), typeof json === 'string' ? json : JSON.stringify(json));
  if (js !== undefined) fs.writeFileSync(path.join(d, 'character.js'), js);
}
const validCharacter = { name: 'Burrow', palette: ['#fff'], voice: { engine: 'kokoro', id: 'af_heart' } };

test('persona is { name } when videos/_character holds a valid character', async () => {
  const cwd = await mkTmpCwd();
  putCharacter(cwd, validCharacter, 'export default 1;');
  expect((await listLibrary(cwd)).persona).toEqual({ name: 'Burrow' });
});

test('persona is null when there is no character', async () => {
  const cwd = await mkTmpCwd();
  putEntry(cwd, 'videos', 'a', videoMeta('a', '2026-01-01T00:00:00.000Z'));
  expect((await listLibrary(cwd)).persona).toBeNull();
});

test('invalid or half-written character reads as null and never throws', async () => {
  for (const [json, js] of [
    [{ name: '', palette: ['#fff'], voice: { engine: 'kokoro', id: 'x' } }, 'x'], // invalid json
    ['{not json', 'x'], // garbled json
    [validCharacter, undefined], // half-written: no character.js
    [validCharacter, '   '], // empty js
    [undefined, 'x'], // half-written: no character.json
  ]) {
    const cwd = await mkTmpCwd();
    putCharacter(cwd, json, js);
    await expect(listLibrary(cwd)).resolves.toMatchObject({ persona: null });
  }
});

test('video entries carry exports paths when video.mp4 / poster.png exist', async () => {
  const cwd = await mkTmpCwd();
  putEntry(cwd, 'videos', 'with', videoMeta('with', '2026-02-01T00:00:00.000Z'));
  putEntry(cwd, 'videos', 'half', videoMeta('half', '2026-01-15T00:00:00.000Z'));
  putEntry(cwd, 'videos', 'without', videoMeta('without', '2026-01-01T00:00:00.000Z'));
  const vdir = (id) => path.join(pagesDir(cwd), 'videos', id);
  fs.writeFileSync(path.join(vdir('with'), 'video.mp4'), 'mp4');
  fs.writeFileSync(path.join(vdir('with'), 'poster.png'), 'png');
  fs.writeFileSync(path.join(vdir('half'), 'poster.png'), 'png');
  fs.mkdirSync(path.join(vdir('without'), 'video.mp4')); // a directory is not an export
  const byId = Object.fromEntries((await listLibrary(cwd)).videos.map((e) => [e.id, e]));
  expect(byId.with.exports).toEqual({ mp4: path.join(vdir('with'), 'video.mp4'), poster: path.join(vdir('with'), 'poster.png') });
  expect(path.isAbsolute(byId.with.exports.mp4)).toBe(true);
  expect(byId.half.exports).toEqual({ mp4: null, poster: path.join(vdir('half'), 'poster.png') });
  expect(byId.without.exports).toEqual({ mp4: null, poster: null });
});

function putOutcome(cwd, id, rec) {
  const d = path.join(pagesDir(cwd), 'videos', id);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'outcome.json'), typeof rec === 'string' ? rec : JSON.stringify(rec));
}

test('a video folder with a valid outcome.json and no index.html lists as an outcome, not an entry', async () => {
  const cwd = await mkTmpCwd();
  putOutcome(cwd, 'tt-old', { id: 'tt-old', outcome: 'season-complete', text: 'Old season done.', at: '2026-01-01T00:00:00.000Z' });
  putOutcome(cwd, 'tt-new', { id: 'tt-new', outcome: 'season-complete', text: 'All 8 episodes are out.', at: '2026-03-01T00:00:00.000Z' });
  const lib = await listLibrary(cwd);
  expect(lib.videos).toEqual([]);
  expect(lib.outcomes).toEqual([
    { id: 'tt-new', outcome: 'season-complete', text: 'All 8 episodes are out.', at: '2026-03-01T00:00:00.000Z' },
    { id: 'tt-old', outcome: 'season-complete', text: 'Old season done.', at: '2026-01-01T00:00:00.000Z' },
  ]);
});

test('invalid or unreadable outcome.json is skipped and never throws', async () => {
  const cwd = await mkTmpCwd();
  const at = '2026-01-01T00:00:00.000Z';
  putOutcome(cwd, 'garbled', '{not json');
  putOutcome(cwd, 'wrong-outcome', { id: 'wrong-outcome', outcome: 'cancelled', text: 't', at });
  putOutcome(cwd, 'wrong-id', { id: 'other', outcome: 'season-complete', text: 't', at });
  putOutcome(cwd, 'empty-text', { id: 'empty-text', outcome: 'season-complete', text: '  ', at });
  putOutcome(cwd, 'bad-at', { id: 'bad-at', outcome: 'season-complete', text: 't', at: 'yesterday' });
  putOutcome(cwd, 'array', '[]');
  // outcome.json as a directory: readFile fails with EISDIR.
  fs.mkdirSync(path.join(pagesDir(cwd), 'videos', 'dir-outcome', 'outcome.json'), { recursive: true });
  const lib = await listLibrary(cwd);
  expect(lib.outcomes).toEqual([]);
  expect(lib.videos).toEqual([]);
});

test('a folder with both a video (index.html) and outcome.json is a video entry, not an outcome', async () => {
  const cwd = await mkTmpCwd();
  putEntry(cwd, 'videos', 'both', videoMeta('both', '2026-01-01T00:00:00.000Z'));
  putOutcome(cwd, 'both', { id: 'both', outcome: 'season-complete', text: 't', at: '2026-01-01T00:00:00.000Z' });
  const lib = await listLibrary(cwd);
  expect(lib.videos.map((e) => e.id)).toEqual(['both']);
  expect(lib.outcomes).toEqual([]);
});

test('outcome.json under knowledge/ is ignored', async () => {
  const cwd = await mkTmpCwd();
  const d = path.join(pagesDir(cwd), 'knowledge', 'k');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'outcome.json'), JSON.stringify({ id: 'k', outcome: 'season-complete', text: 't', at: '2026-01-01T00:00:00.000Z' }));
  expect((await listLibrary(cwd)).outcomes).toEqual([]);
});

test.each([['300', 300], ['301', 30]])('migrateLegacy: sm-demo-duration %s yields lengthS %i', async (declared, want) => {
  const cwd = await mkTmpCwd();
  const dir = pagesDir(cwd);
  fs.mkdirSync(path.join(dir, 'demo-video'), { recursive: true });
  const demo = `<html><head><meta name="sm-demo-duration" content="${declared}"></head></html>`;
  fs.writeFileSync(path.join(dir, 'demo-video', 'index.html'), demo);
  await migrateLegacy(cwd);
  const hex = crypto.createHash('sha256').update(demo).digest('hex').slice(0, 10);
  const vm = JSON.parse(fs.readFileSync(path.join(dir, 'videos', `legacy-${hex}`, 'meta.json'), 'utf8'));
  expect(vm.lengthS).toBe(want);
});
