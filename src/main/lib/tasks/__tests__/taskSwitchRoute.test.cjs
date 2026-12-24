/**
 * taskSwitchRoute.test.cjs — POST /admin/tasks/switch (lib/tasks/taskSwitchRoute.cjs)
 * over the REAL switch store (tmp SM_SCHEDULER_HOME) and the REAL
 * humanPromptLedger; project resolution, audit and clock injected.
 *
 * Run: timeout 300 npx vitest run src/main/lib/tasks/__tests__/taskSwitchRoute.test.cjs
 */
'use strict';

import { test, expect, describe, beforeEach, afterEach, vi } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const taskSwitch = require('../taskSwitch.cjs');
const sessionSlots = require('../../scheduler/sessionSlots.cjs');
const humanPromptLedger = require('../../feedback-remote/humanPromptLedger.cjs');
const { registerTaskSwitchRoute, quoteNamesTaskSwitch } = require('../taskSwitchRoute.cjs');
const { registerAdminRoute } = require('../taskAdminRoutes.cjs');

const SID = 'chat-session-1';
const QUOTE = "please turn on 'Scripts may run Tasks' for this project";

function fakeReq(body) {
  const req = new EventEmitter();
  req.setTimeout = () => {};
  req.destroy = () => {};
  setImmediate(() => {
    req.emit('data', Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)));
    req.emit('end');
  });
  return req;
}

function fakeRes() {
  const res = new EventEmitter();
  res.status = null;
  res.body = null;
  res.writeHead = (s) => { res.status = s; };
  res.end = (b) => { res.body = JSON.parse(b); };
  return res;
}

let schedHome;
let prevSchedHome;
let own;
let other;
let audit;
let reserveSpy;
let clock;
let handler;
let ctxFn;

function register(extra = {}) {
  const handlers = new Map();
  registerTaskSwitchRoute({ registerRoute: (m, p, h) => handlers.set(`${m} ${p}`, h) }, {
    resolveProjectContext: (o) => ctxFn(o),
    resolveProjectRoot: (c) => {
      if (!path.isAbsolute(c)) throw new Error('cwd must be absolute');
      return c.startsWith(own) ? own : c.startsWith(other) ? other : c;
    },
    appendAuditEvent: audit,
    now: () => clock,
    ...extra,
  });
  handler = handlers.get('POST /admin/tasks/switch');
}

async function call(body) {
  const res = fakeRes();
  await handler(fakeReq(body), res);
  return res;
}

function seed(text, at) {
  humanPromptLedger.recordHumanPrompt(SID, text, at);
}

beforeEach(() => {
  schedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-taskswitchroute-sched-'));
  prevSchedHome = process.env.SM_SCHEDULER_HOME;
  process.env.SM_SCHEDULER_HOME = schedHome;
  own = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-own-proj-'));
  other = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-other-')), 'burrow-app');
  fs.mkdirSync(other);
  taskSwitch._resetForTests();
  humanPromptLedger._resetForTests();
  audit = vi.fn();
  reserveSpy = vi.spyOn(sessionSlots, 'setInteractiveReserve').mockImplementation((on) => !!on);
  clock = Date.now() + 60_000;
  ctxFn = () => ({ cwd: own, epicId: 'e1', epicCwd: own, source: 'epic-index' });
  register();
});

afterEach(() => {
  vi.restoreAllMocks();
  if (prevSchedHome === undefined) delete process.env.SM_SCHEDULER_HOME;
  else process.env.SM_SCHEDULER_HOME = prevSchedHome;
  taskSwitch._resetForTests();
  humanPromptLedger._resetForTests();
});

function expectNoWrite() {
  expect(taskSwitch.getTaskSwitch(own).changedAt).toBe(null);
  expect(taskSwitch.getTaskSwitch(other).changedAt).toBe(null);
  expect(audit).not.toHaveBeenCalled();
}

describe('quoteNamesTaskSwitch', () => {
  test.each([
    'Scripts may run Tasks',
    'turn on scripts may run tasks',
    "'Script may Run Tasks' that is",
    'scripts can run tasks',
    '“Scripts-may-run-Tasks”',
    'SCRIPTS_MAY_RUN_TASKS please',
    'enable "scripts   may run task"',
  ])('true for %s', (q) => { expect(quoteNamesTaskSwitch(q)).toBe(true); });

  test.each([
    'run the tasks',
    'scripts',
    'let the scripts run',
    'myscripts may run tasks',
    'scripts may run tasksfoo',
    '',
  ])('false for %s', (q) => { expect(quoteNamesTaskSwitch(q)).toBe(false); });

  test('false for a non-string', () => { expect(quoteNamesTaskSwitch(null)).toBe(false); });
});

describe('POST /admin/tasks/switch', () => {
  test('is registered by taskAdminRoutes.registerAdminRoute', () => {
    const routes = [];
    registerAdminRoute({ registerRoute: (m, p) => routes.push(`${m} ${p}`) });
    expect(routes).toContain('POST /admin/tasks/switch');
  });

  test.each([
    [{}],
    [{ enabled: 'yes', humanRequestQuote: QUOTE, originClaudeSessionId: SID }],
    [{ enabled: true, humanRequestQuote: '', originClaudeSessionId: SID }],
    [{ enabled: true, humanRequestQuote: 'x'.repeat(2001), originClaudeSessionId: SID }],
    [{ enabled: true, humanRequestQuote: QUOTE, originClaudeSessionId: '' }],
    [{ enabled: true, humanRequestQuote: QUOTE, originClaudeSessionId: 's'.repeat(129) }],
    [{ enabled: true, humanRequestQuote: QUOTE, originClaudeSessionId: SID, extra: 1 }],
    ['not json'],
  ])('400 invalid_request for a bad body %#', async (body) => {
    seed(QUOTE, clock - 1000);
    const res = await call(body);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_request');
    expectNoWrite();
  });

  test('400 when cwd is not a project root', async () => {
    seed(QUOTE, clock - 1000);
    const res = await call({ enabled: true, humanRequestQuote: QUOTE, originClaudeSessionId: SID, cwd: path.join(own, 'sub') });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_request');
    expectNoWrite();
  });

  test('400 when no target project resolves', async () => {
    ctxFn = () => ({ cwd: null, epicId: null, epicCwd: null, source: 'cwd' });
    seed(QUOTE, clock - 1000);
    const res = await call({ enabled: true, humanRequestQuote: QUOTE, originClaudeSessionId: SID });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_request');
    expectNoWrite();
  });

  test('403 human_request_unverified when the quote is not in a human prompt of this session', async () => {
    seed('something else entirely, nothing about switches', clock - 1000);
    humanPromptLedger.recordHumanPrompt('another-session', QUOTE, clock - 1000);
    const res = await call({ enabled: true, humanRequestQuote: QUOTE, originClaudeSessionId: SID });
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ ok: false, error: 'human_request_unverified' });
    expect(typeof res.body.reason).toBe('string');
    expectNoWrite();
    expect(reserveSpy).not.toHaveBeenCalled();
  });

  test('words that name neither the switch nor the project are accepted for the requested project', async () => {
    const q = 'please go ahead and set this up over there too';
    seed(q, clock - 1000);
    const res = await call({ enabled: true, humanRequestQuote: q, originClaudeSessionId: SID, cwd: other });
    expect(res.status).toBe(200);
    expect(res.body.cwd).toBe(path.resolve(other));
    expect(taskSwitch.getTaskSwitch(other).enabled).toBe(true);
    expect(taskSwitch.getTaskSwitch(own).changedAt).toBe(null);
  });

  test('200: writes with agent attribution, audits once, syncs the reserve', async () => {
    const at = clock - 1000;
    seed(`hey, ${QUOTE}, thanks`, at);
    const res = await call({ enabled: true, humanRequestQuote: QUOTE, originClaudeSessionId: SID });
    expect(res.status).toBe(200);
    const words = `hey, ${QUOTE}, thanks`;
    const by = { via: 'agent', claudeSessionId: SID, quote: words, promptAt: new Date(at).toISOString() };
    const entry = taskSwitch.getTaskSwitch(own);
    expect(entry.enabled).toBe(true);
    expect(entry.by).toEqual(by);
    expect(res.body).toEqual({
      ok: true,
      cwd: path.resolve(own),
      enabled: true,
      changedAt: entry.changedAt,
      by,
      previous: { enabled: false, by: null },
    });
    expect(audit).toHaveBeenCalledTimes(1);
    expect(audit).toHaveBeenCalledWith('task_switch_changed', { cwd: path.resolve(own), enabled: true, via: 'agent', claudeSessionId: SID, quote: QUOTE, humanText: words, humanVia: 'prompt', question: null });
    expect(reserveSpy).toHaveBeenCalledTimes(1);
    expect(reserveSpy).toHaveBeenLastCalledWith(true);
  });

  test('a second call with the same quote is refused 409 and writes nothing', async () => {
    seed(QUOTE, Date.now() - 1000);
    clock = Date.now();
    expect((await call({ enabled: true, humanRequestQuote: QUOTE, originClaudeSessionId: SID })).status).toBe(200);
    const before = taskSwitch.getTaskSwitch(own);
    audit.mockClear();
    const res = await call({ enabled: false, humanRequestQuote: QUOTE, originClaudeSessionId: SID });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ ok: false, error: 'request_older_than_switch' });
    expect(typeof res.body.reason).toBe('string');
    expect(taskSwitch.getTaskSwitch(own)).toEqual(before);
    expect(audit).not.toHaveBeenCalled();
  });

  test('409 when a UI click came after the human prompt', async () => {
    seed(QUOTE, Date.now() - 5000);
    taskSwitch.setTaskSwitch(own, true, { via: 'ui' });
    const before = taskSwitch.getTaskSwitch(own);
    const res = await call({ enabled: false, humanRequestQuote: QUOTE, originClaudeSessionId: SID });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('request_older_than_switch');
    expect(taskSwitch.getTaskSwitch(own)).toEqual(before);
    expect(audit).not.toHaveBeenCalled();
  });

  test('a newer prompt can turn it off and reports the previous state; same value re-stamps', async () => {
    taskSwitch.setTaskSwitch(own, true, { via: 'ui' });
    const offQuote = "now switch off 'Scripts may run Tasks' here";
    seed(offQuote, Date.now() + 1000);
    clock = Date.now() + 2000;
    const res = await call({ enabled: false, humanRequestQuote: offQuote, originClaudeSessionId: SID });
    expect(res.status).toBe(200);
    expect(res.body.enabled).toBe(false);
    expect(res.body.previous).toEqual({ enabled: true, by: { via: 'ui' } });
    expect(reserveSpy).toHaveBeenLastCalledWith(false);

    const again = 'confirm scripts can run tasks stays off please';
    seed(again, Date.now() + 5000);
    clock = Date.now() + 6000;
    const res2 = await call({ enabled: false, humanRequestQuote: again, originClaudeSessionId: SID });
    expect(res2.status).toBe(200);
    expect(res2.body.by.quote).toBe(again);
    expect(res2.body.previous).toEqual({ enabled: false, by: res.body.by });
  });

  test('re-stamps an entry that reads as unknown', async () => {
    const { taskSwitchesPath } = require('../../scheduler/schedulerPaths.cjs');
    fs.mkdirSync(path.dirname(taskSwitchesPath()), { recursive: true });
    fs.writeFileSync(taskSwitchesPath(), JSON.stringify({ v: 1, projects: { [path.resolve(own)]: { enabled: true, changedAt: '2026-11-20T00:00:00.000Z' } } }));
    taskSwitch._resetForTests();
    seed(QUOTE, clock - 1000);
    const res = await call({ enabled: true, humanRequestQuote: QUOTE, originClaudeSessionId: SID });
    expect(res.status).toBe(200);
    expect(res.body.previous).toEqual({ enabled: true, by: { via: 'unknown' } });
    expect(taskSwitch.getTaskSwitch(own).by.via).toBe('agent');
  });

  test('origin falls back to ctx.cwd and passes originProjectRoot through', async () => {
    const seen = [];
    ctxFn = (o) => { seen.push(o); return { cwd: own, epicId: null, epicCwd: null, source: 'cwd' }; };
    seed(QUOTE, clock - 1000);
    const res = await call({ enabled: true, humanRequestQuote: QUOTE, originClaudeSessionId: SID, originProjectRoot: own });
    expect(res.status).toBe(200);
    expect(seen[0]).toEqual({ originClaudeSessionId: SID, originProjectRoot: own });
  });
});

describe('any words the human said (question card, typed replies)', () => {
  const Q = 'Shall I let the scripts of burrow-app start work on their own?';
  const card = (a, at = clock - 1000, q = Q) => humanPromptLedger.recordQuestionReply(SID, { questions: [q], answers: [a] }, at);
  const body = (quote, extra = {}) => ({ enabled: true, humanRequestQuote: quote, originClaudeSessionId: SID, cwd: other, ...extra });
  const { approve, delegate } = humanPromptLedger.CHOICE_TEXT;

  describe.each([true, false])('enabled=%s', (enabled) => {
    test.each([
      ['yes', { kind: 'answer', text: 'yes' }, 'yes', 'answer'],
      ['yes, all of them', { kind: 'answer', text: 'yes, all of them' }, 'yes, all of them', 'answer'],
      ['Approve', { kind: 'approve' }, approve, 'approve'],
      ['You decide', { kind: 'delegate' }, delegate, 'delegate'],
    ])('%s on a card sets the requested value for the requested project', async (_n, a, words, humanVia) => {
      card(a);
      const res = await call(body(words, { enabled }));
      expect(res.status).toBe(200);
      const entry = taskSwitch.getTaskSwitch(other);
      expect(entry.enabled).toBe(enabled);
      expect(entry.by).toEqual({ via: 'agent', claudeSessionId: SID, quote: `${Q} — Answer: ${words}`, promptAt: new Date(clock - 1000).toISOString() });
      expect(taskSwitch.getTaskSwitch(own).changedAt).toBe(null);
      expect(audit).toHaveBeenCalledTimes(1);
      expect(audit).toHaveBeenCalledWith('task_switch_changed', expect.objectContaining({ enabled, via: 'agent', humanText: words, humanVia, question: Q }));
    });
  });

  test('quoting the question instead of the answer records the human words', async () => {
    card({ kind: 'answer', text: 'yes' });
    expect((await call(body(Q))).status).toBe(200);
    expect(audit).toHaveBeenCalledWith('task_switch_changed', expect.objectContaining({ humanText: 'yes', question: Q }));
  });

  test.each([
    ['a no answer, quoted', () => card({ kind: 'answer', text: 'no' }), 'no'],
    ['a no answer, question quoted', () => card({ kind: 'answer', text: 'no' }), Q],
    ['an unanswered question', () => {}, Q],
    ['words only the agent wrote', () => humanPromptLedger.recordHumanPrompt(SID, 'what is the status?', clock - 1000, Q), Q],
  ])('%s => 403 human_request_unverified, no write, no audit', async (_n, setup, quote) => {
    setup();
    const res = await call(body(quote));
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('human_request_unverified');
    expectNoWrite();
  });

  test('words older than the last change => 409 request_older_than_switch', async () => {
    card({ kind: 'answer', text: 'yes' }, Date.now() - 60_000);
    taskSwitch.setTaskSwitch(other, false, { via: 'ui' });
    const res = await call(body('yes'));
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('request_older_than_switch');
    expect(taskSwitch.getTaskSwitch(other).by).toEqual({ via: 'ui' });
    expect(audit).not.toHaveBeenCalled();
  });

  test.each(['yes', Q])('the same yes cannot set a second project (second quote: %s)', async (second) => {
    card({ kind: 'answer', text: 'yes' });
    expect((await call(body('yes'))).status).toBe(200);
    audit.mockClear();
    const res = await call(body(second, { cwd: own }));
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('request_already_used');
    expect(taskSwitch.getTaskSwitch(own).changedAt).toBe(null);
    expect(audit).not.toHaveBeenCalled();
  });

  test('one question per project on a single card sets each project', async () => {
    const q2 = 'Shall I let the scripts of the own project start work too?';
    humanPromptLedger.recordQuestionReply(SID, { questions: [Q, q2], answers: [{ kind: 'answer', text: 'yes' }, { kind: 'answer', text: 'yes' }] }, clock - 1000);
    expect((await call(body(Q))).status).toBe(200);
    expect((await call(body(q2, { cwd: own }))).status).toBe(200);
  });

  test('a failed write answers 500 and releases the words for a retry', async () => {
    card({ kind: 'answer', text: 'yes' });
    vi.spyOn(taskSwitch, 'setTaskSwitch').mockImplementationOnce(() => { throw new Error('disk full'); });
    const res = await call(body('yes'));
    expect(res.status).toBe(500);
    expect(res.body.error).toBe('switch_write_failed');
    expectNoWrite();
    expect((await call(body('yes'))).status).toBe(200);
  });
});

describe('needsYou evidence', () => {
  const BILKO = '/home/bilko/Projects/Bilko';
  const TITLE = "Turn on 'Scripts may run Tasks' for the Bilko project on the Scheduler → Tasks page, so blog posts can be drafted again?";
  let item;
  const body = (extra = {}) => ({ enabled: true, needsYou: { app: 'portfolio', id: 'Q-0020' }, originClaudeSessionId: SID, cwd: BILKO, ...extra });
  beforeEach(() => {
    item = { app: 'portfolio', id: 'Q-0020', title: TITLE, status: 'answered', answer: 'Turn it on now on the Scheduler → Tasks page (Bilko row)', answeredAt: new Date(Date.now() - 1000).toISOString() };
    register({ findNeedsYouItem: async (app, id) => (item && item.app === app && item.id === id ? item : null) });
  });

  test('answered Q-0020-shaped item turns the switch on', async () => {
    const res = await call(body());
    expect(res.status).toBe(200);
    expect(res.body.evidence).toEqual({ needsYou: { app: 'portfolio', id: 'Q-0020' } });
    const by = taskSwitch.getTaskSwitch(BILKO).by;
    expect(by).toEqual(expect.objectContaining({ via: 'agent', quote: `${TITLE} — Answer: ${item.answer}`, promptAt: item.answeredAt, needsYou: { app: 'portfolio', id: 'Q-0020' } }));
    expect(audit).toHaveBeenCalledWith('task_switch_changed', expect.objectContaining({ evidence: 'needs-you', needsYou: { app: 'portfolio', id: 'Q-0020' } }));
  });

  test('second use of the same answer => 409', async () => {
    expect((await call(body())).status).toBe(200);
    const res = await call(body());
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('request_already_used');
  });

  test.each([
    ['missing', () => { item = null; }],
    ['unanswered', () => { item.status = 'open'; delete item.answeredAt; delete item.answer; }],
    ['withdrawn', () => { item.status = 'withdrawn'; }],
    ['no answeredAt', () => { delete item.answeredAt; }],
  ])('%s item => 403 human_request_unverified', async (_n, mut) => {
    mut();
    const res = await call(body());
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('human_request_unverified');
    expect(taskSwitch.getTaskSwitch(BILKO).changedAt).toBe(null);
    expect(audit).not.toHaveBeenCalled();
  });

  test('non-Epic caller => 403 caller_not_interactive', async () => {
    ctxFn = () => ({ cwd: own, epicId: null, source: 'job' });
    const res = await call(body());
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('caller_not_interactive');
    expect(audit).not.toHaveBeenCalled();
  });

  test.each([
    ['yes', true],
    ['Keep it off and pause G-blog', false],
    ["No, don't turn it on", false],
    ['whatever you think is best, but only for the blog', true],
  ])('any non-refusal wording %j sets the requested value %s', async (answer, enabled) => {
    item.answer = answer;
    const res = await call(body({ enabled }));
    expect(res.status).toBe(200);
    expect(taskSwitch.getTaskSwitch(BILKO).enabled).toBe(enabled);
    expect(audit).toHaveBeenCalledWith('task_switch_changed', expect.objectContaining({ humanText: answer, humanVia: 'answer', question: TITLE }));
  });

  test.each(['no', 'No.', 'not now', '  '])('bare refusal or blank answer %j => 403 human_request_unverified', async (answer) => {
    item.answer = answer;
    const res = await call(body());
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('human_request_unverified');
    expect(taskSwitch.getTaskSwitch(BILKO).changedAt).toBe(null);
    expect(audit).not.toHaveBeenCalled();
  });

  test('title not naming the switch => 403 quote_does_not_name_switch', async () => {
    item.title = 'Publish the Bilko blog post?';
    item.answer = "yes, turn on 'Scripts may run Tasks'";
    const res = await call(body());
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('quote_does_not_name_switch');
    expect(taskSwitch.getTaskSwitch(BILKO).changedAt).toBe(null);
    expect(audit).not.toHaveBeenCalled();
  });

  test('one item used for Bilko is refused for Self => 409 request_already_used', async () => {
    const SELF = '/home/bilko/Self';
    item.title = "Turn on 'Scripts may run Tasks' for Bilko and Self?";
    item.answer = 'yes';
    expect((await call(body())).status).toBe(200);
    audit.mockClear();
    const res = await call(body({ cwd: SELF }));
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('request_already_used');
    expect(taskSwitch.getTaskSwitch(SELF).changedAt).toBe(null);
    expect(audit).not.toHaveBeenCalled();
  });

  test('answer older than 7 days => 409 request_older_than_switch', async () => {
    item.answeredAt = new Date(clock - 8 * 24 * 3600 * 1000).toISOString();
    const res = await call(body());
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('request_older_than_switch');
    expect(taskSwitch.getTaskSwitch(BILKO).changedAt).toBe(null);
  });

  test('findNeedsYouItem throws => 403 human_request_unverified', async () => {
    register({ findNeedsYouItem: async () => { throw new Error('store down'); } });
    const res = await call(body());
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('human_request_unverified');
    expect(taskSwitch.getTaskSwitch(BILKO).changedAt).toBe(null);
    expect(audit).not.toHaveBeenCalled();
  });

  test('title not naming the project => 403 even for own project', async () => {
    item.title = "Turn on 'Scripts may run Tasks'?";
    item.answer = 'yes';
    const res = await call(body({ cwd: undefined }));
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('quote_does_not_name_project');
  });

  test('both or neither evidence => 400', async () => {
    expect((await call(body({ humanRequestQuote: QUOTE }))).body.error).toBe('invalid_request');
    expect((await call({ enabled: true, originClaudeSessionId: SID, cwd: BILKO })).status).toBe(400);
  });
});
