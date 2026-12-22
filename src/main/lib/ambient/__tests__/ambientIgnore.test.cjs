'use strict';
import { test, expect, vi } from 'vitest';
const { IntentSchema, buildPrompt } = require('../intent.cjs');
const { createAmbientService } = require('../ambientService.cjs');
const { parseTurn } = require('../turnParse.cjs');
const { isAmbientAllowed } = require('../ambientOps.cjs');

function mk(judge) {
  let n = 0; const audits = []; const runs = [];
  const driver = (id) => ({ id, title: id, actions: () => [], run: vi.fn(async (action) => { runs.push({ id, action }); return { ok: true, say: `${id} ok` }; }) });
  const drivers = { sm: driver('sm'), session: driver('session'), desktop: driver('desktop') };
  const deps = {
    ledger: { recordTurn: vi.fn(() => 't' + (++n)), audit: (e) => audits.push(e) },
    registry: { getDriver: (id) => drivers[id] || null, listDrivers: async () => [{ id: 'session', title: 's', ready: true }, { id: 'desktop', title: 'd', ready: false, reason: 'off' }], stopAll: vi.fn(async () => ({})) },
    judgeTurn: vi.fn(judge), parseTurn,
    listSessions: () => [{ epicId: 'e1', title: 'Alpha', cwd: '/p/a' }],
    knownProjectCwds: () => ['/p/a'],
    listOps: () => [{ name: 'epic.get', kind: 'get' }], isAmbientAllowed,
    readSettings: () => ({}), emit: vi.fn(), speak: vi.fn(), stopSpeaking: vi.fn(), now: () => 1000,
    setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t),
  };
  const svc = createAmbientService(deps);
  svc.setEnabled(true, { silent: true });
  return { svc, deps, audits, runs };
}
const agentEntries = (deps) => deps.emit.mock.calls.flat().filter((x) => x && x.who === 'agent' && (x.kind === 'agent' || x.kind === 'error'));
const ignore = async () => ({ say: '', action: { kind: 'ignore' } });

test('ac-1: schema accepts ignore with empty say, strict, empty say still rejected elsewhere', () => {
  expect(IntentSchema.safeParse({ say: '', action: { kind: 'ignore' } }).success).toBe(true);
  expect(IntentSchema.safeParse({ say: '', action: { kind: 'ignore', x: 1 } }).success).toBe(false);
  expect(IntentSchema.safeParse({ say: '', action: { kind: 'none' } }).success).toBe(false);
});

test('ac-1/ac-4: voice ignore is silent, stays listening, excluded from next HISTORY', async () => {
  const { svc, deps, audits } = mk(ignore);
  await new Promise((r) => setTimeout(r, 0));
  deps.emit.mockClear();
  svc.handleTurn({ source: 'voice', text: 'and then she said the dog' });
  await svc.idle();
  expect(deps.speak).not.toHaveBeenCalled();
  expect(agentEntries(deps)).toEqual([]);
  expect(audits).toContainEqual(expect.objectContaining({ kind: 'action', action: 'ignore', ok: true, say: '' }));
  expect(svc.status().state).toBe('listening');
  deps.judgeTurn.mockImplementation(async () => ({ say: 'hi', action: { kind: 'none' } }));
  svc.handleTurn({ source: 'voice', text: 'hello' });
  await svc.idle();
  const hist = deps.judgeTurn.mock.calls[1][0].history;
  expect(hist.some((h) => h.text === 'and then she said the dog')).toBe(false);
});

test('ac-4: typed ignore answers "I didn\'t catch that."', async () => {
  const { svc, deps } = mk(ignore);
  svc.handleTurn({ source: 'typed', text: 'zzz' });
  await svc.idle();
  expect(deps.speak).toHaveBeenCalledWith("I didn't catch that.");
});

test('ac-5: confirm/deny and stop never reach the judge', async () => {
  const { svc, deps, audits } = mk(async () => ({ say: 'Run it?', action: { kind: 'new_session', cwd: '/p/a', prompt: 'x' } }));
  svc.handleTurn({ source: 'voice', text: 'start a session in a' });
  await new Promise((r) => setTimeout(r, 0)); await Promise.resolve();
  for (let i = 0; i < 20 && !svc.status().state; i++) await Promise.resolve();
  deps.judgeTurn.mockImplementation(ignore);
  const before = deps.judgeTurn.mock.calls.length;
  svc.handleTurn({ source: 'voice', text: 'confirm' });
  await svc.idle();
  svc.handleTurn({ source: 'voice', text: 'deny' });
  svc.handleTurn({ source: 'voice', text: 'stop' });
  await svc.idle();
  expect(deps.judgeTurn.mock.calls.length).toBe(before);
  expect(audits.some((a) => a.action === 'ignore')).toBe(false);
});

test('ac-3: routing unchanged with ignore present', async () => {
  const cases = [
    [{ say: 'Start a session?', action: { kind: 'new_session', cwd: '/p/a', prompt: 'weather', fallbackFor: 'desktop' } }, 'new_session'],
    [{ say: 'ok', action: { kind: 'op', op: 'epic.get', args: {} } }, 'op:epic.get'],
    [{ say: 'ok', action: { kind: 'dictate', epicId: 'e1', text: 'hi' } }, 'dictate'],
    [{ say: 'ok', action: { kind: 'desktop', text: 'what is on screen', mode: 'guide' } }, 'desktop'],
  ];
  for (const [res, label] of cases) {
    expect(IntentSchema.safeParse(res).success).toBe(true);
    const { svc, audits, deps } = mk(async () => res);
    const asked = () => deps.speak.mock.calls.some((c) => /say confirm or deny/.test(c[0]));
    svc.handleTurn({ source: 'typed', text: 'please handle this request' });
    for (let i = 0; i < 40 && audits.length === 0 && !asked(); i++) await new Promise((r) => setTimeout(r, 5));
    if (asked()) svc.handleTurn({ source: 'typed', text: 'confirm' });
    await svc.idle();
    expect(audits.map((a) => a.action)).not.toContain('ignore');
    expect(audits.some((a) => a.kind === 'action' && String(a.action).startsWith(label.split(':')[0]))).toBe(true);
  }
});

test('ac-2: prompt carries the silence rule without swallowing short addressed requests', () => {
  const p = buildPrompt({ text: 'weather in Paris', projects: [{ cwd: '/p/a', name: 'a' }], drivers: [{ id: 'session', ready: true }, { id: 'desktop', ready: false, reason: 'off' }] });
  expect(p).toContain('{"kind":"ignore"}');
  const rule = p.split('\n').find((l) => l.startsWith('SILENCE:'));
  expect(rule).toMatch(/fragments/); expect(rule).toMatch(/chatter/); expect(rule).toMatch(/not addressed to you/);
  expect(rule).toMatch(/Do NOT use ignore for a short request addressed to you/);
  expect(p).toMatch(/^WEB FALLBACK:/m);
});
