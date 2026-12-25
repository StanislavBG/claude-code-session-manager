/**
 * chatRunOrigin.test.cjs — chat:run `origin` gates what reaches the human
 * prompt ledger: only an explicit 'human' is auto-approve evidence.
 *
 * Run: timeout 300 npx vitest run src/main/__tests__/chatRunOrigin.test.cjs
 */

'use strict';

import { test, expect, beforeAll, afterAll, beforeEach, describe } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let tmpHome;
let originalHome;
let cr;
let ledger;
let schemas;
const handlers = {};
const fakeIpc = { handle: (ch, fn) => { handlers[ch] = fn; }, on: () => {} };

const PROMPT = 'please ask the other project to add the widget export feature';

beforeAll(() => {
  originalHome = process.env.HOME;
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-chatrunorigin-home-'));
  process.env.HOME = tmpHome;
  // chatRunner destructures ipcMain from electron at load; stub it so the
  // chat:run handler can be captured and called.
  const Module = require('node:module');
  const realLoad = Module._load;
  Module._load = function (request, ...rest) {
    if (request === 'electron') return { ipcMain: fakeIpc, app: {}, BrowserWindow: {} };
    return realLoad.call(this, request, ...rest);
  };
  try { cr = require('../chatRunner.cjs'); } finally { Module._load = realLoad; }
  ledger = require('../lib/feedback-remote/humanPromptLedger.cjs');
  ({ schemas } = require('../ipcSchemas.cjs'));
});

afterAll(() => {
  process.env.HOME = originalHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

beforeEach(() => ledger._resetForTests());

test("origin 'human' is recorded and findable", () => {
  cr.noteChatRunOrigin({ sessionId: 's1', prompt: PROMPT, origin: 'human' });
  expect(ledger.findHumanPromptContaining('s1', PROMPT)).not.toBeNull();
});

test.each(['external', 'inbound-proposal', undefined])('origin %s is not recorded', (origin) => {
  cr.noteChatRunOrigin({ sessionId: 's2', prompt: PROMPT, origin });
  expect(ledger.findHumanPromptContaining('s2', PROMPT)).toBeNull();
});

test('chatRun schema accepts known origins and rejects others', () => {
  const base = { tabId: 't', sessionId: 's', prompt: 'hi', cwd: '/tmp' };
  for (const origin of ['human', 'external', 'inbound-proposal']) {
    expect(schemas.chatRun.safeParse({ ...base, origin }).success).toBe(true);
  }
  expect(schemas.chatRun.safeParse(base).success).toBe(true);
  expect(schemas.chatRun.safeParse({ ...base, origin: 'admin' }).success).toBe(false);
});

test('turnInstructionFor: scheduler, auto-started inbound, hand-approved inbound, human', () => {
  expect(cr.turnInstructionFor('scheduler', tmpHome, 'x')).toBe(cr.SCHEDULER_TURN_INSTRUCTION);
  expect(cr.turnInstructionFor('inbound-proposal', tmpHome, 'unknown')).toBe(cr.STOP_SIGNAL_INSTRUCTION);
  expect(cr.turnInstructionFor('human', tmpHome, 'x')).toBe(cr.STOP_SIGNAL_INSTRUCTION);
  expect(cr.turnInstructionFor(undefined, tmpHome, 'x')).toBe(cr.STOP_SIGNAL_INSTRUCTION);
});

test('chat:run handler passes origin through to run()', async () => {
  const seen = [];
  cr.__setExecutor((job) => { seen.push(job.origin); return Promise.resolve(); });
  try {
    cr.registerChatHandlers();
    await handlers['chat:run']({}, { tabId: 'to', sessionId: 'so', prompt: 'p', cwd: '/tmp', origin: 'inbound-proposal' });
    await new Promise((r) => setTimeout(r, 20));
  } finally {
    cr.__setExecutor(null);
  }
  expect(seen).toContain('inbound-proposal');
});

test('turnInstructionFor: scheduler turn on an auto-started Epic with no PRDs gets the plan instruction', () => {
  const { opsPath } = require('../lib/opsOwnership.cjs');
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-chatrunorigin-proj-'));
  try {
    const file = opsPath(proj, 'prompt-sessions', 'active-index.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ sessions: {
      a: { id: 'a', tag: 'bug', claudeSessionId: 'cs-a', source: { producer: 'cross-project-feedback', autoApprove: { ground: 'x' } } },
    } }));
    const plan = cr.turnInstructionFor('scheduler', proj, 'cs-a');
    expect(plan).not.toBe(cr.SCHEDULER_TURN_INSTRUCTION);
    expect(plan).toContain('started automatically');
    const prd = opsPath(proj, 'scheduler', 'epics', 'a', 'prds', '01-x.md');
    fs.mkdirSync(path.dirname(prd), { recursive: true });
    fs.writeFileSync(prd, '# x');
    expect(cr.turnInstructionFor('scheduler', proj, 'cs-a')).toBe(cr.SCHEDULER_TURN_INSTRUCTION);
  } finally {
    fs.rmSync(proj, { recursive: true, force: true });
  }
});

test("shouldFollowUp: only 'inbound-proposal'; scheduler never follows up", () => {
  expect(cr.shouldFollowUp('inbound-proposal')).toBe(true);
  for (const o of ['scheduler', 'human', 'external', undefined]) expect(cr.shouldFollowUp(o)).toBe(false);
});

test("origin 'question-reply' records the answer, never the agent's question text", () => {
  const question = 'Should I turn on the Tasks switch for this project now?';
  const answer = 'yes please turn it on for this project';
  const prompt = `${question}\n\n${answer}`;
  cr.noteChatRunOrigin({
    sessionId: 's3', prompt, origin: 'question-reply',
    questionReply: { questions: [question], answers: [{ kind: 'answer', text: answer }] },
  });
  expect(ledger.findHumanPromptContaining('s3', answer)).not.toBeNull();
  expect(ledger.findHumanPromptContaining('s3', question)).toBeNull();
  expect(ledger.findHumanPromptContaining('s3', prompt)).toBeNull();

  cr.noteChatRunOrigin({
    sessionId: 's4', prompt: 'x', origin: 'question-reply',
    questionReply: { questions: [question], answers: [{ kind: 'answer', text: 'yes' }] },
  });
  expect(ledger.findHumanWords('s4', question)).toMatchObject({ via: 'answer', text: 'yes' });
});

test('an Approve click passes the chatRun schema and counts as the human\'s words', () => {
  const question = 'Should I turn on the Tasks switch for this project now?';
  const parsed = schemas.chatRun.parse({
    tabId: 't', sessionId: 's5', prompt: 'x', cwd: '/tmp', origin: 'question-reply',
    questionReply: { questions: [question], answers: [{ kind: 'approve' }] },
  });
  cr.noteChatRunOrigin(parsed);
  expect(ledger.findHumanWords('s5', question)).toMatchObject({ via: 'approve' });
});

describe("origin 'inbound-proposal': the owner's Approve press", () => {
  const ask = 'Approve the plan to publish the TikTok episode page today.';
  const note = 'Use the second cover image instead, please.';
  const APPROVE = 'Approved. Go ahead with what you proposed.';
  const plan = 'Delete the old staging bucket after the upload finishes.';
  const base = { tabId: 't', cwd: '/tmp', origin: 'inbound-proposal', prompt: `${ask}\n\n${plan}\n\nOwner correction: ${note}` };
  const press = (sessionId, answer) => cr.noteChatRunOrigin(schemas.chatRun.parse({
    ...base, sessionId, questionReply: { questions: [ask], answers: [answer] },
  }));

  test('records the ask, the Approve text and the comment, and nothing else', () => {
    press('p1', { kind: 'approve', note });
    expect(ledger.findHumanWords('p1', ask)).toMatchObject({ via: 'approve', question: ask });
    expect(ledger.findHumanWords('p1', APPROVE)).toMatchObject({ via: 'approve', question: ask });
    expect(ledger.findHumanWords('p1', note)).toMatchObject({ via: 'approve', text: note });
    expect(ledger.findHumanPromptContaining('p1', note)).not.toBeNull();
    for (const text of [ask, APPROVE, plan, base.prompt]) expect(ledger.findHumanPromptContaining('p1', text)).toBeNull();
    for (const text of [plan, base.prompt]) expect(ledger.findHumanWords('p1', text)).toBeNull();
  });

  test('without a comment no typed prompt is recorded', () => {
    press('p2', { kind: 'approve' });
    expect(ledger.findHumanWords('p2', ask)).toMatchObject({ via: 'approve', text: APPROVE });
    expect(ledger.__entryCountForTest('p2')).toBe(0);
  });

  test('an automatic approval (no questionReply) records nothing', () => {
    cr.noteChatRunOrigin({ ...base, sessionId: 'p3' });
    for (const text of [ask, APPROVE, note, plan]) expect(ledger.findHumanWords('p3', text)).toBeNull();
    expect(ledger.__entryCountForTest('p3')).toBe(0);
  });
});

test('chatRun schema: question-reply needs a matching questionReply', () => {
  const base = { tabId: 't', sessionId: 's', prompt: 'hi', cwd: '/tmp' };
  const qr = { questions: ['q1?', 'q2?'], answers: [{ kind: 'answer', text: 'yes' }, { kind: 'delegate' }] };
  expect(schemas.chatRun.safeParse({ ...base, origin: 'question-reply', questionReply: qr }).success).toBe(true);
  expect(schemas.chatRun.safeParse({ ...base, origin: 'question-reply' }).success).toBe(false);
  expect(schemas.chatRun.safeParse({ ...base, origin: 'question-reply', questionReply: { ...qr, answers: qr.answers.slice(1) } }).success).toBe(false);
  expect(schemas.chatRun.safeParse({ ...base, origin: 'question-reply', questionReply: { ...qr, extra: 1 } }).success).toBe(false);
});

describe('replyTo: the last finished turn', () => {
  const ASK = "Turn on Bilko's 'Scripts may run Tasks' switch.";
  beforeEach(() => cr.__resetLastTurnForTests());
  const replyToOf = (sid, prompt) => {
    cr.noteChatRunOrigin({ sessionId: sid, prompt, origin: 'human' });
    const r = ledger.findHumanWords(sid, prompt);
    return r ? r.replyTo : null;
  };

  test('recorded after a success turn', () => {
    cr.noteTurnResult({ sessionId: 'r1', silent: false, subtype: 'success', text: ASK });
    expect(replyToOf('r1', 'do it')).toBe(ASK);
  });

  test('keeps the LAST chars of a long turn', () => {
    const long = 'x'.repeat(30000) + ASK;
    cr.noteTurnResult({ sessionId: 'r2', subtype: 'success', text: long });
    const got = replyToOf('r2', 'do it');
    expect(got.endsWith(ASK)).toBe(true);
    expect(got.length).toBe(ledger.MAX_TEXT_CHARS);
  });

  test.each([
    ['silent probe', { silent: true, subtype: 'success', text: 'probe' }],
    ['error result', { subtype: 'error_during_execution', text: 'boom' }],
    ['needs-input result', { subtype: 'success', text: 'NEEDS_INPUT' }],
  ])('not updated by a %s', (_n, ev) => {
    if (ev.text === 'NEEDS_INPUT') ev = { ...ev, text: `asking\n${cr.STOP_SENTINEL}\n{"questions":["which?"]}` };
    cr.noteTurnResult({ sessionId: 'r3', subtype: 'success', text: ASK });
    cr.noteTurnResult({ sessionId: 'r3', ...ev });
    expect(replyToOf('r3', 'do it')).toBe(ASK);
  });

  test.each(['external', 'question-reply', undefined])('origin %s records no replyTo', (origin) => {
    cr.noteTurnResult({ sessionId: 'r4', subtype: 'success', text: ASK });
    cr.noteChatRunOrigin({ sessionId: 'r4', prompt: 'do it', origin });
    expect(ledger.findHumanWords('r4', 'do it')).toBeNull();
  });
});
