'use strict';
import { describe, test, expect, beforeEach, vi } from 'vitest';
const fresh = require('../freshVideoSession.cjs');

const macro = { id: 'm1', label: 'Lbl', prompt: 'P', agentName: 'sm', tag: 'feature' };
const base = { entryId: 'vid-1', macro, extraInstructions: 'x' };
beforeEach(() => fresh._resetForTests());

describe('openFreshVideoSession', () => {
  test('person payload: no startedBy', async () => {
    const launch = vi.fn(async () => ({ ok: true, epicId: 'e1' }));
    const r = await fresh.openFreshVideoSession('/p', base, { startExternalNewSession: launch });
    expect(r).toEqual({ epicId: 'e1' });
    const p = launch.mock.calls[0][0];
    expect(p.via).toBe('person');
    expect('startedBy' in p).toBe(false);
    expect(p).toMatchObject({ title: 'Lbl', macroId: 'm1', mintOnly: true, externalRef: 'rebuild:vid-1', cwd: '/p' });
    expect(fresh.isLaunching('/p', 'vid-1')).toBe(false);
  });
  test('script payload carries startedBy', async () => {
    const launch = vi.fn(async () => ({ ok: true, epicId: 'e1' }));
    await fresh.openFreshVideoSession('/p', { ...base, startedBy: { route: 'r' } }, { startExternalNewSession: launch });
    expect(launch.mock.calls[0][0]).toMatchObject({ via: 'script', startedBy: { route: 'r' } });
  });
  test('thrown launcher and no-window', async () => {
    expect(await fresh.openFreshVideoSession('/p', base, { startExternalNewSession: async () => { throw new Error('boom'); } })).toEqual({ error: 'boom' });
    expect(fresh.isLaunching('/p', 'vid-1')).toBe(false);
    expect(await fresh.openFreshVideoSession('/p', base, { startExternalNewSession: async () => ({ ok: false, reason: 'no-window' }) })).toEqual({ waiting: 'no-window' });
  });
  test('timeout then late result; double call', async () => {
    let late;
    const launch = vi.fn(async (_p, o) => { late = o.onLateResult; return { ok: false, reason: 'timeout' }; });
    const seen = vi.fn();
    expect(await fresh.openFreshVideoSession('/p', base, { startExternalNewSession: launch, onLateResult: seen })).toEqual({ waiting: 'timeout' });
    expect(fresh.isLaunching('/p', 'vid-1')).toBe(true);
    expect(await fresh.openFreshVideoSession('/p', base, { startExternalNewSession: launch })).toEqual({ waiting: 'launch-unanswered' });
    expect(launch).toHaveBeenCalledTimes(1);
    await late({ ok: true, epicId: 'e2' });
    expect(seen).toHaveBeenCalledWith({ ok: true, epicId: 'e2' });
    expect(fresh.isLaunching('/p', 'vid-1')).toBe(false);
    await fresh.openFreshVideoSession('/p', base, { startExternalNewSession: launch });
    expect(launch).toHaveBeenCalledTimes(2);
  });
  test('in-progress double call', async () => {
    let done;
    const launch = vi.fn(() => new Promise((r) => { done = r; }));
    const first = fresh.openFreshVideoSession('/p', base, { startExternalNewSession: launch });
    expect(await fresh.openFreshVideoSession('/p', base, { startExternalNewSession: launch })).toEqual({ waiting: 'launch-unanswered' });
    done({ ok: true, epicId: 'e' });
    expect(await first).toEqual({ epicId: 'e' });
  });
});

test('rebuildSessionsOf', () => {
  const idx = () => ({ sessions: {
    a: { status: 'active', source: { externalRef: 'rebuild:v' } },
    b: { status: 'proposed', createdAt: 't', source: { externalRef: 'rebuild:v' } },
    c: { status: 'active', source: { externalRef: 'rebuild:w' } },
  } });
  expect(fresh.rebuildSessionsOf('/p', 'v', idx)).toEqual({ activeEpicId: 'a', proposed: [{ epicId: 'b', createdAt: 't' }] });
});
