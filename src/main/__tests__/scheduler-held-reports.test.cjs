/**
 * scheduler-held-reports.test.cjs — reports kept in the held-turn store go through
 * the report router when the drain runs, and a report-handler job that a usage hold
 * keeps waiting is not taken for an orphan.
 *
 * Run: timeout 200 npx vitest run src/main/__tests__/scheduler-held-reports.test.cjs
 */
'use strict';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const schedulerPaths = require('../lib/scheduler/schedulerPaths.cjs');
const reportStore = require('../lib/epic/chatReportStore.cjs');
const held = require('../lib/scheduler/heldSchedulerTurns.cjs');
const scheduler = require('../scheduler.cjs');

const MIN = 60_000;
const EPIC = 'epic-1';
const HOLD = { reason: 'utilization-held', detail: '91% of 5h' };

let prevHome;
let home;
let cwd;
beforeAll(() => { prevHome = process.env.SM_SCHEDULER_HOME; });
afterAll(() => {
  if (prevHome === undefined) delete process.env.SM_SCHEDULER_HOME;
  else process.env.SM_SCHEDULER_HOME = prevHome;
});
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-held-reports-'));
  process.env.SM_SCHEDULER_HOME = home;
  cwd = path.join(home, 'project');
  fs.mkdirSync(cwd);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
});

const entriesOf = (file) => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).entries : []);
const kept = () => entriesOf(schedulerPaths.heldSchedulerTurnsPath());
/** Stored messages that a drain may still send: not those that wait for their spawn. */
const unsent = () => kept().filter((e) => !held.isWaiting(e));
const reports = () => entriesOf(schedulerPaths.chatReportsPath());

/** A report whose send the usage hold stopped, as sendEpicReport leaves it. */
function keepReport(prompt, reportKind = 'settled', result = { disposition: 'held', reason: HOLD.reason }) {
  const { id } = held.begin({ tabId: EPIC, prompt, kind: 'settle-digest', reportKind, sessionId: 's1', cwd });
  held.finish(id, result);
}
const keepNotice = (over = {}) => held.defer({ tabId: EPIC, prompt: 'job A done', kind: 'job-notice', sessionId: 's1', cwd, hold: HOLD, ...over });

function setup({ route = {}, ...over } = {}) {
  let nn = 100;
  const createPrd = vi.fn(async (input) => {
    nn += 1;
    return { ok: true, filename: `${nn}-${input.slug}.md` };
  });
  const send = vi.fn(async () => ({ disposition: 'sent' }));
  const deps = {
    hold: () => null, send, needsPlan: () => true, audit: vi.fn(),
    route: {
      env: {}, isBusy: () => false, isQueuePaused: () => false, readCacheState: () => ({ cold: true }),
      createPrd, appendEvent: async () => true, ...route,
    },
    ...over,
  };
  return { send, createPrd: deps.route.createPrd, run: () => scheduler.drainHeldSchedulerTurns(deps) };
}

/** Every named report went to the chat, in one turn, and to no job. */
function expectOneChatTurn({ send }, prompts) {
  expect(send).toHaveBeenCalledTimes(1);
  for (const p of prompts) expect(send.mock.calls[0][1]).toContain(p);
  expect(unsent()).toEqual([]);
  expect(reports()).toEqual([]);
}

describe('drainHeldSchedulerTurns: a kept report', () => {
  it('of a cold chat goes to a job, and leaves the held store before the job is created', async () => {
    keepReport('PLAN SETTLED A');
    const during = [];
    const t = setup({ route: { createPrd: vi.fn(async (input) => { during.push(kept().length, reports().length); return { ok: true, filename: `7-${input.slug}.md` }; }) } });
    await t.run();
    expect(during).toEqual([0, 1]);
    expect(t.send).not.toHaveBeenCalled();
    expect(reports()).toEqual([expect.objectContaining({ prompt: 'PLAN SETTLED A', epicId: EPIC, sessionId: 's1', state: 'handling' })]);
  });

  it('two of one cold chat go to two jobs, the second after the first', async () => {
    keepReport('PLAN SETTLED A');
    keepReport('PLAN REVIEWED B', 'reviewed');
    const t = setup();
    await t.run();
    expect(t.send).not.toHaveBeenCalled();
    expect(kept()).toEqual([]);
    const [[first], [second]] = t.createPrd.mock.calls;
    expect(first.dependsOn).toBeUndefined();
    expect(second.dependsOn).toEqual([`101-${first.slug}`]);
  });

  it('goes to the chat when another message must go there too', async () => {
    keepReport('PLAN SETTLED A');
    keepNotice();
    const t = setup();
    await t.run();
    expect(t.createPrd).not.toHaveBeenCalled();
    expectOneChatTurn(t, ['PLAN SETTLED A', 'job A done']);
  });

  it('is handed off when the other message is no longer needed', async () => {
    keepReport('PLAN SETTLED A');
    keepNotice({ kind: 'auto-start-follow-up' });
    const t = setup({ needsPlan: () => false });
    await t.run();
    expect(t.createPrd).toHaveBeenCalledTimes(1);
    expect(t.send).not.toHaveBeenCalled();
    expect(kept()).toEqual([]);
  });

  it.each([
    ['a warm chat', { readCacheState: () => ({ cold: false }) }],
    ['a busy chat', { isBusy: () => true }],
    ['the kill switch', { env: { SM_FRESH_REPORTS: '0' } }],
    ['a paused queue', { isQueuePaused: () => true }],
    ['a refused job', { createPrd: vi.fn(async () => ({ ok: false, error: 'refused' })) }],
  ])('%s: the chat gets every report in one turn', async (_name, route) => {
    keepReport('PLAN SETTLED A');
    keepReport('PLAN REVIEWED B', 'reviewed');
    const t = setup({ route });
    await t.run();
    expectOneChatTurn(t, ['PLAN SETTLED A', 'PLAN REVIEWED B']);
    expect(t.send.mock.calls[0][1]).not.toContain('may be a repeat');
  });

  it('that may have run already goes to the chat, with the warning', async () => {
    fs.writeFileSync(schedulerPaths.heldSchedulerTurnsPath(), JSON.stringify({ version: 1, entries: [{
      id: 'e1', tabId: EPIC, kind: 'settle-digest', prompt: 'PLAN SETTLED A', sessionId: 's1', cwd,
      heldAt: '2026-12-24T09:00:00Z', reportKind: 'settled', mayHaveRun: true,
    }] }));
    const t = setup();
    await t.run();
    expect(t.createPrd).not.toHaveBeenCalled();
    expectOneChatTurn(t, ['PLAN SETTLED A', 'may be repeats']);
  });

  it('that a job already gave back goes to the chat, not to another job', async () => {
    reportStore.open({ cwd, epicId: EPIC, sessionId: 's1', kind: 'settled', prompt: 'PLAN SETTLED A', handlerSlug: '7-report-settled-1' });
    reportStore.markSent('7-report-settled-1');
    keepReport('Job 7 did not handle this automatic report.\n\nPLAN SETTLED A');
    const t = setup();
    await t.run();
    expect(t.createPrd).not.toHaveBeenCalled();
    expect(t.send).toHaveBeenCalledTimes(1);
  });

  it('still reaches the chat when it cannot be stored again after a refused job', async () => {
    keepReport('PLAN SETTLED A');
    vi.spyOn(held, 'restore').mockImplementation(() => { throw new Error('disk full'); });
    const t = setup({ route: { createPrd: async () => ({ ok: false, error: 'refused' }) } });
    await t.run();
    expect(held.restore).toHaveBeenCalledTimes(1);
    expectOneChatTurn(t, ['PLAN SETTLED A']);
  });

  it('a direct send that starts during the hand-off keeps the report', async () => {
    keepReport('PLAN SETTLED A');
    const t = setup({ route: { gitHead: async () => {
      held.begin({ tabId: EPIC, prompt: 'PLAN SETTLED A', kind: 'settle-digest', reportKind: 'settled', sessionId: 's1', cwd });
      return 'abc1234';
    } } });
    await t.run();
    expect(t.createPrd).not.toHaveBeenCalled();
    expect(t.send).not.toHaveBeenCalled();
    expect(kept()).toHaveLength(1);
    expect(reports()).toEqual([]);
  });

  it('is handled once when two drains overlap', async () => {
    keepReport('PLAN SETTLED A');
    const t = setup();
    await Promise.all([t.run(), t.run()]);
    expect(t.createPrd).toHaveBeenCalledTimes(1);
    expect(t.send).not.toHaveBeenCalled();
  });
});

describe('recoverOrphanReports: a pending report-handler and the usage hold', () => {
  const SLUG = '7-report-settled-1';
  // The scheduler remembers when a hold ended, so each test runs a day after the one before.
  let T0 = Date.now();
  const sweep = async (minute, hold) => {
    const sendPrompt = vi.fn(async () => ({ disposition: 'sent' }));
    await scheduler.recoverOrphanReports({
      readRows: async () => [{ slug: SLUG, cwd, status: 'pending', queuedAt: new Date(T0).toISOString() }],
      cancelRow: async () => ({ ok: true }),
      sendPrompt, appendEvent: async () => true, isFinalizing: () => false,
      now: () => T0 + minute * MIN, hold: () => hold,
    });
    return sendPrompt.mock.calls.length;
  };
  beforeEach(() => {
    T0 += 24 * 60 * MIN;
    reportStore.open({ cwd, epicId: EPIC, sessionId: 's1', kind: 'settled', prompt: 'PLAN SETTLED A', handlerSlug: SLUG });
  });

  it('without a hold it is an orphan after 60 minutes', async () => {
    expect(await sweep(59, null)).toBe(0);
    expect(await sweep(61, null)).toBe(1);
  });

  it('stays live during the hold and for 60 minutes after it ended', async () => {
    expect(await sweep(300, HOLD)).toBe(0);
    expect(await sweep(301, null)).toBe(0);
    expect(await sweep(360, null)).toBe(0);
    expect(await sweep(361, null)).toBe(1);
  });
});

it('a kept report only the chat can act on goes to the chat after the hold, not to a job', async () => {
  await scheduler.sendEpicReport({
    cwd, epicId: EPIC, kind: 'reviewed', prompt: 'PLAN REVIEWED B', needsChat: true,
    extra: { origin: 'scheduler', heldKind: 'scheduler-notice', sessionId: 's1' },
  }, { sendPrompt: async () => ({ disposition: 'held', reason: HOLD.reason }), readCacheState: () => ({ cold: true }) });
  expect(kept()).toHaveLength(1);
  const t = setup();
  await t.run();
  expect(t.createPrd).not.toHaveBeenCalled();
  expect(t.send).toHaveBeenCalledTimes(1);
  expect(t.send.mock.calls[0][1]).toContain('PLAN REVIEWED B');
});

describe.each(['queued', 'sent'])("a report answered '%s'", (disposition) => {
  const sendReport = () => scheduler.sendEpicReport({
    cwd, epicId: EPIC, kind: 'settled', prompt: 'PLAN SETTLED Q', extra: { origin: 'scheduler', heldKind: 'settle-digest', sessionId: 's1' },
  }, { sendPrompt: async () => ({ disposition }), env: { SM_FRESH_REPORTS: '0' } });

  it('is reported as such, and neither sent nor handed off while its queue lives', async () => {
    expect(await sendReport()).toEqual({ disposition });
    expect(kept()).toHaveLength(1);
    keepNotice();
    const t = setup();
    await t.run();
    expect(t.createPrd).not.toHaveBeenCalled();
    expect(t.send.mock.calls[0][1]).not.toContain('PLAN SETTLED Q');
    expect(kept().map((e) => e.prompt)).toEqual(['PLAN SETTLED Q', 'job A done']);
    expect(unsent()).toEqual([]);
  });

  it('is delivered once its queue is gone', async () => {
    await sendReport();
    held.renewQueueLifetime();
    const t = setup({ route: { readCacheState: () => ({ cold: false }) } });
    await t.run();
    expectOneChatTurn(t, ['PLAN SETTLED Q']);
    expect(t.send.mock.calls[0][1]).not.toContain('repeat');
  });
});
