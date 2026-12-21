'use strict';
import { test, expect, vi } from 'vitest';
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { createAmbientRuntime } = require('../ambientBoot.cjs');
const { createTurnLedger } = require('../turnLedger.cjs');
const { getAmbientService } = require('../ambientService.cjs');
const { registerAmbientIpc } = require('../ambientIpc.cjs');
const { schemas } = require('../../../ipcSchemas.cjs');

function mk(settings = { enabled: false, model: 'sonnet' }, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ambient-boot-'));
  const sent = [];
  const win = { isDestroyed: () => false, webContents: { isDestroyed: () => false, send: (c, p) => sent.push([c, p]) } };
  const chat = { enqueueExternalPrompt: vi.fn(async () => ({ ok: true, disposition: 'sent' })), startExternalNewSession: vi.fn(async () => ({ ok: true })) };
  const judgeTurn = vi.fn(async () => ({ say: 'ok', action: { kind: 'none' } }));
  let stored = { ...settings };
  const runtime = createAmbientRuntime({
    getWindows: () => [win],
    ledger: createTurnLedger({ auditPath: path.join(dir, 'audit.jsonl') }),
    ...chat,
    runDesktopTask: vi.fn(async () => ({ ok: true })),
    runOpForAmbient: vi.fn(async () => ({ ok: true })),
    judgeTurn,
    readAmbientSettings: () => stored,
    writeAmbientSettings: async (p) => { stored = { ...stored, ...p }; return { ok: true, settings: stored }; },
    listSessions: () => [{ epicId: 'e1', title: 'Alpha', cwd: '/p/a' }],
    listOps: () => [],
    ...extra,
  });
  const handlers = {};
  registerAmbientIpc({ handle: (c, fn) => { handlers[c] = fn; } }, { schemas, getWindows: () => [win], runtime });
  return { runtime, chat, judgeTurn, sent, call: (c, p) => handlers[c]({}, p) };
}

test('builds and registers the singleton', () => {
  const t = mk();
  expect(getAmbientService()).toBe(t.runtime.service);
  expect(t.runtime.service.status().enabled).toBe(false);
});

test('typed stop and typed prompt-to-title run end to end', async () => {
  const t = mk();
  const seen = [];
  t.runtime.onEnabledChanged((on) => seen.push(on));
  expect((await t.call('ambient:set-enabled', { enabled: true })).ok).toBe(true);
  expect(seen).toEqual([true]);

  expect((await t.call('ambient:turn', { source: 'typed', text: 'stop' })).ok).toBe(true);
  expect(t.sent.some(([c]) => c === 'ambient:stop-speaking')).toBe(true);

  expect((await t.call('ambient:turn', { source: 'typed', text: 'prompt to Alpha: hi' })).ok).toBe(true);
  await t.runtime.service.idle();
  expect(t.chat.enqueueExternalPrompt).toHaveBeenCalledWith('e1', 'hi', { relay: 'ambient' });
  expect(t.judgeTurn).not.toHaveBeenCalled();
  expect(t.sent.some(([c]) => c === 'ambient:state')).toBe(true);
  expect(t.sent.some(([c]) => c === 'ambient:speak')).toBe(true);
});

test('bootEnable with enabled:true takes the silent enable path', () => {
  const t = mk({ enabled: true, model: 'sonnet' });
  const seen = [];
  t.runtime.onEnabledChanged((on) => seen.push(on));
  t.runtime.bootEnable();
  expect(seen).toEqual([true]);
  expect(t.runtime.service.status().enabled).toBe(true);
  expect(t.sent.some(([c]) => c === 'ambient:speak')).toBe(false);
});

function mkWarm(openProjects) {
  const judgeTurn = vi.fn(async () => ({ say: 'ok', action: { kind: 'none' } }));
  const readActiveIndex = vi.fn((cwd) => ({ sessions: { ['e-' + path.basename(cwd)]: { title: 'T ' + cwd } } }));
  const runtime = createAmbientRuntime({
    getWindows: () => [],
    ledger: createTurnLedger({ auditPath: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ambient-warm-')), 'a.jsonl') }),
    judgeTurn, readAmbientSettings: () => ({ enabled: true, model: 'sonnet' }), writeAmbientSettings: async () => ({ ok: true }),
    listOps: () => [], openProjects, readActiveIndex, runOpForAmbient: vi.fn(async () => ({ ok: true })),
  });
  return { runtime, judgeTurn };
}
const flush = () => new Promise((r) => setTimeout(r, 0));

test('warms the session cache once at creation via openProjects', async () => {
  let resolve;
  const openProjects = vi.fn(() => new Promise((r) => { resolve = r; }));
  const { runtime, judgeTurn } = mkWarm(openProjects);
  await flush();
  expect(openProjects).toHaveBeenCalledTimes(1);
  runtime.applyEnabled(true, { silent: true });
  await runtime.service.handleTurn({ source: 'typed', text: 'what is up' });
  await runtime.service.idle();
  // judged before warm-up resolved: empty sessions allowed
  expect(judgeTurn).toHaveBeenCalled();
  resolve([{ cwd: '/p/alpha' }]);
  await flush(); await flush();
  await runtime.service.handleTurn({ source: 'typed', text: 'what now' });
  await runtime.service.idle();
  expect(JSON.stringify(judgeTurn.mock.calls.at(-1))).toContain('e-alpha');
});

test('a rejecting openProjects warns once', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const openProjects = vi.fn(async () => { throw new Error('boom'); });
  const { runtime } = mkWarm(openProjects);
  await flush(); await flush();
  runtime.applyEnabled(true, { silent: true });
  await runtime.service.handleTurn({ source: 'typed', text: 'hello there' });
  await runtime.service.idle();
  await flush(); await flush();
  expect(openProjects.mock.calls.length).toBeGreaterThanOrEqual(1);
  const hits = warn.mock.calls.filter((c) => String(c[0]).includes('[ambient] session warm-up failed'));
  expect(hits.length).toBe(1);
  warn.mockRestore();
});

test('knownProjectCwds dep is wired from the project cwd cache into the judge', async () => {
  const t = mk(undefined, { openProjects: async () => [{ cwd: '/home/u/Projects/session-manager' }] });
  await t.call('ambient:set-enabled', { enabled: true });
  await t.call('ambient:turn', { source: 'typed', text: 'warm up please' });
  await t.runtime.service.idle();
  for (let i = 0; i < 10; i++) await Promise.resolve();
  await t.call('ambient:turn', { source: 'typed', text: 'start a session in session manager' });
  await t.runtime.service.idle();
  expect(t.judgeTurn.mock.calls.at(-1)[0].projects).toEqual([{ cwd: '/home/u/Projects/session-manager', name: 'session-manager' }]);
});

test('newProjectParentDir order: setting, shared parent, ~/Projects, null', async () => {
  const { resolveNewProjectParentDir } = require('../ambientBoot.cjs');
  const vp = (p) => { if (p.startsWith('/bad')) throw new Error('outside'); return p; };
  const dirs = new Set(['/set', '/w', '/h/Projects', '/bad']);
  const base = { cwds: ['/w/a', '/w/b', '/z/c'], homedir: '/h', validatePath: vp, isDir: (p) => dirs.has(p) };
  expect(resolveNewProjectParentDir({ ...base, projectsDir: '/set' })).toBe('/set');
  expect(resolveNewProjectParentDir({ ...base, projectsDir: null })).toBe('/w');
  expect(resolveNewProjectParentDir({ ...base, projectsDir: '/bad', cwds: [] })).toBe('/h/Projects');
  expect(resolveNewProjectParentDir({ ...base, projectsDir: null, cwds: [], homedir: '/none' })).toBeNull();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'amb-home-'));
  fs.mkdirSync(path.join(home, 'Projects'));
  const t = mk({ enabled: false, model: 'sonnet', projectsDir: null }, { openProjects: async () => [], homedir: () => home, validatePath: (p) => p });
  expect(await t.runtime.newProjectParentDir()).toBe(path.join(home, 'Projects'));
});

test('session driver refuses new_project when injected validatePath throws', async () => {
  const createProjectFolder = vi.fn(async () => ({ ok: true, path: '/x/y' }));
  const t = mk({ enabled: false, model: 'sonnet' }, {
    validatePath: () => { throw new Error('denied'); },
    driverDeps: { createProjectFolder, newProjectParentDir: async () => '/etc' },
  });
  const ctx = { turnId: 't', signal: new AbortController().signal, confirm: async () => true, say: () => {} };
  const r = await t.runtime.registry.getDriver('session').run({ name: 'new_project', args: { name: 'z', parentDir: '/etc' } }, ctx);
  expect(r).toMatchObject({ ok: false, say: "I don't know where to put new projects." });
  expect(createProjectFolder).not.toHaveBeenCalled();
});

test('applyEnabled(false, { farewell }) fires listeners only after the farewell ends; plain off fires synchronously', async () => {
  const t = mk({ enabled: true, model: 'sonnet' });
  t.runtime.bootEnable();
  const seen = [];
  t.runtime.onEnabledChanged((on) => seen.push(on));
  const st = t.runtime.applyEnabled(false, { farewell: 'Ambient is off.' });
  expect(st.pendingOff).toBe(true); expect(st.offDone).toBeUndefined();
  await flush();
  expect(seen).toEqual([]);
  t.runtime.service.speakState(false);
  await flush();
  expect(seen).toEqual([false]);
  await flush();
  expect(seen).toEqual([false]);
  t.runtime.applyEnabled(true, { silent: true });
  seen.length = 0;
  t.runtime.applyEnabled(false);
  expect(seen).toEqual([false]);
});

test('6303: off listeners fire once for farewell-then-plain and plain-then-farewell-timer', async () => {
  vi.useFakeTimers();
  try {
    const t = mk({ enabled: true, model: 'sonnet' });
    t.runtime.bootEnable();
    const seen = [];
    t.runtime.onEnabledChanged((on) => seen.push(on));
    // farewell completion wins (plain off arrives after the farewell finished)
    t.runtime.applyEnabled(false, { farewell: 'Ambient is off.' });
    t.runtime.service.speakState(false);
    await vi.advanceTimersByTimeAsync(0);
    t.runtime.applyEnabled(false);
    await vi.advanceTimersByTimeAsync(10000);
    expect(seen).toEqual([false]);
    // plain off wins during a pending farewell, then the fallback timer fires
    t.runtime.applyEnabled(true, { silent: true });
    seen.length = 0;
    t.runtime.applyEnabled(false, { farewell: 'Ambient is off.' });
    t.runtime.applyEnabled(false);
    await vi.advanceTimersByTimeAsync(10000);
    expect(seen).toEqual([false]);
    // repeated plain offs while already off fire nothing; the next on->off edge fires again
    t.runtime.applyEnabled(false);
    expect(seen).toEqual([false]);
    t.runtime.applyEnabled(true, { silent: true });
    t.runtime.applyEnabled(false);
    expect(seen).toEqual([false, true, false]);
  } finally { vi.useRealTimers(); }
});
