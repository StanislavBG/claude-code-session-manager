'use strict';
import { test, expect, beforeEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readAmbientSettings, writeAmbientSettings, DEFAULTS, defaultPath } = require('../ambientSettings.cjs');

let dir; let file;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ambient-')); file = path.join(dir, 'sub', 'ambient.json'); });

test('defaults when missing, off by default', () => {
  expect(readAmbientSettings({ path: file })).toEqual({ enabled: false, model: 'claude-haiku-5-5', voiceName: null, stopHotkey: 'CmdOrCtrl+Alt+Escape', projectsDir: null, widget: { corner: 'bottom-right', offsetX: 24, offsetY: 24, mode: 'mini' } });
  expect(DEFAULTS.enabled).toBe(false);
});

test('default path is machine-global under the scheduler home', () => {
  const { schedulerHome } = require('../../scheduler/schedulerPaths.cjs');
  expect(defaultPath()).toBe(path.join(schedulerHome(), 'ambient.json'));
  expect(defaultPath()).not.toContain('session-manager-operations');
});

test('valid file merges over defaults', () => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ enabled: true, voiceName: 'Ava' }));
  expect(readAmbientSettings({ path: file })).toEqual({ ...DEFAULTS, enabled: true, voiceName: 'Ava' });
});

test('invalid or unreadable file returns defaults', () => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{not json');
  expect(readAmbientSettings({ path: file })).toEqual(DEFAULTS);
  fs.writeFileSync(file, JSON.stringify({ model: 'gpt-9' }));
  expect(readAmbientSettings({ path: file })).toEqual(DEFAULTS);
  fs.writeFileSync(file, '[1]');
  expect(readAmbientSettings({ path: file })).toEqual(DEFAULTS);
  expect(readAmbientSettings({ path: dir })).toEqual(DEFAULTS); // a directory: unreadable
});

test('write merges, persists atomically, leaves no tmp file', async () => {
  const r1 = await writeAmbientSettings({ enabled: true }, { path: file });
  expect(r1).toEqual({ ok: true, settings: { ...DEFAULTS, enabled: true } });
  const r2 = await writeAmbientSettings({ model: 'sonnet' }, { path: file });
  expect(r2.settings).toEqual({ ...DEFAULTS, enabled: true, model: 'sonnet' });
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(r2.settings);
  expect(fs.readdirSync(path.dirname(file))).toEqual(['ambient.json']);
});

test('invalid and empty patch', async () => {
  for (const bad of [{}, null, 'x', { enabled: 'yes' }, { model: 'opus' }, { voiceName: 'a'.repeat(101) }, { stopHotkey: '' }, { stopHotkey: 'a'.repeat(61) }, { extra: 1 }]) {
    expect(await writeAmbientSettings(bad, { path: file })).toEqual({ ok: false, reason: 'invalid-settings' });
  }
  expect(fs.existsSync(file)).toBe(false);
});

test('write failure returns write-failed, never throws', async () => {
  const blocker = path.join(dir, 'blocker');
  fs.writeFileSync(blocker, 'x');
  expect(await writeAmbientSettings({ enabled: true }, { path: path.join(blocker, 'ambient.json') })).toEqual({ ok: false, reason: 'write-failed' });
});

test('widget: partial file merges over widget defaults; invalid widget -> defaults', () => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ widget: { corner: 'top-left' } }));
  expect(readAmbientSettings({ path: file }).widget).toEqual({ corner: 'top-left', offsetX: 24, offsetY: 24, mode: 'mini' });
  for (const bad of [{ corner: 'middle' }, { offsetX: 401 }, { offsetY: -1 }, { mode: 'big' }, { extra: 1 }]) {
    fs.writeFileSync(file, JSON.stringify({ enabled: true, widget: bad }));
    expect(readAmbientSettings({ path: file })).toEqual(DEFAULTS);
  }
});

test('widget: write merges a partial widget patch, rejects bad values', async () => {
  expect((await writeAmbientSettings({ widget: { mode: 'panel' } }, { path: file })).settings.widget)
    .toEqual({ corner: 'bottom-right', offsetX: 24, offsetY: 24, mode: 'panel' });
  const r = await writeAmbientSettings({ widget: { corner: 'top-left', offsetX: 0, offsetY: 400 } }, { path: file });
  expect(r.settings.widget).toEqual({ corner: 'top-left', offsetX: 0, offsetY: 400, mode: 'panel' });
  for (const bad of [{ widget: { corner: 'x' } }, { widget: { offsetX: 500 } }, { widget: { mode: 'huge' } }, { widget: { z: 1 } }]) {
    expect(await writeAmbientSettings(bad, { path: file })).toEqual({ ok: false, reason: 'invalid-settings' });
  }
  expect(readAmbientSettings({ path: file }).widget.mode).toBe('panel');
});

test('projectsDir defaults null and is patchable', async () => {
  expect(readAmbientSettings({ path: file }).projectsDir).toBeNull();
  expect((await writeAmbientSettings({ projectsDir: '/home/u/Code' }, { path: file })).ok).toBe(true);
  expect(readAmbientSettings({ path: file }).projectsDir).toBe('/home/u/Code');
  expect((await writeAmbientSettings({ projectsDir: 'relative' }, { path: file })).ok).toBe(false);
});
