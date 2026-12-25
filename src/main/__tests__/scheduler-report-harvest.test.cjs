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
const prdCreate = require('../lib/prd/prdCreate.cjs');
const planReviewStore = require('../lib/scheduler/planReviewStore.cjs');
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
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); });

const openReport = (handlerSlug = SLUG) => store.open({
  cwd: CWD, epicId: EPIC, sessionId: 's1', kind: 'settled', prompt: `PLAN SETTLED ${handlerSlug}`, handlerSlug,
});
const row = (status, over = {}) => ({ slug: SLUG, cwd: CWD, status, agentType: 'report-handler', sourcePromptId: EPIC, ...over });
const stateOf = (slug = SLUG) => store.findByHandler(slug).state;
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

  it('a completed row whose first send was unconfirmed is sent 30 minutes after the claim', async () => {
    openReport();
    await notify(row('completed'), { nonsense: true }, {
      sendPrompt: async () => ({ disposition: 'unconfirmed', reason: 'no-window' }),
    });
    expect(stateOf()).toBe('applying');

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
  });

  it.each([
    ['refused', 'terminal-attached'],
    ['unconfirmed', 'no-window'],
  ])('a send %s as %s stays open for the next tick', async (disposition, reason) => {
    openReport();
    const deps = sweepDeps([], { sendPrompt: vi.fn(async () => ({ disposition, reason })) });
    await scheduler.recoverOrphanReports(deps);
    expect(stateOf()).toBe('handling');
    expect(deps.appendEvent).not.toHaveBeenCalled();
    await scheduler.recoverOrphanReports(deps);
    expect(deps.sendPrompt).toHaveBeenCalledTimes(2);
  });

  it('a send that got no answer is not repeated for 30 minutes', async () => {
    openReport('8-report-settled-timeout');
    const sendPrompt = vi.fn(async () => ({ disposition: 'unconfirmed', reason: 'timeout' }));
    await scheduler.recoverOrphanReports(sweepDeps([], { sendPrompt }));
    await scheduler.recoverOrphanReports(sweepDeps([], { sendPrompt, now: () => minutesFromNow(12) }));
    expect(sendPrompt).toHaveBeenCalledTimes(1);
    await scheduler.recoverOrphanReports(sweepDeps([], { sendPrompt, now: () => minutesFromNow(42) }));
    expect(sendPrompt).toHaveBeenCalledTimes(2);
  });

  it('a job that finishes during the send does not also act on the report', async () => {
    openReport();
    let release;
    const deps = sweepDeps([], { sendPrompt: vi.fn(() => new Promise((r) => { release = r; })) });
    const sweep = scheduler.recoverOrphanReports(deps);
    await vi.waitFor(() => expect(deps.sendPrompt).toHaveBeenCalled());
    const done = notify(row('completed'), HANDLED);
    await new Promise((r) => { setTimeout(r, 20); });
    expect(stateOf()).toBe('handling');
    release({ disposition: 'queued' });
    await Promise.all([sweep, done]);
    expect(stateOf()).toBe('sent');
  });

  it('never rejects, and one failing report does not stop the next', async () => {
    openReport('1-report-settled-a');
    openReport('2-report-settled-b');
    const sendPrompt = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValue({ disposition: 'sent' });
    await expect(scheduler.recoverOrphanReports(sweepDeps([], { sendPrompt }))).resolves.toBeUndefined();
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
