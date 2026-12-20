'use strict';
import { test, expect, vi, afterEach } from 'vitest';
const { createDriverRegistry } = require('../drivers.cjs');

const mk = (over = {}) => ({
  id: 'ops', title: 'Ops',
  actions: () => [], status: async () => ({ ready: true }),
  run: async () => ({ ok: true, say: 'ok' }), stop: async () => {},
  ...over,
});

afterEach(() => vi.useRealTimers());

test('empty registry: unknown id null, empty list', async () => {
  const r = createDriverRegistry();
  expect(Object.keys(r).sort()).toEqual(['getDriver', 'listDrivers', 'registerDriver', 'stopAll']);
  expect(r.getDriver('nope')).toBeNull();
  expect(await r.listDrivers()).toEqual([]);
});

test('validation errors name the field', () => {
  const r = createDriverRegistry();
  expect(() => r.registerDriver(mk({ id: 'Bad' }))).toThrow(/driver\.id/);
  expect(() => r.registerDriver(mk({ id: 'a'.repeat(33) }))).toThrow(TypeError);
  expect(() => r.registerDriver(mk({ title: 3 }))).toThrow(/driver\.title/);
  for (const f of ['actions', 'status', 'run', 'stop']) {
    expect(() => r.registerDriver(mk({ [f]: undefined }))).toThrow(new RegExp(`driver\\.${f}`));
    expect(() => r.registerDriver(mk({ [f]: undefined }))).toThrow(TypeError);
  }
});

test('duplicate id throws; getDriver returns registered', () => {
  const r = createDriverRegistry();
  const d = mk();
  r.registerDriver(d);
  expect(r.getDriver('ops')).toBe(d);
  expect(() => r.registerDriver(mk())).toThrow(/duplicate/);
});

test('listDrivers: ready, reason, throwing and hanging status', async () => {
  vi.useFakeTimers();
  const r = createDriverRegistry();
  r.registerDriver(mk());
  r.registerDriver(mk({ id: 'desk', title: 'Desk', status: async () => ({ ready: false, reason: 'no-display' }) }));
  r.registerDriver(mk({ id: 'boom', title: 'Boom', status: async () => { throw new Error('x'); } }));
  r.registerDriver(mk({ id: 'hang', title: 'Hang', status: () => new Promise(() => {}) }));
  const p = r.listDrivers();
  await vi.advanceTimersByTimeAsync(2000);
  expect(await p).toEqual([
    { id: 'ops', title: 'Ops', ready: true },
    { id: 'desk', title: 'Desk', ready: false, reason: 'no-display' },
    { id: 'boom', title: 'Boom', ready: false, reason: 'status-failed' },
    { id: 'hang', title: 'Hang', ready: false, reason: 'status-failed' },
  ]);
});

test('stopAll: parallel, capped, never rejects', async () => {
  vi.useFakeTimers();
  const r = createDriverRegistry();
  r.registerDriver(mk());
  r.registerDriver(mk({ id: 'boom', stop: async () => { throw new Error('x'); } }));
  r.registerDriver(mk({ id: 'hang', stop: () => new Promise(() => {}) }));
  const p = r.stopAll();
  await vi.advanceTimersByTimeAsync(1000);
  const res = await p;
  expect(res.stopped).toEqual(['ops']);
  expect(res.failed.sort()).toEqual(['boom', 'hang']);
});
