/**
 * weeklyReviewNotice.test.cjs — which Needs you items a project's weekly
 * reviews leave (lib/tasks/weeklyReviewNotice.cjs). Runs against the real
 * Needs you store in a temp scheduler home, with only the clock faked.
 *
 * Run: timeout 120 npx vitest run src/main/lib/tasks/__tests__/weeklyReviewNotice.test.cjs
 */
'use strict';

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { groupAttempts, formatStep } = require('../weeklyCadence.cjs');
const store = require('../../feedback-remote/needsYouStore.cjs');
const { syncWeeklyNotices } = require('../weeklyReviewNotice.cjs');

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-12-27T12:00:00Z');
const KEY = 'aaaaaaaaaaaaaaaa';
const OTHER_KEY = 'bbbbbbbbbbbbbbbb';
const CWD = '/home/u/My Project';
const APP = 'memory-consolidation.My-Project';
const OLD_APP = 'memory-consolidation';
const RECORD = { proposal: 'Totals: adds 1, merges 2, removals 3', totals: { adds: 1, merges: 2, removals: 3 } };

let home;
let prevHome;
let posts;
let refuse;

beforeEach(() => {
  prevHome = process.env.SM_SCHEDULER_HOME;
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-notice-'));
  process.env.SM_SCHEDULER_HOME = home;
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  posts = [];
  refuse = () => null;
});
afterEach(() => {
  vi.useRealTimers();
  if (prevHome === undefined) delete process.env.SM_SCHEDULER_HOME;
  else process.env.SM_SCHEDULER_HOME = prevHome;
  fs.rmSync(home, { recursive: true, force: true });
});

/** The two admin routes over the real store; `refuse(path, body)` may answer first. */
async function adminPost(urlPath, body) {
  posts.push({ urlPath, body });
  const refused = refuse(urlPath, body);
  if (refused) return refused;
  if (urlPath === '/admin/needs-you') {
    try {
      const { item } = await store.postNeedsYou(body);
      return { status: 200, body: { ok: true, item } };
    } catch (e) {
      return { status: e.code === 'NEEDS_YOU_LIMIT' ? 429 : 400, body: { ok: false, error: e.message } };
    }
  }
  const item = await store.withdrawNeedsYou(body);
  return item ? { status: 200, body: { ok: true, item } } : { status: 404, body: { ok: false, error: 'not found' } };
}

/** One finished attempt's final row: started `ageMs` ago, ended an hour later. */
function run(taskId, status, ageMs, part = null) {
  const attemptMs = NOW - ageMs;
  return {
    taskId,
    status,
    startedAt: new Date(attemptMs).toISOString(),
    endedAt: status === 'running' ? null : new Date(attemptMs + HOUR).toISOString(),
    caller: { step: formatStep({ reason: 'weekly', attemptMs, part, parts: part ? 4 : null }) },
  };
}

const sync = (rows, over = {}) => syncWeeklyNotices({
  cwd: CWD, cwdKey: KEY, attempts: groupAttempts(rows), nextTryMs: NOW + DAY, nowMs: NOW,
  getRecord: async () => RECORD, listNeedsYou: store.listNeedsYou, adminPost, ...over,
});
const open = (filter = {}) => store.listNeedsYou({ status: 'open', ...filter });
const reviewId = (taskId) => `memory-consolidation:${KEY}:review:${taskId}`;
const failedId = (ageMs) => `memory-consolidation:${KEY}:failed:${NOW - ageMs}`;
const oldItem = (date, key, why = 'old') => store.postNeedsYou({ app: OLD_APP, id: `memory-consolidation:${date}-${key}`, title: 'old review', why });
const failNote = (id, createdMs) => {
  vi.setSystemTime(createdMs);
  return store.postNeedsYou({ app: APP, id, title: 'failed', group: `failed:${KEY}` })
    .finally(() => vi.setSystemTime(NOW));
};

describe('review', () => {
  test('no attempts: nothing to do', async () => {
    expect(await sync([])).toEqual({ ok: true, posted: null });
    expect(posts).toEqual([]);
  });

  test('posts the newest ok review once', async () => {
    const rows = [run('t-new', 'ok', 2 * DAY), run('t-old', 'ok', 9 * DAY)];
    expect(await sync(rows)).toEqual({ ok: true, posted: 'review' });
    expect(await sync(rows)).toEqual({ ok: true, posted: null });
    const items = await store.listNeedsYou();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ app: APP, id: reviewId('t-new'), group: `review:${KEY}`, status: 'open' });
    expect(items[0].title).toBe('MD network weekly review for My Project: 1 adds, 2 merges, 3 removals');
    expect(items[0].why).toContain('Task t-new');
  });

  test('a newer review replaces the older one', async () => {
    await sync([run('t-old', 'ok', 9 * DAY)]);
    await sync([run('t-new', 'ok', 2 * DAY), run('t-old', 'ok', 9 * DAY)]);
    expect((await open()).map((i) => i.id)).toEqual([reviewId('t-new')]);
  });

  test('a review the owner closed is not posted again', async () => {
    const rows = [run('t1', 'ok', 2 * DAY)];
    await sync(rows);
    await store.answerNeedsYou({ app: APP, id: reviewId('t1'), answer: 'Done' });
    expect(await sync(rows)).toEqual({ ok: true, posted: null });
    expect(await open()).toEqual([]);
  });

  test('a review that ended over 13 days ago is not posted', async () => {
    expect(await sync([run('t1', 'ok', 13 * DAY + 2 * HOUR)])).toEqual({ ok: true, posted: null });
    expect(await sync([run('t1', 'ok', 13 * DAY + HOUR / 2)])).toEqual({ ok: true, posted: 'review' });
  });

  test('counts that were not stated, and a long project name', async () => {
    await sync([run('t1', 'ok', DAY)], { cwd: `/p/${'x y'.repeat(70)}`, getRecord: async () => ({ proposal: 'text', totals: null }) });
    const [item] = await open();
    expect(item.app).toMatch(/^memory-consolidation\.[xy-]{19}$/);
    expect(item.title).toContain('counts not stated');
    expect(item.title.length).toBeLessThanOrEqual(200);
  });

  test('a running newest attempt changes nothing', async () => {
    await oldItem('2026-12-01', KEY);
    expect(await sync([run('t2', 'running', HOUR), run('t1', 'ok', 8 * DAY)])).toEqual({ ok: true, posted: null });
    expect(posts).toEqual([]);
  });
});

describe('old-format items', () => {
  test('are withdrawn after a post; other projects are left alone', async () => {
    await oldItem('2026-12-01', KEY);
    await oldItem('2026-12-08', KEY);
    await oldItem('2026-12-08', OTHER_KEY);
    await sync([run('t1', 'ok', DAY)]);
    expect((await open()).map((i) => i.id)).toEqual([`memory-consolidation:2026-12-08-${OTHER_KEY}`, reviewId('t1')]);
  });

  test('one that names the newest Task stays and counts as posted', async () => {
    await oldItem('2026-12-01', KEY);
    await oldItem('2026-12-26', KEY, 'The full record is in Task t1 in Tasks.');
    expect(await sync([run('t1', 'ok', DAY)])).toEqual({ ok: true, posted: null });
    expect((await open()).map((i) => i.id)).toEqual([`memory-consolidation:2026-12-26-${KEY}`]);
  });

  test('a full list withdraws nothing; the next call posts and withdraws', async () => {
    await oldItem('2026-12-01', KEY);
    await failNote('f-old', NOW - 5 * DAY);
    refuse = () => ({ status: 429, body: { ok: false, error: 'full' } });
    const rows = [run('t1', 'ok', DAY)];
    expect(await sync(rows)).toEqual({ ok: false, posted: null, error: 'full' });
    expect(posts).toHaveLength(1);
    expect(await open()).toHaveLength(2);
    refuse = () => null;
    expect(await sync(rows)).toEqual({ ok: true, posted: 'review' });
    expect((await open()).map((i) => i.id)).toEqual([reviewId('t1')]);
  });

  test('a withdraw answered 404 is fine; another refusal is retried next call', async () => {
    await oldItem('2026-12-01', KEY);
    const rows = [run('t1', 'ok', DAY)];
    refuse = (p) => (p.endsWith('/withdraw') ? { status: 500, body: null } : null);
    expect(await sync(rows)).toEqual({ ok: false, posted: 'review', error: 'http_500' });
    refuse = (p) => (p.endsWith('/withdraw') ? { status: 404, body: { ok: false, error: 'not found' } } : null);
    expect(await sync(rows)).toEqual({ ok: true, posted: null });
    refuse = () => null;
    await sync(rows);
    expect(await open({ app: OLD_APP })).toEqual([]);
  });
});

describe('failure note', () => {
  test.each([
    ['timeout', 'ran out of time'],
    ['interrupted', 'was interrupted'],
    ['error', 'ended with an error'],
    ['never_seen_before', 'ended with an error'],
  ])('%s reads as "%s"', async (status, words) => {
    const rows = [run('t1', status, DAY)];
    expect(await sync(rows)).toEqual({ ok: true, posted: 'failure' });
    const [item] = await open();
    expect(item).toMatchObject({ app: APP, id: failedId(DAY), group: `failed:${KEY}` });
    expect(item.title).toContain('My Project');
    expect(item.title).toContain(words);
    const when = new Date(NOW + DAY);
    const zone = when.toLocaleTimeString('en-US', { timeZoneName: 'short' }).split(/\s/).pop();
    const hour = when.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }).replace(/\s/g, ' ');
    expect(item.why).toContain(`${hour} ${zone}`);
  });

  test('parts without a final row read as stopped before it finished', async () => {
    await sync([run('p1', 'ok', DAY, 1)]);
    expect((await open())[0].title).toContain('stopped before it finished');
  });

  test('the same attempt is posted once, also after Done', async () => {
    const rows = [run('t1', 'timeout', DAY)];
    await sync(rows);
    expect(await sync(rows, { nextTryMs: NOW + 2 * DAY })).toEqual({ ok: true, posted: null });
    await store.answerNeedsYou({ app: APP, id: failedId(DAY), answer: 'Done' });
    expect(await sync(rows)).toEqual({ ok: true, posted: null });
    expect(await open()).toEqual([]);
  });

  test('a failed attempt older than 13 days is not posted', async () => {
    expect(await sync([run('t1', 'timeout', 13 * DAY + 1)])).toEqual({ ok: true, posted: null });
  });

  test('an unposted older review is posted in the same call', async () => {
    const rows = [run('t2', 'timeout', DAY), run('t1', 'ok', 8 * DAY)];
    expect(await sync(rows)).toEqual({ ok: true, posted: 'failure' });
    expect((await open()).map((i) => i.id).sort()).toEqual([failedId(DAY), reviewId('t1')].sort());
  });

  test('a refused review does not hold back the failure note', async () => {
    refuse = (_p, b) => (b.id === reviewId('t1') ? { status: 429, body: { ok: false, error: 'full' } } : null);
    const rows = [run('t2', 'timeout', DAY), run('t1', 'ok', 8 * DAY)];
    expect(await sync(rows)).toEqual({ ok: false, posted: 'failure', error: 'full' });
    refuse = () => null;
    expect(await sync(rows)).toEqual({ ok: true, posted: 'review' });
    expect(await open()).toHaveLength(2);
  });
});

describe('after an ok attempt', () => {
  test('failure notes from before it ended are withdrawn, newer ones stay', async () => {
    // Two notes of one group are never open together, so the newer one is posted after.
    const rows = [run('t1', 'ok', DAY)];
    await failNote('f-old', NOW - 2 * DAY);
    await sync(rows);
    expect((await open()).map((i) => i.id)).toEqual([reviewId('t1')]);
    await failNote('f-new', NOW - HOUR);
    await sync(rows);
    expect((await open()).map((i) => i.id)).toEqual([reviewId('t1'), 'f-new']);
  });

  test('an old ok attempt still clears earlier failure notes', async () => {
    await failNote('f-old', NOW - 21 * DAY);
    expect(await sync([run('t1', 'ok', 20 * DAY)])).toEqual({ ok: true, posted: null });
    expect(await open()).toEqual([]);
  });

  test.each([[null], [{ proposal: '  ', totals: null }]])('no usable record (%j): one note, still open', async (record) => {
    const rows = [run('t1', 'ok', DAY)];
    const getRecord = async () => record;
    expect(await sync(rows, { getRecord })).toEqual({ ok: true, posted: 'failure' });
    expect(await sync(rows, { getRecord })).toEqual({ ok: true, posted: null });
    const items = await store.listNeedsYou();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ id: failedId(DAY), status: 'open' });
    expect(items[0].title).toContain('ended without a record');
  });
});

describe('never throws', () => {
  test.each([
    ['adminPost', { adminPost: async () => { throw new Error('down'); } }],
    ['getRecord', { getRecord: async () => { throw new Error('down'); } }],
    ['listNeedsYou', { listNeedsYou: async () => { throw new Error('down'); } }],
  ])('%s rejecting is returned as an error', async (_name, over) => {
    const rows = [run('t1', 'ok', DAY)];
    expect(await sync(rows, over)).toEqual({ ok: false, posted: null, error: 'down' });
    expect(await store.listNeedsYou()).toEqual([]);
    expect(await sync(rows)).toEqual({ ok: true, posted: 'review' });
  });
});
