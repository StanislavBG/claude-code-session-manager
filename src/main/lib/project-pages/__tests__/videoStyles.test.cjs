/**
 * videoStyles.test.cjs — saved video styles store under videos/_styles/.
 *
 * Run: timeout 120 npx vitest run src/main/lib/project-pages/__tests__/videoStyles.test.cjs
 */

'use strict';

import { test, expect, afterEach, vi } from 'vitest';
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

test('concurrent saves at 49 cannot exceed the cap', async () => {
  const cwd = await mkTmpCwd();
  const ref = mkEntry(cwd);
  for (let i = 0; i < MAX_STYLES - 1; i++) {
    expect((await saveStyle(cwd, { name: `s${i}`, base: 'Fun', referenceEntryId: ref })).ok).toBe(true);
  }
  const rs = await Promise.all([
    saveStyle(cwd, { name: 'x', base: 'Fun', referenceEntryId: ref }),
    saveStyle(cwd, { name: 'y', base: 'Fun', referenceEntryId: ref }),
  ]);
  expect(rs.filter((r) => r.ok).length).toBe(1);
  const bad = rs.find((r) => !r.ok);
  expect(bad.error).toMatch(/at most 50/);
  expect((await listStyles(cwd)).length).toBe(MAX_STYLES);
});

test('a pending save in cwd A does not delay cwd B', async () => {
  const { _withCwdLock } = require('../videoStyles.cjs');
  const a = await mkTmpCwd();
  const b = await mkTmpCwd();
  const refA = mkEntry(a);
  const refB = mkEntry(b);
  let release;
  const held = _withCwdLock(a, () => new Promise((r) => { release = r; }));
  let aDone = false;
  const pa = saveStyle(a, { name: 'a', base: 'Fun', referenceEntryId: refA }).then((r) => { aDone = true; return r; });
  const rb = await saveStyle(b, { name: 'b', base: 'Fun', referenceEntryId: refB });
  expect(rb.ok).toBe(true);
  expect(aDone).toBe(false);
  release();
  await held;
  expect((await pa).ok).toBe(true);
});

// fsp is the same node:fs/promises object util/atomicFs.cjs calls rename on, so a
// spy here fails exactly one write (writeJsonAtomic itself is destructured in
// videoStyles.cjs, so spying on it would never reach the call).
test('the chain survives a failed write', { repeats: 5 }, async () => {
  const cwd = await mkTmpCwd();
  const ref = mkEntry(cwd);
  const first = await saveStyle(cwd, { name: 'ok', base: 'Fun', referenceEntryId: ref });
  const spy = vi.spyOn(fsp, 'rename').mockRejectedValueOnce(new Error('boom'));
  try {
    const failing = saveStyle(cwd, { name: 'boom', base: 'Fun', referenceEntryId: ref });
    const next = saveStyle(cwd, { name: 'later', base: 'Fun', referenceEntryId: ref });
    await expect(failing).rejects.toThrow('boom');
    const r = await next;
    expect(r.ok).toBe(true);
    expect((await listStyles(cwd)).map((s) => s.id).sort()).toEqual([first.style.id, r.style.id].sort());
  } finally {
    spy.mockRestore();
  }
  expect(await deleteStyle(cwd, first.style.id)).toEqual({ ok: true });
});
