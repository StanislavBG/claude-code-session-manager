/**
 * chatRunner-held-queue.test.cjs — a scheduler message answered 'queued' stays in the
 * held-turn store until chatRunner.run() gets it, its ticket is removed, or its window is gone.
 *
 * Run: timeout 120 npx vitest run src/main/__tests__/chatRunner-held-queue.test.cjs
 */
'use strict';

import { test, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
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
  ledger = require('../lib/feedback-remote/humanPromptLedger.cjs');
  cr.registerChatHandlers();
});

/** A window whose page answers every external send with 'queued'. */
function fakeWindow() {
  const webContents = new EventEmitter();
  Object.assign(webContents, {
    sent: [],
    crashed: false,
    isDestroyed: () => false,
    isCrashed: () => webContents.crashed,
    send: (channel, payload) => {
      if (channel !== 'chat:external-send') return;
      webContents.sent.push(payload);
      handlers.get('chat:external-send-result')({}, { requestId: payload.requestId, disposition: 'queued' });
    },
  });
  return { isDestroyed: () => false, webContents };
}

beforeEach(() => {
  process.env.SM_SCHEDULER_HOME = fs.mkdtempSync(path.join(tmp, 'sched-'));
  cr.__setExecutor(() => Promise.resolve());
  win = fakeWindow();
  cr.attachWindow(win);
});
afterEach(() => {
  vi.restoreAllMocks();
  cr.attachWindow(null);
  cr.__setExecutor(null);
  cr.__resetQueueForTests();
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
  expect(result).toEqual({ disposition: 'queued' });
}

test('its own turn removes it; other text and a silent run do not', async () => {
  await queueReport(`${REPORT}\n`);
  run('a human prompt', { origin: 'human' });
  run('/context', { silent: true, tabId: TAB });
  expect(kept()).toHaveLength(1);
  run(REPORT);
  expect(kept()).toEqual([]);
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
  expect(kept()).toEqual([]);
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

test('a run held for its worktree is looked up once', async () => {
  const removeSent = vi.spyOn(held, 'removeSent');
  let pending = true;
  vi.spyOn(mint, 'hasPendingEpicWorktree').mockImplementation(() => pending);
  vi.spyOn(mint, 'awaitPendingEpicWorktree').mockImplementation(async () => { pending = false; return null; });
  const executor = vi.fn(() => Promise.resolve());
  cr.__setExecutor(executor);
  run(REPORT);
  await vi.waitFor(() => expect(executor).toHaveBeenCalled());
  expect(removeSent).toHaveBeenCalledTimes(1);
});
