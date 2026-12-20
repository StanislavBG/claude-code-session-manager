'use strict';
import { test, expect, afterEach } from 'vitest';
const { listOps } = require('../agentOps.cjs');
const ops = require('../ops/ambient.cjs');
const svcMod = require('../../ambient/ambientService.cjs');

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
afterEach(() => svcMod.setAmbientService(null));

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
  expect((await byName['ambient.set_enabled'].run({ enabled: true }, ctx)).ok).toBe(true);
  expect(await byName['ambient.stop'].run({}, ctx)).toEqual({ ok: true });
  expect(await byName['ambient.say'].run({ text: 'hello' }, ctx)).toEqual({ ok: true });
  expect(s.calls).toEqual([['setEnabled', true], ['stop'], ['say', 'hello']]);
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
