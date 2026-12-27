/**
 * closedSessionSettle.test.cjs — a late check of a closed session, from the job's
 * finish (notifyOriginatingTab) through the scheduler's real settle wiring.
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
  fs.rmSync(home, { recursive: true, force: true });
});

const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const index = () => readJson(activeIndexPath(cwd));

function closeSession({ transcript = true, source } = {}) {
  fs.mkdirSync(path.dirname(activeIndexPath(cwd)), { recursive: true });
  fs.writeFileSync(activeIndexPath(cwd), JSON.stringify({ sessions: {}, events: {}, tombstones: {} }));
  fs.writeFileSync(epicMirrorPath(cwd, EPIC), JSON.stringify({
    session: { id: EPIC, cwd, claudeSessionId: SID, status: 'completed', completedAt: ago(10), tag: 't', agentType: 'a', ...(source ? { source } : {}) },
    events: [{ id: 'e1', promptSessionId: EPIC, kind: 'prompt', at: ago(20) }],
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
