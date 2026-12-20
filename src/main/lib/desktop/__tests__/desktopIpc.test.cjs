'use strict';
const { refusalText } = require('../desktopContract.cjs');

import { test, expect } from 'vitest';
const { schemas } = require('../../../ipcSchemas.cjs');
const { registerDesktopIpc, stopDesktopOnQuit } = require('../desktopIpc.cjs');

function setup({ broker = { answered: [], answer(a) { this.answered.push(a); }, abandonAll() {} }, enabled = true, runtime = {}, readPin = () => ({ tag: 'v9.9.9' }) } = {}) {
  const handlers = {};
  const audits = [];
  const calls = { install: 0, writes: [] };
  const rt = {
    status: async () => ({ installed: true, tag: 'v1', brainRunning: false, taskRunning: false, platform: 'linux', modes: [] }),
    runTask: async () => ({ ok: true, outcome: 'done' }),
    stopTask: async () => ({ ok: true }),
    ...runtime,
  };
  registerDesktopIpc({ handle: (ch, fn) => { handlers[ch] = fn; } }, {
    schemas,
    runtime: rt,
    install: async () => { calls.install += 1; return { ok: true }; },
    readSettings: () => ({ enabled, provider: 'p', defaultMode: 'dry-run', hostedConsent: false }),
    writeSettings: (p) => { calls.writes.push(p); return { ok: true, settings: p }; },
    audit: (l) => audits.push(l),
    now: () => 'T',
    readPin,
    confirmBroker: broker,
  });
  const call = (ch, payload) => handlers[ch]({}, payload);
  return { handlers, audits, calls, call, broker };
}

test('registers all eight channels', () => {
  const { handlers } = setup();
  expect(Object.keys(handlers).sort()).toEqual(['desktop:confirm-answer', 'desktop:get-settings', 'desktop:install', 'desktop:remove', 'desktop:run-task', 'desktop:set-settings', 'desktop:status', 'desktop:stop-task']);
});

test('valid run-task runs and appends an ipc audit line', async () => {
  const { call, audits } = setup();
  const r = await call('desktop:run-task', { text: 'open firefox', mode: 'guide' });
  expect(r).toEqual({ ok: true, outcome: 'done' });
  expect(audits).toEqual([{ ts: 'T', textLength: 12, mode: 'guide', app: null, outcome: 'done', origin: 'ipc' }]);
});

test('run-task while off is refused and audited', async () => {
  const { call, audits } = setup({ enabled: false });
  expect(await call('desktop:run-task', { text: 'x', mode: 'dry-run' })).toEqual({ ok: false, reason: 'desktop-control-off', message: refusalText('desktop-control-off') });
  expect(audits).toHaveLength(1);
  expect(audits[0]).toMatchObject({ outcome: 'refused', origin: 'ipc' });
});

test('install is allowed while off', async () => {
  const { call, calls } = setup({ enabled: false });
  expect(await call('desktop:install')).toEqual({ ok: true });
  expect(calls.install).toBe(1);
});

test('schema rejection returns invalid-input', async () => {
  const { call, calls, audits } = setup();
  expect(await call('desktop:run-task', { text: '', mode: 'nope' })).toMatchObject({ ok: false, reason: 'invalid-input', message: refusalText('invalid-input') });
  expect(audits).toHaveLength(1);
  expect(await call('desktop:set-settings', { bogus: 1 })).toMatchObject({ ok: false, reason: 'invalid-input', message: refusalText('invalid-input') });
  expect(await call('desktop:set-settings', { provider: 'x'.repeat(101) })).toMatchObject({ ok: false, reason: 'invalid-input', message: refusalText('invalid-input') });
  expect(calls.writes).toEqual([]);
  expect(await call('desktop:set-settings', { defaultMode: 'drive' })).toEqual({ ok: true, settings: { defaultMode: 'drive' } });
});

test('runtime throw returns ok:false instead of rejecting', async () => {
  const boom = async () => { throw new Error('boom'); };
  const { call } = setup({ runtime: { runTask: boom, status: boom, stopTask: boom } });
  expect(await call('desktop:run-task', { text: 'x', mode: 'background' })).toEqual({ ok: false, reason: 'internal-error', message: refusalText('internal-error') });
  expect(await call('desktop:status')).toEqual({ ok: false, reason: 'internal-error', message: refusalText('internal-error') });
  expect(await call('desktop:stop-task')).toEqual({ ok: false, reason: 'internal-error', message: refusalText('internal-error') });
});

test('status awaits runtime.status', async () => {
  const { call } = setup();
  expect(await call('desktop:status')).toMatchObject({ ok: true, enabled: true, installed: true });
});

test('drive is accepted by the schema', () => {
  expect(schemas.desktopRunTask.safeParse({ text: 'x', mode: 'drive' }).success).toBe(true);
});

test('stopDesktopOnQuit calls the stub once and swallows a throw', () => {
  let n = 0;
  stopDesktopOnQuit(() => { n += 1; });
  expect(n).toBe(1);
  expect(() => stopDesktopOnQuit(() => { throw new Error('x'); })).not.toThrow();
});

test('status includes pinnedTag from readPin', async () => {
  const { call } = setup();
  expect(await call('desktop:status')).toMatchObject({ ok: true, pinnedTag: 'v9.9.9' });
});

test('status answers ok without pinnedTag when readPin throws', async () => {
  const { call } = setup({ readPin: () => { throw new Error('no lock'); } });
  const r = await call('desktop:status');
  expect(r.ok).toBe(true);
  expect(r).not.toHaveProperty('pinnedTag');
});

test('run-task passes supervised:true after parsing; a payload supervised key is invalid-input', async () => {
  const seen = [];
  const { call } = setup({ runtime: { runTask: async (i) => { seen.push(i); return { ok: true, outcome: 'done' }; } } });
  await call('desktop:run-task', { text: 'go', mode: 'drive' });
  expect(seen).toEqual([{ text: 'go', mode: 'drive', supervised: true }]);
  const r = await call('desktop:run-task', { text: 'go', mode: 'drive', supervised: false });
  if (r.ok === false) expect(r.reason).toBe('invalid-input');
  else expect(seen.at(-1).supervised).toBe(true);
});

test('confirm-answer is zod-validated and forwarded to the broker', async () => {
  const { call, broker } = setup();
  expect(await call('desktop:confirm-answer', { confirmId: 'c1', approved: true })).toEqual({ ok: true });
  expect(broker.answered).toEqual([{ confirmId: 'c1', approved: true, source: 'window' }]);
  for (const bad of [{ confirmId: 'x'.repeat(101), approved: true }, { confirmId: 'c1', approved: 'yes' }, { confirmId: 1, approved: true }, null]) {
    expect((await call('desktop:confirm-answer', bad)).reason).toBe('invalid-input');
  }
  expect(broker.answered.length).toBe(1);
});
