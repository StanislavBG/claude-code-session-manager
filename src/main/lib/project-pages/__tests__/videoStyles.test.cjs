/**
 * videoStyles.test.cjs — saved video styles store under videos/_styles/.
 *
 * Run: timeout 120 npx vitest run src/main/lib/project-pages/__tests__/videoStyles.test.cjs
 */

'use strict';

import { test, expect, afterEach } from 'vitest';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { listStyles, saveStyle, deleteStyle, MAX_STYLES } = require('../videoStyles.cjs');

const tmpDirs = [];
afterEach(async () => {
  while (tmpDirs.length) await fsp.rm(tmpDirs.pop(), { recursive: true, force: true });
});

async function mkTmpCwd() {
  const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'sm-video-styles-')));
  fs.mkdirSync(path.join(dir, 'session-manager-operations'), { recursive: true });
  tmpDirs.push(dir);
  return dir;
}
const videosDir = (cwd) => path.join(cwd, 'session-manager-operations', 'project-pages', 'videos');
function mkEntry(cwd, id = 'vid-1') {
  fs.mkdirSync(path.join(videosDir(cwd), id), { recursive: true });
  fs.writeFileSync(path.join(videosDir(cwd), id, 'meta.json'), '{}');
  return id;
}

test('save, list newest first, delete', async () => {
  const cwd = await mkTmpCwd();
  const ref = mkEntry(cwd);
  const a = await saveStyle(cwd, { name: 'Calm Blue', base: 'Professional', referenceEntryId: ref });
  expect(a.ok).toBe(true);
  expect(a.style.id).toMatch(/^calm-blue-[a-z0-9]+$/);
  expect(fs.existsSync(path.join(videosDir(cwd), '_styles', `${a.style.id}.json`))).toBe(true);
  const b = await saveStyle(cwd, { name: 'Loud!', base: 'Fun', referenceEntryId: ref });
  const list = await listStyles(cwd);
  expect(list.map((s) => s.id)).toEqual([b.style.id, a.style.id]);
  expect(list[1]).toEqual({ id: a.style.id, name: 'Calm Blue', base: 'Professional', referenceEntryId: ref, createdAt: a.style.createdAt });
  expect(await deleteStyle(cwd, a.style.id)).toEqual({ ok: true });
  expect((await listStyles(cwd)).map((s) => s.id)).toEqual([b.style.id]);
  expect((await deleteStyle(cwd, a.style.id)).ok).toBe(false);
  expect((await deleteStyle(cwd, '../x')).ok).toBe(false);
});

test('list on empty project is []', async () => {
  expect(await listStyles(await mkTmpCwd())).toEqual([]);
});

test('refusals', async () => {
  const cwd = await mkTmpCwd();
  const ref = mkEntry(cwd);
  const ok = { name: 'n', base: 'Fun', referenceEntryId: ref };
  expect((await saveStyle(cwd, { ...ok, name: '   ' })).ok).toBe(false);
  expect((await saveStyle(cwd, { ...ok, name: 'x'.repeat(61) })).ok).toBe(false);
  expect((await saveStyle(cwd, { ...ok, base: 'Noir' })).ok).toBe(false);
  expect((await saveStyle(cwd, { ...ok, referenceEntryId: '../bad' })).ok).toBe(false);
  expect((await saveStyle(cwd, { ...ok, referenceEntryId: 'missing' })).ok).toBe(false);
  for (const base of ['Professional', 'Fun', 'Animated whiteboard', 'Kinetic typography']) {
    expect((await saveStyle(cwd, { ...ok, base })).ok).toBe(true);
  }
});

test('refuses more than 50 saved styles', async () => {
  const cwd = await mkTmpCwd();
  const ref = mkEntry(cwd);
  for (let i = 0; i < MAX_STYLES; i++) {
    expect((await saveStyle(cwd, { name: `s${i}`, base: 'Fun', referenceEntryId: ref })).ok).toBe(true);
  }
  const r = await saveStyle(cwd, { name: 'one more', base: 'Fun', referenceEntryId: ref });
  expect(r.ok).toBe(false);
});

test('malformed files are skipped', async () => {
  const cwd = await mkTmpCwd();
  const ref = mkEntry(cwd);
  const a = await saveStyle(cwd, { name: 'good', base: 'Fun', referenceEntryId: ref });
  const dir = path.join(videosDir(cwd), '_styles');
  fs.writeFileSync(path.join(dir, 'broken.json'), '{not json');
  fs.writeFileSync(path.join(dir, 'wrong.json'), JSON.stringify({ id: 'wrong', name: 5 }));
  expect((await listStyles(cwd)).map((s) => s.id)).toEqual([a.style.id]);
});
