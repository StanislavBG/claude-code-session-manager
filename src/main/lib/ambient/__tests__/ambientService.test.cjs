'use strict';
import { test, expect, vi, afterEach } from 'vitest';
const { createAmbientService } = require('../ambientService.cjs');
const { parseTurn } = require('../turnParse.cjs');
const { isAmbientAllowed } = require('../ambientOps.cjs');

afterEach(() => vi.useRealTimers());

const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

function mk(over = {}) {
  let n = 0;
  const audits = [];
  const runs = [];
  const spoken = [];
  const driver = (id) => ({
    id, run: vi.fn(async (action, ctx) => { runs.push({ id, action, turnId: ctx.turnId }); return { ok: true, say: `${id} ok` }; }),
  });
  const drivers = { sm: driver('sm'), session: driver('session'), desktop: driver('desktop') };
  const deps = {
    ledger: { recordTurn: vi.fn(() => 't' + (++n)), audit: (e) => audits.push(e) },
    registry: {
      getDriver: (id) => drivers[id] || null,
      listDrivers: async () => [{ id: 'sm', title: 'x', ready: true }, { id: 'desktop', title: 'd', ready: false, reason: 'off' }],
      stopAll: vi.fn(async () => ({ stopped: [], failed: [] })),
    },
    judgeTurn: vi.fn(async () => ({ say: 'ok', action: { kind: 'none' } })),
    parseTurn,
    listSessions: () => [{ epicId: 'e1', title: 'Alpha', cwd: '/p/a' }, { epicId: 'e2', title: 'Beta', cwd: '/p/b' }],
    listOps: () => [{ name: 'app.settings_set', kind: 'set' }, { name: 'epic.get', kind: 'get' }, { name: 'epic.purge', kind: 'set' }],
    isAmbientAllowed,
    readSettings: () => ({ model: 'sonnet' }),
    emit: vi.fn(),
    speak: vi.fn((t) => spoken.push(t)),
    stopSpeaking: vi.fn(),
    now: () => 1000,
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (t) => clearTimeout(t),
    ...over,
  };
  const svc = createAmbientService(deps);
  return { svc, deps, audits, runs, spoken, drivers };
}

test('ac-1/2: api shape, status, say, throwing speak', async () => {
  const { svc, spoken, deps } = mk({ speak: vi.fn(() => { throw new Error('x'); }) });
  expect(Object.keys(svc)).toEqual(expect.arrayContaining(['setEnabled', 'handleTurn', 'answer', 'addExternalConfirm', 'say', 'reportFocus', 'stop', 'status']));
  expect(svc.status()).toEqual({ enabled: false, state: 'off', drivers: [], lastTurns: [] });
  svc.setEnabled(true);
  await flush();
  const st = svc.status();
  expect(st.state).toBe('listening');
  expect(st.drivers).toEqual([{ id: 'sm', ready: true }, { id: 'desktop', ready: false, reason: 'off' }]);
  svc.say('hello');
  expect(deps.ledger.recordTurn).not.toHaveBeenCalled();
  expect(svc.status().lastTurns.at(-1)).toMatchObject({ source: 'agent', say: 'hello' });
  expect(spoken).toEqual([]);
  const r = svc.handleTurn({ source: 'voice', text: 'what is up' });
  expect(r.ok).toBe(true);
  await svc.idle();
  expect(svc.status().state).toBe('listening');
});

test('lastTurns capped at 10', async () => {
  const { svc } = mk();
  svc.setEnabled(true, { silent: true });
  for (let i = 0; i < 15; i++) svc.say('s' + i);
  expect(svc.status().lastTurns).toHaveLength(10);
});

test('ac-3: enable speaks, silent skips, off refuses turns', () => {
  const a = mk();
  a.svc.setEnabled(true);
  expect(a.spoken).toEqual(['Ambient is on.']);
  const b = mk();
  b.svc.setEnabled(true, { silent: true });
  expect(b.spoken).toEqual([]);
  b.svc.setEnabled(false);
  expect(b.svc.status().state).toBe('off');
  expect(b.deps.stopSpeaking).toHaveBeenCalled();
  expect(b.svc.handleTurn({ source: 'voice', text: 'hi' })).toEqual({ ok: false, reason: 'ambient-off' });
  expect(b.deps.ledger.recordTurn).not.toHaveBeenCalled();
});

test('ac-4: confirm with nothing pending, empty records only', async () => {
  const { svc, spoken, deps } = mk();
  svc.setEnabled(true, { silent: true });
  svc.handleTurn({ source: 'voice', text: 'yes' });
  expect(spoken).toEqual(['Nothing to confirm.']);
  svc.handleTurn({ source: 'voice', text: 'prompt' });
  await svc.idle();
  expect(deps.ledger.recordTurn).toHaveBeenCalledTimes(2);
  expect(deps.judgeTurn).not.toHaveBeenCalled();
});

test('ac-4: dictate to named target / focused / unknown', async () => {
  const { svc, runs, spoken } = mk();
  svc.setEnabled(true, { silent: true });
  svc.handleTurn({ source: 'voice', text: 'prompt to beta: run tests' });
  await svc.idle();
  expect(runs[0]).toMatchObject({ id: 'session', action: { name: 'dictate', args: { epicId: 'e2', text: 'run tests' } }, turnId: 't1' });
  svc.handleTurn({ source: 'voice', text: 'prompt hello' });
  await svc.idle();
  expect(spoken.at(-1)).toBe('Which session?');
  svc.reportFocus('e1');
  svc.handleTurn({ source: 'voice', text: 'prompt hello' });
  await svc.idle();
  expect(runs[1].action.args).toEqual({ epicId: 'e1', text: 'hello' });
});

test('ac-4: agent turn passes model, filtered ops and signal; judge error spoken', async () => {
  const judgeTurn = vi.fn(async () => ({ say: "I'm busy", action: { kind: 'none' }, error: 'no-slot' }));
  const { svc, spoken, audits } = mk({ judgeTurn });
  svc.setEnabled(true, { silent: true });
  svc.handleTurn({ source: 'voice', text: 'do a thing' });
  await svc.idle();
  const [input, opts] = judgeTurn.mock.calls[0];
  expect(opts.model).toBe('sonnet');
  expect(opts.signal).toBeInstanceOf(AbortSignal);
  expect(input.ops.map((o) => o.name)).toEqual(['app.settings_set', 'epic.get']);
  expect(spoken).toEqual(["I'm busy"]);
  expect(svc.status().state).toBe('listening');
  expect(audits.some((a) => a.kind === 'action' && a.turnId === 't1' && a.ok === false)).toBe(true);
});

test('ac-4: judge result after stop() is discarded', async () => {
  let release;
  const judgeTurn = vi.fn(() => new Promise((r) => { release = r; }));
  const { svc, runs, spoken } = mk({ judgeTurn });
  svc.setEnabled(true, { silent: true });
  svc.handleTurn({ source: 'voice', text: 'focus alpha' });
  await flush();
  svc.stop();
  release({ say: 'Focusing', action: { kind: 'focus', epicId: 'e1' } });
  await svc.idle();
  expect(runs).toEqual([]);
  expect(spoken).toEqual([]);
});

test('ac-5: unknown epic / unknown project refused', async () => {
  const judgeTurn = vi.fn()
    .mockResolvedValueOnce({ say: 'x', action: { kind: 'focus', epicId: 'nope' } })
    .mockResolvedValueOnce({ say: 'x', action: { kind: 'new_session', cwd: '/elsewhere' } });
  const { svc, runs, spoken } = mk({ judgeTurn });
  svc.setEnabled(true, { silent: true });
  svc.handleTurn({ source: 'voice', text: 'one' });
  await svc.idle();
  svc.handleTurn({ source: 'voice', text: 'two' });
  await svc.idle();
  expect(runs).toEqual([]);
  expect(spoken).toEqual(["I don't know that session.", "I don't know that project."]);
});

test('ac-5/6: a yes turn runs the confirmed op without waiting for the 30 s timeout', async () => {
  vi.useFakeTimers();
  const judgeTurn = vi.fn(async () => ({ say: 'Set theme to dark?', action: { kind: 'op', op: 'app.settings_set', args: { theme: 'dark' } } }));
  const { svc, runs, spoken } = mk({ judgeTurn });
  svc.setEnabled(true, { silent: true });
  svc.handleTurn({ source: 'voice', text: 'make it dark' });
  await flush();
  expect(spoken).toEqual(['Set theme to dark?']);
  expect(runs).toEqual([]);
  const y = svc.handleTurn({ source: 'voice', text: 'yes' });
  await flush();
  expect(runs).toHaveLength(1);
  expect(runs[0]).toMatchObject({ id: 'sm', turnId: 't1', action: { name: 'op', args: { op: 'app.settings_set' } } });
  expect(y.turnId).toBe('t2');
  expect(spoken.at(-1)).toBe('sm ok');
});

test('ac-5: confirm timeout and deny cancel', async () => {
  vi.useFakeTimers();
  const judgeTurn = vi.fn(async () => ({ say: 'Drive the desktop?', action: { kind: 'desktop', text: 'open', mode: 'drive' } }));
  const { svc, runs, spoken } = mk({ judgeTurn });
  svc.setEnabled(true, { silent: true });
  svc.handleTurn({ source: 'voice', text: 'open stuff' });
  await flush();
  await vi.advanceTimersByTimeAsync(30001);
  expect(spoken.at(-1)).toBe('Cancelled.');
  svc.handleTurn({ source: 'voice', text: 'open stuff' });
  await flush();
  svc.handleTurn({ source: 'voice', text: 'no' });
  await flush();
  expect(spoken.at(-1)).toBe('Cancelled.');
  expect(runs).toEqual([]);
});

test('ac-5: dictation into a non-focused session confirms; get op runs directly', async () => {
  vi.useFakeTimers();
  const judgeTurn = vi.fn()
    .mockResolvedValueOnce({ say: 'Reading', action: { kind: 'op', op: 'epic.get', args: {} } })
    .mockResolvedValueOnce({ say: 'Send to Beta?', action: { kind: 'dictate', epicId: 'e2', text: 'hi' } });
  const { svc, runs, spoken } = mk({ judgeTurn });
  svc.setEnabled(true, { silent: true });
  svc.reportFocus('e1');
  svc.handleTurn({ source: 'voice', text: 'read it' });
  await flush();
  expect(runs).toHaveLength(1);
  svc.handleTurn({ source: 'voice', text: 'tell beta hi' });
  await flush();
  expect(runs).toHaveLength(1);
  expect(spoken.at(-1)).toMatch(/Beta/);
  svc.handleTurn({ source: 'voice', text: 'confirm' });
  await flush();
  expect(runs[1]).toMatchObject({ turnId: 't2', action: { name: 'dictate' } });
});

test('ac-5: driver throws or fails -> spoken, back to listening', async () => {
  const judgeTurn = vi.fn(async () => ({ say: 'x', action: { kind: 'focus', epicId: 'e1' } }));
  const { svc, drivers, spoken } = mk({ judgeTurn });
  drivers.session.run.mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce({ ok: false, say: 'Nope.' });
  svc.setEnabled(true, { silent: true });
  svc.handleTurn({ source: 'voice', text: 'a' });
  await svc.idle();
  svc.handleTurn({ source: 'voice', text: 'b' });
  await svc.idle();
  expect(spoken).toEqual(['That did not work.', 'Nope.']);
  expect(svc.status().state).toBe('listening');
});

test('ac-6: queue max 3, 4th drops the oldest', async () => {
  let release;
  const judgeTurn = vi.fn(() => new Promise((r) => { release = r; }));
  const { svc, spoken } = mk({ judgeTurn });
  svc.setEnabled(true, { silent: true });
  svc.handleTurn({ source: 'voice', text: 'first' });
  await flush();
  for (const t of ['a', 'b', 'c']) svc.handleTurn({ source: 'voice', text: t });
  expect(spoken).toEqual([]);
  svc.handleTurn({ source: 'voice', text: 'd' });
  expect(spoken).toEqual(['Dropped one request.']);
  release({ say: 'one', action: { kind: 'none' } });
  await flush();
  expect(judgeTurn.mock.calls[1][0].text).toBe('b');
});

test('ac-6: new agent turn denies a pending confirmation', async () => {
  vi.useFakeTimers();
  const judgeTurn = vi.fn()
    .mockResolvedValueOnce({ say: 'Start one?', action: { kind: 'new_session', cwd: '/p/a', prompt: 'go' } })
    .mockResolvedValueOnce({ say: 'Hi', action: { kind: 'none' } });
  const { svc, runs, spoken } = mk({ judgeTurn });
  svc.setEnabled(true, { silent: true });
  svc.handleTurn({ source: 'voice', text: 'start a session' });
  await flush();
  svc.handleTurn({ source: 'voice', text: 'hello' });
  await flush();
  expect(runs).toEqual([]);
  expect(spoken).toEqual(['Start one?', 'Cancelled.', 'Hi']);
});

test('ac-6: stop turn bypasses queue, aborts, stops drivers and speech, listening within 1.5 s', async () => {
  vi.useFakeTimers();
  const judgeTurn = vi.fn((input, opts) => new Promise((r) => opts.signal.addEventListener('abort', () => r({ say: '', action: { kind: 'none' }, error: 'aborted' }))));
  const { svc, deps } = mk({ judgeTurn, registry: { getDriver: () => null, listDrivers: async () => [], stopAll: vi.fn(() => new Promise(() => {})) } });
  svc.setEnabled(true, { silent: true });
  svc.handleTurn({ source: 'voice', text: 'think hard' });
  await flush();
  expect(svc.status().state).toBe('thinking');
  svc.handleTurn({ source: 'voice', text: 'stop' });
  expect(deps.registry.stopAll).toHaveBeenCalled();
  expect(deps.stopSpeaking).toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1500);
  expect(svc.status().state).toBe('listening');
});

test('addExternalConfirm: answer and timeout call onAnswer', async () => {
  vi.useFakeTimers();
  const { svc, spoken } = mk();
  svc.setEnabled(true, { silent: true });
  const onAnswer = vi.fn();
  svc.addExternalConfirm({ confirmId: 'x1', summary: 'Approve PRD?', countdownS: 10, onAnswer });
  expect(spoken).toEqual(['Approve PRD?']);
  expect(svc.answer({ confirmId: 'x1', approved: true })).toEqual({ ok: true });
  await flush();
  expect(onAnswer).toHaveBeenCalledWith(true);
  const on2 = vi.fn();
  svc.addExternalConfirm({ confirmId: 'x2', summary: 's', countdownS: 5, onAnswer: on2 });
  await vi.advanceTimersByTimeAsync(5001);
  expect(on2).toHaveBeenCalledWith(false);
});

test('cancelExternalConfirm: clears pending without calling onAnswer', async () => {
  const { svc } = mk();
  svc.setEnabled(true, { silent: true });
  const onAnswer = vi.fn();
  svc.addExternalConfirm({ confirmId: 'd1', summary: 's', countdownS: 10, onAnswer });
  expect(svc.cancelExternalConfirm('nope')).toEqual({ ok: false, reason: 'no-pending' });
  expect(svc.cancelExternalConfirm('d1')).toEqual({ ok: true });
  await flush();
  expect(onAnswer).not.toHaveBeenCalled();
  expect(svc.answer({ confirmId: 'd1', approved: true })).toEqual({ ok: false, reason: 'no-pending' });
});

const pushes = (deps) => deps.emit.mock.calls.filter((c) => c[0] === 'ambient:status').map((c) => c[1]);

test('pending in status and pushes; countdown measured from request time', async () => {
  let t = 0;
  const { svc, deps } = mk({ now: () => t });
  svc.setEnabled(true, { silent: true });
  expect(svc.status().pending).toBeUndefined();
  svc.addExternalConfirm({ confirmId: 'x1', summary: 'Approve?', countdownS: 20, onAnswer: () => {} });
  expect(pushes(deps).at(-1).pending).toEqual({ confirmId: 'x1', summary: 'Approve?', countdownS: 20 });
  t = 5000;
  expect(svc.status().pending).toEqual({ confirmId: 'x1', summary: 'Approve?', countdownS: 15 });
  svc.answer({ confirmId: 'x1', approved: false });
  expect(svc.status().pending).toBeUndefined();
  expect(pushes(deps).at(-1).pending).toBeUndefined();
  // spoken gate
  const judgeTurn = vi.fn(async () => ({ say: 'Start one?', action: { kind: 'new_session', cwd: '/p/a' } }));
  const m = mk({ judgeTurn });
  m.svc.setEnabled(true, { silent: true });
  m.svc.handleTurn({ source: 'voice', text: 'start' });
  await flush();
  expect(m.svc.status().pending).toMatchObject({ summary: 'Start one?', countdownS: 30 });
  expect(pushes(m.deps).some((p) => p.pending && p.pending.summary === 'Start one?')).toBe(true);
  m.svc.stop();
});

test('entry only on line pushes; status() never carries entry', async () => {
  const { svc, deps } = mk();
  svc.setEnabled(true, { silent: true });
  deps.emit.mockClear();
  svc.handleTurn({ source: 'voice', text: 'what is up' });
  await svc.idle();
  const ps = pushes(deps);
  const withEntry = ps.filter((p) => p.entry);
  expect(withEntry.map((p) => p.entry)).toEqual([{ at: 1000, who: 'you', text: 'what is up' }, { at: 1000, who: 'agent', text: 'ok' }]);
  expect(ps.length).toBeGreaterThan(2);
  expect(svc.status().entry).toBeUndefined();
});

test('FIFO across external and spoken gates', async () => {
  vi.useFakeTimers();
  const judgeTurn = vi.fn(async () => ({ say: 'Start one?', action: { kind: 'new_session', cwd: '/p/a' } }));
  const { svc, runs, spoken } = mk({ judgeTurn });
  svc.setEnabled(true, { silent: true });
  const on1 = vi.fn();
  svc.addExternalConfirm({ confirmId: 'x1', summary: 'Ext?', countdownS: 60, onAnswer: on1 });
  svc.handleTurn({ source: 'voice', text: 'start' });
  await flush();
  expect(on1).not.toHaveBeenCalled();
  expect(svc.status().pending.confirmId).toBe('x1');
  expect(spoken).toEqual(['Ext?']);
  svc.handleTurn({ source: 'voice', text: 'yes' });
  await flush();
  expect(on1).toHaveBeenCalledWith(true);
  expect(svc.status().pending.summary).toBe('Start one?');
  expect(spoken.at(-1)).toBe('Start one?');
  svc.handleTurn({ source: 'voice', text: 'yes' });
  await flush();
  expect(runs.map((r) => r.action.name)).toEqual(['new_session']);
});

test('cancelExternalConfirm removes a queued confirmation', async () => {
  const { svc } = mk();
  svc.setEnabled(true, { silent: true });
  const on1 = vi.fn(); const on2 = vi.fn();
  svc.addExternalConfirm({ confirmId: 'a', summary: 'A', countdownS: 60, onAnswer: on1 });
  svc.addExternalConfirm({ confirmId: 'b', summary: 'B', countdownS: 60, onAnswer: on2 });
  expect(svc.cancelExternalConfirm('b')).toEqual({ ok: true });
  expect(svc.status().pending.confirmId).toBe('a');
  svc.answer({ approved: true });
  await flush();
  expect(on1).toHaveBeenCalledWith(true);
  expect(on2).not.toHaveBeenCalled();
  expect(svc.status().pending).toBeUndefined();
});

test('agent turn keeps external confirmations, drops spoken ones', async () => {
  vi.useFakeTimers();
  const judgeTurn = vi.fn()
    .mockResolvedValueOnce({ say: 'Start one?', action: { kind: 'new_session', cwd: '/p/a' } })
    .mockResolvedValueOnce({ say: 'Hi', action: { kind: 'none' } });
  const { svc, runs } = mk({ judgeTurn });
  svc.setEnabled(true, { silent: true });
  svc.handleTurn({ source: 'voice', text: 'start' });
  await flush();
  const on1 = vi.fn();
  svc.addExternalConfirm({ confirmId: 'x1', summary: 'Ext?', countdownS: 60, onAnswer: on1 });
  svc.handleTurn({ source: 'voice', text: 'hello' });
  await flush();
  expect(on1).not.toHaveBeenCalled();
  expect(svc.status().pending.confirmId).toBe('x1');
  expect(runs).toEqual([]);
});

test('stop and disable drain the queue', async () => {
  for (const how of ['stop', 'off']) {
    const { svc } = mk();
    svc.setEnabled(true, { silent: true });
    const on1 = vi.fn(); const on2 = vi.fn();
    svc.addExternalConfirm({ confirmId: 'a', summary: 'A', countdownS: 60, onAnswer: on1 });
    svc.addExternalConfirm({ confirmId: 'b', summary: 'B', countdownS: 60, onAnswer: on2 });
    if (how === 'stop') svc.stop(); else svc.setEnabled(false);
    await flush();
    expect(on1).toHaveBeenCalledWith(false);
    expect(on2).toHaveBeenCalledWith(false);
    expect(svc.status().pending).toBeUndefined();
  }
});

test('op args plan check: unknown epicId refused', async () => {
  const judgeTurn = vi.fn(async () => ({ say: 'Getting it', action: { kind: 'op', op: 'epic.get', args: { epicId: 'nope' } } }));
  const { svc, runs, spoken } = mk({ judgeTurn });
  svc.setEnabled(true, { silent: true });
  svc.handleTurn({ source: 'voice', text: 'get nope' });
  await svc.idle();
  expect(runs).toEqual([]);
  expect(spoken).toEqual(["I don't know that session."]);
});
