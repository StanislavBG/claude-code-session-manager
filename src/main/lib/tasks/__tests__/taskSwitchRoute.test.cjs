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

  test('403 quote_does_not_name_switch', async () => {
    const q = 'please go ahead and run the tasks for this project';
    seed(q, clock - 1000);
    const res = await call({ enabled: true, humanRequestQuote: q, originClaudeSessionId: SID });
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ ok: false, error: 'quote_does_not_name_switch' });
    expect(typeof res.body.reason).toBe('string');
    expectNoWrite();
  });

  test('403 quote_does_not_name_project for another project the quote does not name', async () => {
    seed(QUOTE, clock - 1000);
    const res = await call({ enabled: true, humanRequestQuote: QUOTE, originClaudeSessionId: SID, cwd: other });
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ ok: false, error: 'quote_does_not_name_project' });
    expect(typeof res.body.reason).toBe('string');
    expectNoWrite();
  });

  test('another project is allowed when the quote names it', async () => {
    const q = "turn on 'Scripts may run Tasks' for burrow-app";
    seed(q, clock - 1000);
    const res = await call({ enabled: true, humanRequestQuote: q, originClaudeSessionId: SID, cwd: other });
    expect(res.status).toBe(200);
    expect(res.body.cwd).toBe(path.resolve(other));
    expect(taskSwitch.isTaskSwitchOn(other)).toBe(true);
    expect(taskSwitch.isTaskSwitchOn(own)).toBe(false);
  });

  test('200: writes with agent attribution, audits once, syncs the reserve', async () => {
    const at = clock - 1000;
    seed(`hey, ${QUOTE}, thanks`, at);
    const res = await call({ enabled: true, humanRequestQuote: QUOTE, originClaudeSessionId: SID });
    expect(res.status).toBe(200);
    const by = { via: 'agent', claudeSessionId: SID, quote: QUOTE, promptAt: new Date(at).toISOString() };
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
    expect(audit).toHaveBeenCalledWith('task_switch_changed', { cwd: path.resolve(own), enabled: true, via: 'agent', claudeSessionId: SID, quote: QUOTE });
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

describe('answered Needs-you question path', () => {
  const BILKO = '/home/bilko/Projects/Bilko';
  const Q = "Do you want 'Scripts may run Tasks' turned on for the Bilko project (/home/bilko/Projects/Bilko) so its scripts can start Tasks?";
  const answer = (question, a, at) => humanPromptLedger.recordQuestionReply(SID, { questions: [question], answers: [a] }, at);
  const body = (extra = {}) => ({ enabled: true, humanRequestQuote: Q, originClaudeSessionId: SID, cwd: BILKO, ...extra });
  afterEach(() => taskSwitch._resetForTests());

  test('answered yes to a question naming switch + project turns it on', async () => {
    answer(Q, { kind: 'answer', text: 'yes' }, clock - 1000);
    const res = await call(body());
    expect(res.status).toBe(200);
    expect(res.body.enabled).toBe(true);
    expect(taskSwitch.getTaskSwitch(BILKO).enabled).toBe(true);
    expect(taskSwitch.getTaskSwitch(BILKO).by).toEqual(expect.objectContaining({ via: 'agent', quote: `${Q} — Answer: yes` }));
    expect(audit).toHaveBeenCalledWith('task_switch_changed', expect.objectContaining({ evidence: 'answered-question', via: 'agent' }));
  });

  test.each([true, false])('question with no adjacent direction phrase ("Turn \'...\' on"), enabled=%s => 403 with missing-direction reason', async (enabled) => {
    const q = "Turn 'Scripts may run Tasks' on or turn it off for the Bilko project (/home/bilko/Projects/Bilko)?";
    answer(q, { kind: 'answer', text: 'yes' }, clock - 1000);
    const res = await call(body({ humanRequestQuote: q, enabled }));
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('question_does_not_state_direction');
    expect(res.body.reason).toBe(`the answered question does not say to turn the switch ${enabled ? 'on' : 'off'}`);
    expect(audit).not.toHaveBeenCalled();
    expect(taskSwitch.getTaskSwitch(BILKO).changedAt).toBe(null);
  });

  test.each([true, false])('question naming both turn on and turn off, enabled=%s => 403 with both-directions reason', async (enabled) => {
    const q = "Should 'Scripts may run Tasks' be turned on or turned off for the Bilko project (/home/bilko/Projects/Bilko)?";
    answer(q, { kind: 'answer', text: 'yes' }, clock - 1000);
    const res = await call(body({ humanRequestQuote: q, enabled }));
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('question_does_not_state_direction');
    expect(res.body.reason).toBe('the answered question names both turning the switch on and turning it off; ask again with only the requested direction');
    expect(audit).not.toHaveBeenCalled();
    expect(taskSwitch.getTaskSwitch(BILKO).changedAt).toBe(null);
  });

  test('current state described without direction words still succeeds', async () => {
    const q = "Do you want 'Scripts may run Tasks' turned on for the Bilko project (/home/bilko/Projects/Bilko) (it is currently off)?";
    answer(q, { kind: 'answer', text: 'yes' }, clock - 1000);
    const res = await call(body({ humanRequestQuote: q }));
    expect(res.status).toBe(200);
    expect(taskSwitch.getTaskSwitch(BILKO).enabled).toBe(true);
  });

  test("'currently disabled ... turn on' => 403 question_does_not_state_direction", async () => {
    const q = "'Scripts may run Tasks' is currently disabled for the Bilko project (/home/bilko/Projects/Bilko); turn on?";
    answer(q, { kind: 'answer', text: 'yes' }, clock - 1000);
    const res = await call(body({ humanRequestQuote: q }));
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('question_does_not_state_direction');
    expect(taskSwitch.getTaskSwitch(BILKO).changedAt).toBe(null);
  });

  test.each([
    ['delegate', { kind: 'delegate' }],
    ['no', { kind: 'answer', text: 'no' }],
  ])('answered %s => 403 human_request_unverified', async (_n, a) => {
    answer(Q, a, clock - 1000);
    const res = await call(body());
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('human_request_unverified');
    expect(audit).not.toHaveBeenCalled();
  });

  test('unanswered question text => 403 human_request_unverified', async () => {
    const res = await call(body());
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('human_request_unverified');
  });

  test('answered question not naming the project => 403 quote_does_not_name_project', async () => {
    const q = "Do you want 'Scripts may run Tasks' turned on for this project so scripts can start Tasks?";
    answer(q, { kind: 'answer', text: 'yes' }, clock - 1000);
    const res = await call(body({ humanRequestQuote: q, cwd: undefined }));
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('quote_does_not_name_project');
    expectNoWrite();
  });

  test('direction mismatch => 403 question_does_not_state_direction', async () => {
    answer(Q, { kind: 'answer', text: 'yes' }, clock - 1000);
    const res = await call(body({ enabled: false }));
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('question_does_not_state_direction');
    expect(res.body.reason).toBe('the answered question does not say to turn the switch off');
    expect(audit).not.toHaveBeenCalled();
  });

  test('answer older than last switch change => 409', async () => {
    answer(Q, { kind: 'answer', text: 'yes' }, Date.now() - 60_000);
    taskSwitch.setTaskSwitch(BILKO, false, { via: 'ui' });
    const res = await call(body());
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('request_older_than_switch');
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

  test('both-direction title => 403', async () => {
    item.title = "Scripts may run Tasks is currently disabled for Bilko; turn it on?";
    item.answer = 'yes';
    const res = await call(body());
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('question_does_not_state_direction');
  });

  test('negated title answered yes => 403, nothing written', async () => {
    item.title = "Should I not turn on 'Scripts may run Tasks' for the Bilko project?";
    item.answer = 'Yes';
    const res = await call(body());
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('question_does_not_state_direction');
    expect(taskSwitch.getTaskSwitch(BILKO).changedAt).toBe(null);
    expect(audit).not.toHaveBeenCalled();
  });

  test('wrong-direction answer => 403', async () => {
    item.answer = 'Keep it off and pause G-blog';
    const res = await call(body());
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('question_does_not_state_direction');
    expect(audit).not.toHaveBeenCalled();
  });

  test.each([
    ["No, don't turn it on"],
    ['Not yet: turn it on later'],
    ['Keep it off and pause G-blog'],
  ])('refusal answer %s with enabled:true => 403', async (answer) => {
    item.answer = answer;
    const res = await call(body());
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('question_does_not_state_direction');
    expect(taskSwitch.getTaskSwitch(BILKO).changedAt).toBe(null);
    expect(audit).not.toHaveBeenCalled();
  });

  test("'Keep it off' with enabled:false succeeds", async () => {
    item.title = "Keep 'Scripts may run Tasks' off for the Bilko project?";
    item.answer = 'Keep it off';
    const res = await call(body({ enabled: false }));
    expect(res.status).toBe(200);
    expect(taskSwitch.getTaskSwitch(BILKO).enabled).toBe(false);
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

describe('needsYouStatesDirection — benign negation token in the title', () => {
  const { needsYouStatesDirection } = require('../taskSwitchRoute.cjs');
  const { isAffirmativeAnswer: isAffirmative } = require('../../feedback-remote/humanPromptLedger.cjs');
  test('"... project only?" is refused (fail-closed by design)', () => {
    expect(needsYouStatesDirection('Turn on Scripts may run Tasks for the Bilko project only?', 'yes', true, isAffirmative)).toBe(false);
  });
  test('the same title without "only" passes', () => {
    expect(needsYouStatesDirection('Turn on Scripts may run Tasks for the Bilko project?', 'yes', true, isAffirmative)).toBe(true);
  });
});

describe('consent-reply path', () => {
  const BILKO = '/home/bilko/Projects/Bilko';
  const ASK_ON = "Needs you: Bilko's blog stays blocked until you turn on the Bilko row's 'Scripts may run Tasks' switch on Scheduler -> Tasks.";
  const ASK_OFF = "Please turn off Bilko's Scripts may run Tasks switch on Scheduler -> Tasks.";
  const TWO = "Turn on the 'Scripts may run Tasks' switch for Bilko and burrow-app.";
  const consent = (text, replyTo, at = clock - 1000) => humanPromptLedger.recordHumanPrompt(SID, text, at, replyTo);
  const body = (quote, enabled = true, cwd = BILKO) => ({ enabled, humanRequestQuote: quote, originClaudeSessionId: SID, cwd });

  test.each([
    { name: '12-17 reply', prompt: 'you do it or implement mcp for next time', replyTo: ASK_ON, enabled: true },
    { name: 'bare do it', prompt: 'do it', replyTo: ASK_ON, enabled: true },
    { name: 'turn-off ask', prompt: 'yes', replyTo: ASK_OFF, enabled: false },
  ])('accepts $name', async ({ prompt, replyTo, enabled }) => {
    consent(prompt, replyTo);
    const res = await call(body(prompt, enabled));
    expect(res.status).toBe(200);
    expect(res.body.enabled).toBe(enabled);
    expect(res.body.by.consentReply).toEqual({ prompt, askSentence: expect.stringContaining('Scripts may run Tasks') });
    expect(taskSwitch.getTaskSwitch(BILKO).by.consentReply.prompt).toBe(prompt);
    expect(audit).toHaveBeenCalledWith('task_switch_changed', expect.objectContaining({ evidence: 'consent-reply' }));
  });

  test.each([
    { name: 'no replyTo', prompt: 'do it', replyTo: undefined, code: 'human_request_unverified' },
    { name: "no, don't do it", prompt: "no, don't do it", replyTo: ASK_ON, code: 'human_request_unverified' },
    { name: 'do it later', prompt: 'do it later', replyTo: ASK_ON, code: 'human_request_unverified' },
    { name: 'yesterday I did it', prompt: 'yesterday I did it', replyTo: ASK_ON, code: 'human_request_unverified' },
    // A typed prompt >= 20 chars that is no consent reply stays on the typed-quote path: it does not name the switch.
    { name: 'nothing to add, do it', prompt: 'nothing to add, do it', replyTo: ASK_ON, code: 'quote_does_not_name_switch' },
    { name: '400-char ok', prompt: `ok ${'x'.repeat(397)}`, replyTo: ASK_ON, code: 'quote_does_not_name_switch' },
    { name: 'short substring quote', prompt: 'do it now for the blog please', quote: 'do it', replyTo: ASK_ON, code: 'human_request_unverified' },
    { name: 'ask without the switch', prompt: 'do it', replyTo: 'Shall I publish the Bilko blog?', code: 'quote_does_not_name_switch' },
    { name: 'another project', prompt: 'do it', replyTo: "Turn on burrow-app's Scripts may run Tasks switch.", code: 'quote_does_not_name_project' },
    { name: 'negated ask', prompt: 'do it', replyTo: "Do not turn on Bilko's Scripts may run Tasks switch.", code: 'question_does_not_state_direction' },
    { name: 'both directions', prompt: 'do it', replyTo: "Turn on or turn off Bilko's Scripts may run Tasks switch?", code: 'question_does_not_state_direction' },
    { name: 'sentences disagree', prompt: 'do it', replyTo: "Turn on Bilko's Scripts may run Tasks switch. Or turn off Bilko's Scripts may run Tasks switch.", code: 'question_does_not_state_direction' },
    { name: 'enabled:false vs turn-on ask', prompt: 'do it', replyTo: ASK_ON, enabled: false, code: 'question_does_not_state_direction' },
  ])('refuses $name with 403 $code', async ({ prompt, quote, replyTo, enabled = true, code }) => {
    consent(prompt, replyTo);
    const res = await call(body(quote || prompt, enabled));
    expect(res.status).toBe(403);
    expect(res.body.error).toBe(code);
    expect(taskSwitch.getTaskSwitch(BILKO).changedAt).toBe(null);
    expect(audit).not.toHaveBeenCalled();
  });

  test('empty ledger (app restarted) is unverified', async () => {
    const res = await call(body('do it'));
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('human_request_unverified');
  });

  test('second use of the same consent is 409 request_already_used', async () => {
    consent('do it', ASK_ON);
    expect((await call(body('do it'))).status).toBe(200);
    const again = await call(body('do it'));
    expect(again.status).toBe(409);
    expect(again.body.error).toBe('request_already_used');
  });

  test('a two-project ask changes only one project', async () => {
    consent('do it', TWO);
    expect((await call(body('do it', true, BILKO))).status).toBe(200);
    const second = await call(body('do it', true, other));
    expect(second.status).toBe(409);
    expect(second.body.error).toBe('request_already_used');
    expect(taskSwitch.getTaskSwitch(other).changedAt).toBe(null);
  });

  test('consent older than the switch change is 409 request_older_than_switch', async () => {
    consent('do it', ASK_ON, Date.now() - 60_000);
    taskSwitch.setTaskSwitch(BILKO, false, { via: 'ui' });
    const res = await call(body('do it'));
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('request_older_than_switch');
  });
});

describe('short whole human message (fb_mxtcnf36_lld8msfx)', () => {
  test('the real route refuses it (no allowShortWhole outside agentOps)', async () => {
    const short = 'script may run task'; // 19 chars, names the switch, 4 words
    expect(short.length).toBeLessThan(humanPromptLedger.MIN_QUOTE_CHARS);
    expect(quoteNamesTaskSwitch(short)).toBe(true);
    seed(short, clock - 1000);
    // agentOps' opt-in would accept this exact whole message.
    expect(humanPromptLedger.findHumanPromptContaining(SID, short, clock, { allowShortWhole: true })).not.toBeNull();
    const res = await call({ enabled: true, humanRequestQuote: short, originClaudeSessionId: SID, cwd: own });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.body.ok).toBe(false);
    expectNoWrite();
  });
});
