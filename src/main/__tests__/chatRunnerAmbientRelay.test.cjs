/**
 * chatRunnerAmbientRelay — an Ambient Agent voice send (relay 'ambient') is the
 * owner's own words: broadcast tagged humanRelay, logged human.message via
 * 'ambient-voice', and recorded in the human-prompt ledger like a composer submit.
 */
'use strict';

import { describe, test, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
const Module = require('node:module');

const handlers = new Map();
let cr; let sent; let ledger; let eventLog; let store; let agentOps; let logs;

beforeAll(() => {
  const electronPath = require.resolve('electron');
  const em = new Module(electronPath);
  em.filename = electronPath; em.loaded = true;
  em.exports = { ipcMain: { handle: (ch, fn) => handlers.set(ch, fn), on() {} } };
  require.cache[electronPath] = em;
  cr = require('../chatRunner.cjs');
  ledger = require('../lib/feedback-remote/humanPromptLedger.cjs');
  eventLog = require('../lib/epic/epicEventLog.cjs');
  store = require('../lib/feedback-remote/needsYouStore.cjs');
  agentOps = require('../lib/agentOps/agentOps.cjs');
  logs = require('../logs.cjs');
  cr.registerChatHandlers();
});

beforeEach(() => {
  vi.useFakeTimers();
  sent = [];
  ledger._resetForTests();
  // Never the real needs-you.json: every owner message clears the session's notes.
  vi.spyOn(store, 'clearSessionNotes').mockResolvedValue(0);
  cr.attachWindow({
    isDestroyed: () => false,
    webContents: { isDestroyed: () => false, send: (channel, payload) => sent.push({ channel, payload }) },
  });
});

afterEach(() => {
  cr.attachWindow(null);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const report = (p) => handlers.get('chat:external-send-result')({}, p);

test('broadcast carries humanRelay only for relay ambient', async () => {
  cr.enqueueExternalPrompt('t-a', 'open the burrow', { relay: 'ambient' });
  cr.enqueueExternalPrompt('t-b', 'x', { relay: 'web-remote' });
  cr.enqueueExternalPrompt('t-c', 'y', { relay: 'admin-api' });
  cr.enqueueExternalPrompt('t-d', 'z');
  expect(sent[0].payload.humanRelay).toBe('ambient');
  for (const s of sent.slice(1)) expect('humanRelay' in s.payload).toBe(false);
  for (const s of sent) await report({ requestId: s.payload.requestId, disposition: 'refused' });
});

test('recordHumanMessage maps ambient to via ambient-voice, else desktop', () => {
  const spy = vi.spyOn(eventLog, 'appendEpicEvent').mockResolvedValue(null);
  cr.recordHumanMessage({ cwd: '/c', sessionId: 's', prompt: 'hi there', origin: 'human', relay: 'ambient' });
  cr.recordHumanMessage({ cwd: '/c', sessionId: 's', prompt: 'hi there', origin: 'human' });
  expect(spy.mock.calls[0][2]).toMatchObject({ kind: 'human.message', via: 'ambient-voice' });
  expect(spy.mock.calls[1][2]).toMatchObject({ kind: 'human.message', via: 'desktop' });
});

test('two ids: an ambient message goes to the session that has the chat id', () => {
  const resolve = require('../lib/claude/agentModelResolve.cjs');
  vi.spyOn(resolve, 'findEpicByClaudeSessionId').mockImplementation((cwd, chat) => (cwd === '/c' && chat === 'chat-1' ? { id: 'session-1' } : null));
  const spy = vi.spyOn(eventLog, 'appendEpicEvent').mockResolvedValue(null);
  cr.recordHumanMessage({ cwd: '/c', sessionId: 'chat-1', prompt: 'hi there', origin: 'human', relay: 'ambient' });
  expect(spy.mock.calls[0]).toMatchObject(['/c', 'session-1', { kind: 'human.message', via: 'ambient-voice', sessionId: 'chat-1' }]);
});

test('refused / no-window ambient sends leave no relay note and no ledger entry', async () => {
  const p = cr.enqueueExternalPrompt('t-r', 'please ship the release now', { relay: 'ambient' });
  expect(cr.__relayNoteCount('t-r', 'please ship the release now')).toBe(1);
  await report({ requestId: sent[0].payload.requestId, disposition: 'refused', reason: 'completed' });
  await p;
  expect(cr.__relayNoteCount('t-r', 'please ship the release now')).toBe(0);
  cr.attachWindow(null);
  await cr.enqueueExternalPrompt('t-r', 'please ship the release now', { relay: 'ambient' });
  expect(cr.__relayNoteCount('t-r', 'please ship the release now')).toBe(0);
  expect(ledger.findHumanPromptContaining('s-r', 'please ship the release now')).toBeFalsy();
});

test('admin route keeps relay admin-api and its schema cannot claim human origin', () => {
  const { schemas } = require('../ipcSchemas.cjs');
  const keys = Object.keys(schemas.chatExternalSend.shape);
  expect(keys).not.toContain('relay');
  expect(keys).not.toContain('origin');
  expect(keys).not.toContain('humanRelay');
  const src = require('node:fs').readFileSync(require.resolve('../chatRunner.cjs'), 'utf8');
  expect(src).toMatch(/enqueueExternalPrompt\(body\.tabId, body\.prompt, \{ relay: 'admin-api' \}\)/);
});

test('origin human (renderer ambient send) lands in the human-prompt ledger', () => {
  const text = 'move the voice demo to tomorrow morning please';
  cr.noteChatRunOrigin({ sessionId: 's-amb', prompt: text, origin: 'human' });
  expect(ledger.findHumanPromptContaining('s-amb', text)).toBeTruthy();
});

describe("an owner message clears the session's Needs you note", () => {
  const MSG = { cwd: '/c', sessionId: 'chat-9', prompt: 'hi there' };
  let prevDeps; let append;

  beforeEach(() => {
    prevDeps = agentOps.getAgentOpsDeps();
    append = vi.spyOn(eventLog, 'appendEpicEvent').mockResolvedValue(null);
  });
  afterEach(() => {
    agentOps.setAgentOpsDeps(prevDeps);
    cr.__setExecutor(null);
    cr.__resetQueueForTests();
  });

  test.each([
    ['typed on the desktop', { origin: 'human' }],
    ['a card answer', { origin: 'question-reply' }],
    ['voice', { origin: 'human', relay: 'ambient' }],
    ['the phone', { origin: 'external', relay: 'web-remote' }],
  ])('%s clears it', (_name, from) => {
    cr.recordHumanMessage({ ...MSG, ...from });
    expect(store.clearSessionNotes.mock.calls).toEqual([[{ sessionId: 'chat-9' }]]);
  });

  test.each([
    ['a scheduler prompt', { origin: 'scheduler' }],
    ["another project's message", { origin: 'inbound-proposal' }],
    ['an admin API send', { origin: 'external', relay: 'admin-api' }],
    ['an untagged external send', { origin: 'external' }],
    ['a prompt with no origin', {}],
    ['a boot re-send', { origin: 'human', bootRecovery: true }],
  ])('%s does not', (_name, from) => {
    cr.recordHumanMessage({ ...MSG, ...from });
    expect(store.clearSessionNotes).not.toHaveBeenCalled();
  });

  test('through run(): a silent probe does not clear it, a typed prompt does', () => {
    cr.__setExecutor(() => new Promise(() => {}));
    cr.run({ ...MSG, tabId: 't-probe', sessionId: 's-probe', origin: 'human', resume: true, silent: true });
    expect(store.clearSessionNotes).not.toHaveBeenCalled();
    cr.run({ ...MSG, tabId: 't-typed', sessionId: 's-typed', origin: 'human', resume: true });
    expect(store.clearSessionNotes.mock.calls).toEqual([[{ sessionId: 's-typed' }]]);
  });

  test('the window is told only when a note was cleared', async () => {
    const onNeedsYouChanged = vi.fn();
    agentOps.setAgentOpsDeps({ onNeedsYouChanged });
    cr.recordHumanMessage({ ...MSG, origin: 'human' });
    await vi.advanceTimersByTimeAsync(0);
    expect(onNeedsYouChanged).not.toHaveBeenCalled();
    store.clearSessionNotes.mockResolvedValue(1);
    cr.recordHumanMessage({ ...MSG, origin: 'human' });
    await vi.advanceTimersByTimeAsync(0);
    expect(onNeedsYouChanged).toHaveBeenCalledTimes(1);
  });

  test('without onNeedsYouChanged a cleared note is not an error', async () => {
    const write = vi.spyOn(logs, 'writeLine').mockImplementation(() => {});
    agentOps.setAgentOpsDeps({});
    store.clearSessionNotes.mockResolvedValue(1);
    cr.recordHumanMessage({ ...MSG, origin: 'human' });
    await vi.advanceTimersByTimeAsync(0);
    expect(write).not.toHaveBeenCalled();
  });

  test.each([
    ['a rejected clear', () => store.clearSessionNotes.mockRejectedValue(new Error('disk full'))],
    ['a clear that throws', () => store.clearSessionNotes.mockImplementation(() => { throw new Error('disk full'); })],
  ])('%s is logged and the message is still recorded', async (_name, arrange) => {
    const write = vi.spyOn(logs, 'writeLine').mockImplementation(() => {});
    arrange();
    cr.recordHumanMessage({ ...MSG, origin: 'human' });
    await vi.advanceTimersByTimeAsync(0);
    expect(append).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0][0]).toMatchObject({ scope: 'chatRunner', level: 'warn' });
    expect(write.mock.calls[0][0].message).toContain('disk full');
  });

  test('a clear that never settles does not hold the message back', () => {
    store.clearSessionNotes.mockReturnValue(new Promise(() => {}));
    cr.recordHumanMessage({ ...MSG, origin: 'human' });
    expect(append).toHaveBeenCalledTimes(1);
  });
});
