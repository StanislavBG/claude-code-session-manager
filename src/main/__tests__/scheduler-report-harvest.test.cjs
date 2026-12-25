/**
 * scheduler-report-harvest.test.cjs — a finished report-handler job's result is
 * applied by notifyOriginatingTab, and recoverOrphanReports sends a report whose
 * job is gone back to its chat.
 *
 * Run: timeout 200 npx vitest run src/main/__tests__/scheduler-report-harvest.test.cjs
 */
'use strict';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const schedulerPaths = require('../lib/scheduler/schedulerPaths.cjs');
const store = require('../lib/epic/chatReportStore.cjs');
const heldSchedulerTurns = require('../lib/scheduler/heldSchedulerTurns.cjs');
const prdCreate = require('../lib/prd/prdCreate.cjs');
const planReviewStore = require('../lib/scheduler/planReviewStore.cjs');
const { activeIndexPath } = require('../lib/epic/epicMint.cjs');
const scheduler = require('../scheduler.cjs');

const MIN = 60_000;
const EPIC = 'epic-1';
const CWD = '/tmp/report-harvest-project';
const SLUG = '7-report-settled-1';
const HANDLED = { outcome: 'handled', reason: '', summary: 'All verified.', prds: [], updates: [], release: null };

let prevHome;
let home;
beforeAll(() => {
  prevHome = process.env.SM_SCHEDULER_HOME;
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-report-harvest-'));
  process.env.SM_SCHEDULER_HOME = home;
});
afterAll(() => {
  if (prevHome === undefined) delete process.env.SM_SCHEDULER_HOME;
  else process.env.SM_SCHEDULER_HOME = prevHome;
  fs.rmSync(home, { recursive: true, force: true });
});
beforeEach(() => {
  fs.rmSync(schedulerPaths.chatReportsPath(), { force: true });
  fs.rmSync(schedulerPaths.heldSchedulerTurnsPath(), { force: true });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const openReport = (handlerSlug = SLUG) => store.open({
  cwd: CWD, epicId: EPIC, sessionId: 's1', kind: 'settled', prompt: `PLAN SETTLED ${handlerSlug}`, handlerSlug,
});
const row = (status, over = {}) => ({ slug: SLUG, cwd: CWD, status, agentType: 'report-handler', sourcePromptId: EPIC, ...over });
const stateOf = (slug = SLUG) => store.findByHandler(slug).state;
const keptTurns = () => {
  const file = schedulerPaths.heldSchedulerTurnsPath();
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).entries : [];
};
/** The stored report waits for the spawn of its chat turn: no drain sends it again. */
const expectWaiting = () => expect(keptTurns().map(heldSchedulerTurns.isWaiting)).toEqual([true]);
const failBegin = () => vi.spyOn(heldSchedulerTurns, 'begin').mockImplementation(() => { throw new Error('disk full'); });
const minutesFromNow = (n) => Date.now() + n * MIN;
const iso = (ms) => new Date(ms).toISOString();

function sweepDeps(rows, over = {}) {
  return {
    readRows: async () => rows,
    cancelRow: vi.fn(async () => ({ ok: true })),
    sendPrompt: vi.fn(async () => ({ disposition: 'sent' })),
    appendEvent: vi.fn(async () => true),
    isFinalizing: () => false,
    now: () => minutesFromNow(11),
    ...over,
  };
}

function notify(job, structured, over = {}) {
  const deps = {
    parsePrdRaw: async () => ({ sourcePromptId: EPIC }),
    loadSessions: async () => ({ tabs: [] }),
    sendPrompt: vi.fn(async () => ({ disposition: 'sent' })),
    appendResponseEvent: vi.fn(async () => true),
    appendTranscriptTurn: async () => {},
    readResultFromLog: () => 'x',
    readStructuredFromLog: () => structured,
    scheduleSettle: () => {},
    ...over,
  };
  return scheduler.notifyOriginatingTab(job, deps).then(() => deps);
}

describe('notifyOriginatingTab: report-handler job', () => {
  it('notes a handled result, without a chat turn', async () => {
    openReport();
    const { sendPrompt, appendResponseEvent } = await notify(row('completed'), HANDLED);
    expect(store.findByHandler(SLUG)).toMatchObject({ state: 'noted', summary: 'All verified.' });
    expect(sendPrompt).not.toHaveBeenCalled();
    expect(appendResponseEvent.mock.calls.map((c) => c[2])).toContain('All verified.');
  });

  it('a failed job gives the report to the chat', async () => {
    openReport();
    const { sendPrompt } = await notify(row('failed'), null);
    expect(sendPrompt.mock.calls[0][0]).toBe(EPIC);
    expect(sendPrompt.mock.calls[0][1]).toContain(`PLAN SETTLED ${SLUG}`);
    expect(stateOf()).toBe('sent');
  });

  it('leaves the report alone for any other status or job kind', async () => {
    openReport();
    await notify(row('needs_review'), HANDLED);
    await notify(row('skipped'), HANDLED);
    await notify(row('completed', { agentType: 'dev-lead' }), HANDLED);
    expect(stateOf()).toBe('handling');
  });
});

describe('reportHandlerActions', () => {
  const entry = { cwd: CWD, epicId: EPIC };
  const validator = { slug: '9-validate-x', cwd: CWD, agentType: 'validator', sourcePromptId: EPIC };

  it('queues PRDs through createPrdBatch without internalMint', async () => {
    const batch = vi.spyOn(prdCreate, 'createPrdBatch').mockResolvedValue({ ok: true, prds: [] });
    const entries = [{ slug: 'a' }];
    await scheduler.reportHandlerActions(entry).createPrds(entries);
    expect(batch).toHaveBeenCalledWith(entries, scheduler.remote);
  });

  it('reads and updates a PRD of the report project', async () => {
    const read = vi.spyOn(scheduler.remote, 'getPrdParsed')
      .mockResolvedValue({ ok: true, frontmatter: { sourcePromptId: EPIC }, body: 'B' });
    const update = vi.spyOn(scheduler.remote, 'updatePrd').mockResolvedValue({ ok: true });
    const actions = scheduler.reportHandlerActions(entry);
    expect(await actions.getPrd('5-a')).toEqual({ epicId: EPIC, body: 'B' });
    expect(read).toHaveBeenCalledWith('5-a', CWD);
    read.mockResolvedValue({ ok: false, error: 'invalid slug' });
    expect(await actions.getPrd('5-a')).toBe(null);
    await actions.updatePrd({ slug: '5-a' });
    expect(update).toHaveBeenCalledWith({ slug: '5-a' });
  });

  it('releases only a validator row of the same Epic', async () => {
    const release = vi.spyOn(planReviewStore, 'recordPlanRelease').mockResolvedValue({ release: {} });
    const args = { validateSlug: validator.slug, accepted: 1, rejected: [] };
    await scheduler.reportHandlerActions(entry, async () => [validator]).releasePlan(args);
    expect(release).toHaveBeenCalledWith({ cwd: CWD, epicId: EPIC, by: 'planner', ...args });

    release.mockClear();
    for (const bad of [{ agentType: 'dev-lead' }, { sourcePromptId: 'other' }, { cwd: '/tmp/other' }]) {
      const actions = scheduler.reportHandlerActions(entry, async () => [{ ...validator, ...bad }]);
      await expect(actions.releasePlan(args)).rejects.toThrow('not a validator');
    }
    expect(release).not.toHaveBeenCalled();
  });
});

describe('liveReportHandlerSlugs', () => {
  it('counts only running rows and rows pending under 60 minutes', () => {
    const now = Date.now();
    const rows = [
      { slug: 'run', status: 'running', queuedAt: iso(now - 300 * MIN) },
      { slug: 'fresh', status: 'pending', queuedAt: iso(now - 59 * MIN) },
      { slug: 'old', status: 'pending', queuedAt: iso(now - 60 * MIN) },
      { slug: 'requeued', status: 'pending', queuedAt: iso(now - 300 * MIN), statusHistory: [{ to: 'pending', at: iso(now - 5 * MIN) }] },
      { slug: 'no-stamp', status: 'pending' },
      ...['needs_review', 'failed', 'completed', 'quarantined', 'skipped'].map((status) => ({ slug: status, status })),
      { slug: 'cancelled', status: 'failed', cancelledAt: iso(now) },
    ];
    expect(scheduler.liveReportHandlerSlugs(rows, now)).toEqual(['run', 'fresh', 'requeued']);
  });
});

describe('recoverOrphanReports', () => {
  it.each([
    ['needs_review', [row('needs_review')]],
    ['cancelled', [row('failed', { cancelledAt: iso(Date.now()) })]],
    ['missing', []],
  ])('sends the report of a %s row, once', async (_name, rows) => {
    openReport();
    const deps = sweepDeps(rows);
    await scheduler.recoverOrphanReports(deps);
    await scheduler.recoverOrphanReports(deps);
    expect(deps.sendPrompt).toHaveBeenCalledTimes(1);
    const [epicId, text, opts] = deps.sendPrompt.mock.calls[0];
    expect(epicId).toBe(EPIC);
    expect(text).toContain('ended without a result');
    expect(text).toContain(`PLAN SETTLED ${SLUG}`);
    expect(text).not.toContain('already be applied');
    expect(opts).toMatchObject({ sessionId: 's1', cwd: CWD, origin: 'scheduler' });
    expect(deps.cancelRow).not.toHaveBeenCalled();
    expect(stateOf()).toBe('sent');
  });

  it('leaves the report of a live or still-finalizing job alone', async () => {
    openReport();
    const live = sweepDeps([row('running')]);
    await scheduler.recoverOrphanReports(live);
    const finalizing = sweepDeps([row('completed')], { isFinalizing: () => true });
    await scheduler.recoverOrphanReports(finalizing);
    expect(live.sendPrompt).not.toHaveBeenCalled();
    expect(finalizing.sendPrompt).not.toHaveBeenCalled();
    expect(stateOf()).toBe('handling');
  });

  it('cancels a row pending over 60 minutes before it sends', async () => {
    openReport();
    const order = [];
    const pending = row('pending', { queuedAt: iso(Date.now()) });
    const deps = sweepDeps([pending], {
      now: () => minutesFromNow(61),
      cancelRow: vi.fn(async () => { order.push('cancel'); return { ok: true }; }),
      sendPrompt: vi.fn(async () => { order.push('send'); return { disposition: 'held' }; }),
    });
    await scheduler.recoverOrphanReports(deps);
    expect(deps.cancelRow).toHaveBeenCalledWith(pending);
    expect(order).toEqual(['cancel', 'send']);
    expect(stateOf()).toBe('sent');
  });

  it('a completed row whose report could not be stored is sent 30 minutes after the claim', async () => {
    openReport();
    const begin = failBegin();
    const { sendPrompt } = await notify(row('completed'), { nonsense: true });
    expect(sendPrompt).not.toHaveBeenCalled();
    expect(stateOf()).toBe('applying');
    begin.mockRestore();

    const early = sweepDeps([row('completed')], { now: () => minutesFromNow(29) });
    await scheduler.recoverOrphanReports(early);
    expect(early.sendPrompt).not.toHaveBeenCalled();

    const late = sweepDeps([row('completed')], { now: () => minutesFromNow(31) });
    await scheduler.recoverOrphanReports(late);
    expect(late.sendPrompt.mock.calls[0][1]).toMatch(/may already be applied.*check the queue first/);
    expect(stateOf()).toBe('sent');
  });

  it.each(['completed', 'unknown-target'])('a send refused as %s settles the report with one event', async (reason) => {
    openReport();
    const deps = sweepDeps([], { sendPrompt: vi.fn(async () => ({ disposition: 'refused', reason })) });
    await scheduler.recoverOrphanReports(deps);
    await scheduler.recoverOrphanReports(deps);
    expect(deps.sendPrompt).toHaveBeenCalledTimes(1);
    expect(deps.appendEvent).toHaveBeenCalledTimes(1);
    expect(deps.appendEvent.mock.calls[0].slice(0, 2)).toEqual([CWD, EPIC]);
    expect(stateOf()).toBe('sent');
    expect(keptTurns()).toEqual([]);
  });

  it('a report that cannot be stored is never sent, however often the sweep runs', async () => {
    openReport();
    const begin = failBegin();
    const deps = sweepDeps([]);
    for (let i = 0; i < 3; i += 1) await scheduler.recoverOrphanReports(deps);
    expect(begin).toHaveBeenCalledTimes(3);
    expect(deps.sendPrompt).not.toHaveBeenCalled();
    expect(deps.appendEvent).not.toHaveBeenCalled();
    expect(stateOf()).toBe('handling');
  });

  it.each([
    ['throws', () => { throw new Error('disk full'); }],
    ['returns false', () => false],
  ])('markSent %s: nothing is sent or kept; the next sweep sends once', async (_name, markSent) => {
    openReport();
    const bad = sweepDeps([], { store: { ...store, markSent } });
    await scheduler.recoverOrphanReports(bad);
    expect(bad.sendPrompt).not.toHaveBeenCalled();
    expect(keptTurns()).toEqual([]);
    expect(stateOf()).toBe('handling');

    const good = sweepDeps([]);
    await scheduler.recoverOrphanReports(good);
    await scheduler.recoverOrphanReports(good);
    expect(good.sendPrompt).toHaveBeenCalledTimes(1);
    expect(stateOf()).toBe('sent');
  });

  it('a report the held-turn store already carries is marked sent, not sent again', async () => {
    const { prompt } = openReport();
    heldSchedulerTurns.defer({ tabId: EPIC, prompt: `Lead.\n\n${prompt}`, kind: 'scheduler-notice' });
    const deps = sweepDeps([]);
    await scheduler.recoverOrphanReports(deps);
    expect(deps.sendPrompt).not.toHaveBeenCalled();
    expect(keptTurns()).toHaveLength(1);
    expect(stateOf()).toBe('sent');
  });

  it('during the send the report is marked sent and stored as one that may have run', async () => {
    openReport();
    const seen = [];
    const sendPrompt = async () => { seen.push(stateOf(), keptTurns()); return { disposition: 'sent' }; };
    await scheduler.recoverOrphanReports(sweepDeps([], { sendPrompt }));
    expect(seen).toEqual(['sent', [expect.objectContaining({ mayHaveRun: true, reportKind: 'settled', sessionId: 's1', cwd: CWD })]]);
    expectWaiting();
  });

  it('a job that finishes during the send does not also act on the report', async () => {
    openReport();
    let release;
    const deps = sweepDeps([], { sendPrompt: vi.fn(() => new Promise((r) => { release = r; })) });
    const sweep = scheduler.recoverOrphanReports(deps);
    await vi.waitFor(() => expect(deps.sendPrompt).toHaveBeenCalled());
    const done = notify(row('completed'), HANDLED);
    release({ disposition: 'queued' });
    const [, { appendResponseEvent }] = await Promise.all([sweep, done]);
    expect(stateOf()).toBe('sent');
    expect(appendResponseEvent.mock.calls.map((c) => c[2])).not.toContain('All verified.');
  });

  it('never rejects, and one failing report does not stop the next', async () => {
    openReport('1-report-settled-a');
    openReport('2-report-settled-b');
    vi.spyOn(heldSchedulerTurns, 'begin').mockImplementationOnce(() => { throw new Error('disk full'); });
    await expect(scheduler.recoverOrphanReports(sweepDeps([]))).resolves.toBeUndefined();
    expect(stateOf('1-report-settled-a')).toBe('handling');
    expect(stateOf('2-report-settled-b')).toBe('sent');

    const readRows = async () => { throw new Error('queue unreadable'); };
    await expect(scheduler.recoverOrphanReports(sweepDeps([], { readRows }))).resolves.toBeUndefined();
    expect(stateOf('1-report-settled-a')).toBe('handling');
  });

  it('prunes settled reports past retention', async () => {
    openReport();
    store.markSent(SLUG);
    await scheduler.recoverOrphanReports(sweepDeps([], { now: () => minutesFromNow(15 * 24 * 60) }));
    expect(store.findByHandler(SLUG)).toBe(null);
  });

  it('runs on the heartbeat beside the held-turn drain', () => {
    const recoverOrphanReports = vi.fn(async () => {});
    scheduler.heartbeatTick({
      readQueueSync: () => ({ jobs: [], paused: null, config: {} }),
      drainHeldSchedulerTurns: async () => [],
      recoverOrphanReports,
    });
    expect(recoverOrphanReports).toHaveBeenCalledTimes(1);
  });
});

describe('a report send without a confirmed delivery', () => {
  const UNANSWERED = { disposition: 'unconfirmed', reason: 'timeout', requestId: 'req-1' };
  const direct = (sendPrompt) => scheduler.sendEpicReport({
    cwd: CWD, epicId: EPIC, kind: 'settled', prompt: `PLAN SETTLED ${SLUG}`, extra: { origin: 'scheduler', heldKind: 'settle-digest' },
  }, { sendPrompt, env: { SM_FRESH_REPORTS: '0' } });
  const senders = {
    direct,
    fallback: async (sendPrompt) => { openReport(); await notify(row('failed'), null, { sendPrompt }); },
    orphan: async (sendPrompt) => { openReport(); await scheduler.recoverOrphanReports(sweepDeps([], { sendPrompt })); },
  };
  const drain = async () => {
    const send = vi.fn(async () => ({ disposition: 'sent' }));
    await scheduler.drainHeldSchedulerTurns({ hold: () => null, send, audit: () => {} });
    return send.mock.calls;
  };
  const answers = [
    ['timeout', async () => UNANSWERED, { requestId: 'req-1' }],
    ['no-window', async () => ({ disposition: 'unconfirmed', reason: 'no-window' }), null],
    ['terminal-attached', async () => ({ disposition: 'refused', reason: 'terminal-attached' }), null],
    ['busy', async () => ({ disposition: 'refused', reason: 'busy' }), null],
    ['a throw', async () => { throw new Error('boom'); }, null],
  ];

  it.each(Object.keys(senders).flatMap((site) => answers.map((a) => [site, ...a])))('%s, %s: kept for a retry', async (site, _name, answer, attempt) => {
    const sendPrompt = vi.fn(answer);
    const res = await senders[site](sendPrompt);
    expect(sendPrompt).toHaveBeenCalledTimes(1);
    const kept = keptTurns();
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({ tabId: EPIC, cwd: CWD, reason: 'unconfirmed-send', prompt: sendPrompt.mock.calls[0][1] });
    expect(kept[0].lastAttempt?.requestId).toBe(attempt?.requestId);
    expect(site === 'direct' ? res : stateOf()).toEqual(site === 'direct' ? { disposition: 'held', reason: 'unconfirmed-send' } : 'sent');
  });

  it.each(Object.keys(senders))('%s: a late answer leaves nothing to resend', async (site) => {
    await senders[site](async () => UNANSWERED);
    expect(heldSchedulerTurns.confirmLateDelivery('req-1')).toBe(1);
    vi.useFakeTimers({ now: minutesFromNow(11), toFake: ['Date'] });
    expect(await drain()).toEqual([]);
  });

  it.each(Object.keys(senders))('%s: with no answer the drain sends the report again, once', async (site) => {
    await senders[site](async () => UNANSWERED);
    expect(await drain()).toEqual([]);
    vi.useFakeTimers({ now: minutesFromNow(11), toFake: ['Date'] });
    const [[epicId, text], ...more] = await drain();
    expect(epicId).toBe(EPIC);
    expect(text).toContain(`PLAN SETTLED ${SLUG}`);
    expect(more).toEqual([]);
    expect(await drain()).toEqual([]);
  });

  it.each(Object.keys(senders))('%s: a terminal-attached refusal is retried only after the grace time', async (site) => {
    const start = Date.now();
    vi.useFakeTimers({ now: start, toFake: ['Date'] });
    await senders[site](async () => ({ disposition: 'refused', reason: 'terminal-attached' }));
    expect(await drain()).toEqual([]);
    vi.setSystemTime(start + heldSchedulerTurns.LAST_ATTEMPT_GRACE_MS - 1);
    expect(await drain()).toEqual([]);
    vi.setSystemTime(start + heldSchedulerTurns.LAST_ATTEMPT_GRACE_MS);
    expect(await drain()).toHaveLength(1);
  });

  it('a deferred direct report is resent with the cwd and the chat session id', async () => {
    const cwd = fs.mkdtempSync(path.join(home, 'project-'));
    const index = activeIndexPath(cwd);
    fs.mkdirSync(path.dirname(index), { recursive: true });
    fs.writeFileSync(index, JSON.stringify({ sessions: { [EPIC]: { id: EPIC, status: 'active', claudeSessionId: 'claude-1' } }, events: {} }));
    const sendPrompt = vi.fn(async () => ({ disposition: 'unconfirmed', reason: 'no-window' }));
    await scheduler.sendEpicReport(
      { cwd, epicId: EPIC, kind: 'reviewed', prompt: 'PLAN REVIEWED', extra: { origin: 'scheduler' } },
      { sendPrompt, env: { SM_FRESH_REPORTS: '0' } },
    );
    expect(sendPrompt.mock.calls[0][2]).toEqual({ origin: 'scheduler', cwd, sessionId: 'claude-1' });
    const [[, text, extra]] = await drain();
    expect(text).toContain('PLAN REVIEWED');
    expect(extra).toMatchObject({ cwd, sessionId: 'claude-1' });
  });

  it('a done reply and any other refusal are passed through, not kept', async () => {
    const reply = await scheduler.sendEpicReport(
      { cwd: CWD, epicId: EPIC, kind: 'reply', prompt: 'done' },
      { sendPrompt: async () => UNANSWERED, env: { SM_FRESH_REPORTS: '0' } },
    );
    expect(reply).toEqual(UNANSWERED);
    const refusal = { disposition: 'refused', reason: 'completed' };
    expect(await direct(async () => refusal)).toEqual(refusal);
    expect(keptTurns()).toEqual([]);
  });

  it('when the store fails, the report is sent once and the original result is returned', async () => {
    failBegin();
    const sendPrompt = vi.fn(async () => ({ disposition: 'sent' }));
    expect(await direct(sendPrompt)).toEqual({ disposition: 'sent' });
    expect(sendPrompt).toHaveBeenCalledTimes(1);
    expect(await direct(async () => UNANSWERED)).toEqual(UNANSWERED);
    expect(await direct(async () => { throw new Error('boom'); })).toEqual({ disposition: 'unconfirmed', reason: 'boom' });
  });
});

describe('sendEpicReport: store, then send', () => {
  const report = { cwd: CWD, epicId: EPIC, kind: 'settled', prompt: 'PLAN SETTLED', extra: { origin: 'scheduler', heldKind: 'settle-digest' } };
  const sendWith = (deps) => scheduler.sendEpicReport(report, { env: { SM_FRESH_REPORTS: '0' }, ...deps });

  it('stores, waits for onStored, sends, then keeps the entry until the spawn', async () => {
    const seen = [];
    const res = await sendWith({
      onStored: async () => { seen.push(['stored', keptTurns().length]); await null; seen.push(['stored-done']); },
      sendPrompt: async () => { seen.push(['send', keptTurns().length]); return { disposition: 'sent' }; },
    });
    expect(seen).toEqual([['stored', 1], ['stored-done'], ['send', 1]]);
    expect(res).toEqual({ disposition: 'sent' });
    expectWaiting();
  });

  it('stores the report before its first await', async () => {
    const sent = sendWith({ sendPrompt: async () => ({ disposition: 'sent' }) });
    expect(keptTurns()).toEqual([expect.objectContaining({ kind: 'settle-digest', reportKind: 'settled', prompt: 'PLAN SETTLED', cwd: CWD })]);
    await sent;
  });

  it('onStored is not called when the report could not be stored; its failure does not stop the send', async () => {
    const onStored = vi.fn(async () => { throw new Error('locked'); });
    const sendPrompt = vi.fn(async () => ({ disposition: 'sent' }));
    expect(await sendWith({ onStored, sendPrompt })).toEqual({ disposition: 'sent' });
    expect(onStored).toHaveBeenCalledTimes(1);
    failBegin();
    expect(await sendWith({ onStored, sendPrompt })).toEqual({ disposition: 'sent' });
    expect(onStored).toHaveBeenCalledTimes(1);
    expect(sendPrompt).toHaveBeenCalledTimes(2);
  });

  it('a result held by the usage hold is returned unchanged', async () => {
    const held = { disposition: 'held', reason: 'utilization' };
    expect(await sendWith({ sendPrompt: async () => held })).toBe(held);
    expect(keptTurns()).toHaveLength(1);
  });
});

describe('sendEpicReport to a cold chat', () => {
  let cwd;
  beforeEach(() => {
    cwd = fs.mkdtempSync(path.join(home, 'cold-'));
    const index = activeIndexPath(cwd);
    fs.mkdirSync(path.dirname(index), { recursive: true });
    // Its own session per test: a stopped hand-off never ends its turn.
    fs.writeFileSync(index, JSON.stringify({ sessions: { [EPIC]: { id: EPIC, status: 'active', claudeSessionId: path.basename(cwd) } }, events: {} }));
  });
  const reports = () => JSON.parse(fs.readFileSync(schedulerPaths.chatReportsPath(), 'utf8')).entries;
  const sendCold = (deps) => scheduler.sendEpicReport(
    { cwd, epicId: EPIC, kind: 'settled', prompt: 'PLAN SETTLED cold', extra: { origin: 'scheduler', heldKind: 'settle-digest' } },
    { env: {}, isBusy: () => false, isQueuePaused: () => false, readCacheState: () => ({ cold: true }), appendEvent: async () => true, ...deps },
  );

  it('an app stop inside createPrd leaves one delivery path', async () => {
    const sendPrompt = vi.fn();
    await new Promise((reached) => {
      void sendCold({ sendPrompt, createPrd: () => { reached(); return new Promise(() => {}); } });
    });
    expect(sendPrompt).not.toHaveBeenCalled();
    // What a restarted app reads from disk.
    expect(keptTurns()).toEqual([]);
    expect(reports()).toEqual([expect.objectContaining({ state: 'handling', prompt: 'PLAN SETTLED cold' })]);

    const deps = sweepDeps([]);
    await scheduler.recoverOrphanReports(deps);
    await scheduler.recoverOrphanReports(deps);
    expect(deps.sendPrompt).toHaveBeenCalledTimes(1);
    expectWaiting();
  });

  it('a failed hand-off stores the report again before the chat send', async () => {
    const seen = [];
    const res = await sendCold({
      createPrd: async () => { seen.push(keptTurns().length); return { ok: false, error: 'refused' }; },
      sendPrompt: async () => { seen.push(keptTurns().length, reports().length); return { disposition: 'unconfirmed', reason: 'no-window' }; },
    });
    expect(seen).toEqual([0, 1, 0]);
    expect(res).toEqual({ disposition: 'held', reason: 'unconfirmed-send' });
    expect(keptTurns()).toHaveLength(1);
  });

  it('when the held entry cannot be removed, no job is made and the chat gets the report', async () => {
    vi.spyOn(heldSchedulerTurns, 'cancel').mockImplementation(() => { throw new Error('disk full'); });
    const createPrd = vi.fn();
    const sendPrompt = vi.fn(async () => ({ disposition: 'sent' }));
    expect(await sendCold({ createPrd, sendPrompt })).toEqual({ disposition: 'sent' });
    expect(createPrd).not.toHaveBeenCalled();
    expect(sendPrompt).toHaveBeenCalledTimes(1);
    expectWaiting();
    expect(reports()).toEqual([]);
  });
});
