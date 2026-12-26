/**
 * chatRunner-held-queue.test.cjs — a scheduler message answered 'queued' or 'sent' stays in the
 * held-turn store until its process is spawned, its run or ticket ends, or its window is gone.
 *
 * Run: timeout 120 npx vitest run src/main/__tests__/chatRunner-held-queue.test.cjs
 */
'use strict';

import { describe, test, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const TAB = 'tab-q';
const REPORT = 'PLAN SETTLED\nall verified';
const handlers = new Map();
const prev = { home: process.env.HOME, sched: process.env.SM_SCHEDULER_HOME };
let tmp;
let cr;
let held;
let mint;
let ledger;
let win;
let slots;
let answer;

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-held-queue-'));
  process.env.HOME = tmp;
  const electronPath = require.resolve('electron');
  const em = new Module(electronPath);
  em.filename = electronPath; em.loaded = true;
  em.exports = { ipcMain: { handle: (ch, fn) => handlers.set(ch, fn), on() {} } };
  require.cache[electronPath] = em;
  cr = require('../chatRunner.cjs');
  held = require('../lib/scheduler/heldSchedulerTurns.cjs');
  mint = require('../lib/epic/epicWorktreeMint.cjs');
  slots = require('../lib/scheduler/sessionSlots.cjs');
  ledger = require('../lib/feedback-remote/humanPromptLedger.cjs');
  cr.registerChatHandlers();
});

/** A window whose page answers every external send with `answer`. */
function fakeWindow() {
  const webContents = new EventEmitter();
  Object.assign(webContents, {
    sent: [],
    events: [],
    crashed: false,
    isDestroyed: () => false,
    isCrashed: () => webContents.crashed,
    send: (channel, payload) => {
      webContents.events.push({ channel, payload });
      if (channel !== 'chat:external-send') return;
      webContents.sent.push(payload);
      handlers.get('chat:external-send-result')({}, { requestId: payload.requestId, disposition: answer });
    },
  });
  return { isDestroyed: () => false, webContents };
}

beforeEach(() => {
  process.env.SM_SCHEDULER_HOME = fs.mkdtempSync(path.join(tmp, 'sched-'));
  answer = 'queued';
  cr.__setExecutor(() => Promise.resolve());
  win = fakeWindow();
  cr.attachWindow(win);
});
afterEach(async () => {
  await cr.cancel(TAB); // a run left behind by a failed test must not reach the next one
  vi.restoreAllMocks();
  cr.attachWindow(null);
  cr.__setExecutor(null);
  cr.__resetQueueForTests();
  delete process.env.SM_CLAUDE_BIN;
});
afterAll(() => {
  for (const [key, value] of [['HOME', prev.home], ['SM_SCHEDULER_HOME', prev.sched]]) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

const kept = () => held.entriesFor(TAB).map((e) => e.prompt);
const run = (prompt, over = {}) => cr.run({ tabId: TAB, sessionId: 's1', prompt, cwd: tmp, resume: true, origin: 'external', ...over });
const drain = () => held.drain({ send: cr.enqueueExternalPrompt });

async function queueReport(prompt = REPORT) {
  const { id } = held.begin({ tabId: TAB, prompt, kind: 'settle-digest', sessionId: 's1', cwd: tmp });
  const result = await cr.enqueueExternalPrompt(TAB, prompt, { origin: 'scheduler', sessionId: 's1', cwd: tmp });
  held.finish(id, result);
  expect(result).toEqual({ disposition: answer });
}

test('the end of its own turn removes it; other text and a silent run do not', async () => {
  await queueReport(`${REPORT}\n`);
  run('a human prompt', { origin: 'human' });
  run('/context', { silent: true, tabId: TAB });
  expect(kept()).toHaveLength(1);
  run(REPORT);
  await vi.waitFor(() => expect(kept()).toEqual([]));
});

test('a silent run with the same text removes nothing', async () => {
  await queueReport();
  run(REPORT, { silent: true });
  expect(kept()).toHaveLength(1);
});

test('a coalesced batch goes with the turn that carries it', async () => {
  held.defer({ tabId: TAB, prompt: 'one', kind: 'job-notice', sessionId: 's1', cwd: tmp });
  held.defer({ tabId: TAB, prompt: 'two', kind: 'job-notice', sessionId: 's1', cwd: tmp });
  expect(await drain()).toEqual([{ tabId: TAB, delivered: 2, dropped: 0 }]);
  expect(kept()).toEqual(['one', 'two']);
  run(win.webContents.sent[0].prompt);
  await vi.waitFor(() => expect(kept()).toEqual([]));
});

test.each([
  ['reloaded', () => win.webContents.emit('did-finish-load')],
  ['destroyed', () => win.webContents.emit('destroyed')],
  ['replaced', () => { win = fakeWindow(); cr.attachWindow(win); }],
])('a window that was %s: the next drain sends it again, without a warning', async (_name, lose) => {
  await queueReport();
  expect(await drain()).toEqual([]);
  lose();
  win.webContents.sent.length = 0;
  expect(await drain()).toEqual([{ tabId: TAB, delivered: 1, dropped: 0 }]);
  expect(win.webContents.sent[0].prompt).toContain(REPORT);
  expect(win.webContents.sent[0].prompt).not.toContain('repeat');
});

test('a crashed window: nothing is sent to the dead page, and the reloaded one gets it without a warning', async () => {
  await queueReport();
  const wc = win.webContents;
  wc.crashed = true;
  wc.emit('render-process-gone', {}, { reason: 'crashed' });
  expect(held.summary().count).toBe(1);
  await drain();
  expect(wc.sent).toHaveLength(1);
  wc.crashed = false;
  wc.emit('did-finish-load');
  await drain();
  expect(wc.sent).toHaveLength(2);
  expect(wc.sent[1].prompt).not.toContain('repeat');
});

test('events of an old window change nothing', async () => {
  const old = win;
  win = fakeWindow();
  cr.attachWindow(win);
  await queueReport();
  old.webContents.emit('destroyed');
  expect(held.summary().count).toBe(0);
});

test('a removed external ticket drops the stored message and leaves the ledger alone', async () => {
  const removeQueuedPrompt = vi.spyOn(ledger, 'removeQueuedPrompt').mockImplementation(() => {});
  const removed = handlers.get('chat:note-queued-human-prompt-removed');
  await queueReport();
  await removed({}, { sessionId: 's1', prompt: REPORT });
  expect(removeQueuedPrompt).toHaveBeenCalledWith('s1', REPORT);
  expect(kept()).toHaveLength(1);
  await removed({}, { sessionId: 's1', prompt: REPORT, externalTabId: TAB });
  expect(removeQueuedPrompt).toHaveBeenCalledTimes(1);
  expect(kept()).toEqual([]);
});

test('a run held for its worktree is accepted once', async () => {
  const acceptRun = vi.spyOn(held, 'acceptRun');
  let pending = true;
  vi.spyOn(mint, 'hasPendingEpicWorktree').mockImplementation(() => pending);
  vi.spyOn(mint, 'awaitPendingEpicWorktree').mockImplementation(async () => { pending = false; return null; });
  const executor = vi.fn(() => Promise.resolve());
  cr.__setExecutor(executor);
  run(REPORT);
  await vi.waitFor(() => expect(executor).toHaveBeenCalled());
  expect(acceptRun).toHaveBeenCalledTimes(1);
});

// ─── From run() to the spawn: the real runner, store and slot pool ──────────

/** A stub claude that logs each spawn and its stdin; `body` runs after that. */
function stubClaude(body = "process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: 'ok' }) + '\\n');") {
  const dir = fs.mkdtempSync(path.join(tmp, 'stub-'));
  const log = path.join(dir, 'spawns.log');
  const bin = path.join(dir, 'claude.cjs');
  fs.writeFileSync(bin, `#!${process.execPath}
const fs = require('fs');
const stdin = fs.readFileSync(0, 'utf8');
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(stdin) + '\\n');
const n = fs.readFileSync(${JSON.stringify(log)}, 'utf8').trim().split('\\n').length;
${body}
`, { mode: 0o755 });
  process.env.SM_CLAUDE_BIN = bin;
  cr.__setExecutor(null);
  return () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
}

/** Take every free session slot; returns a function that frees them. */
function fillSlots() {
  const tokens = [];
  for (let t = slots.acquire('other'); t; t = slots.acquire('other')) tokens.push(t);
  return () => tokens.forEach((t) => slots.release(t));
}

/** The app stops and starts: only the files are left. */
function restartApp() {
  cr.__resetQueueForTests();
  delete require.cache[require.resolve('../lib/scheduler/heldSchedulerTurns.cjs')];
  held = require('../lib/scheduler/heldSchedulerTurns.cjs');
  win = fakeWindow();
  cr.attachWindow(win);
}

const reload = () => win.webContents.emit('did-finish-load');
const errors = () => win.webContents.events.filter((e) => e.channel === 'chat:run:error');
const ended = () => vi.waitFor(() => expect(cr.isTabBusy(TAB)).toBe(false), { timeout: 15000 });

async function expectSentOnceWithoutWarning() {
  win.webContents.sent.length = 0;
  expect(await drain()).toEqual([{ tabId: TAB, delivered: 1, dropped: 0 }]);
  expect(await drain()).toEqual([]);
  expect(win.webContents.sent).toHaveLength(1);
  expect(win.webContents.sent[0].prompt).toContain(REPORT);
  expect(win.webContents.sent[0].prompt).not.toContain('repeat');
}

async function expectWaiting() {
  expect(kept()).toHaveLength(1);
  expect(held.summary().count).toBe(0);
  expect(held.due().size).toBe(0);
  expect(await drain()).toEqual([]);
}

describe.each(['sent', 'queued'])("answered '%s', with no free slot", (disposition) => {
  let spawns;
  let freeSlots;
  beforeEach(async () => {
    answer = disposition;
    spawns = stubClaude();
    freeSlots = fillSlots();
    await queueReport();
    run(REPORT);
    await expectWaiting();
  });

  test('an app stop: the next drain sends it once', async () => {
    restartApp();
    expect(held.summary().count).toBe(1);
    await expectSentOnceWithoutWarning();
    expect(spawns()).toEqual([]);
  });

  test('a slot that becomes free: the spawn removes it, once', async () => {
    const removeRun = vi.spyOn(held, 'removeRun');
    freeSlots();
    await vi.waitFor(() => expect(kept()).toEqual([]));
    await ended();
    expect(spawns()).toEqual([expect.stringContaining(REPORT)]);
    expect(removeRun).toHaveBeenCalledTimes(1);
    restartApp();
    expect(await drain()).toEqual([]);
  });

  test('a page reload, a crash and a new window leave it waiting', async () => {
    reload();
    win.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    win = fakeWindow();
    cr.attachWindow(win);
    await expectWaiting();
    expect(win.webContents.sent).toEqual([]);
  });

  test('cancel removes it', async () => {
    await cr.cancel(TAB);
    expect(errors()).toHaveLength(1);
    expect(kept()).toEqual([]);
  });
});

test("a page reload between 'sent' and run(): it is sent again", async () => {
  answer = 'sent';
  await queueReport();
  expect(held.summary().count).toBe(0);
  reload();
  expect(held.summary().count).toBe(1);
  await expectSentOnceWithoutWarning();
});

describe('a run parked for its worktree', () => {
  let mintDone;
  beforeEach(async () => {
    answer = 'sent';
    let pending = true;
    vi.spyOn(mint, 'hasPendingEpicWorktree').mockImplementation(() => pending);
    vi.spyOn(mint, 'awaitPendingEpicWorktree').mockImplementation(() => new Promise((r) => { mintDone = () => { pending = false; r(null); }; }));
    await queueReport();
  });

  test('is kept for a page reload and an app stop', async () => {
    run(REPORT);
    reload();
    await expectWaiting();
    restartApp();
    expect(held.summary().count).toBe(1);
    await expectSentOnceWithoutWarning();
  });

  test('is removed by the spawn after the mint, or by a cancel', async () => {
    const spawns = stubClaude();
    run(REPORT);
    mintDone();
    await vi.waitFor(() => expect(kept()).toEqual([]));
    await ended();
    expect(spawns()).toHaveLength(1);

    mint.hasPendingEpicWorktree.mockImplementation(() => true);
    await queueReport();
    run(REPORT);
    expect(kept()).toHaveLength(1);
    await cr.cancel(TAB);
    expect(kept()).toEqual([]);
  });
});

test('it is stored until the spawn, removed while the process runs, and a later finish() changes nothing', async () => {
  const gate = path.join(tmp, 'gate');
  const spawns = stubClaude(`const t = setInterval(() => { if (fs.existsSync(${JSON.stringify(gate)})) { clearInterval(t); } }, 20);`);
  const { id } = held.begin({ tabId: TAB, prompt: REPORT, kind: 'settle-digest', sessionId: 's1', cwd: tmp });
  run(REPORT);
  expect(kept()).toHaveLength(1);
  await vi.waitFor(() => expect(spawns()).toHaveLength(1), { timeout: 15000 });
  expect(cr.isTabBusy(TAB)).toBe(true);
  expect(kept()).toEqual([]);
  held.finish(id, { disposition: 'sent' });
  expect(kept()).toEqual([]);
  fs.writeFileSync(gate, '');
  await ended();
});

test('a run that retries with the other session flag removes it once', async () => {
  const spawns = stubClaude(`if (n === 1) {
    process.stderr.write(process.argv.includes('--resume') ? 'No conversation found with session ID s1' : 'Session ID s1 is already in use');
    process.exit(1);
  }`);
  const removeRun = vi.spyOn(held, 'removeRun');
  await queueReport();
  run(REPORT);
  await ended();
  expect(spawns()).toHaveLength(2);
  expect(removeRun).toHaveBeenCalledTimes(1);
  expect(kept()).toEqual([]);
});

test('a coalesced batch waits as one in main and goes with its spawn', async () => {
  answer = 'sent';
  const spawns = stubClaude();
  const freeSlots = fillSlots();
  held.defer({ tabId: TAB, prompt: 'one', kind: 'job-notice', sessionId: 's1', cwd: tmp });
  held.defer({ tabId: TAB, prompt: 'two', kind: 'job-notice', sessionId: 's1', cwd: tmp });
  expect(await drain()).toEqual([{ tabId: TAB, delivered: 2, dropped: 0 }]);
  run(win.webContents.sent[0].prompt);
  reload();
  expect(await drain()).toEqual([]);
  expect(kept()).toEqual(['one', 'two']);
  freeSlots();
  await vi.waitFor(() => expect(kept()).toEqual([]));
  await ended();
  expect(spawns()).toHaveLength(1);
});

test('a failed spawn removes it, and the chat shows the error', async () => {
  stubClaude();
  await queueReport();
  run(REPORT, { sessionId: 's1\0' }); // spawn() throws on a null byte in an argument
  expect(kept()).toHaveLength(1);
  await ended();
  expect(errors().map((e) => e.payload.message)).toEqual([expect.stringContaining('spawn failed')]);
  expect(kept()).toEqual([]);
});

test('a refusal before the spawn removes it', async () => {
  const spawns = stubClaude();
  await queueReport();
  run(REPORT, { cwd: path.join(tmp, 'gone') });
  await ended();
  expect(errors().map((e) => e.payload.code)).toEqual(['spawn_cwd_missing']);
  expect(spawns()).toEqual([]);
  expect(kept()).toEqual([]);
});

test('a run on another agent CLI removes it at its spawn', async () => {
  const spawns = stubClaude();
  const models = require('../lib/claude/agentModelResolve.cjs');
  vi.spyOn(models, 'findEpicByClaudeSessionId').mockReturnValue({ claudeSessionId: 's1', agentCli: 'opencode', developLoop: false });
  vi.stubEnv('SM_AGENT_CLI_BIN_OPENCODE', process.env.SM_CLAUDE_BIN);
  vi.stubEnv('SM_AGENT_CLI_STATE_DIR', path.join(tmp, 'agent-cli'));
  const begin = vi.spyOn(require('../lib/chatInflight.cjs'), 'begin');
  const removeRun = vi.spyOn(held, 'removeRun');
  await queueReport();
  run(REPORT);
  await ended();
  vi.unstubAllEnvs();
  expect(spawns()).toEqual([expect.stringContaining(REPORT)]);
  expect(removeRun).toHaveBeenCalledTimes(1);
  // Right after the spawn, not when the run ends.
  expect(removeRun.mock.invocationCallOrder[0]).toBe(begin.mock.invocationCallOrder[0] + 1);
  expect(kept()).toEqual([]);
});

test('a prompt that the chat:run schema refuses removes it', async () => {
  const big = 'x'.repeat(101 * 1024);
  await queueReport(big);
  await expect(handlers.get('chat:run')({}, { tabId: TAB, sessionId: 's1', prompt: big, cwd: tmp })).rejects.toThrow(/100|102400/);
  expect(kept()).toEqual([]);
});
