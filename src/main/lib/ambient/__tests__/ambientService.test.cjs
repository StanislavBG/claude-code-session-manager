'use strict';
import { test, expect, vi, afterEach, describe } from 'vitest';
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
    id, title: id.toUpperCase(), actions: () => [{ name: `${id}.act`, summary: `${id} action` }], run: vi.fn(async (action, ctx) => { runs.push({ id, action, turnId: ctx.turnId }); return { ok: true, say: `${id} ok` }; }),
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
    knownProjectCwds: () => ['/p/a', '/p/b', '/p/empty'],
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
  expect(svc.status()).toEqual({ enabled: false, state: 'off', drivers: [], lastTurns: [], needs: [] });
  svc.setEnabled(true);
  await flush();
  svc.speakState(false);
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
  svc.speakState(false);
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
  svc.speakState(false);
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
  expect(spoken).toEqual(["I don't know that session.", "I don't know a project called elsewhere."]);
});

test('ac-5/6: a yes turn runs the confirmed op without waiting for the 30 s timeout', async () => {
  vi.useFakeTimers();
  const judgeTurn = vi.fn(async () => ({ say: 'Set theme to dark?', action: { kind: 'op', op: 'app.settings_set', args: { theme: 'dark' } } }));
  const { svc, runs, spoken } = mk({ judgeTurn });
  svc.setEnabled(true, { silent: true });
  svc.handleTurn({ source: 'voice', text: 'make it dark' });
  await flush();
  expect(spoken).toEqual(['Set theme to dark — say confirm or deny.']);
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
  expect(spoken.at(-1)).toBe('No answer, so I cancelled. Say it again when ready.');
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
  expect(runs[0].action.args).toMatchObject({ op: 'epic.get', kind: 'get' });
  svc.handleTurn({ source: 'voice', text: 'tell beta hi' });
  await flush();
  expect(runs).toHaveLength(1);
  expect(spoken.at(-1)).toMatch(/Beta/);
  svc.handleTurn({ source: 'voice', text: 'confirm' });
  await flush();
  expect(runs[1]).toMatchObject({ turnId: 't2', action: { name: 'dictate' } });
});

for (const [answer, sent] of [['yes', 1], ['no', 0]]) {
  test(`unsure dictation to the focused session asks first: '${answer}' sends ${sent}`, async () => {
    vi.useFakeTimers();
    const judgeTurn = vi.fn(async () => ({ say: 'Sending.', action: { kind: 'dictate', epicId: 'e1', text: 'hi', unsure: true } }));
    const { svc, runs, spoken } = mk({ judgeTurn });
    svc.setEnabled(true, { silent: true });
    svc.reportFocus('e1');
    svc.handleTurn({ source: 'voice', text: 'maybe hi' });
    await flush();
    expect(runs).toEqual([]);
    expect(spoken.at(-1)).toMatch(/^Send to Alpha: "hi".*say confirm or deny\.$/);
    svc.handleTurn({ source: 'voice', text: answer });
    await flush();
    expect(runs).toHaveLength(sent);
    if (sent) expect(runs[0].action).toEqual({ name: 'dictate', args: { epicId: 'e1', text: 'hi' } });
  });
}

test('sure dictation to the focused session sends without a question', async () => {
  const judgeTurn = vi.fn(async () => ({ say: 'Sending.', action: { kind: 'dictate', epicId: 'e1', text: 'hi' } }));
  const { svc, runs } = mk({ judgeTurn });
  svc.setEnabled(true, { silent: true });
  svc.reportFocus('e1');
  svc.handleTurn({ source: 'voice', text: 'tell it hi' });
  await svc.idle();
  expect(runs).toHaveLength(1);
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
  svc.speakState(false);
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
  expect(spoken).toEqual(['Start one — say confirm or deny.', 'Cancelled.', 'Hi']);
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
  expect(m.svc.status().pending).toMatchObject({ summary: 'Start one — say confirm or deny.', countdownS: 30 });
  expect(pushes(m.deps).some((p) => p.pending && p.pending.summary === 'Start one — say confirm or deny.')).toBe(true);
  m.svc.stop();
});

test('entry only on line pushes; status() never carries entry', async () => {
  const { svc, deps } = mk();
  svc.setEnabled(true, { silent: true });
  deps.emit.mockClear();
  svc.handleTurn({ source: 'voice', text: 'what is up' });
  await svc.idle();
  const ps = statusPushes(deps);
  const withEntry = ps.filter((p) => p.entry);
  expect(withEntry.map((p) => p.entry)).toEqual([{ at: 1000, who: 'you', kind: 'you', text: 'what is up', source: 'voice' }, { at: 1000, who: 'agent', kind: 'agent', text: 'ok' }]);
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
  expect(svc.status().pending.summary).toBe('Start one — say confirm or deny.');
  expect(spoken.at(-1)).toBe('Start one — say confirm or deny.');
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

describe('op args plan check: every entry of args.epics', () => {
  const approve = async (args) => {
    const judgeTurn = vi.fn(async () => ({ say: 'Approve them?', action: { kind: 'op', op: 'epic.approve', args } }));
    const h = mk({ judgeTurn, listOps: () => [{ name: 'epic.approve', kind: 'set' }] });
    h.svc.setEnabled(true, { silent: true });
    h.svc.handleTurn({ source: 'voice', text: 'approve them' });
    await flush();
    return h;
  };

  test.each([
    ['unknown epicId after a known one', { epics: [{ epicId: 'e1' }, { epicId: 'nope' }] }],
    ['unknown cwd on a known epicId', { epics: [{ epicId: 'e1', cwd: '/p/a' }, { epicId: 'e2', cwd: '/p/nope' }] }],
    ['unknown epicId beside a non-object entry', { epics: [null, { epicId: 'nope' }] }],
  ])('%s: refused with no confirmation', async (_name, args) => {
    const { svc, deps, runs, spoken } = await approve(args);
    expect(spoken).toEqual(["I don't know that session."]);
    expect(deps.emit.mock.calls.some((c) => JSON.stringify(c).includes('"unknown-session"'))).toBe(true);
    expect(svc.status().pending).toBeUndefined();
    expect(runs).toEqual([]);
  });

  test('all known: asks, and a yes runs the op with args unchanged', async () => {
    vi.useFakeTimers();
    const args = { epics: [{ epicId: 'e1', cwd: '/p/a' }, { epicId: 'e2' }] };
    const { svc, runs, spoken } = await approve(args);
    expect(spoken).toEqual(['Approve them — say confirm or deny.']);
    expect(runs).toEqual([]);
    svc.handleTurn({ source: 'voice', text: 'yes' });
    await flush();
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ id: 'sm', action: { name: 'op' } });
    expect(runs[0].action.args).toEqual({ op: 'epic.approve', args: { epics: [{ epicId: 'e1', cwd: '/p/a' }, { epicId: 'e2' }] }, kind: 'set' });
  });

  test.each([['a string', 'e1'], ['an object', { epicId: 'e1' }], ['null', null], ['non-object entries', [null, 'e1', 7]]])(
    'malformed epics (%s) does not throw: it reaches the op, whose schema refuses it', async (_name, epics) => {
      vi.useFakeTimers();
      const { svc, runs, spoken } = await approve({ epics });
      expect(spoken).toEqual(['Approve them — say confirm or deny.']);
      svc.handleTurn({ source: 'voice', text: 'yes' });
      await flush();
      expect(runs.map((r) => r.action.args.args)).toEqual([{ epics }]);
    });
});

// ── design fields (PRD 6155) ──
const entries = (deps) => pushes(deps).filter((p) => p.entry).map((p) => p.entry);

test('activity while acting: judge say, driver label, progress step/steps; omitted otherwise', async () => {
  let release; let ctxRef;
  const judgeTurn = vi.fn(async () => ({ say: 'Opening the Alpha session for you right now, then reading its very long log', action: { kind: 'focus', epicId: 'e1' } }));
  const { svc, drivers, deps } = mk({ judgeTurn });
  drivers.session.run.mockImplementationOnce((a, ctx) => { ctxRef = ctx; return new Promise((r) => { release = r; }); });
  svc.setEnabled(true, { silent: true });
  expect(svc.status().activity).toBeUndefined();
  svc.handleTurn({ source: 'typed', text: 'open alpha' });
  await flush();
  svc.speakState(false);
  const st = svc.status();
  expect(st.state).toBe('acting');
  expect(st.activity).toEqual({ summary: 'Opening the Alpha session for you right now, then reading its very long log'.slice(0, 60), driver: 'Session Manager' });
  expect(st.activity.summary).toHaveLength(60);
  ctxRef.progress({ step: 2, steps: 5 });
  expect(svc.status().activity).toMatchObject({ step: 2, steps: 5 });
  expect(pushes(deps).at(-1).activity).toMatchObject({ step: 2, steps: 5 });
  release({ ok: true, say: 'Done.' });
  await svc.idle();
  svc.speakState(false);
  expect(svc.status().state).toBe('listening');
  expect(svc.status().activity).toBeUndefined();
});

test('activity fallback map + desktop app driver label', async () => {
  const seen = [];
  const judgeTurn = vi.fn(async () => ({ say: '', action: { kind: 'desktop', text: 'x', mode: 'guide', app: 'Figma' } }));
  const { svc, drivers } = mk({ judgeTurn });
  drivers.desktop.run.mockImplementationOnce(async () => { seen.push(svc.status().activity); return { ok: true }; });
  drivers.session.run.mockImplementationOnce(async () => { seen.push(svc.status().activity); return { ok: true }; });
  svc.setEnabled(true, { silent: true });
  svc.handleTurn({ source: 'voice', text: 'guide me' });
  await svc.idle();
  svc.speakState(false);
  svc.reportFocus('e1');
  svc.handleTurn({ source: 'voice', text: 'prompt hello' });
  await svc.idle();
  expect(seen).toEqual([{ summary: 'Controlling the desktop', driver: 'Desktop · Figma' }, { summary: 'Sending prompt', driver: 'Session Manager' }]);
});

test('speaking lifecycle: stays speaking until speakState(false); fallback; overlap keeps last', async () => {
  vi.useFakeTimers();
  const { svc, deps } = mk();
  svc.setEnabled(true, { silent: true });
  svc.say('hi');
  expect(svc.status()).toMatchObject({ state: 'speaking', speaking: { text: 'hi' } });
  expect(pushes(deps).at(-1).speaking).toEqual({ text: 'hi' });
  svc.speakState(false);
  expect(svc.status().state).toBe('listening');
  expect(svc.status().speaking).toBeUndefined();
  // fallback max(4 s, 90 ms x len)
  svc.say('short');
  await vi.advanceTimersByTimeAsync(3999);
  expect(svc.status().state).toBe('speaking');
  await vi.advanceTimersByTimeAsync(2);
  expect(svc.status().state).toBe('listening');
  const long = 'x'.repeat(100); // 9 s
  svc.say(long);
  await vi.advanceTimersByTimeAsync(2000);
  svc.say('second');
  expect(svc.status().speaking).toEqual({ text: 'second' });
  await vi.advanceTimersByTimeAsync(4000); // 'second' fallback ends, long still live
  expect(svc.status().state).toBe('speaking');
  await vi.advanceTimersByTimeAsync(3001);
  expect(svc.status().state).toBe('listening');
  svc.say('again');
  svc.stop();
  expect(svc.status().state).toBe('listening');
});

test('needs: add newest first, cap 5, removed by focus report and dictate', async () => {
  const { svc } = mk();
  svc.setEnabled(true, { silent: true });
  for (let i = 1; i <= 6; i++) svc.addNeeds({ epicId: 'n' + i, title: 'T' + i, question: 'q'.repeat(200) });
  const n = svc.status().needs;
  expect(n.map((x) => x.epicId)).toEqual(['n6', 'n5', 'n4', 'n3', 'n2']);
  expect(n[0]).toEqual({ epicId: 'n6', title: 'T6', question: 'q'.repeat(140) });
  svc.reportFocus('n4');
  expect(svc.status().needs.map((x) => x.epicId)).toEqual(['n6', 'n5', 'n3', 'n2']);
  svc.addNeeds({ epicId: 'e2', title: 'Beta', question: 'A or B?' });
  svc.handleTurn({ source: 'voice', text: 'prompt to beta: A' });
  await svc.idle();
  expect(svc.status().needs.map((x) => x.epicId)).toEqual(['n6', 'n5', 'n3', 'n2']);
});

test('entries: kinds, codes, source; rejections add none', async () => {
  const judgeTurn = vi.fn()
    .mockResolvedValueOnce({ say: "I'm busy", action: { kind: 'none' }, error: 'no-slot' })
    .mockResolvedValueOnce({ say: 'x', action: { kind: 'focus', epicId: 'nope' } })
    .mockResolvedValueOnce({ say: 'x', action: { kind: 'new_session', cwd: '/nope' } })
    .mockResolvedValueOnce({ say: 'x', action: { kind: 'op', op: 'epic.purge' } })
    .mockResolvedValueOnce({ say: 'x', action: { kind: 'weird' } })
    .mockResolvedValueOnce({ say: 'x', action: { kind: 'focus', epicId: 'e1' } });
  const { svc, deps, drivers } = mk({ judgeTurn });
  drivers.session.run.mockResolvedValueOnce({ ok: false, say: 'Nope.', reason: 'window-closed' });
  svc.setEnabled(true, { silent: true });
  deps.emit.mockClear();
  for (const t of ['a', 'b', 'c', 'd', 'e', 'f']) { svc.handleTurn({ source: 'typed', text: t }); await svc.idle(); }
  const es = entries(deps);
  expect(es.filter((e) => e.kind === 'you').every((e) => e.source === 'typed')).toBe(true);
  expect(es.filter((e) => e.kind === 'error').map((e) => e.code)).toEqual(['no-slot', 'unknown-session', 'unknown-project', 'op-not-allowed', 'not-understood', 'window-closed']);
  deps.emit.mockClear();
  deps.ledger.recordTurn.mockReturnValueOnce(null);
  expect(svc.handleTurn({ source: 'voice', text: '' })).toEqual({ ok: false, reason: 'invalid-turn' });
  expect(entries(deps)).toEqual([]);
  svc.setEnabled(false);
  deps.emit.mockClear();
  svc.handleTurn({ source: 'voice', text: 'hi' });
  expect(entries(deps)).toEqual([]);
});

test('judge throw yields intent-failed; driver throw yields driver-error', async () => {
  const judgeTurn = vi.fn().mockRejectedValueOnce(new Error('x')).mockResolvedValueOnce({ say: 'x', action: { kind: 'focus', epicId: 'e1' } });
  const { svc, deps, drivers } = mk({ judgeTurn });
  drivers.session.run.mockRejectedValueOnce(new Error('boom'));
  svc.setEnabled(true, { silent: true });
  svc.handleTurn({ source: 'voice', text: 'a' }); await svc.idle();
  svc.handleTurn({ source: 'voice', text: 'b' }); await svc.idle();
  expect(entries(deps).filter((e) => e.kind === 'error').map((e) => e.code)).toEqual(['intent-failed', 'driver-error']);
});

test('stop adds a system entry; confirm denied variant', async () => {
  const { svc, deps } = mk();
  svc.setEnabled(true, { silent: true });
  svc.stop();
  expect(entries(deps).at(-1)).toMatchObject({ who: 'agent', kind: 'system', text: 'Stopped' });
  svc.addExternalConfirm({ confirmId: 'a', summary: 'A', countdownS: 60, onAnswer: () => {} });
  svc.stop();
  expect(entries(deps).at(-1)).toMatchObject({ kind: 'system', text: 'Stopped · confirm denied' });
});

test('widget in status; refresh pushes status', () => {
  const t = mk({ readSettings: () => ({ model: 'sonnet', widget: { corner: 'top-left', offsetX: 24, offsetY: 24, mode: 'panel' } }) });
  expect(t.svc.status().widget).toEqual({ corner: 'top-left', offsetX: 24, offsetY: 24, mode: 'panel' });
  t.deps.emit.mockClear();
  t.svc.refresh();
  expect(t.deps.emit).toHaveBeenCalledTimes(1);
  expect(t.deps.emit.mock.calls[0][1].widget.mode).toBe('panel');
});

function statusPushes(deps) {
  return deps.emit.mock.calls.filter((c) => c[0] === 'ambient:status').map((c) => c[1]);
}
function seq(list) {
  const out = [];
  for (const st of list) {
    if (st.entry) out.push(st.entry.kind === 'you' ? 'you' : st.entry.kind + ':' + st.entry.text);
    else if (out[out.length - 1] !== 'state:' + st.state) out.push('state:' + st.state);
  }
  return out;
}

test('6184 ac-3: agent turn pushes you before thinking/acting; acting always carries activity', async () => {
  const { svc, deps } = mk({ judgeTurn: vi.fn(async () => ({ say: 'Focusing', action: { kind: 'focus', epicId: 'e1' } })) });
  svc.setEnabled(true, { silent: true });
  await flush();
  deps.emit.mockClear();
  svc.handleTurn({ source: 'voice', text: 'go to alpha' });
  await svc.idle();
  const list = statusPushes(deps);
  const s = seq(list);
  expect(s[0]).toBe('you');
  expect(s[1]).toBe('state:thinking');
  expect(s).toContain('state:acting');
  for (const st of list) if (st.state === 'acting') expect(st.activity).toBeTruthy();
});

test('6184 ac-3: confirm/deny with nothing pending pushes [you, agent line]', () => {
  for (const text of ['yes', 'no']) {
    const { svc, deps } = mk();
    svc.setEnabled(true, { silent: true });
    deps.emit.mockClear();
    svc.handleTurn({ source: 'voice', text });
    const entries = statusPushes(deps).filter((p) => p.entry).map((p) => p.entry);
    expect(entries.map((e) => e.kind)).toEqual(['you', 'agent']);
    expect(entries[1].text).toBe('Nothing to confirm.');
  }
});

test('6184 ac-3: stop turn pushes [you, Stopped]', () => {
  const { svc, deps } = mk();
  svc.setEnabled(true, { silent: true });
  deps.emit.mockClear();
  svc.handleTurn({ source: 'voice', text: 'stop' });
  const entries = statusPushes(deps).filter((p) => p.entry).map((p) => p.entry);
  expect(entries.map((e) => e.kind)).toEqual(['you', 'system']);
  expect(entries[1].text).toBe('Stopped');
});

test('gate asks explicitly: statement and empty say become questions', async () => {
  vi.useFakeTimers();
  const judgeTurn = vi.fn()
    .mockResolvedValueOnce({ say: 'Opening a browser.', action: { kind: 'desktop', text: 'open', mode: 'drive' } })
    .mockResolvedValueOnce({ say: '', action: { kind: 'desktop', text: 'open', mode: 'drive' } })
    .mockResolvedValueOnce({ say: 'Hi', action: { kind: 'none' } });
  const { svc, spoken } = mk({ judgeTurn });
  svc.setEnabled(true, { silent: true });
  svc.handleTurn({ source: 'voice', text: 'open a browser' });
  await flush();
  expect(spoken.at(-1)).toBe('Opening a browser — say confirm or deny.');
  expect(svc.status().pending.summary).toBe('Opening a browser — say confirm or deny.');
  svc.handleTurn({ source: 'voice', text: 'no' });
  await flush();
  expect(spoken.at(-1)).toBe('Cancelled.');
  svc.handleTurn({ source: 'voice', text: 'open' });
  await flush();
  expect(spoken.at(-1)).toBe('Please confirm — say confirm or deny.');
  svc.handleTurn({ source: 'voice', text: 'hello' });
  await flush();
  expect(spoken.slice(-2)).toEqual(['Cancelled.', 'Hi']);
});

test('external confirm keeps its summary and no no-answer line', async () => {
  vi.useFakeTimers();
  const { svc, spoken } = mk({});
  svc.setEnabled(true, { silent: true });
  const onAnswer = vi.fn();
  svc.addExternalConfirm({ confirmId: 'e1', summary: 'Approve PRD — confirm?', countdownS: 5, onAnswer });
  expect(svc.status().pending.summary).toBe('Approve PRD — confirm?');
  await vi.advanceTimersByTimeAsync(5001);
  expect(onAnswer).toHaveBeenCalledWith(false);
  expect(spoken).not.toContain('No answer, so I cancelled. Say it again when ready.');
});

test('judge gets richer driver list; status().drivers unchanged; driver without actions() ok', async () => {
  const { svc, deps, drivers } = mk();
  delete drivers.desktop.actions;
  svc.setEnabled(true, { silent: true });
  await flush();
  svc.handleTurn({ source: 'voice', text: 'open a browser' });
  await svc.idle();
  const passed = deps.judgeTurn.mock.calls[0][0].drivers;
  expect(passed).toEqual([
    { id: 'sm', title: 'x', ready: true, actions: [{ name: 'sm.act', summary: 'sm action' }] },
    { id: 'desktop', title: 'd', ready: false, reason: 'off' },
  ]);
  expect(svc.status().drivers).toEqual([{ id: 'sm', ready: true }, { id: 'desktop', ready: false, reason: 'off' }]);
});

test('new_session: a project with zero sessions is accepted by folder name; unknown name refused; projects reach the judge', async () => {
  const judgeTurn = vi.fn()
    .mockResolvedValueOnce({ say: 'x', action: { kind: 'new_session', cwd: 'nowhere' } })
    .mockResolvedValueOnce({ say: 'Start one in empty?', action: { kind: 'new_session', cwd: 'empty', prompt: 'report a bug' } });
  const { svc, spoken, runs, deps } = mk({ judgeTurn });
  svc.setEnabled(true, { silent: true });
  svc.handleTurn({ source: 'voice', text: 'one' });
  await svc.idle();
  expect(spoken).toEqual(["I don't know a project called nowhere."]);
  expect(judgeTurn.mock.calls[0][0].projects).toEqual([{ cwd: '/p/a', name: 'a' }, { cwd: '/p/b', name: 'b' }, { cwd: '/p/empty', name: 'empty' }]);
  svc.handleTurn({ source: 'voice', text: 'two' });
  await flush();
  svc.handleTurn({ source: 'voice', text: 'yes' });
  await svc.idle();
  expect(runs.find((r) => r.id === 'session')).toMatchObject({ action: { name: 'new_session', args: { cwd: '/p/empty', prompt: 'report a bug' } } });
  void deps;
});

test('knownProjectCwds throwing or non-array yields no projects', async () => {
  for (const k of [() => { throw new Error('x'); }, () => 'nope']) {
    const judgeTurn = vi.fn(async () => ({ say: 'ok', action: { kind: 'none' } }));
    const { svc } = mk({ judgeTurn, knownProjectCwds: k });
    svc.setEnabled(true, { silent: true });
    svc.handleTurn({ source: 'voice', text: 'hello there' });
    await svc.idle();
    expect(judgeTurn.mock.calls[0][0].projects).toEqual([]);
  }
});

test('new_project: confirm names the folder, then runs the driver', async () => {
  vi.useFakeTimers();
  const judgeTurn = vi.fn(async () => ({ say: 'Create it?', action: { kind: 'new_project', name: 'ambient conversations' } }));
  const { svc, runs, spoken } = mk({ judgeTurn, newProjectParentDir: async () => '/home/u/Projects' });
  svc.setEnabled(true, { silent: true });
  svc.handleTurn({ source: 'voice', text: 'new project ambient conversations' });
  await flush();
  expect(spoken[0]).toBe('Create the new project folder /home/u/Projects/ambient conversations and start a session in it — say confirm or deny.');
  svc.handleTurn({ source: 'voice', text: 'confirm' });
  await flush();
  expect(runs).toEqual([{ id: 'session', action: { name: 'new_project', args: { name: 'ambient conversations', parentDir: '/home/u/Projects' } }, turnId: 't1' }]);
});

test('new_project: deny and silence cancel without running', async () => {
  vi.useFakeTimers();
  const judgeTurn = vi.fn(async () => ({ say: 'Create it?', action: { kind: 'new_project', name: 'x' } }));
  const a = mk({ judgeTurn, newProjectParentDir: async () => '/p' });
  a.svc.setEnabled(true, { silent: true });
  a.svc.handleTurn({ source: 'voice', text: 'new project x' });
  await flush();
  a.svc.handleTurn({ source: 'voice', text: 'deny' });
  await flush();
  expect(a.runs).toEqual([]);
  expect(a.spoken).toContain('Cancelled.');
  const b = mk({ judgeTurn, newProjectParentDir: async () => '/p' });
  b.svc.setEnabled(true, { silent: true });
  b.svc.handleTurn({ source: 'voice', text: 'new project x' });
  await flush();
  await vi.advanceTimersByTimeAsync(60000);
  await flush();
  expect(b.runs).toEqual([]);
  expect(b.spoken).toContain('No answer, so I cancelled. Say it again when ready.');
});

test('new_project: no parent dir and invalid name refuse before confirm', async () => {
  const judgeTurn = vi.fn()
    .mockResolvedValueOnce({ say: 'x', action: { kind: 'new_project', name: 'ok' } })
    .mockResolvedValueOnce({ say: 'x', action: { kind: 'new_project', name: 'a/b' } });
  const { svc, runs, spoken } = mk({ judgeTurn, newProjectParentDir: async () => null });
  svc.setEnabled(true, { silent: true });
  svc.handleTurn({ source: 'voice', text: 'one' }); await svc.idle();
  svc.handleTurn({ source: 'voice', text: 'two' }); await svc.idle();
  expect(runs).toEqual([]);
  expect(spoken[0]).toBe("I don't know where to put new projects.");
  expect(spoken[1]).toContain("I can't use that name");
});

const { createDriverRegistry } = require('../drivers.cjs');

function mkReal(statusRef, judgeTurn) {
  const registry = createDriverRegistry();
  const desktop = {
    id: 'desktop', title: 'Desktop', actions: () => [{ name: 'task', summary: 'do a task' }],
    status: async () => statusRef.current,
    run: vi.fn(async () => ({ ok: true, say: 'done' })), stop: async () => {},
  };
  registry.registerDriver(desktop);
  const t = mk({ registry, judgeTurn });
  return { ...t, desktop };
}

const NOTE = 'Wayland blocks clicking and typing here.';

test('desktop modes without drive: judge sees modes, drive refused before confirm', async () => {
  const statusRef = { current: { ready: true, modes: ['dry-run', 'guide'], driveNote: NOTE } };
  const judgeTurn = vi.fn(async () => ({ say: 'Opening a browser — confirm?', action: { kind: 'desktop', text: 'open browser', mode: 'drive' } }));
  const { svc, spoken, audits, desktop, deps } = mkReal(statusRef, judgeTurn);
  svc.setEnabled(true, { silent: true });
  await flush();
  svc.handleTurn({ source: 'voice', text: 'open a browser' });
  await svc.idle();
  const drv = judgeTurn.mock.calls[0][0].drivers.find((d) => d.id === 'desktop');
  expect(drv.modes).toEqual(['dry-run', 'guide']);
  expect(drv.driveNote).toBe(NOTE);
  expect(spoken.at(-1)).toBe(NOTE);
  expect(deps.emit.mock.calls.some((c) => JSON.stringify(c).includes('drive-unavailable'))).toBe(true);
  expect(svc.status().needs || []).toEqual([]);
  expect(desktop.run).not.toHaveBeenCalled();
  const ac = audits.filter((a) => a.kind === 'action' && a.turnId === 't1');
  expect(ac).toHaveLength(1);
  expect(ac[0]).toMatchObject({ ok: false, say: NOTE });
});

test('desktop modes change between turns: second turn follows new modes', async () => {
  vi.useFakeTimers();
  const statusRef = { current: { ready: true, modes: ['dry-run', 'guide', 'drive'] } };
  const judgeTurn = vi.fn(async () => ({ say: 'Open it?', action: { kind: 'desktop', text: 'open', mode: 'drive' } }));
  const { svc, spoken, desktop } = mkReal(statusRef, judgeTurn);
  svc.setEnabled(true, { silent: true });
  await flush();
  svc.handleTurn({ source: 'voice', text: 'open a browser' });
  await flush();
  expect(spoken.at(-1)).toMatch(/confirm/i);
  svc.handleTurn({ source: 'voice', text: 'no' });
  await flush();
  statusRef.current = { ready: true, modes: ['dry-run', 'guide'] };
  svc.handleTurn({ source: 'voice', text: 'open a browser' });
  await flush();
  expect(spoken.at(-1)).toBe('Desktop control cannot click or type on this desktop.');
  expect(desktop.run).not.toHaveBeenCalled();
});

test('desktop modes absent: drive flow unchanged (confirm then run)', async () => {
  vi.useFakeTimers();
  const statusRef = { current: { ready: true } };
  const judgeTurn = vi.fn(async () => ({ say: 'Open it?', action: { kind: 'desktop', text: 'open', mode: 'drive' } }));
  const { svc, spoken, desktop } = mkReal(statusRef, judgeTurn);
  svc.setEnabled(true, { silent: true });
  await flush();
  svc.handleTurn({ source: 'voice', text: 'open a browser' });
  await flush();
  expect(spoken.at(-1)).toMatch(/confirm/i);
  svc.handleTurn({ source: 'voice', text: 'yes' });
  await flush();
  expect(desktop.run).toHaveBeenCalledTimes(1);
});

describe6282();
function describe6282() {
  const askDesktop = (say) => vi.fn()
    .mockResolvedValueOnce({ say, action: { kind: 'desktop', text: 'open browser', mode: 'drive' } })
    .mockResolvedValue({ say: 'Hi', action: { kind: 'none' } });

  const confirmCase = (name, say, heard) => test(`6282 ac-5 ${name}`, async () => {
    vi.useFakeTimers();
    const judgeTurn = askDesktop(say);
    const { svc, spoken, runs, audits } = mk({ judgeTurn });
    svc.setEnabled(true, { silent: true });
    svc.handleTurn({ source: 'voice', text: 'open a browser' });
    await flush();
    expect(svc.status().pending).toBeTruthy();
    svc.handleTurn({ source: 'voice', text: heard });
    await flush(); await svc.idle(); await flush();
    expect(spoken).not.toContain('Cancelled.');
    expect(runs.filter((r) => r.id === 'desktop')).toHaveLength(1);
    expect(judgeTurn).toHaveBeenCalledTimes(1);
    expect(audits.some((a) => a.action === 'confirm')).toBe(true);
  });
  confirmCase('(a) garbled echo + Confirm', 'Got it. Opening the browser to check your X account now.',
    "But rather the chance you'll have to encounter out, say confirm or deny. Confirm");
  confirmCase('(b) echo tail + Confirm', 'Opening a browser.', 'say confirm or deny. Confirm');
  confirmCase('(c) bare Confirm', 'Opening a browser.', 'Confirm');

  test('6282 ac-6: pure echo dropped, no judge', async () => {
    const { svc, deps, audits } = mk();
    svc.setEnabled(true, { silent: true });
    svc.say('I can open apps and browse the web for you.');
    svc.handleTurn({ source: 'voice', text: 'I can open apps and browse the web for you.' });
    await svc.idle();
    expect(deps.judgeTurn).not.toHaveBeenCalled();
    expect(audits.at(-1)).toMatchObject({ action: 'echo-dropped' });
  });

  test('6282 ac-6: long spoken text still stripped at 25 s', async () => {
    let t = 1000;
    const { svc, deps } = mk({ now: () => t });
    svc.setEnabled(true, { silent: true });
    const long = Array.from({ length: 60 }, (_, i) => `word${i}`).join(' ');
    expect(long.length).toBeGreaterThanOrEqual(300);
    svc.say(long);
    t += 25000;
    svc.handleTurn({ source: 'voice', text: long.split(' ').slice(0, 10).join(' ') + '. What is the weather in Paris today please' });
    await svc.idle();
    expect(deps.judgeTurn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(deps.judgeTurn.mock.calls[0])).toContain('weather in Paris');
    expect(deps.judgeTurn.mock.calls[0][0].text).not.toContain('word3');
  });

  test('6282 ac-6: plain sentence with confirm word goes to judge', async () => {
    const { svc, deps } = mk();
    svc.setEnabled(true, { silent: true });
    svc.handleTurn({ source: 'voice', text: 'Hey, I was not able to confirm the message' });
    await svc.idle();
    expect(deps.judgeTurn).toHaveBeenCalledTimes(1);
  });
}

describe6293();
function describe6293() {
  const ask = () => vi.fn()
    .mockResolvedValueOnce({ say: 'Opening a browser.', action: { kind: 'desktop', text: 'open browser', mode: 'drive' } })
    .mockResolvedValue({ say: 'Hi', action: { kind: 'none' } });
  const setup = async () => {
    vi.useFakeTimers();
    const judgeTurn = ask();
    const m = mk({ judgeTurn });
    m.svc.setEnabled(true, { silent: true });
    m.svc.handleTurn({ source: 'voice', text: 'open a browser' });
    await flush();
    expect(m.spoken.at(-1)).toBe('Opening a browser — say confirm or deny.');
    return { ...m, judgeTurn };
  };
  const settle = async (svc) => { await flush(); await svc.idle(); await flush(); };

  test('6293 ac-5: echo + Confirm approves once', async () => {
    const { svc, spoken, runs, audits } = await setup();
    svc.handleTurn({ source: 'voice', text: 'say confirm or deny. Confirm' });
    await settle(svc);
    expect(spoken).not.toContain('Cancelled.');
    expect(runs.filter((r) => r.id === 'desktop')).toHaveLength(1);
    expect(audits.filter((a) => a.action === 'confirm')).toHaveLength(1);
  });
  test('6293 ac-5: echo + Deny denies once', async () => {
    const { svc, runs, audits } = await setup();
    svc.handleTurn({ source: 'voice', text: 'say confirm or deny. Deny' });
    await settle(svc);
    expect(runs.filter((r) => r.id === 'desktop')).toHaveLength(0);
    expect(audits.filter((a) => a.action === 'deny')).toHaveLength(1);
  });
  test('6293 ac-5: echo only stays pending', async () => {
    const { svc, runs, audits } = await setup();
    svc.handleTurn({ source: 'voice', text: 'say confirm or deny' });
    await flush();
    expect(audits.at(-1)).toMatchObject({ action: 'echo-dropped' });
    expect(svc.status().pending).toBeTruthy();
    expect(runs.filter((r) => r.id === 'desktop')).toHaveLength(0);
  });
  for (const line of ['Okay, do it.', 'Got it, yes.']) {
    test(`6293 ac-5: agent's own '${line}' echo cannot answer`, async () => {
      const { svc, runs, audits } = await setup();
      svc.say(line);
      svc.handleTurn({ source: 'voice', text: line });
      await flush();
      expect(audits.at(-1)).toMatchObject({ action: 'echo-dropped' });
      expect(svc.status().pending).toBeTruthy();
      expect(runs.filter((r) => r.id === 'desktop')).toHaveLength(0);
    });
  }
  test("6302: garbled echo 'God it, yes.' of 'Got it, yes.' cannot answer", async () => {
    const { svc, runs, audits } = await setup();
    svc.say('Got it, yes.');
    svc.handleTurn({ source: 'voice', text: 'God it, yes.' });
    await flush();
    expect(audits.at(-1)).toMatchObject({ action: 'echo-dropped' });
    expect(svc.status().pending).toBeTruthy();
    expect(runs.filter((r) => r.id === 'desktop')).toHaveLength(0);
  });
}

test('farewell off: pending flag, speech end disables, status reports off', async () => {
  const t = mk();
  t.svc.setEnabled(true, { silent: true });
  const st = t.svc.setEnabled(false, { farewell: 'Ambient is off.' });
  expect(st.enabled).toBe(false); expect(st.state).toBe('off'); expect(st.pendingOff).toBe(true);
  expect(typeof st.offDone.then).toBe('function');
  expect(t.spoken).toEqual(['Ambient is off.']);
  expect(t.deps.stopSpeaking).not.toHaveBeenCalled();
  expect(t.svc.handleTurn({ source: 'voice', text: 'hi' })).toEqual({ ok: false, reason: 'ambient-off' });
  // repeated farewell call is a no-op
  t.svc.setEnabled(false, { farewell: 'Ambient is off.' });
  expect(t.spoken).toEqual(['Ambient is off.']);
  let done; st.offDone.then((v) => { done = v; });
  await flush(); expect(done).toBeUndefined();
  t.svc.speakState(false);
  await flush();
  expect(done).toBe(true);
  expect(t.deps.stopSpeaking).toHaveBeenCalled();
  expect(t.svc.status().pendingOff).toBeUndefined();
  expect(t.svc.status().enabled).toBe(false);
});

test('farewell off: fallback timer capped at 8 s; re-enable cancels; plain off and stop complete at once', async () => {
  vi.useFakeTimers();
  const t = mk();
  t.svc.setEnabled(true, { silent: true });
  const long = 'x'.repeat(200); // 18 s fallback -> capped 8 s
  const st = t.svc.setEnabled(false, { farewell: long });
  let done; st.offDone.then((v) => { done = v; });
  await vi.advanceTimersByTimeAsync(7900); expect(done).toBeUndefined();
  await vi.advanceTimersByTimeAsync(200); expect(done).toBe(true);

  t.svc.setEnabled(true, { silent: true });
  const st2 = t.svc.setEnabled(false, { farewell: 'Ambient is off.' });
  let d2; st2.offDone.then((v) => { d2 = v; });
  t.svc.setEnabled(true);
  await flush();
  expect(d2).toBe(false);
  expect(t.svc.status().enabled).toBe(true);
  await vi.advanceTimersByTimeAsync(10000);
  expect(t.svc.status().enabled).toBe(true);

  const st3 = t.svc.setEnabled(false, { farewell: 'Ambient is off.' });
  let d3; st3.offDone.then((v) => { d3 = v; });
  t.svc.setEnabled(false); await flush();
  expect(d3).toBe(true); expect(t.svc.status().state).toBe('off');

  t.svc.setEnabled(true, { silent: true });
  const st4 = t.svc.setEnabled(false, { farewell: 'Ambient is off.' });
  let d4; st4.offDone.then((v) => { d4 = v; });
  t.svc.stop(); await flush();
  expect(d4).toBe(true); expect(t.svc.status().enabled).toBe(false);
  await vi.advanceTimersByTimeAsync(10000);
  // without farewell: unchanged
  t.svc.setEnabled(true, { silent: true });
  const st5 = t.svc.setEnabled(false);
  expect(st5.offDone).toBeUndefined(); expect(st5.pendingOff).toBeUndefined(); expect(st5.state).toBe('off');
});

test('voice "turn ambient off" through the real sm driver speaks the farewell exactly once', async () => {
  const { createBuiltinDrivers } = require('../builtinDrivers.cjs');
  let svc;
  const sm = createBuiltinDrivers({
    ledger: {},
    runOpForAmbient: async () => ({ ok: true, result: { ok: true, status: svc.setEnabled(false, { farewell: 'Ambient is off.' }) } }),
  }).find((d) => d.id === 'sm');
  const t = mk({
    registry: { getDriver: (id) => (id === 'sm' ? sm : null), listDrivers: async () => [], stopAll: async () => ({}) },
    judgeTurn: async () => ({ say: '', action: { kind: 'op', op: 'ambient.set_enabled', args: { enabled: false } } }),
    listOps: () => [{ name: 'ambient.set_enabled', kind: 'set' }],
    isAmbientAllowed: () => true,
  });
  svc = t.svc;
  t.svc.setEnabled(true, { silent: true });
  t.svc.handleTurn({ source: 'voice', text: 'turn ambient off' });
  for (let i = 0; i < 10; i++) await flush();
  t.svc.handleTurn({ source: 'voice', text: 'confirm' });
  for (let i = 0; i < 10; i++) await flush();
  expect(t.spoken.filter((x) => x === 'Ambient is off.').length).toBe(1);
  expect(t.svc.status().pendingOff).toBe(true);
  t.svc.speakState(false);
  expect(t.svc.status().enabled).toBe(false);
  expect(t.spoken.filter((x) => x === 'Ambient is off.').length).toBe(1);
});

test('6303: farewell off writes no Stopped entry; an explicit stop() still logs one', async () => {
  vi.useFakeTimers();
  const t = mk();
  t.svc.setEnabled(true, { silent: true });
  t.svc.setEnabled(false, { farewell: 'Ambient is off.' });
  t.svc.speakState(false); await flush();
  const texts = () => entries(t.deps).map((e) => e.text);
  expect(texts().filter((x) => String(x).startsWith('Stopped'))).toEqual([]);
  t.svc.setEnabled(true, { silent: true });
  t.svc.setEnabled(false, { farewell: 'x'.repeat(200) });
  await vi.advanceTimersByTimeAsync(9000);
  expect(t.svc.status().enabled).toBe(false);
  expect(texts().filter((x) => String(x).startsWith('Stopped'))).toEqual([]);
  // a plain off racing a pending farewell also writes no Stopped entry
  t.svc.setEnabled(true, { silent: true });
  t.svc.setEnabled(false, { farewell: 'Ambient is off.' });
  t.svc.setEnabled(false);
  await vi.advanceTimersByTimeAsync(9000);
  expect(t.svc.status().enabled).toBe(false);
  expect(texts().filter((x) => String(x).startsWith('Stopped'))).toEqual([]);
  t.svc.setEnabled(true, { silent: true });
  t.svc.stop(); await vi.advanceTimersByTimeAsync(5000);
  expect(texts().filter((x) => String(x).startsWith('Stopped'))).toEqual(['Stopped']);
  vi.useRealTimers();
});

describe('ac-5: desktop fallback prefix on new_session', () => {
  const PREFIX = 'Desktop control is not available here, so I can start a session for that.';
  const run = async (action, deskList) => {
    vi.useFakeTimers();
    const judgeTurn = vi.fn(async () => ({ say: 'Start a session to check the weather?', action }));
    const m = mk({ judgeTurn, registry: { getDriver: (id) => m2.drivers[id], listDrivers: async () => [{ id: 'session', ready: true }, deskList], stopAll: vi.fn(async () => ({})) } });
    var m2 = m;
    m.svc.setEnabled(true, { silent: true });
    await flush();
    m.svc.handleTurn({ source: 'voice', text: 'what is the weather' });
    await flush();
    const first = m.spoken[0];
    m.svc.handleTurn({ source: 'voice', text: 'yes' });
    await flush();
    return { first, m };
  };
  const fb = { kind: 'new_session', cwd: '/p/a', prompt: 'weather', fallbackFor: 'desktop' };
  test.each([
    [{ id: 'desktop', ready: false, reason: 'mac' }],
    [{ id: 'desktop', ready: true, modes: ['guide'] }],
  ])('prefix spoken first, gate stays, result after: %j', async (desk) => {
    const { first, m } = await run(fb, desk);
    expect(first.startsWith(PREFIX)).toBe(true);
    expect(first).toMatch(/say confirm or deny\.$/);
    expect(m.runs.map((r) => r.action.name)).toEqual(['new_session']);
    expect(m.spoken.at(-1)).toBe('session ok');
    expect(m.spoken.indexOf('session ok')).toBeGreaterThan(0);
  });
  test('no prefix without fallbackFor or with drive available', async () => {
    const a = await run({ kind: 'new_session', cwd: '/p/a' }, { id: 'desktop', ready: false, reason: 'mac' });
    expect(a.first.startsWith(PREFIX)).toBe(false);
    const b = await run(fb, { id: 'desktop', ready: true, modes: ['guide', 'drive'] });
    expect(b.first.startsWith(PREFIX)).toBe(false);
    expect(b.m.runs.map((r) => r.action.name)).toEqual(['new_session']);
  });
});

describe('6360: heard words only, and answers to a spoken question', () => {
  const QUESTION = 'Should I open the weather page for you?';
  const setup = (over = {}) => {
    let t = 1000;
    const judgeTurn = vi.fn()
      .mockResolvedValueOnce({ say: over.say || QUESTION, action: { kind: 'none' } })
      .mockResolvedValue({ say: 'Done talking.', action: { kind: 'none' } });
    const m = mk({ judgeTurn, now: () => t });
    m.svc.setEnabled(true, { silent: true });
    return { ...m, judgeTurn, tick: (ms) => { t += ms; } };
  };
  const ask = async (over) => {
    const m = setup(over);
    m.svc.handleTurn({ source: 'typed', text: 'weather' });
    await m.svc.idle();
    expect(m.judgeTurn).toHaveBeenCalledTimes(1);
    return m;
  };
  const expectNothing = async (m, text = 'yes') => {
    const calls = m.judgeTurn.mock.calls.length;
    m.svc.handleTurn({ source: 'typed', text });
    await m.svc.idle();
    expect(m.spoken.at(-1)).toBe('Nothing to confirm.');
    expect(m.judgeTurn).toHaveBeenCalledTimes(calls);
  };
  const you = (deps) => deps.emit.mock.calls.map((c) => c[1].entry).filter((e) => e && e.who === 'you');

  test('echo plus question is recorded, listed and shown without the echo', async () => {
    const m = setup();
    m.svc.say('I can open apps and browse the web for you.');
    m.svc.handleTurn({ source: 'voice', text: 'I can open apps and browse the web for you. What time is it?' });
    await m.svc.idle();
    expect(m.deps.ledger.recordTurn.mock.calls).toEqual([[{ source: 'voice', text: 'What time is it?' }]]);
    expect(m.svc.status().lastTurns.filter((x) => x.source === 'voice').map((x) => x.text)).toEqual(['What time is it?']);
    expect(you(m.deps).map((e) => e.text)).toEqual(['What time is it?']);
    expect(m.judgeTurn.mock.calls[0][0].text).toBe('What time is it?');
  });

  test('all-echo turn leaves only one audit line', async () => {
    const m = setup();
    m.svc.say('I can open apps and browse the web for you.');
    const before = m.svc.status().lastTurns;
    expect(m.svc.handleTurn({ source: 'voice', text: 'I can open apps and browse the web for you.' })).toEqual({ ok: true });
    await m.svc.idle();
    expect(m.deps.ledger.recordTurn).not.toHaveBeenCalled();
    expect(m.svc.status().lastTurns).toEqual(before);
    expect(you(m.deps)).toEqual([]);
    expect(m.judgeTurn).not.toHaveBeenCalled();
    expect(m.audits).toEqual([{ kind: 'action', turnId: null, action: 'echo-dropped', ok: true, say: 'I can open apps and browse the web for you.' }]);
    m.svc.handleTurn({ source: 'typed', text: 'what is up' });
    await m.svc.idle();
    expect(JSON.stringify(m.judgeTurn.mock.calls[0][0].history.filter((h) => h.source !== 'agent'))).toBe('[]');
  });

  test('non-string, empty and over-long voice turns stay invalid', () => {
    const { createTurnLedger } = require('../turnLedger.cjs');
    const real = createTurnLedger({ auditPath: require('path').join(require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'amb-')), 'a.jsonl') });
    const { svc } = mk({ ledger: real });
    svc.setEnabled(true, { silent: true });
    for (const text of [undefined, 5, '', '   ', 'word '.repeat(2000)]) {
      expect(svc.handleTurn({ source: 'voice', text })).toEqual({ ok: false, reason: 'invalid-turn' });
    }
  });

  test.each(['typed', 'voice'])('%s yes after a question reaches the model once, with it in history', async (source) => {
    const m = await ask();
    m.tick(120000);
    m.svc.handleTurn({ source, text: 'Yes.' });
    await m.svc.idle();
    expect(m.judgeTurn).toHaveBeenCalledTimes(2);
    const input = m.judgeTurn.mock.calls[1][0];
    expect(input.text).toBe('Yes.');
    expect(input.history.at(-1).say).toBe(QUESTION);
    expect(m.spoken).not.toContain('Nothing to confirm.');
    await expectNothing(m);
  });

  test('an action returned for that yes still waits for a confirmation', async () => {
    const m = await ask();
    m.judgeTurn.mockResolvedValueOnce({ say: 'Opening it', action: { kind: 'desktop', text: 'open weather', mode: 'drive' } });
    m.svc.handleTurn({ source: 'typed', text: 'yes' });
    await vi.waitFor(() => expect(m.svc.status().pending).toBeTruthy());
    expect(m.runs).toEqual([]);
    // a real pending confirmation is what the next yes answers
    m.svc.handleTurn({ source: 'typed', text: 'yes' });
    await m.svc.idle();
    expect(m.runs.map((r) => r.id)).toEqual(['desktop']);
    expect(m.judgeTurn).toHaveBeenCalledTimes(2);
  });

  test('yes with a confirmation pending answers it even when a question is open', async () => {
    const m = setup();
    const onAnswer = vi.fn();
    m.svc.addExternalConfirm({ confirmId: 'x', summary: 'Click Send?', countdownS: 30, onAnswer });
    m.svc.handleTurn({ source: 'typed', text: 'weather' });
    await m.svc.idle();
    expect(m.spoken.at(-1)).toBe(QUESTION);
    m.svc.handleTurn({ source: 'typed', text: 'yes' });
    await flush();
    expect(onAnswer).toHaveBeenCalledWith(true);
    expect(m.judgeTurn).toHaveBeenCalledTimes(1);
    await expectNothing(m); // the stray second yes
  });

  test('deny after a question is acknowledged without the model', async () => {
    const m = await ask();
    m.svc.handleTurn({ source: 'typed', text: 'no' });
    await m.svc.idle();
    expect(m.spoken.at(-1)).toBe("Okay, I won't.");
    expect(m.judgeTurn).toHaveBeenCalledTimes(1);
    await expectNothing(m, 'no');
  });

  test('yes after 121 s', async () => { const m = await ask(); m.tick(121000); await expectNothing(m); expect(m.runs).toEqual([]); });
  test('yes after a non-question reply', async () => { const m = await ask({ say: 'It is sunny.' }); await expectNothing(m); expect(m.runs).toEqual([]); });
  test('yes after stop()', async () => { const m = await ask(); m.svc.stop(); await expectNothing(m); expect(m.runs).toEqual([]); });
  test("yes after say('Delete it?')", async () => { const m = await ask(); m.svc.say('Delete it?'); await expectNothing(m); expect(m.runs).toEqual([]); });
  test.each(['answered', 'cancelled'])('yes after an external desktop confirm was %s', async (how) => {
    const m = await ask();
    m.svc.addExternalConfirm({ confirmId: 'x', summary: 'Click Send \u2014 confirm?', countdownS: 30, onAnswer: () => {} });
    if (how === 'answered') m.svc.answer({ confirmId: 'x', approved: true }); else m.svc.cancelExternalConfirm('x');
    await flush();
    await expectNothing(m);
    expect(m.runs).toEqual([]);
  });
});
