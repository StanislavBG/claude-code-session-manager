'use strict';
import { test, expect, vi } from 'vitest';
const { registerAmbientIpc } = require('../ambientIpc.cjs');
const { schemas } = require('../../../ipcSchemas.cjs');

function mk(over = {}) {
  const handlers = {};
  const ipcMain = { handle: (c, fn) => { handlers[c] = fn; } };
  const service = {
    handleTurn: vi.fn(() => ({ ok: true, turnId: 't1' })),
    stop: vi.fn(async () => {}),
    answer: vi.fn(() => ({ ok: true })),
    status: vi.fn(() => ({ enabled: false, state: 'off' })),
    reportFocus: vi.fn(),
  };
  let push = null;
  const runtime = {
    service,
    writeSettings: vi.fn(async (p) => ({ ok: true, settings: p })),
    applyEnabled: vi.fn((on) => ({ enabled: on })),
    attachPush: (fn) => { push = fn; },
    ...over,
  };
  const live = { isDestroyed: () => false, webContents: { send: vi.fn() } };
  const dead = { isDestroyed: () => true, webContents: { send: vi.fn() } };
  registerAmbientIpc(ipcMain, { schemas, getWindows: () => [live, dead], runtime, onNeedsInput: () => () => {} });
  const call = (c, p) => handlers[c]({}, p);
  return { call, service, runtime, live, dead, push: (...a) => push(...a) };
}

test('set-enabled persists then applies', async () => {
  const t = mk();
  expect(await t.call('ambient:set-enabled', { enabled: true })).toEqual({ ok: true, status: { enabled: true } });
  expect(t.runtime.writeSettings).toHaveBeenCalledWith({ enabled: true });
  expect(t.runtime.writeSettings.mock.invocationCallOrder[0]).toBeLessThan(t.runtime.applyEnabled.mock.invocationCallOrder[0]);
});

test('set-enabled write failure leaves service unchanged', async () => {
  for (const w of [async () => ({ ok: false, reason: 'write-failed' }), async () => { throw new Error('x'); }]) {
    const t = mk({ writeSettings: vi.fn(w) });
    expect(await t.call('ambient:set-enabled', { enabled: true })).toEqual({ ok: false, reason: 'settings-write-failed' });
    expect(t.runtime.applyEnabled).not.toHaveBeenCalled();
  }
});

test('turn, stop, answer, status, focus-report', async () => {
  const t = mk();
  expect(await t.call('ambient:turn', { source: 'typed', text: 'hi' })).toEqual({ ok: true, turnId: 't1' });
  expect(t.service.handleTurn).toHaveBeenCalledWith({ source: 'typed', text: 'hi' });
  expect(await t.call('ambient:stop', {})).toEqual({ ok: true });
  expect(t.service.stop).toHaveBeenCalled();
  expect(await t.call('ambient:answer', { confirmId: 'c1', approved: true })).toEqual({ ok: true });
  expect(t.service.answer).toHaveBeenCalledWith({ confirmId: 'c1', approved: true });
  expect(await t.call('ambient:status', {})).toEqual({ ok: true, status: { enabled: false, state: 'off' } });
  expect(await t.call('ambient:focus-report', { epicId: 'e1' })).toEqual({ ok: true });
  expect(t.service.reportFocus).toHaveBeenCalledWith('e1');
});

test('invalid payload per channel', async () => {
  const t = mk();
  const bad = {
    'ambient:set-enabled': { enabled: 'yes' },
    'ambient:turn': { source: 'agent', text: 'hi' },
    'ambient:stop': { extra: 1 },
    'ambient:answer': { confirmId: 'c', approved: 1 },
    'ambient:status': { x: 1 },
    'ambient:focus-report': { epicId: '' },
  };
  for (const [c, p] of Object.entries(bad)) expect(await t.call(c, p)).toEqual({ ok: false, reason: 'invalid-input' });
  expect(await t.call('ambient:turn', { source: 'typed', text: 'x'.repeat(2001) })).toEqual({ ok: false, reason: 'invalid-input' });
  expect(t.service.handleTurn).not.toHaveBeenCalled();
});

test('handler throw -> internal-error', async () => {
  const t = mk();
  t.service.status.mockImplementation(() => { throw new Error('boom'); });
  expect(await t.call('ambient:status', {})).toEqual({ ok: false, reason: 'internal-error' });
});

test('push fans out to live windows only', () => {
  const t = mk();
  t.push('ambient:speak', { text: 'x' });
  expect(t.live.webContents.send).toHaveBeenCalledWith('ambient:speak', { text: 'x' });
  expect(t.dead.webContents.send).not.toHaveBeenCalled();
});

function mkNeeds({ enabled = true, title = 'Fix login' } = {}) {
  let fire = null;
  let clock = 1000;
  const service = { status: vi.fn(() => ({ enabled, state: enabled ? 'listening' : 'off' })), say: vi.fn() };
  const runtime = { service, attachPush: () => {} };
  registerAmbientIpc({ handle: () => {} }, {
    schemas, runtime,
    onNeedsInput: (fn) => { fire = fn; return () => {}; },
    getEpicTitle: vi.fn(async () => title),
    now: () => clock,
  });
  return { service, fire: (e) => fire(e), tick: (ms) => { clock += ms; } };
}

test('needs-input announces "<title> needs you." while on', async () => {
  const t = mkNeeds();
  await t.fire({ sessionId: 's1', cwd: '/p' });
  expect(t.service.say).toHaveBeenCalledWith('Fix login needs you.');
});

test('needs-input falls back to "A session"', async () => {
  const t = mkNeeds({ title: '' });
  await t.fire({ sessionId: 's1', cwd: '/p' });
  expect(t.service.say).toHaveBeenCalledWith('A session needs you.');
});

test('needs-input rate limit: one per sessionId per 60 s', async () => {
  const t = mkNeeds();
  await t.fire({ sessionId: 's1', cwd: '/p' });
  t.tick(30_000);
  await t.fire({ sessionId: 's1', cwd: '/p' });
  await t.fire({ sessionId: 's2', cwd: '/p' });
  expect(t.service.say).toHaveBeenCalledTimes(2);
  t.tick(31_000);
  await t.fire({ sessionId: 's1', cwd: '/p' });
  expect(t.service.say).toHaveBeenCalledTimes(3);
});

test('needs-input is silent while Ambient is off', async () => {
  const t = mkNeeds({ enabled: false });
  await t.fire({ sessionId: 's1', cwd: '/p' });
  expect(t.service.say).not.toHaveBeenCalled();
});
