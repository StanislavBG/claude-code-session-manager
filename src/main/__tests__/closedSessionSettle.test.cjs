/**
 * closedSessionSettle.test.cjs — a late check of a closed session, from the job's
 * finish (notifyOriginatingTab) or its cancel (remote.cancelJob) through the
 * scheduler's real settle wiring.
 *
 * Run: timeout 200 npx vitest run src/main/__tests__/closedSessionSettle.test.cjs
 */
'use strict';

import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const config = require('../config.cjs');
const { activeIndexPath } = require('../lib/epic/epicMint.cjs');
const { epicMirrorPath } = require('../lib/epic/epicStatusMirror.cjs');
const { readArchivedEpic } = require('../lib/epic/archivedEpicEvents.cjs');
const { __resetCacheForTests } = require('../lib/epic/epicTranscriptPath.cjs');
const { runEpicSettle, scheduleEpicSettle, __resetSettleForTests } = require('../lib/epic/epicValidationHook.cjs');
const { encodeCwd } = require('../lib/util/encodeCwd.cjs');
const pendingSettles = require('../lib/epic/pendingSettles.cjs');
const { bustCwdCache } = require('../lib/scheduler/queueStore.cjs');
const needsYouStore = require('../lib/feedback-remote/needsYouStore.cjs');
const scheduler = require('../scheduler.cjs');

const EPIC = 'epic-1';
const SID = 'sid-abc';
const CHECK = '7-live-check';
const ago = (min) => new Date(Date.now() - min * 60_000).toISOString();

let prevHome;
let home;
let cwd;
beforeAll(() => { prevHome = process.env.SM_SCHEDULER_HOME; });
afterAll(() => {
  if (prevHome === undefined) delete process.env.SM_SCHEDULER_HOME;
  else process.env.SM_SCHEDULER_HOME = prevHome;
});
beforeEach(() => {
  __resetCacheForTests();
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-closed-settle-'));
  process.env.SM_SCHEDULER_HOME = home;
  cwd = path.join(home, 'project');
  fs.mkdirSync(cwd);
  config.addAllowedRoot(cwd);
});
afterEach(() => {
  __resetSettleForTests();
  vi.restoreAllMocks();
  fs.rmSync(queueHomeDir(), { recursive: true, force: true });
  bustCwdCache();
  fs.rmSync(home, { recursive: true, force: true });
});

const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const index = () => readJson(activeIndexPath(cwd));

function closeSession({ transcript = true, source, events = [] } = {}) {
  fs.mkdirSync(path.dirname(activeIndexPath(cwd)), { recursive: true });
  fs.writeFileSync(activeIndexPath(cwd), JSON.stringify({ sessions: {}, events: {}, tombstones: {} }));
  fs.writeFileSync(epicMirrorPath(cwd, EPIC), JSON.stringify({
    session: { id: EPIC, cwd, claudeSessionId: SID, status: 'completed', completedAt: ago(10), tag: 't', agentType: 'a', ...(source ? { source } : {}) },
    events: [{ id: 'e1', promptSessionId: EPIC, kind: 'prompt', at: ago(20) }, ...events],
    status: 'completed',
    archivedAt: ago(10),
  }));
  if (transcript) {
    const f = path.join(home, '.claude', 'projects', encodeCwd(cwd), `${SID}.jsonl`);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, '{"a":1}\n');
  }
}

/** Finish one validator job on the closed session and wait for the settle run it arms. */
async function finishCheck(verdict, { reason = '', rows = [], cold = false, ...overrides } = {}) {
  const send = vi.fn(async () => ({ disposition: 'sent' }));
  let done;
  const job = { slug: '8-validate-live', cwd, epicId: EPIC, status: 'completed', agentType: 'validator', runId: 'run-1' };
  await scheduler.notifyOriginatingTab(job, {
    parsePrdRaw: async () => ({ sourcePromptId: EPIC }),
    appendTranscriptTurn: async () => {},
    readResultFromLog: () => 'done',
    readModelFromLog: () => null,
    loadValidatorCriteria: async () => ({ expected: {} }),
    readStructuredFromLog: () => ({
      schedulerVerdict: 'PASS',
      verdicts: [{
        prd: CHECK, verdict, reason, findings: [],
        criteria: verdict === 'REFUTED' ? [{ id: 'ac-1', met: false, evidence: 'no answer', missKind: 'behavior-wrong' }] : [],
      }],
    }),
    scheduleSettle: (args) => {
      done = new Promise((resolve) => {
        const deps = scheduler.epicSettleDeps(args, {
          loadJobs: async () => rows,
          loadHistory: async () => [{ slug: CHECK, epicId: EPIC, cwd, title: 'Live check of the release' }],
          reopenDeps: { homeDir: home, createWorktree: async () => null },
          reportDeps: { sendPrompt: send, isBusy: () => false, readCacheState: () => ({ cold }) },
          ...overrides,
        });
        scheduleEpicSettle(args, async (a) => resolve(await runEpicSettle(a, deps)), { delayMs: 0 });
      });
    },
  });
  return { result: await done, send };
}

const waiting = { slug: '9-later', epicId: EPIC, status: 'pending', preflightHold: { at: 'x' }, heldReason: 'waiting on a release' };

function expectReopened() {
  expect(index().sessions[EPIC]).toMatchObject({ id: EPIC, claudeSessionId: SID, status: 'active' });
  expect(index().events[EPIC]).toContainEqual(expect.objectContaining({ notice: 'session-reopened', reopenedBy: 'scheduler' }));
}

test('VERIFIED: the session stays closed, the verdict is in its archive, and the owed reply is sent', async () => {
  closeSession();
  const sendReply = vi.fn(async () => ({ ok: true }));
  const { result, send } = await finishCheck('VERIFIED', { reason: 'It answers.', sendReply });
  expect(result).toEqual({ action: 'closed-clean' });
  const archive = readArchivedEpic(cwd, EPIC);
  expect(archive.session.status).toBe('completed');
  expect(archive.events).toContainEqual(expect.objectContaining({ prdSlug: CHECK, validation: 'verified' }));
  expect(index().sessions[EPIC]).toBeUndefined();
  expect(send).not.toHaveBeenCalled();
  expect(sendReply.mock.calls).toEqual([[{
    cwd, epicId: EPIC,
    results: [{ slug: 'live-check', title: 'Live check of the release', verdict: 'verified', reason: 'It answers.' }],
  }]]);
});

test('VERIFIED with a wait still left: no reply yet', async () => {
  closeSession();
  const sendReply = vi.fn(async () => ({ ok: true }));
  const { result } = await finishCheck('VERIFIED', { sendReply, rows: [{ ...waiting, cwd }] });
  expect(result).toEqual({ action: 'closed-clean' });
  expect(sendReply).not.toHaveBeenCalled();
});

test('REFUTED: the same session is open again and gets the digest once', async () => {
  closeSession();
  const sendReply = vi.fn();
  const { result, send } = await finishCheck('REFUTED', { reason: 'It hangs.', sendReply });
  expect(result).toEqual({ action: 'digest-sent' });
  expectReopened();
  expect(send).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledWith(EPIC, expect.stringContaining('It hangs.'), expect.objectContaining({ sessionId: SID, cwd }));
  expect(sendReply).not.toHaveBeenCalled();
});

test('a reply that cannot be sent reopens the session with one prompt that names it', async () => {
  closeSession({ source: { producer: 'cross-project-feedback', replyTo: { cwd: '/asker', epicId: 'x', claudeSessionId: 'x' } } });
  const { result, send } = await finishCheck('VERIFIED', {
    sendReply: async () => ({ ok: false, error: 'reply limit reached' }),
    // A cold chat would hand a report to a job; this one needs the chat itself.
    cold: true,
  });
  expect(result).toEqual({ action: 'closed-clean' });
  expectReopened();
  expect(send).toHaveBeenCalledTimes(1);
  const [tab, prompt, extra] = send.mock.calls[0];
  expect(tab).toBe(EPIC);
  expect(extra).toMatchObject({ origin: 'scheduler', sessionId: SID, cwd });
  for (const part of ['/asker', 'reply limit reached', 'Live check of the release']) expect(prompt).toContain(part);
});

test.each([
  ['a failed check', 'REFUTED', undefined, /live-check/, 'reopen-failed'],
  ['an unsent reply', 'VERIFIED', async () => ({ ok: false, error: 'reply limit reached' }), /reply/, 'none'],
])('%s on a session that cannot be reopened leaves one Needs you note', async (_name, verdict, sendReply, title, action) => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  closeSession({ transcript: false });
  const { result, send } = await finishCheck(verdict, { reason: 'It hangs.', sendReply });
  expect(result.action).toBe(action);
  expect(send).not.toHaveBeenCalled();
  const items = (await needsYouStore.listNeedsYou({})).filter((i) => i.status === 'open');
  expect(items).toHaveLength(1);
  expect(items[0].id.startsWith(`${SID}:`)).toBe(true);
  expect(items[0]).toMatchObject({ epicId: EPIC, cwd, title: expect.stringMatching(title) });
  expect(items[0].why).toContain('live-check');
  expect(items[0].why).toMatch(/could not be reopened: .*transcript/i);
});

// ---------------------------------------------------------------------------
// The last waiting check is cancelled: no check passed, but a reply is still owed
// ---------------------------------------------------------------------------

const asked = { producer: 'cross-project-feedback', replyTo: { cwd: '/asker', epicId: 'x', claudeSessionId: 'x' } };
const LAST = '9-last-check';
const lastCheck = { slug: LAST, title: 'Check after the release', epicId: EPIC, status: 'pending', dependsOn: [] };
const event = (prdSlug, at, over) => ({ id: `${prdSlug}-${at}`, promptSessionId: EPIC, kind: 'response', prdSlug, at, text: '', ...over });
const passedEvent = (at) => event(CHECK, at, { validation: 'verified' });
const digestEvent = (at) => ({ id: `d-${at}`, promptSessionId: EPIC, kind: 'response', at, text: 'digest', outcome: 'digest', digestKey: 'old' });
const owedReply = () => vi.fn(async () => ({ ok: true, skipped: 'checks-not-passed' }));

const queueAfterReconcile = async () => {
  await scheduler.remote.requestReconcile();
  return (await scheduler.readQueue()).jobs.map((j) => j.slug).sort();
};
const queueHomeDir = () => path.join(os.homedir(), '.claude', 'projects', encodeCwd(cwd));

/** Cancel `slug` through remote.cancelJob on a real queue, and run every settle it arms. */
async function cancelCheck({ rows = [lastCheck], slug = LAST, dependents, sendReply = owedReply(), ...overrides } = {}) {
  // The queue is found through the project's transcript folder in the (sandboxed) home.
  const dir = queueHomeDir();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'other.jsonl'), `${JSON.stringify({ cwd })}\n`);
  bustCwdCache();
  // A row without a PRD file is dropped from the queue.
  for (const r of rows) {
    const prds = path.join(cwd, 'session-manager-operations', 'scheduler', 'epics', r.epicId, 'prds');
    fs.mkdirSync(prds, { recursive: true });
    const deps = r.dependsOn?.length ? `dependsOn: [${r.dependsOn.join(', ')}]\n` : '';
    fs.writeFileSync(path.join(prds, `${r.slug}.md`), `---\ntitle: ${r.title || r.slug}\ncwd: ${cwd}\nestimateMinutes: 10\n${deps}---\n\n# Goal\n\nx\n`);
  }
  await scheduler.writeQueue({ jobs: rows.map((r) => ({ cwd, ...r })), config: {}, paused: null });
  const send = vi.fn(async () => ({ disposition: 'sent' }));
  const armed = [];
  // As defaultScheduleSettle, without its 120 s timer.
  const tokens = new Map();
  const scheduleSettle = (args) => { armed.push(args); tokens.set(args.epicId, pendingSettles.add(args)); };
  const res = await scheduler.remote.cancelJob(slug, { cwd, dependents, scheduleSettle });
  expect(res).toMatchObject({ ok: true });
  const settle = () => runEpicSettle({ cwd, epicId: EPIC }, scheduler.epicSettleDeps({ cwd }, {
    loadHistory: async () => [{ slug: CHECK, epicId: EPIC, cwd, title: 'Live check of the release' }],
    reopenDeps: { homeDir: home, createWorktree: async () => null },
    reportDeps: { sendPrompt: send, isBusy: () => false, readCacheState: () => ({ cold: true }) },
    sendReply,
    ...overrides,
  }));
  const results = [];
  for (const { epicId } of armed) if (epicId === EPIC) results.push(await settle());
  const judged = () => pendingSettles.done({ cwd, epicId: EPIC, token: tokens.get(EPIC) });
  return { armed, results, send, sendReply, settle, judged };
}

test('the last waiting check is cancelled and a reply is owed: reopened once, one prompt', async () => {
  closeSession({ source: asked });
  const { armed, results, send, sendReply, settle } = await cancelCheck();
  expect(armed).toEqual([{ cwd, epicId: EPIC }]);
  expect(results).toEqual([{ action: 'closed-clean' }]);
  expect(sendReply.mock.calls).toEqual([[{ cwd, epicId: EPIC, results: [] }]]);
  expectReopened();
  expect(send).toHaveBeenCalledTimes(1);
  const [tab, prompt, extra] = send.mock.calls[0];
  expect(tab).toBe(EPIC);
  expect(extra).toMatchObject({ origin: 'scheduler', sessionId: SID, cwd });
  for (const part of ['/asker', 'last waiting check of this session was cancelled', `Check after the release (${LAST})`, "'done'", "'blocked'"]) {
    expect(prompt).toContain(part);
  }
  expect(prompt).not.toMatch(/could not be sent|Passed checks/);

  await settle();
  expect(send).toHaveBeenCalledTimes(1);
  expect(sendReply).toHaveBeenCalledTimes(1);
});

test.each([
  ['in the same window', [passedEvent(ago(1))]],
  ['before the newest digest', [passedEvent(ago(3)), digestEvent(ago(2))]],
])('a check that passed %s: still no done reply, and the prompt names both checks', async (_name, events) => {
  closeSession({ source: asked, events });
  const { send, sendReply } = await cancelCheck();
  expect(sendReply.mock.calls).toEqual([[{ cwd, epicId: EPIC, results: [] }]]);
  expectReopened();
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][1]).toContain('Live check of the release (live-check)');
  expect(send.mock.calls[0][1]).toContain(`Check after the release (${LAST})`);
});

test.each(['not-cross-project', 'already-replied', 'reply-pending'])('a cancel with nothing owed (%s): stays closed', async (skipped) => {
  closeSession();
  const { results, send, judged } = await cancelCheck({ sendReply: async () => ({ ok: true, skipped }) });
  expect(results).toEqual([{ action: 'closed-clean' }]);
  expect(index().sessions[EPIC]).toBeUndefined();
  expect(send).not.toHaveBeenCalled();

  // The row stays only until the session was judged.
  expect(await queueAfterReconcile()).toEqual([LAST]);
  judged();
  expect(await queueAfterReconcile()).toEqual([]);
});

test('whether a reply is owed cannot be read: stays closed and is judged again later', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  closeSession({ source: asked });
  const { results, send } = await cancelCheck({ sendReply: async () => ({ ok: false, error: 'disk full' }) });
  expect(results).toEqual([{ action: 'none', reason: 'closed-clean-failed', error: 'could not tell whether a reply is owed: disk full' }]);
  expect(index().sessions[EPIC]).toBeUndefined();
  expect(send).not.toHaveBeenCalled();
});

test('a wait is still left after the cancel: nothing is asked or sent yet', async () => {
  closeSession({ source: asked });
  const { results, send, sendReply, judged } = await cancelCheck({ rows: [lastCheck, { ...waiting, slug: '10-later' }] });
  expect(results).toEqual([{ action: 'closed-clean' }]);
  expect(sendReply).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  // The end of the other check starts a settle that must still see this cancel.
  judged();
  expect(await queueAfterReconcile()).toEqual(['10-later', LAST]);
});

test.each([
  ['before the close', ago(15), []],
  ['before the newest digest', ago(5), [digestEvent(ago(4))]],
])('an old cancel (%s) does not stop the done reply of a check that passed now', async (_name, cancelledAt, events) => {
  closeSession({ source: asked, events });
  const sendReply = vi.fn(async () => ({ ok: true }));
  const { result, send } = await finishCheck('VERIFIED', {
    sendReply, rows: [{ ...lastCheck, cwd, status: 'failed', cancelledAt }],
  });
  expect(result).toEqual({ action: 'closed-clean' });
  expect(sendReply).toHaveBeenCalledWith({ cwd, epicId: EPIC, results: [expect.objectContaining({ slug: 'live-check' })] });
  expect(index().sessions[EPIC]).toBeUndefined();
  expect(send).not.toHaveBeenCalled();
});

test('the cancel leaves a finished PRD unchecked: the sweep validator is queued as before', async () => {
  closeSession({ source: asked, events: [event('6-build', ago(1), { validation: 'unvalidated', outcome: 'completed' })] });
  const createPrd = vi.fn(async () => ({ ok: true }));
  const { results, send, sendReply } = await cancelCheck({ createPrd });
  expect(results).toEqual([expect.objectContaining({ action: 'sweep-queued' })]);
  expect(createPrd).toHaveBeenCalledTimes(1);
  expect(sendReply).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

test('a cascade arms the closed session of a cancelled dependent, once', async () => {
  closeSession({ source: asked });
  const { armed, send } = await cancelCheck({
    slug: '8-other',
    dependents: { action: 'cascade' },
    rows: [
      { slug: '8-other', epicId: 'epic-open', status: 'pending', dependsOn: [] },
      { ...lastCheck, dependsOn: ['8-other'] },
      { ...lastCheck, slug: '10-behind', dependsOn: [LAST] },
    ],
  });
  expect(armed).toEqual([{ cwd, epicId: EPIC }]);
  expect(send).toHaveBeenCalledTimes(1);
});

test('a cancelled check of an open session arms nothing', async () => {
  closeSession({ source: asked });
  const { session } = readJson(epicMirrorPath(cwd, EPIC));
  fs.writeFileSync(activeIndexPath(cwd), JSON.stringify({
    sessions: { [EPIC]: { ...session, status: 'active' } }, events: { [EPIC]: [] }, tombstones: {},
  }));
  fs.writeFileSync(epicMirrorPath(cwd, EPIC), JSON.stringify({ session: { ...session, status: 'active' }, events: [], status: 'active' }));
  const { armed, send } = await cancelCheck();
  expect(armed).toEqual([]);
  expect(send).not.toHaveBeenCalled();
});
