/**
 * agentsIpc.persona-retire.test.cjs — the three persona clean-up handlers call personaUpgrade,
 * emit one agents:changed, and return the stated value.
 *
 * Run: timeout 120 npx vitest run src/main/__tests__/agentsIpc.persona-retire.test.cjs
 */
'use strict';

import { test, expect, vi, afterEach } from 'vitest';
const pu = require('../lib/persona-macro/personaUpgrade.cjs');
const { registerAgentsHandlers, retirePersonaAndNotify, dismissPersonaRetireAndNotify, resetDefaultConfigAndNotify } = require('../agentsIpc.cjs');

afterEach(() => vi.restoreAllMocks());

const emitter = () => { const sent = []; return { sent, emit: (ch, p) => sent.push([ch, p]) }; };

test('retirePersonaAndNotify calls retirePersona, emits once, returns { backupPath }', async () => {
  const spy = vi.spyOn(pu, 'retirePersona').mockResolvedValue({ backupPath: '/b/architect.md', extra: 1 });
  const { sent, emit } = emitter();
  await expect(retirePersonaAndNotify('architect', emit)).resolves.toEqual({ backupPath: '/b/architect.md' });
  expect(spy).toHaveBeenCalledWith('architect');
  expect(sent).toEqual([['agents:changed', {}]]);
});

test('dismissPersonaRetireAndNotify calls dismissPersonaRetire, emits once, returns { ok: true }', async () => {
  const spy = vi.spyOn(pu, 'dismissPersonaRetire').mockResolvedValue(undefined);
  const { sent, emit } = emitter();
  await expect(dismissPersonaRetireAndNotify('architect', emit)).resolves.toEqual({ ok: true });
  expect(spy).toHaveBeenCalledWith('architect');
  expect(sent).toEqual([['agents:changed', {}]]);
});

test('resetDefaultConfigAndNotify returns the resetToDefaultConfiguration result unchanged and emits once', async () => {
  const result = { removed: ['architect'], kept: [{ name: 'x', reason: 'edited' }] };
  vi.spyOn(pu, 'resetToDefaultConfiguration').mockResolvedValue(result);
  const { sent, emit } = emitter();
  await expect(resetDefaultConfigAndNotify(emit)).resolves.toBe(result);
  expect(sent).toEqual([['agents:changed', {}]]);
});

test('a failed retire emits nothing', async () => {
  vi.spyOn(pu, 'retirePersona').mockRejectedValue(new Error('edited_kept'));
  const { sent, emit } = emitter();
  await expect(retirePersonaAndNotify('architect', emit)).rejects.toThrow('edited_kept');
  expect(sent).toEqual([]);
});

test('IPC channels are registered, validate payloads, and broadcast agents:changed', async () => {
  const handlers = new Map();
  const sent = [];
  const win = { isDestroyed: () => false, webContents: { isDestroyed: () => false, send: (ch, p) => sent.push(ch) } };
  registerAgentsHandlers({ ipcMain: { handle: (ch, fn) => handlers.set(ch, fn) }, getWindow: () => win });
  vi.spyOn(pu, 'retirePersona').mockResolvedValue({ backupPath: '/b' });
  vi.spyOn(pu, 'dismissPersonaRetire').mockResolvedValue({ ok: true });
  vi.spyOn(pu, 'resetToDefaultConfiguration').mockResolvedValue({ removed: [], kept: [] });
  expect(await handlers.get('agents:retire-persona')({}, { name: 'architect' })).toEqual({ backupPath: '/b' });
  expect(await handlers.get('agents:dismiss-persona-retire')({}, { name: 'architect' })).toEqual({ ok: true });
  expect(await handlers.get('agents:reset-default-config')({}, {})).toEqual({ removed: [], kept: [] });
  expect(() => handlers.get('agents:retire-persona')({}, { name: '../x' })).toThrow();
  expect(() => handlers.get('agents:reset-default-config')({}, { destDir: '/tmp' })).toThrow();
  expect(sent).toEqual(['agents:changed', 'agents:changed', 'agents:changed']);
});
