/**
 * ipcSchemas.agents.test.cjs — boundary schemas for the Agent Library's two
 * delete channel (`agents:delete-persona`), the save schema, and
 * agentsIpc.cjs routing writes through them before agentLibrary touches disk.
 *
 * Run: timeout 120 npx vitest run src/main/__tests__/ipcSchemas.agents.test.cjs
 */

'use strict';

import { test, expect, vi, afterEach } from 'vitest';
const { schemas } = require('../ipcSchemas.cjs');
const agentLibrary = require('../agentLibrary.cjs');
const { registerAgentsHandlers } = require('../agentsIpc.cjs');

const parses = (schema, payload) => schema.safeParse(payload).success;

afterEach(() => vi.restoreAllMocks());

test('agentsDeletePersona rejects a traversal name and an extra key; accepts a bare persona name', () => {
  const s = schemas.agentsDeletePersona;
  expect(parses(s, { name: '../../x' })).toBe(false);
  // globalDir is a real deletePersona parameter — an unchecked payload could redirect the unlink.
  expect(parses(s, { name: 'dev-lead', globalDir: '/tmp' })).toBe(false);
  expect(parses(s, { name: 'dev-lead' })).toBe(true);
});

test('agentsIpc validates the delete channel, registers no remove-override, before agentLibrary runs, and broadcasts agents:changed after each write', async () => {
  const handlers = new Map();
  const sent = [];
  const win = { isDestroyed: () => false, webContents: { isDestroyed: () => false, send: (channel) => sent.push(channel) } };
  registerAgentsHandlers({ ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) }, getWindow: () => win });
  const del = vi.spyOn(agentLibrary, 'deletePersona').mockResolvedValue({ ok: true });
  expect(handlers.has('agents:remove-override')).toBe(false);
  expect(schemas.agentsRemoveOverride).toBeUndefined();

  expect(() => handlers.get('agents:delete-persona')({}, { name: '../../x' })).toThrow(/agent name must be lowercase/);
  expect(del).not.toHaveBeenCalled();
  expect(sent).toEqual([]);

  await expect(handlers.get('agents:delete-persona')({}, { name: 'dev-lead' })).resolves.toEqual({ ok: true });
  expect(del).toHaveBeenCalledWith({ name: 'dev-lead' });
  expect(sent).toEqual(['agents:changed']);
});

test('agentsArmory accepts no cwd or a string cwd, rejects a bad cwd type and extra keys', () => {
  const s = schemas.agentsArmory;
  expect(parses(s, {})).toBe(true);
  expect(parses(s, { cwd: '/work/alpha' })).toBe(true);
  expect(parses(s, { cwd: 5 })).toBe(false);
  expect(parses(s, { cwd: '/w', extra: 1 })).toBe(false);
});

test('agentsIpc agents:armory calls buildArmory with the cwd and the scheduler banned tools', async () => {
  const armory = require('../lib/claude/agentArmory.cjs');
  const spy = vi.spyOn(armory, 'buildArmory').mockResolvedValue({ builtins: [] });
  const handlers = new Map();
  registerAgentsHandlers({ ipcMain: { handle: (c, fn) => handlers.set(c, fn) }, getWindow: () => null });
  const res = await handlers.get('agents:armory')({}, { cwd: '/work/alpha' });
  expect(res).toEqual({ builtins: [] });
  expect(spy).toHaveBeenCalledTimes(1);
  expect(spy.mock.calls[0][0].cwd).toBe('/work/alpha');
  expect(Array.isArray(spy.mock.calls[0][0].deps.bannedTools)).toBe(true);
});

test('agentsListMissions: cwd optional; refuses an empty cwd and an unknown key', () => {
  const s = schemas.agentsListMissions;
  expect(parses(s, {})).toBe(true);
  expect(parses(s, { cwd: '/work/alpha' })).toBe(true);
  expect(parses(s, { cwd: '' })).toBe(false);
  expect(parses(s, { cwd: '/w', missionsDir: '/tmp' })).toBe(false);
});

test('agentsContextStart: cwd required, agentType optional; refuses an empty cwd and an unknown key', () => {
  const s = schemas.agentsContextStart;
  expect(parses(s, { cwd: '/work/alpha' })).toBe(true);
  expect(parses(s, { cwd: '/work/alpha', agentType: 'sm' })).toBe(true);
  expect(parses(s, {})).toBe(false);
  expect(parses(s, { cwd: '' })).toBe(false);
  expect(parses(s, { cwd: '/w', deps: {} })).toBe(false);
});

test('agentsIpc agents:list-missions and agents:context-start call their readers; a refused payload never reaches them', async () => {
  const list = vi.spyOn(require('../lib/persona-macro/missionLibrary.cjs'), 'listMissions').mockReturnValue([{ id: 'build' }]);
  const start = vi.spyOn(require('../lib/claude/contextStart.cjs'), 'readContextStart').mockResolvedValue(null);
  const handlers = new Map();
  registerAgentsHandlers({ ipcMain: { handle: (c, fn) => handlers.set(c, fn) }, getWindow: () => null });
  expect(() => handlers.get('agents:list-missions')({}, { cwd: '' })).toThrow();
  expect(() => handlers.get('agents:context-start')({}, { cwd: '/w', extra: 1 })).toThrow();
  expect(list).not.toHaveBeenCalled();
  expect(start).not.toHaveBeenCalled();
  expect(await handlers.get('agents:list-missions')({}, { cwd: '/w' })).toEqual([{ id: 'build' }]);
  expect(await handlers.get('agents:context-start')({}, { cwd: '/w', agentType: 'sm' })).toBeNull();
  expect(list).toHaveBeenCalledWith({ cwd: '/w' });
  expect(start).toHaveBeenCalledWith({ cwd: '/w', agentType: 'sm' });
});

test('agentsSavePersona admits gear keys, validates them, and rejects any projectCwd', () => {
  const s = schemas.agentsSavePersona;
  const base = { name: 'dev-lead', description: '', tools: [], model: 'opus', color: '', tags: [], body: '' };
  // The retired project override: a payload carrying projectCwd fails.
  expect(parses(s, { ...base, projectCwd: '/work/alpha' })).toBe(false);
  expect(parses(s, { ...base, projectCwd: '/work/alpha', model: 'sonnet', loadout: 'bare' })).toBe(false);
  const g = s.safeParse({ ...base, mcpServers: ['a'], packs: [], environment: 'sandboxed', loadout: 'unbound' });
  expect(g.success).toBe(true);
  expect(g.data).toMatchObject({ mcpServers: ['a'], packs: [], environment: 'sandboxed', loadout: 'unbound' });
  expect(parses(s, { ...base, mcpServers: [] })).toBe(true);
  expect(parses(s, { ...base, packs: ['p'] })).toBe(true);
  expect(parses(s, { ...base, loadout: 'bare' })).toBe(true);
  expect(parses(s, { ...base, loadout: 'equipped' })).toBe(true);
  expect(parses(s, { ...base, loadout: 'undecided' })).toBe(false);
  expect(parses(s, { ...base, loadout: 'nope' })).toBe(false);
  expect(parses(s, { ...base, environment: 'Bad Env' })).toBe(false);
  expect(parses(s, { ...base, mcpServers: [''] })).toBe(false);
  expect(parses(s, { ...base, bogus: 1 })).toBe(false);
});

test('agentsTakeBundledPersona accepts a bare name; rejects extra key and traversal name', () => {
  const s = schemas.agentsTakeBundledPersona;
  expect(parses(s, { name: 'dev-lead' })).toBe(true);
  expect(parses(s, { name: 'dev-lead', extra: 1 })).toBe(false);
  expect(parses(s, { name: '../x' })).toBe(false);
});

test('agentsDismissPersonaUpgrade accepts name + integer version >= 1; rejects extra key, traversal, 0 and 1.5', () => {
  const s = schemas.agentsDismissPersonaUpgrade;
  expect(parses(s, { name: 'dev-lead', bundledVersion: 2 })).toBe(true);
  expect(parses(s, { name: 'dev-lead', bundledVersion: 2, extra: 1 })).toBe(false);
  expect(parses(s, { name: '../x', bundledVersion: 2 })).toBe(false);
  expect(parses(s, { name: 'dev-lead', bundledVersion: 0 })).toBe(false);
  expect(parses(s, { name: 'dev-lead', bundledVersion: 1.5 })).toBe(false);
});

test('agentsIpc persona upgrade channels call personaUpgrade then broadcast agents:changed', async () => {
  const pu = require('../lib/persona-macro/personaUpgrade.cjs');
  const take = vi.spyOn(pu, 'takeBundledPersona').mockResolvedValue({ seedVersion: 2 });
  const dismiss = vi.spyOn(pu, 'dismissPersonaUpgrade').mockResolvedValue(undefined);
  const handlers = new Map();
  const sent = [];
  const win = { isDestroyed: () => false, webContents: { isDestroyed: () => false, send: (c) => sent.push(c) } };
  registerAgentsHandlers({ ipcMain: { handle: (c, fn) => handlers.set(c, fn) }, getWindow: () => win });
  await handlers.get('agents:take-bundled-persona')({}, { name: 'dev-lead' });
  await handlers.get('agents:dismiss-persona-upgrade')({}, { name: 'dev-lead', bundledVersion: 3 });
  expect(take).toHaveBeenCalledWith('dev-lead');
  expect(dismiss).toHaveBeenCalledWith('dev-lead', 3);
  expect(sent).toEqual(['agents:changed', 'agents:changed']);
});

test('agentsRetirePersona / agentsDismissPersonaRetire accept a bare name; refuse an invalid name and extra key', () => {
  for (const s of [schemas.agentsRetirePersona, schemas.agentsDismissPersonaRetire]) {
    expect(parses(s, { name: 'architect' })).toBe(true);
    expect(parses(s, { name: '../x' })).toBe(false);
    expect(parses(s, { name: 'Not A Name' })).toBe(false);
    expect(parses(s, { name: 'architect', destDir: '/tmp' })).toBe(false);
  }
});

test('agentsResetDefaultConfig accepts {} and refuses a stray payload', () => {
  expect(parses(schemas.agentsResetDefaultConfig, {})).toBe(true);
  expect(parses(schemas.agentsResetDefaultConfig, { destDir: '/tmp' })).toBe(false);
});
