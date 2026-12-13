/**
 * videoStylesIpc.test.cjs — styles list/save/delete IPC with a fake ipcMain and a real store.
 *
 * Run: timeout 120 npx vitest run src/main/lib/project-pages/__tests__/videoStylesIpc.test.cjs
 */

'use strict';

import { test, expect, afterEach } from 'vitest';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const schemas = require('../../../ipcSchemas.cjs').schemas;
const { registerVideoStylesIpc } = require('../videoStylesIpc.cjs');

const tmpDirs = [];
afterEach(async () => {
  while (tmpDirs.length) await fsp.rm(tmpDirs.pop(), { recursive: true, force: true });
});

async function setup() {
  const cwd = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'sm-video-styles-ipc-')));
  tmpDirs.push(cwd);
  const entry = path.join(cwd, 'session-manager-operations', 'project-pages', 'videos', 'vid-1');
  fs.mkdirSync(entry, { recursive: true });
  fs.writeFileSync(path.join(entry, 'meta.json'), '{}');
  const handlers = new Map();
  const ipcMain = { handle: (ch, fn) => handlers.set(ch, fn) };
  const validated = [];
  registerVideoStylesIpc(ipcMain, { schemas, validatePath: (p) => { validated.push(p); return p; } });
  const call = (ch, payload) => handlers.get(ch)({}, payload);
  return { cwd, handlers, call, validated };
}

test('registers the three channels', async () => {
  const { handlers } = await setup();
  expect([...handlers.keys()].sort()).toEqual([
    'project-videos:styles-delete', 'project-videos:styles-list', 'project-videos:styles-save',
  ]);
});

test('save, list, delete round-trip through the store with cwd validated', async () => {
  const { cwd, call, validated } = await setup();
  expect(await call('project-videos:styles-list', { cwd })).toEqual([]);
  const saved = await call('project-videos:styles-save', { cwd, name: 'My look', base: 'Fun', referenceEntryId: 'vid-1' });
  expect(saved.ok).toBe(true);
  expect(saved.style).toMatchObject({ name: 'My look', base: 'Fun', referenceEntryId: 'vid-1' });
  const list = await call('project-videos:styles-list', { cwd });
  expect(list.map((s) => s.id)).toEqual([saved.style.id]);
  expect(await call('project-videos:styles-delete', { cwd, id: saved.style.id })).toEqual({ ok: true });
  expect(await call('project-videos:styles-list', { cwd })).toEqual([]);
  expect(validated.every((p) => p === cwd)).toBe(true);
  expect(validated.length).toBe(5);
});

test('bad payloads are rejected by the schema before the store', async () => {
  const { cwd, call, validated } = await setup();
  await expect(call('project-videos:styles-list', { cwd, extra: 1 })).rejects.toThrow();
  await expect(call('project-videos:styles-save', { cwd, name: 'x', base: 'Fun' })).rejects.toThrow();
  await expect(call('project-videos:styles-save', { cwd, name: 'x', base: 'Fun', referenceEntryId: '../x' })).rejects.toThrow();
  await expect(call('project-videos:styles-delete', { cwd, id: 'Bad/Id' })).rejects.toThrow();
  await expect(call('project-videos:styles-list', {})).rejects.toThrow();
  expect(validated).toEqual([]);
});
