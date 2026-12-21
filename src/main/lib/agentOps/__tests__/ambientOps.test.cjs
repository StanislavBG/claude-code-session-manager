'use strict';
import { test, expect, afterEach } from 'vitest';
const { listOps } = require('../agentOps.cjs');
const ops = require('../ops/ambient.cjs');
const svcMod = require('../../ambient/ambientService.cjs');
const bootMod = require('../../ambient/ambientBoot.cjs');

const byName = Object.fromEntries(ops.map((o) => [o.name, o]));
function fake() {
  const calls = [];
  return {
    calls,
    status: () => ({ enabled: true, state: 'listening', drivers: ['d'], lastTurns: [{ text: 'hi' }] }),
    setEnabled: (on) => { calls.push(['setEnabled', on]); return { enabled: on, state: on ? 'listening' : 'off', drivers: [], lastTurns: [] }; },
    stop: async () => { calls.push(['stop']); },
    say: (t) => { calls.push(['say', t]); },
  };
}
afterEach(() => { svcMod.setAmbientService(null); bootMod.setAmbientRuntime(null); });

function fakeRuntime(writeOk = true) {
  const calls = [];
  const listeners = [];
  return {
    calls,
    onEnabledChanged: (fn) => listeners.push(fn),
    writeSettings: async (p) => { calls.push(['write', p]); if (writeOk === 'throw') throw new Error('x'); return { ok: writeOk }; },
    applyEnabled: (on, opts) => { calls.push(opts ? ['apply', on, opts] : ['apply', on]); for (const fn of listeners) fn(on); return { enabled: on }; },
  };
}

test('set_enabled: no runtime -> ambient-unavailable', async () => {
  expect(await byName['ambient.set_enabled'].run({ enabled: true }, { deps: { ambientService: fake() } })).toEqual({ ok: false, reason: 'ambient-unavailable' });
});

test('set_enabled: write failure -> settings-write-failed, applyEnabled not called', async () => {
  for (const w of [false, 'throw']) {
    const r = fakeRuntime(w);
    expect(await byName['ambient.set_enabled'].run({ enabled: true }, { deps: { ambientRuntime: r } })).toEqual({ ok: false, reason: 'settings-write-failed' });
    expect(r.calls).toEqual([['write', { enabled: true }]]);
  }
});

test('set_enabled true/false persists then applies; listeners fire (singleton fallback)', async () => {
  const r = fakeRuntime(true);
  const seen = [];
  r.onEnabledChanged((on) => seen.push(on));
  bootMod.setAmbientRuntime(r);
  expect(await byName['ambient.set_enabled'].run({ enabled: true }, { deps: {} })).toEqual({ ok: true, status: { enabled: true } });
  expect(await byName['ambient.set_enabled'].run({ enabled: false }, { deps: {} })).toEqual({ ok: true, status: { enabled: false } });
  expect(r.calls).toEqual([['write', { enabled: true }], ['apply', true], ['write', { enabled: false }], ['apply', false]]);
  expect(seen).toEqual([true, false]);
});

test('registry lists the four ops with kinds and humanQuote flags', () => {
  const l = Object.fromEntries(listOps().map((o) => [o.name, o]));
  expect(l['ambient.status'].kind).toBe('get');
  for (const [n, hq] of [['ambient.set_enabled', true], ['ambient.stop', false], ['ambient.say', true]]) {
    expect(l[n].kind).toBe('set');
    expect(l[n].humanQuote).toBe(hq);
  }
});

test('no service: status off, sets unavailable', async () => {
  expect(await byName['ambient.status'].run({}, { deps: {} })).toEqual({ enabled: false, state: 'off', drivers: [], lastTurns: [] });
  for (const [n, a] of [['ambient.set_enabled', { enabled: true }], ['ambient.stop', {}], ['ambient.say', { text: 'x' }]]) {
    expect(await byName[n].run(a, { deps: {} })).toEqual({ ok: false, reason: 'ambient-unavailable' });
  }
});

test('fake service via ctx.deps', async () => {
  const s = fake();
  const ctx = { deps: { ambientService: s } };
  expect(await byName['ambient.status'].run({}, ctx)).toEqual(s.status());
  expect(await byName['ambient.stop'].run({}, ctx)).toEqual({ ok: true });
  expect(await byName['ambient.say'].run({ text: 'hello' }, ctx)).toEqual({ ok: true });
  expect(s.calls).toEqual([['stop'], ['say', 'hello']]);
});

test('falls back to the registered singleton', async () => {
  const s = fake();
  svcMod.setAmbientService(s);
  expect((await byName['ambient.status'].run({}, { deps: {} })).state).toBe('listening');
});

test('args are strict', () => {
  expect(byName['ambient.say'].args.safeParse({ text: '' }).success).toBe(false);
  expect(byName['ambient.say'].args.safeParse({ text: 'a'.repeat(401) }).success).toBe(false);
  expect(byName['ambient.set_enabled'].args.safeParse({ enabled: true, x: 1 }).success).toBe(false);
});

test('set_enabled false: ambient origin gets the farewell; other origins do not', async () => {
  const r = fakeRuntime();
  await byName['ambient.set_enabled'].run({ enabled: false }, { deps: { ambientRuntime: r }, origin: 'ambient:t1' });
  await byName['ambient.set_enabled'].run({ enabled: false }, { deps: { ambientRuntime: r }, origin: 'ipc' });
  await byName['ambient.set_enabled'].run({ enabled: false }, { deps: { ambientRuntime: r } });
  await byName['ambient.set_enabled'].run({ enabled: true }, { deps: { ambientRuntime: r }, origin: 'ambient:t2' });
  expect(r.calls.filter((c) => c[0] === 'apply')).toEqual([['apply', false, { farewell: 'Ambient is off.' }], ['apply', false], ['apply', false], ['apply', true]]);
});
