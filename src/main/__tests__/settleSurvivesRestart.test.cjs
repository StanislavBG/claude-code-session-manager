/**
 * settleSurvivesRestart.test.cjs — a settle run that an app stop or a failure
 * interrupted runs again from the pending-settle store (rearmPendingSettles).
 *
 * Run: timeout 200 npx vitest run src/main/__tests__/settleSurvivesRestart.test.cjs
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
const { runAutoCloseSweep, _resetForTests: resetSweep } = require('../lib/epic/autoCloseSweep.cjs');
const { __resetCacheForTests } = require('../lib/epic/epicTranscriptPath.cjs');
const { isSettleActive, __resetSettleForTests } = require('../lib/epic/epicValidationHook.cjs');
const pendingSettles = require('../lib/epic/pendingSettles.cjs');
const { encodeCwd } = require('../lib/util/encodeCwd.cjs');
const needsYouStore = require('../lib/feedback-remote/needsYouStore.cjs');
const heldSchedulerTurns = require('../lib/scheduler/heldSchedulerTurns.cjs');
const { auditLogPath, pendingSettlesPath } = require('../lib/scheduler/schedulerPaths.cjs');
const scheduler = require('../scheduler.cjs');

const EPIC = 'epic-1';
const TITLE = 'Ship the login page';
const SID = 'sid-abc';
const CHECK = '7-live-check';
const HOUR = 60 * 60_000;
const ago = (min) => new Date(Date.now() - min * 60_000).toISOString();

let prevHome;
let home;
let cwd;
let errors;
beforeAll(() => { prevHome = process.env.SM_SCHEDULER_HOME; });
afterAll(() => {
  if (prevHome === undefined) delete process.env.SM_SCHEDULER_HOME;
  else process.env.SM_SCHEDULER_HOME = prevHome;
});
beforeEach(() => {
  __resetCacheForTests();
  resetSweep();
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-settle-restart-'));
  process.env.SM_SCHEDULER_HOME = home;
  cwd = path.join(home, 'project');
  fs.mkdirSync(cwd);
  config.addAllowedRoot(cwd);
  errors = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  __resetSettleForTests();
  delete process.env.SM_EPIC_VALIDATION_DISABLE;
  vi.restoreAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
});

const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const index = () => readJson(activeIndexPath(cwd));
const entries = () => (fs.existsSync(pendingSettlesPath()) ? readJson(pendingSettlesPath()).entries : []);

function closeSession({ transcript = true, source, events = [] } = {}) {
  fs.mkdirSync(path.dirname(activeIndexPath(cwd)), { recursive: true });
  fs.writeFileSync(activeIndexPath(cwd), JSON.stringify({ sessions: {}, events: {}, tombstones: {} }));
  fs.writeFileSync(epicMirrorPath(cwd, EPIC), JSON.stringify({
    session: { id: EPIC, cwd, claudeSessionId: SID, goalText: TITLE, status: 'completed', completedAt: ago(10), tag: 't', agentType: 'a', ...(source ? { source } : {}) },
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

const verdictEvent = (validation) => ({
  id: 'v1', promptSessionId: EPIC, kind: 'response', at: ago(1), prdSlug: CHECK, validation, text: `PRD ${CHECK}: ${validation} — It hangs.`,
});
const source = { producer: 'cross-project-feedback', replyTo: { cwd: '/asker', epicId: 'x', claudeSessionId: 'x' } };
const REFUSED = { disposition: 'refused', reason: 'completed' };

/** Finish a job through the real wiring: only the store and the 120 s timer know about the settle. */
const armFromJob = () => scheduler.armSettleAfterValidatorBudgetKill({
  slug: '8-validate-live', cwd, epicId: EPIC, agentType: 'validator', verifierVerdict: 'budget_exceeded',
});

/** What a restart does to the in-memory settle state. */
const restart = () => __resetSettleForTests();

/** Re-arm what is due at `now` and wait until the run ended. Returns false when nothing was started. */
async function rearm({ now = Date.now(), send, rows = [], ...overrides }) {
  scheduler.rearmPendingSettles({
    now,
    delayMs: 0,
    settleDeps: {
      loadJobs: async () => rows,
      loadHistory: async () => [],
      reopenDeps: { homeDir: home, createWorktree: async () => null },
      reportDeps: { sendPrompt: send, isBusy: () => false, readCacheState: () => ({ cold: false }) },
      ...overrides,
    },
  });
  if (!isSettleActive({ cwd, epicId: EPIC })) return false;
  await vi.waitFor(() => expect(isSettleActive({ cwd, epicId: EPIC })).toBe(false), { timeout: 5000, interval: 5 });
  return true;
}
const inAnHour = () => Date.now() + HOUR + 1000;

test('REFUTED on a closed session, app stopped before the timer fires: reopened, digest sent once', async () => {
  closeSession({ events: [verdictEvent('refuted')] });
  armFromJob();
  expect(entries()).toMatchObject([{ cwd, epicId: EPIC, attempts: 0 }]);
  restart();

  const send = vi.fn(async () => ({ disposition: 'sent' }));
  expect(await rearm({ send })).toBe(true);
  expect(index().sessions[EPIC]).toMatchObject({ status: 'active', claudeSessionId: SID });
  expect(send).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledWith(EPIC, expect.stringContaining('It hangs.'), expect.objectContaining({ sessionId: SID }));
  expect(entries()).toEqual([]);
  expect(await rearm({ send, now: inAnHour() })).toBe(false);
});

test('an entry whose timer is still active is not started again', async () => {
  closeSession({ events: [verdictEvent('refuted')] });
  armFromJob();
  const loadJobs = vi.fn(async () => []);
  scheduler.rearmPendingSettles({ delayMs: 0, settleDeps: { loadJobs } });
  await new Promise((r) => { setTimeout(r, 30); });
  expect(loadJobs).not.toHaveBeenCalled();
  expect(isSettleActive({ cwd, epicId: EPIC })).toBe(true);
});

test('a job that finishes during a run keeps its own entry', async () => {
  closeSession({ events: [verdictEvent('verified')] });
  const { token } = (pendingSettles.add({ cwd, epicId: EPIC }), entries()[0]);
  await rearm({ send: vi.fn(), sendReply: async () => { pendingSettles.add({ cwd, epicId: EPIC }); return { ok: true }; } });
  expect(entries()).toHaveLength(1);
  expect(entries()[0].token).not.toBe(token);
});

test("a refused 'REPLY OWED' prompt is sent again to the reopened session, and only once", async () => {
  closeSession({ source, events: [verdictEvent('verified')] });
  pendingSettles.add({ cwd, epicId: EPIC });
  const sendReply = vi.fn(async () => ({ ok: false, error: 'reply limit reached' }));
  const send = vi.fn(async () => ({ disposition: 'sent' })).mockResolvedValueOnce(REFUSED);
  await rearm({ send, sendReply });
  const prompt = send.mock.calls[0][1];
  expect(prompt).toContain('REPLY OWED');
  expect(entries()).toMatchObject([{ attempts: 1, undelivered: { prompt, needsChat: true } }]);
  restart();
  expect(await rearm({ send, sendReply })).toBe(false); // not due yet

  await rearm({ send, sendReply, now: inAnHour() });
  expect(send.mock.calls.map((c) => c[1])).toEqual([prompt, prompt]);
  expect(sendReply).toHaveBeenCalledTimes(1);
  expect(entries()).toEqual([]);
  // The next settle has nothing new to say.
  pendingSettles.add({ cwd, epicId: EPIC });
  await rearm({ send, sendReply });
  expect(send).toHaveBeenCalledTimes(2);
});

test('a message refused while another job finished is kept on the newer entry', async () => {
  closeSession({ events: [verdictEvent('refuted')] });
  pendingSettles.add({ cwd, epicId: EPIC });
  const send = vi.fn(async () => ({ disposition: 'sent' }))
    .mockImplementationOnce(async () => { pendingSettles.add({ cwd, epicId: EPIC }); return REFUSED; });
  await rearm({ send });
  const prompt = send.mock.calls[0][1];
  expect(entries()).toMatchObject([{ attempts: 0, undelivered: { prompt } }]);
  await rearm({ send });
  expect(send.mock.calls.map((c) => c[1])).toEqual([prompt, prompt]);
  expect(entries()).toEqual([]);
});

test.each([
  ['stored by the held-turn store first', {}],
  ['never stored', { sendPrompt: true }],
])('a refused digest for an expired wait is sent again (%s)', async (_name, { sendPrompt }) => {
  closeSession();
  pendingSettles.add({ cwd, epicId: EPIC });
  const rows = [{
    slug: '9-later', epicId: EPIC, cwd, status: 'failed', cancelledAt: ago(1), waitExpiredAt: ago(1), finishedAt: ago(1),
    error: 'waited for a release',
  }];
  const send = vi.fn(async () => ({ disposition: 'sent' })).mockResolvedValueOnce(REFUSED);
  const opts = { send, rows, ...(sendPrompt ? { sendPrompt: send } : {}) };
  await rearm(opts);
  const prompt = send.mock.calls[0][1];
  expect(prompt).toContain('waited for a release');
  expect(entries()).toMatchObject([{ attempts: 1, undelivered: { prompt } }]);
  restart();

  await rearm({ ...opts, now: inAnHour() });
  expect(send.mock.calls.map((c) => c[1])).toEqual([prompt, prompt]);
  expect(entries()).toEqual([]);
  pendingSettles.add({ cwd, epicId: EPIC });
  await rearm(opts);
  expect(send).toHaveBeenCalledTimes(2);
});

test('gives up after 5 attempts: one event, one Needs you note that stays', async () => {
  closeSession({ transcript: false, events: [verdictEvent('refuted')] });
  pendingSettles.add({ cwd, epicId: EPIC });
  const send = vi.fn();
  const openNotes = async () => (await needsYouStore.listNeedsYou({})).filter((i) => i.status === 'open');
  await rearm({ send });
  const notes = await openNotes();
  expect(notes).toHaveLength(1);
  for (let attempt = 2; attempt <= 5; attempt += 1) {
    expect(entries()).toMatchObject([{ attempts: attempt - 1 }]);
    restart();
    expect(await rearm({ send, now: inAnHour() })).toBe(true);
  }
  expect(entries()).toEqual([]);
  expect(await rearm({ send, now: inAnHour() })).toBe(false);
  expect(send).not.toHaveBeenCalled();
  expect((await openNotes()).map((n) => n.id)).toEqual([notes[0].id]);
  const failed = readArchivedEpic(cwd, EPIC).events.filter((e) => /could not be reopened/.test(e.text || ''));
  expect(failed).toHaveLength(1);
  expect(errors.mock.calls.some((c) => /given up after 5 attempts/.test(String(c[0])))).toBe(true);
});

test('SM_EPIC_VALIDATION_DISABLE=1 leaves no entry behind', async () => {
  closeSession({ events: [verdictEvent('refuted')] });
  pendingSettles.add({ cwd, epicId: EPIC });
  process.env.SM_EPIC_VALIDATION_DISABLE = '1';
  await rearm({ send: vi.fn() });
  expect(entries()).toEqual([]);
  armFromJob();
  expect(entries()).toEqual([]);
});

// ---------------------------------------------------------------------------
// The session closes while a refused message still waits for its retry
// ---------------------------------------------------------------------------

const MIN = 60_000;
const expiredWait = () => ({
  slug: '9-later', epicId: EPIC, cwd, status: 'failed', cancelledAt: ago(1), waitExpiredAt: ago(1), finishedAt: ago(1),
  error: 'waited for a release',
});
const waiting = () => ({
  slug: '10-validate-store', epicId: EPIC, cwd, status: 'pending', agentType: 'validator', dependsOn: [],
  preflightHold: { since: ago(60) }, heldReason: 'waiting on the store',
});

/** The real sweep 40 minutes from now; only what needs a window, a transcript time or git is stubbed. */
async function sweep(rows) {
  const sendToRenderer = vi.fn();
  const quietSince = Date.now();
  const { kept } = await runAutoCloseSweep({
    loadJobs: () => rows, sendToRenderer, isTabBusy: () => false, now: () => quietSince + 40 * MIN, env: {}, log: () => {},
    readers: { waitingScripts: () => 0, transcriptMtime: () => quietSince, worktreeClean: () => true },
  });
  return { requests: sendToRenderer.mock.calls.map(([, r]) => r), reasons: kept.map((k) => k.reason) };
}

/** What Complete leaves on disk. */
function closeByHand() {
  const { sessions, events } = index();
  const at = new Date().toISOString();
  fs.writeFileSync(epicMirrorPath(cwd, EPIC), JSON.stringify({
    session: { ...sessions[EPIC], status: 'completed', completedAt: at }, events: events[EPIC], status: 'completed', archivedAt: at,
  }));
  fs.writeFileSync(activeIndexPath(cwd), JSON.stringify({ sessions: {}, events: {}, tombstones: {} }));
}
const isOpen = () => index().sessions[EPIC]?.status === 'active';
const reopenNotices = (events) => events.filter((e) => e.notice === 'session-reopened').map((e) => e.text);
const refuseOnce = () => vi.fn(async () => ({ disposition: 'sent' })).mockResolvedValueOnce(REFUSED);

/** An expired wait reopened the session, and its digest was refused. Returns what the retry needs. */
async function refusedExpiredDigest() {
  closeSession();
  pendingSettles.add({ cwd, epicId: EPIC });
  const rows = [expiredWait(), waiting()];
  const send = refuseOnce();
  await rearm({ send, rows });
  const prompt = send.mock.calls[0][1];
  expect(prompt).toContain('waited for a release');
  expect(isOpen()).toBe(true);
  expect(index().events[EPIC].filter((e) => e.outcome === 'digest')).toHaveLength(1);
  expect(entries()).toMatchObject([{ attempts: 1, undelivered: { prompt } }]);
  expect(entries()[0].undelivered).not.toHaveProperty('onlyPassedChecks');
  return { rows, send, prompt };
}

test('the sweep keeps a session open until its refused digest was delivered', async () => {
  const { rows, send, prompt } = await refusedExpiredDigest();
  expect(await sweep(rows)).toEqual({ requests: [], reasons: ['a report or scheduler turn is still on its way'] });

  await rearm({ send, rows, now: inAnHour() });
  expect(send.mock.calls.map((c) => c[1])).toEqual([prompt, prompt]);
  expect(entries()).toEqual([]);
  // The window took it; it counts as on its way until the chat's process starts.
  heldSchedulerTurns.removeSent(EPIC, prompt);
  expect(await sweep(rows)).toEqual({
    requests: [expect.objectContaining({ action: 'complete-waiting', cwd, epicId: EPIC })], reasons: [],
  });
});

test('closed by hand before the retry: reopened, and the message arrives once', async () => {
  const { rows, send, prompt } = await refusedExpiredDigest();
  closeByHand();
  await rearm({ send, rows, now: inAnHour() });
  expect(isOpen()).toBe(true);
  expect(reopenNotices(index().events[EPIC])).toEqual([expect.any(String), expect.stringContaining('still owed')]);
  expect(send.mock.calls.map((c) => c[1])).toEqual([prompt, prompt]);
  expect(entries()).toEqual([]);

  pendingSettles.add({ cwd, epicId: EPIC });
  await rearm({ send, rows });
  expect(send).toHaveBeenCalledTimes(2);
});

test('closed by hand and a new job result before the retry: the message stays and arrives once', async () => {
  const { rows, send, prompt } = await refusedExpiredDigest();
  closeByHand();
  pendingSettles.add({ cwd, epicId: EPIC });
  expect(entries()).toMatchObject([{ attempts: 0, undelivered: { prompt } }]);
  await rearm({ send, rows });
  expect(send.mock.calls.map((c) => c[1])).toEqual([prompt, prompt]);
  expect(entries()).toEqual([]);
});

test("a refused 'REPLY OWED' prompt reopens a session that was closed by hand", async () => {
  closeSession({ source, events: [verdictEvent('verified')] });
  pendingSettles.add({ cwd, epicId: EPIC });
  const sendReply = vi.fn(async () => ({ ok: false, error: 'reply limit reached' }));
  const send = refuseOnce();
  await rearm({ send, sendReply });
  closeByHand();
  await rearm({ send, sendReply, now: inAnHour() });
  expect(isOpen()).toBe(true);
  const [first, second, ...more] = send.mock.calls.map((c) => c[1]);
  expect(first).toContain('REPLY OWED');
  expect(second).toBe(first);
  expect(more).toEqual([]);
  expect(sendReply).toHaveBeenCalledTimes(1);
  expect(entries()).toEqual([]);
});

test('a reopen for a stored message that fails keeps the message and leaves one note', async () => {
  const { rows, send, prompt } = await refusedExpiredDigest();
  closeByHand();
  const transcript = path.join(home, '.claude', 'projects', encodeCwd(cwd), `${SID}.jsonl`);
  const bytes = fs.readFileSync(transcript);
  fs.rmSync(transcript);
  __resetCacheForTests();
  await rearm({ send, rows, now: inAnHour() });
  expect(isOpen()).toBe(false);
  expect(send).toHaveBeenCalledTimes(1);
  expect(entries()).toMatchObject([{ attempts: 2, undelivered: { prompt } }]);
  const notes = (await needsYouStore.listNeedsYou({})).filter((i) => i.status === 'open');
  expect(notes).toMatchObject([{ epicId: EPIC, title: expect.stringContaining('still owed') }]);

  fs.writeFileSync(transcript, bytes);
  __resetCacheForTests();
  await rearm({ send, rows, now: inAnHour() });
  expect(send.mock.calls.map((c) => c[1])).toEqual([prompt, prompt]);
  expect(entries()).toEqual([]);
});

/** The session closeSession describes, still open. */
function openSession(opts) {
  closeSession(opts);
  const { session, events } = readJson(epicMirrorPath(cwd, EPIC));
  fs.writeFileSync(activeIndexPath(cwd), JSON.stringify({
    sessions: { [EPIC]: { ...session, status: 'active', completedAt: null } }, events: { [EPIC]: events }, tombstones: {},
  }));
}

/** An open session whose digest says only that a check passed; the user closes it during the send. */
async function refusedCleanDigest({ rows = [], ...overrides } = {}) {
  openSession({ events: [verdictEvent('verified')] });
  pendingSettles.add({ cwd, epicId: EPIC });
  const send = vi.fn(async () => { closeByHand(); return REFUSED; });
  await rearm({ send, rows, ...overrides });
  expect(send).toHaveBeenCalledTimes(1);
  return send;
}

test('a clean digest refused during a close by hand is recorded on the archive, not reopened for', async () => {
  const send = await refusedCleanDigest();
  expect(entries()).toMatchObject([{ attempts: 1, undelivered: { onlyPassedChecks: true } }]);
  await rearm({ send, now: inAnHour() });
  expect(isOpen()).toBe(false);
  expect(send).toHaveBeenCalledTimes(1);
  expect(entries()).toEqual([]);
  const { events } = readArchivedEpic(cwd, EPIC);
  expect(events.filter((e) => /only passed checks/.test(e.text || ''))).toHaveLength(1);
  expect(reopenNotices(events)).toEqual([]);
});

test.each([
  ['a validator finding', { readVerdictFiles: () => [{ prd: CHECK, at: ago(1), findings: [{ severity: 'Minor', text: 'typo' }] }] }],
  ['findings that cannot be read', { readVerdictFiles: () => { throw new Error('EIO'); } }],
])('a digest of passed checks with %s has to be delivered', async (_name, overrides) => {
  await refusedCleanDigest(overrides);
  expect(entries()).toHaveLength(1);
  expect(entries()[0].undelivered).not.toHaveProperty('onlyPassedChecks');
});

test('a stored message is dropped when the session is gone, but not while its file cannot be read', async () => {
  const { rows, send } = await refusedExpiredDigest();
  const files = [activeIndexPath(cwd), epicMirrorPath(cwd, EPIC)];
  for (const f of files) fs.writeFileSync(f, '{ torn');
  await rearm({ send, rows, now: inAnHour() });
  expect(entries()).toMatchObject([{ attempts: 2, undelivered: expect.any(Object) }]);
  for (const f of files) fs.rmSync(f);
  await rearm({ send, rows, now: inAnHour() });
  expect(entries()).toEqual([]);
  expect(send).toHaveBeenCalledTimes(1);
});

test('SM_EPIC_VALIDATION_DISABLE=1 does not drop a stored message', async () => {
  const { rows, send } = await refusedExpiredDigest();
  const before = entries();
  process.env.SM_EPIC_VALIDATION_DISABLE = '1';
  await rearm({ send, rows, now: inAnHour() });
  expect(entries()).toEqual(before);
});

test('the heartbeat re-arms once per beat; a throw does not stop it', () => {
  const beat = (rearmPendingSettles) => scheduler.heartbeatTick({
    readQueueSync: () => ({ jobs: [], paused: null, unreadable: true }),
    drainHeldSchedulerTurns: () => {}, recoverOrphanReports: () => {}, rearmPendingSettles,
  });
  const step = vi.fn();
  beat(step);
  expect(step).toHaveBeenCalledTimes(1);
  expect(() => beat(() => { throw new Error('boom'); })).not.toThrow();
});

// ---------------------------------------------------------------------------
// Giving up tells the owner
// ---------------------------------------------------------------------------

const openNotes = async () => (await needsYouStore.listNeedsYou({})).filter((i) => i.status === 'open');

/** Run the session's entry until it is given up. */
async function failFiveTimes(opts) {
  pendingSettles.add({ cwd, epicId: EPIC });
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    expect(entries()).toMatchObject([{ attempts: attempt - 1 }]);
    expect(await rearm({ ...opts, now: inAnHour() })).toBe(true);
  }
  expect(entries()).toEqual([]);
}
const queueDown = async () => { throw new Error('queue.json is locked'); };

test('a REFUTED check on a closed session whose queue read fails 5 times leaves one note', async () => {
  closeSession({ events: [verdictEvent('refuted')] });
  const win = { isDestroyed: () => false, webContents: { isDestroyed: () => false, send: vi.fn() } };
  scheduler.attachWindow(win);
  try {
    await failFiveTimes({ send: vi.fn(), loadJobs: queueDown });
  } finally {
    scheduler.attachWindow(null);
  }
  const notes = await openNotes();
  expect(notes).toMatchObject([{ epicId: EPIC, cwd, why: expect.stringContaining('queue.json is locked') }]);
  expect(notes[0].id.startsWith(`${SID}:`)).toBe(true);
  expect(notes[0].title).toContain(TITLE);
  expect(notes[0].title).toContain('could not be judged');
  expect(win.webContents.send.mock.calls.filter(([channel]) => channel === 'needsYou:changed')).toHaveLength(1);
});

test('a digest refused 5 times on an open session leaves one note with its first lines', async () => {
  openSession({ events: [verdictEvent('refuted')] });
  const send = vi.fn(async () => REFUSED);
  await failFiveTimes({ send });
  expect(send).toHaveBeenCalledTimes(5);
  const notes = await openNotes();
  expect(notes).toHaveLength(1);
  expect(notes[0].title).toContain(TITLE);
  expect(notes[0].title).toContain('could not be delivered');
  expect(notes[0].why).toContain('completed');
  expect(notes[0].why).toContain(send.mock.calls[0][1].slice(0, 200));
  expect(notes[0].why.length).toBeLessThanOrEqual(1000);
});

test("a digest refused 5 times leaves the session's own open question on the list", async () => {
  openSession({ events: [verdictEvent('refuted')] });
  const question = await needsYouStore.postSessionNote({ cwd, epicId: EPIC, sessionId: SID, step: 'Which plan do you want?' });
  await failFiveTimes({ send: vi.fn(async () => REFUSED) });
  expect(await openNotes()).toEqual([
    question,
    expect.objectContaining({ from: 'app', title: expect.stringContaining('could not be delivered') }),
  ]);
});

test("a failed reopen leaves the session's own open question on the list", async () => {
  closeSession({ transcript: false, events: [verdictEvent('refuted')] });
  const question = await needsYouStore.postSessionNote({ cwd, epicId: EPIC, sessionId: SID, step: 'Which plan do you want?' });
  pendingSettles.add({ cwd, epicId: EPIC });
  await rearm({ send: vi.fn() });
  expect(await openNotes()).toEqual([
    question,
    expect.objectContaining({ from: 'app', why: expect.stringContaining('could not be reopened') }),
  ]);
});

test('a session whose file stays unreadable still gets a note for its stored message', async () => {
  const { rows, send, prompt } = await refusedExpiredDigest();
  for (const f of [activeIndexPath(cwd), epicMirrorPath(cwd, EPIC)]) fs.writeFileSync(f, '{ torn');
  for (let attempt = 2; attempt <= 5; attempt += 1) await rearm({ send, rows, now: inAnHour() });
  expect(entries()).toEqual([]);
  expect(await openNotes()).toMatchObject([{ epicId: EPIC, why: expect.stringContaining(prompt.slice(0, 200)) }]);
});

test('an owed reply that cannot be sent and 5 failed reopens leave one note, the one that names the reply', async () => {
  closeSession({ transcript: false, source, events: [verdictEvent('verified')] });
  await failFiveTimes({ send: vi.fn(), sendReply: async () => ({ ok: false, error: 'reply limit reached' }) });
  expect(await openNotes()).toMatchObject([{
    title: 'A closed session still owes a reply to another project', why: expect.stringContaining('reply limit reached'),
  }]);
  // Never replaced by another one meanwhile.
  expect(await needsYouStore.listNeedsYou({})).toHaveLength(1);
});

test.each([
  ['a queue that cannot be read', { loadJobs: queueDown }, {}, 'queue.json is locked'],
  ['a failed reopen', {}, { transcript: false }, 'could not be reopened'],
])('a note that cannot be posted after %s is logged and becomes one event', async (_name, overrides, session, reason) => {
  closeSession({ events: [verdictEvent('refuted')], ...session });
  vi.spyOn(needsYouStore, 'postSessionNote').mockRejectedValue(new Error('store is full'));
  await failFiveTimes({ send: vi.fn(), ...overrides });
  expect(errors.mock.calls.some((c) => /note.*not posted/.test(String(c[0])) && c.includes('store is full'))).toBe(true);
  const events = readArchivedEpic(cwd, EPIC).events.filter((e) => (e.text || '').includes(TITLE));
  expect(events).toMatchObject([{ kind: 'response', text: expect.stringContaining(reason) }]);
});

test('each re-armed entry writes one audit event that says whether a boot or a retry armed it', async () => {
  const rearmed = () => (fs.existsSync(auditLogPath()) ? fs.readFileSync(auditLogPath(), 'utf8').trim().split('\n') : [])
    .map((l) => JSON.parse(l)).filter((e) => e.kind === 'settle_rearmed');
  closeSession({ events: [verdictEvent('refuted')] });
  pendingSettles.add({ cwd, epicId: EPIC });
  scheduler.rearmPendingSettles({ cause: 'boot' });
  scheduler.rearmPendingSettles({ cause: 'boot' }); // its timer exists: not armed again
  expect(rearmed()).toMatchObject([{ cwd, epicId: EPIC, attempts: 0, cause: 'boot' }]);

  restart();
  pendingSettles.retryLater({ ...entries()[0] });
  scheduler.rearmPendingSettles({ cause: 'boot' }); // not due when the app started
  expect(rearmed()).toHaveLength(1);
  const later = inAnHour();
  vi.spyOn(Date, 'now').mockReturnValue(later);
  scheduler.heartbeatTick({
    readQueueSync: () => ({ jobs: [], paused: null, unreadable: true }),
    drainHeldSchedulerTurns: () => {}, recoverOrphanReports: () => {},
  });
  expect(rearmed()).toHaveLength(2);
  expect(rearmed()[1]).toMatchObject({ cwd, epicId: EPIC, attempts: 1, cause: 'retry' });
});
