/**
 * chatRunner-report-notes.test.cjs — the unread notes of chatReportStore ride
 * the next chat turn and are acknowledged only when that turn completes.
 * Drives the REAL spawn path via a stub `claude` that logs its prompt.
 *
 * Run: timeout 120 npx vitest run src/main/__tests__/chatRunner-report-notes.test.cjs
 */

'use strict';

import { test, expect, beforeEach, afterEach, vi } from 'vitest';
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { writeClaudeStub } = require('../../../tests/helpers/claudeStub.cjs');

const REPORT = 'PLAN SETTLED: 101 VERIFIED, 102 REFUTED';
const NEEDS_INPUT = 'Did it.\n<<<SM_NEEDS_INPUT>>>\n{"questions":["Which one?"]}';
const TERMINAL = ['chat:run:complete', 'chat:run:needs-input', 'chat:run:error'];

const cr = require('../chatRunner.cjs');
const store = require('../lib/epic/chatReportStore.cjs');
const logs = require('../logs.cjs');
const amr = require('../lib/claude/agentModelResolve.cjs');

const ENV_KEYS = ['SM_SCHEDULER_HOME', 'SM_CLAUDE_BIN', 'SM_AGENT_CLI_BIN_OPENCODE', 'SM_AGENT_CLI_STATE_DIR'];
// Fresh per test: the stub of an earlier test can exit late, and its cleanup is keyed by tab id.
let SID;
let tmp;
let prevEnv;
let promptFile;
let sent;

beforeEach(() => {
  SID = crypto.randomUUID();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-chat-report-notes-'));
  prevEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  process.env.SM_SCHEDULER_HOME = path.join(tmp, 'sched');
  process.env.SM_AGENT_CLI_STATE_DIR = path.join(tmp, 'agent-cli');
  fs.mkdirSync(process.env.SM_SCHEDULER_HOME);
  promptFile = path.join(tmp, 'prompt.txt');
  sent = [];
  cr.attachWindow({
    isDestroyed: () => false,
    webContents: { isDestroyed: () => false, send: (channel, payload) => sent.push({ channel, payload }) },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  cr.__resetQueueForTests();
  cr.attachWindow(null);
  for (const k of ENV_KEYS) {
    if (prevEnv[k] === undefined) delete process.env[k];
    else process.env[k] = prevEnv[k];
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

function stub(event, { hang = false } = {}) {
  return writeClaudeStub({
    body: `__fs.writeFileSync(${JSON.stringify(promptFile)}, readPrompt());
${hang ? 'setInterval(() => {}, 1000);' : `process.stdout.write(${JSON.stringify(JSON.stringify(event))} + '\\n');`}`,
  });
}
const success = (result = 'ok') => ({ type: 'result', subtype: 'success', result });

const terminal = () => sent.find((e) => TERMINAL.includes(e.channel) && e.payload.tabId === SID);

/** One turn against `event`; resolves with the prompt the CLI received and the terminal channel. */
async function turn(prompt, event = success(), extra = {}) {
  process.env.SM_CLAUDE_BIN = stub(event);
  sent.length = 0;
  cr.run({ tabId: SID, sessionId: SID, prompt, cwd: tmp, resume: false, ...extra });
  await vi.waitFor(() => expect(terminal()).toBeTruthy(), { timeout: 10000 });
  return { got: fs.readFileSync(promptFile, 'utf8'), channel: terminal().channel };
}

const instructions = () => cr.turnInstructionFor(undefined, tmp, SID) + cr.CHAT_MODE_TRUTH_INSTRUCTION;

function openReport(handlerSlug = '103-report-handler', prompt = REPORT) {
  store.open({ cwd: tmp, epicId: SID, sessionId: SID, kind: 'settled', prompt, handlerSlug });
}
function notedReport() {
  openReport();
  store.markNoted('103-report-handler', 'Queued PRD 104.');
}
const unread = () => store.notesFor(SID).ids.length;

test('no notes: the full prompt is byte-identical to instructions + prompt', async () => {
  const { got } = await turn('hello');
  expect(got).toBe(`${instructions()}hello`);
});

test('notes sit between the instructions and the prompt, and a complete turn acknowledges them', async () => {
  notedReport();
  openReport('105-report-handler', 'another report');
  const { text } = store.notesFor(SID);
  const { got, channel } = await turn('hello');
  expect(channel).toBe('chat:run:complete');
  expect(got.startsWith(instructions())).toBe(true);
  expect(got.endsWith('\n\nhello')).toBe(true);
  expect(got.slice(instructions().length)).toContain(text);
  expect(got).toContain('Queued PRD 104.');
  expect(got).toContain('Do not act on that report.');
  expect(unread()).toBe(0);
  // The renderer still recovers the human's words, so the feed does not show the turn twice.
  const { splitInjectedPreamble } = await import('../../renderer/lib/promptPreamble.ts');
  expect(splitInjectedPreamble(got).body).toBe('hello');
});

test('a needs-input turn acknowledges the notes', async () => {
  notedReport();
  const { channel } = await turn('hello', success(NEEDS_INPUT));
  expect(channel).toBe('chat:run:needs-input');
  expect(unread()).toBe(0);
});

test('a turn that carries the open report has no do-not-act note for it', async () => {
  openReport();
  const { got } = await turn(`Report:\n${REPORT}`);
  expect(got).toBe(`${instructions()}Report:\n${REPORT}`);
});

test('an error leaves the notes for the next turn', async () => {
  notedReport();
  const { channel } = await turn('hello', { type: 'result', subtype: 'error_during_execution' });
  expect(channel).toBe('chat:run:error');
  expect(unread()).toBe(1);
});

test('a cancelled turn leaves the notes for the next turn', async () => {
  notedReport();
  process.env.SM_CLAUDE_BIN = stub(null, { hang: true });
  cr.run({ tabId: SID, sessionId: SID, prompt: 'hello', cwd: tmp, resume: false });
  await vi.waitFor(() => expect(fs.readFileSync(promptFile, 'utf8')).toContain('Queued PRD 104.'), { timeout: 10000 });
  cr.cancel(SID);
  await vi.waitFor(() => expect(terminal()).toBeTruthy(), { timeout: 10000 });
  expect(terminal()).toMatchObject({ channel: 'chat:run:error', payload: { message: 'run cancelled' } });
  expect(unread()).toBe(1);
});

test('a silent probe neither reads nor acknowledges notes', async () => {
  notedReport();
  const read = vi.spyOn(store, 'notesFor');
  const ack = vi.spyOn(store, 'ackNotes');
  process.env.SM_CLAUDE_BIN = stub(success());
  await new Promise((resolve, reject) => {
    cr.run({
      tabId: SID, sessionId: SID, prompt: '/context', cwd: tmp, resume: false, silent: true,
      onSilentResult: resolve, onSilentError: (m) => reject(new Error(m)),
    });
  });
  expect(fs.readFileSync(promptFile, 'utf8')).not.toContain('Queued PRD 104.');
  expect(read).not.toHaveBeenCalled();
  expect(ack).not.toHaveBeenCalled();
});

test('a store read failure is logged and the turn still runs', async () => {
  const log = vi.spyOn(logs, 'writeLine').mockImplementation(() => {});
  vi.spyOn(store, 'notesFor').mockImplementation(() => { throw new Error('read broke'); });
  const { got, channel } = await turn('hello');
  expect(channel).toBe('chat:run:complete');
  expect(got).toBe(`${instructions()}hello`);
  expect(log.mock.calls.some(([l]) => l.message.includes('read broke'))).toBe(true);
});

test('a store write failure is logged and the turn still completes', async () => {
  notedReport();
  const log = vi.spyOn(logs, 'writeLine').mockImplementation(() => {});
  vi.spyOn(store, 'ackNotes').mockImplementation(() => { throw new Error('write broke'); });
  const { channel } = await turn('hello');
  expect(channel).toBe('chat:run:complete');
  expect(log.mock.calls.some(([l]) => l.message.includes('write broke'))).toBe(true);
});

test('a non-Claude agent-CLI turn carries and acknowledges the notes too', async () => {
  notedReport();
  vi.spyOn(amr, 'findEpicByClaudeSessionId')
    .mockReturnValue({ claudeSessionId: SID, agentCli: 'opencode', developLoop: false });
  const fixture = path.join(__dirname, '..', 'lib', 'agent-cli', '__tests__', 'fixtures', 'opencode-run.jsonl');
  process.env.SM_AGENT_CLI_BIN_OPENCODE = writeClaudeStub({
    body: `__fs.writeFileSync(${JSON.stringify(promptFile)}, __fs.readFileSync(0, 'utf8'));
process.stdout.write(__fs.readFileSync(${JSON.stringify(fixture)}, 'utf8'));`,
  });
  cr.run({ tabId: SID, sessionId: SID, prompt: 'hello', cwd: tmp, resume: false });
  await vi.waitFor(() => expect(terminal()).toBeTruthy(), { timeout: 10000 });
  expect(terminal().channel).toBe('chat:run:complete');
  expect(fs.readFileSync(promptFile, 'utf8')).toContain('Queued PRD 104.');
  expect(unread()).toBe(0);
});
