/**
 * chatRunner-force-kill.test.cjs — a cancelled (or ceiling-killed) chat turn that
 * survives SIGTERM gets SIGKILL 5 s later, and a settled one never does.
 * Drives the REAL spawn path with one stub `claude` whose behavior the prompt picks.
 * All turns run side by side, so the file pays the real 5 s wait only once.
 *
 * Run: timeout 120 npx vitest run src/main/__tests__/chatRunner-force-kill.test.cjs
 */

'use strict';

import { test, expect, beforeAll, afterAll, vi } from 'vitest';
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { writeClaudeStub } = require('../../../tests/helpers/claudeStub.cjs');
const cr = require('../chatRunner.cjs');

const CEILING_MS = 30 * 60 * 1000;
const FORCE_MS = 5000;
const ENV_KEYS = ['SM_SCHEDULER_HOME', 'SM_CLAUDE_BIN', 'SM_AGENT_CLI_STATE_DIR'];
const realKill = process.kill.bind(process);

const sent = [];
const signals = []; // { pid, sig, at } for every real (non-probe) signal this process sends
const ceilingCallbacks = [];
const turns = {};
let tmp;
let prevEnv;
let cancelledAt;

const pidFile = (sid) => path.join(tmp, `${sid}.pid`);
const isAlive = (pid) => { try { realKill(pid, 0); return true; } catch { return false; } };
const signalsTo = (t) => signals.filter((s) => Math.abs(s.pid) === t.pid);
const errorOf = (t) => sent.find((e) => e.channel === 'chat:run:error' && e.payload.tabId === t.sid)?.payload;

function start(mode) {
  const sid = crypto.randomUUID();
  turns[mode] = { sid, pid: null, settledAt: null };
  cr.run({ tabId: sid, sessionId: sid, prompt: `MODE=${mode};`, cwd: tmp, resume: false });
  return turns[mode];
}

function cancel(t) {
  t.done = cr.cancel(t.sid).then(() => { t.settledAt = Date.now(); });
}

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-chat-force-kill-'));
  prevEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  process.env.SM_SCHEDULER_HOME = path.join(tmp, 'sched');
  process.env.SM_AGENT_CLI_STATE_DIR = path.join(tmp, 'agent-cli');
  fs.mkdirSync(process.env.SM_SCHEDULER_HOME);

  // The pid file is written only once the SIGTERM behavior is in place.
  process.env.SM_CLAUDE_BIN = writeClaudeStub({
    body: `
const mode = /MODE=([a-z]+);/.exec(readPrompt())[1];
const file = __path.join(${JSON.stringify(tmp)}, process.env.SM_CHAT_SESSION_ID + '.pid');
const ready = () => { __fs.writeFileSync(file + '.tmp', String(process.pid)); __fs.renameSync(file + '.tmp', file); };
if (mode === 'ignore' || mode === 'ceiling') process.on('SIGTERM', () => {});
if (mode === 'holder') {
  const holder = __cp.spawn(process.execPath, ['-e',
    "process.on('SIGTERM', () => {}); process.send('up'); process.disconnect(); setInterval(() => {}, 1000);"],
  { stdio: ['ignore', 'inherit', 'ignore', 'ipc'] });
  holder.once('message', ready);
} else ready();
setInterval(() => {}, 1000);`,
  });
  cr.attachWindow({
    isDestroyed: () => false,
    webContents: { isDestroyed: () => false, send: (channel, payload) => sent.push({ channel, payload }) },
  });

  vi.spyOn(process, 'kill').mockImplementation((pid, sig) => {
    if (sig !== 0) signals.push({ pid, sig, at: Date.now() });
    return realKill(pid, sig);
  });
  const realSetTimeout = globalThis.setTimeout;
  const timers = vi.spyOn(globalThis, 'setTimeout').mockImplementation((fn, ms, ...args) => {
    if (ms === CEILING_MS) ceilingCallbacks.push(fn);
    return realSetTimeout(fn, ms, ...args);
  });

  // Alone first, so the only captured ceiling timer is this turn's.
  const ceiling = start('ceiling');
  await vi.waitFor(() => expect(ceilingCallbacks).toHaveLength(1), { timeout: 5000 });
  timers.mockRestore();

  // Cancelled in the window between registering the run and spawning its child.
  const unspawned = start('unspawned');
  await Promise.resolve();
  cancel(unspawned);

  const others = [start('ignore'), start('exits'), start('holder')];
  for (const t of [ceiling, ...others]) {
    await vi.waitFor(() => { t.pid = Number(fs.readFileSync(pidFile(t.sid), 'utf8')); }, { timeout: 8000 });
  }

  cancelledAt = Date.now();
  ceilingCallbacks[0]();
  others.forEach(cancel);
  await vi.waitFor(() => expect(cr.__liveSessionCount()).toBe(0), { timeout: FORCE_MS + 2000 }).catch(() => {});
  // Past the moment a stray second signal would have gone out.
  await new Promise((r) => { setTimeout(r, Math.max(0, cancelledAt + FORCE_MS + 500 - Date.now())); });
}, 25000);

afterAll(() => {
  vi.restoreAllMocks();
  for (const t of Object.values(turns)) {
    if (t.pid) { try { realKill(-t.pid, 'SIGKILL'); } catch { /* group already gone */ } }
  }
  cr.__resetQueueForTests();
  cr.attachWindow(null);
  for (const k of ENV_KEYS) {
    if (prevEnv[k] === undefined) delete process.env[k];
    else process.env[k] = prevEnv[k];
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

function expectForceKilled(t) {
  const got = signalsTo(t);
  expect(got.map((s) => [s.pid, s.sig])).toEqual([[-t.pid, 'SIGTERM'], [-t.pid, 'SIGKILL']]);
  expect(got[1].at - cancelledAt).toBeGreaterThanOrEqual(FORCE_MS - 50);
  expect(isAlive(t.pid)).toBe(false);
}

test('a CLI that ignores SIGTERM gets a group SIGKILL after 5 s and the turn settles as cancelled', () => {
  expectForceKilled(turns.ignore);
  expect(turns.ignore.settledAt).not.toBeNull();
  expect(errorOf(turns.ignore).message).toBe('run cancelled');
});

test('the ceiling kill is forced the same way', () => {
  expectForceKilled(turns.ceiling);
  expect(errorOf(turns.ceiling).message).toMatch(/^Killed after/);
});

test('a CLI that exits on SIGTERM settles at once and gets no second signal', () => {
  const t = turns.exits;
  expect(signalsTo(t).map((s) => [s.pid, s.sig])).toEqual([[-t.pid, 'SIGTERM']]);
  expect(t.settledAt - cancelledAt).toBeLessThan(FORCE_MS - 1000);
  expect(errorOf(t).message).toBe('run cancelled');
});

test('a CLI that exits but leaves a child holding stdout has its group SIGKILLed, so the turn settles', () => {
  const t = turns.holder;
  expectForceKilled(t);
  expect(t.settledAt - cancelledAt).toBeGreaterThanOrEqual(FORCE_MS - 50);
  expect(errorOf(t).message).toBe('run cancelled');
});

test('a turn cancelled before its child was spawned never spawns one', () => {
  const t = turns.unspawned;
  expect(t.settledAt).not.toBeNull();
  expect(errorOf(t).message).toBe('run cancelled');
  expect(fs.existsSync(pidFile(t.sid))).toBe(false);
});

test('every turn gave its slot back', () => {
  expect(cr.__liveSessionCount()).toBe(0);
});
